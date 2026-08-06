"""Multi-timeframe market context.

``TimeframeIndicators`` computes every indicator for a timeframe **once**, as
whole arrays, and can then materialise a :class:`TimeframeView` at any bar index.
Both execution modes use it, which is the point:

* **Live** builds it over a bounded recent window on each closed bar and reads
  ``view_at(-1)``.
* **Backtest** builds it once over the entire history and walks the index.

One implementation means backtest and live cannot silently diverge -- the usual
cause of a strategy that tests well and trades badly. It is also what makes a
multi-year backtest finish in seconds instead of hours.

Look-ahead safety is structural rather than conventional: ``view_at(i)`` only
ever touches array positions ``<= i``, and swing pivots are additionally
withheld until the ``lookback`` bars that confirm them have printed.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import StrEnum

import numpy as np

from btcbot.config import StrategySettings
from btcbot.core.enums import Side
from btcbot.core.exceptions import InsufficientData
from btcbot.core.models import Candle
from btcbot.data.candles import CandleSeries
from btcbot.indicators import core as ind
from btcbot.indicators import structure as struct
from btcbot.indicators.structure import Level

# Bars of ATR history averaged to establish the "normal" volatility baseline
# that the spike filter compares against.
ATR_BASELINE_BARS = 100


class Trend(StrEnum):
    """Directional classification of a single timeframe."""

    BULL = "BULL"
    BEAR = "BEAR"
    NEUTRAL = "NEUTRAL"

    @property
    def side(self) -> Side | None:
        if self is Trend.BULL:
            return Side.LONG
        if self is Trend.BEAR:
            return Side.SHORT
        return None


@dataclass(slots=True)
class TimeframeView:
    """Indicator snapshot for one timeframe at one closed bar."""

    timeframe: str
    candle: Candle
    close: float
    ema_fast: float
    ema_slow: float
    ema_fast_prev: float
    rsi: float
    rsi_prev: float
    macd: float
    macd_signal: float
    macd_hist: float
    macd_hist_prev: float
    atr: float
    atr_pct: float
    atr_avg: float
    adx: float
    plus_di: float
    minus_di: float
    bb_upper: float
    bb_middle: float
    bb_lower: float
    bb_bandwidth: float
    vwap: float
    volume_ratio: float
    ema_slope: float
    supports: list[Level] = field(default_factory=list)
    resistances: list[Level] = field(default_factory=list)
    structure: Side | None = None

    @property
    def trend(self) -> Trend:
        """Regime read requiring price, EMA stack and EMA slope to agree.

        Demanding all three is what keeps the bot out of the whipsaw zone where
        the EMAs have crossed but price is still chopping across them.
        """
        if np.isnan(self.ema_fast) or np.isnan(self.ema_slow):
            return Trend.NEUTRAL
        rising = self.ema_fast > self.ema_fast_prev
        if self.close > self.ema_slow and self.ema_fast > self.ema_slow and rising:
            return Trend.BULL
        if self.close < self.ema_slow and self.ema_fast < self.ema_slow and not rising:
            return Trend.BEAR
        return Trend.NEUTRAL

    @property
    def macd_bullish(self) -> bool:
        return self.macd > self.macd_signal and self.macd_hist > self.macd_hist_prev

    @property
    def macd_bearish(self) -> bool:
        return self.macd < self.macd_signal and self.macd_hist < self.macd_hist_prev

    @property
    def rsi_rising(self) -> bool:
        return self.rsi > self.rsi_prev

    @property
    def distance_from_ema_atr(self) -> float:
        """How extended price is from the fast EMA, in ATRs."""
        if self.atr <= 0:
            return float("inf")
        return abs(self.close - self.ema_fast) / self.atr

    @property
    def close_position_in_range(self) -> float:
        """Where the bar closed within its own range: 0 = low, 1 = high."""
        rng = self.candle.range
        if rng <= 0:
            return 0.5
        return (self.candle.close - self.candle.low) / rng


def _rolling_nanmean(values: np.ndarray, window: int) -> np.ndarray:
    """Trailing mean that ignores NaN warm-up values.

    ``np.convolve`` would propagate the leading NaNs across the whole array, so
    NaNs are zeroed and a matching count of valid observations is tracked.
    """
    filled = np.nan_to_num(values, nan=0.0)
    valid = (~np.isnan(values)).astype(np.float64)
    kernel = np.ones(window)
    sums = np.convolve(filled, kernel, mode="full")[: values.size]
    counts = np.convolve(valid, kernel, mode="full")[: values.size]
    with np.errstate(divide="ignore", invalid="ignore"):
        return np.divide(sums, counts, out=np.full(values.size, np.nan), where=counts > 0)


class TimeframeIndicators:
    """All indicator arrays for one timeframe, plus per-bar view construction."""

    __slots__ = (
        "adx", "atr", "atr_avg", "bb_bandwidth", "bb_lower", "bb_middle", "bb_upper",
        "candles", "cfg", "ema_fast", "ema_slow", "ema_slope", "high", "label", "low",
        "macd_hist", "macd_line", "macd_signal", "minus_di", "n", "plus_di", "rsi",
        "swing_high_idx", "swing_low_idx", "volume_ratio", "vwap",
    )

    def __init__(self, series: CandleSeries, cfg: StrategySettings, label: str) -> None:
        candles = [c for c in series if c.is_closed]
        if not candles:
            raise InsufficientData(f"{series.symbol} {label}: no closed candles")

        self.cfg = cfg
        self.label = label
        self.candles = candles
        self.n = len(candles)

        arr = CandleSeries.from_candles(candles, series.symbol, label)
        high, low, close, volume = arr.high, arr.low, arr.close, arr.volume
        self.high, self.low = high, low

        self.ema_fast = ind.ema(close, cfg.ema_fast)
        self.ema_slow = ind.ema(close, cfg.ema_slow)
        self.rsi = ind.rsi(close, cfg.rsi_period)
        self.macd_line, self.macd_signal, self.macd_hist = ind.macd(
            close, cfg.macd_fast, cfg.macd_slow, cfg.macd_signal
        )
        self.atr = ind.atr(high, low, close, cfg.atr_period)
        self.atr_avg = _rolling_nanmean(self.atr, ATR_BASELINE_BARS)
        self.adx, self.plus_di, self.minus_di = ind.adx(high, low, close, cfg.adx_period)
        self.bb_upper, self.bb_middle, self.bb_lower = ind.bollinger_bands(
            close, cfg.bb_period, cfg.bb_std
        )
        self.bb_bandwidth = ind.bollinger_bandwidth(close, cfg.bb_period, cfg.bb_std)
        self.vwap = ind.vwap(high, low, close, volume, arr.open_time)
        self.volume_ratio = ind.volume_ratio(volume, cfg.volume_ma_period)
        self.ema_slope = ind.rolling_slope(self.ema_fast, min(cfg.volume_ma_period, 20))

        # Pivots are found once over the whole series; view_at() then filters
        # them to those already confirmed at the requested bar.
        self.swing_high_idx = struct.find_swing_highs(high, cfg.swing_lookback)
        self.swing_low_idx = struct.find_swing_lows(low, cfg.swing_lookback)

    @property
    def min_bars(self) -> int:
        """Bars required before any view from this timeframe is trustworthy."""
        return max(
            self.cfg.ema_slow,
            self.cfg.adx_period * 3,
            self.cfg.bb_period,
            self.cfg.volume_ma_period,
            self.cfg.swing_lookback * 2 + 1,
        ) + 5

    def is_ready(self, i: int) -> bool:
        idx = i if i >= 0 else self.n + i
        return idx >= self.min_bars

    def trend_at(self, i: int) -> Trend:
        """Trend classification from raw arrays, without building a full view.

        Identical logic to :attr:`TimeframeView.trend`. It exists so the
        backtester can cheaply skip bars where the timeframes disagree -- the
        overwhelming majority -- without paying for pivot clustering. The full
        filter chain re-checks the same condition, so this is purely a
        performance short-circuit and cannot change any result.
        """
        idx = i if i >= 0 else self.n + i
        if idx < 1 or idx >= self.n:
            return Trend.NEUTRAL
        fast, slow = self.ema_fast[idx], self.ema_slow[idx]
        prev = self.ema_fast[idx - 1]
        if np.isnan(fast) or np.isnan(slow) or np.isnan(prev):
            return Trend.NEUTRAL
        close = self.candles[idx].close
        rising = fast > prev
        if close > slow and fast > slow and rising:
            return Trend.BULL
        if close < slow and fast < slow and not rising:
            return Trend.BEAR
        return Trend.NEUTRAL

    def _levels_at(self, i: int, atr_value: float) -> tuple[list[Level], list[Level]]:
        """Support/resistance visible at bar ``i``.

        A pivot at index ``j`` is only usable once ``j + swing_lookback <= i``:
        that is the bar on which the pivot became confirmable in real time.
        Ignoring that is how backtests end up trading levels that had not formed.
        """
        lookback = self.cfg.swing_lookback
        window_start = max(0, i - self.cfg.structure_lookback)
        cutoff = i - lookback

        highs = self.swing_high_idx[
            (self.swing_high_idx <= cutoff) & (self.swing_high_idx >= window_start)
        ]
        lows = self.swing_low_idx[
            (self.swing_low_idx <= cutoff) & (self.swing_low_idx >= window_start)
        ]

        tolerance = atr_value * 0.5 if atr_value > 0 else float(self.high[i]) * 0.0025
        resistances = struct._cluster(
            [(float(self.high[j]), int(j)) for j in highs], tolerance, "resistance"
        )
        supports = struct._cluster(
            [(float(self.low[j]), int(j)) for j in lows], tolerance, "support"
        )
        key = lambda lv: (lv.touches, lv.last_touch_index)  # noqa: E731
        resistances.sort(key=key, reverse=True)
        supports.sort(key=key, reverse=True)
        return supports[:8], resistances[:8]

    def _structure_at(self, i: int, swings: int = 3) -> Side | None:
        """Higher-highs/higher-lows classification using confirmed pivots only."""
        lookback = self.cfg.swing_lookback
        cutoff = i - lookback
        highs = self.swing_high_idx[self.swing_high_idx <= cutoff]
        lows = self.swing_low_idx[self.swing_low_idx <= cutoff]
        if highs.size < swings or lows.size < swings:
            return None

        recent_highs = self.high[highs[-swings:]]
        recent_lows = self.low[lows[-swings:]]
        if np.all(np.diff(recent_highs) > 0) and np.all(np.diff(recent_lows) > 0):
            return Side.LONG
        if np.all(np.diff(recent_highs) < 0) and np.all(np.diff(recent_lows) < 0):
            return Side.SHORT
        return None

    @staticmethod
    def _val(arr: np.ndarray, i: int, default: float) -> float:
        v = float(arr[i])
        return default if np.isnan(v) else v

    def view_at(self, i: int = -1) -> TimeframeView:
        """Materialise the indicator snapshot at bar ``i`` (default: latest)."""
        idx = i if i >= 0 else self.n + i
        if not 0 <= idx < self.n:
            raise IndexError(f"bar index {i} out of range for {self.n} bars")
        if idx < self.min_bars:
            raise InsufficientData(
                f"{self.label}: bar {idx} is inside the {self.min_bars}-bar warm-up"
            )

        candle = self.candles[idx]
        close = candle.close
        atr_value = self._val(self.atr, idx, 0.0)
        prev = max(idx - 1, 0)
        supports, resistances = self._levels_at(idx, atr_value)

        return TimeframeView(
            timeframe=self.label,
            candle=candle,
            close=close,
            ema_fast=self._val(self.ema_fast, idx, float("nan")),
            ema_slow=self._val(self.ema_slow, idx, float("nan")),
            ema_fast_prev=self._val(self.ema_fast, prev, float("nan")),
            rsi=self._val(self.rsi, idx, 50.0),
            rsi_prev=self._val(self.rsi, prev, 50.0),
            macd=self._val(self.macd_line, idx, 0.0),
            macd_signal=self._val(self.macd_signal, idx, 0.0),
            macd_hist=self._val(self.macd_hist, idx, 0.0),
            macd_hist_prev=self._val(self.macd_hist, prev, 0.0),
            atr=atr_value,
            atr_pct=atr_value / close if close > 0 else 0.0,
            atr_avg=self._val(self.atr_avg, idx, 0.0),
            adx=self._val(self.adx, idx, 0.0),
            plus_di=self._val(self.plus_di, idx, 0.0),
            minus_di=self._val(self.minus_di, idx, 0.0),
            bb_upper=self._val(self.bb_upper, idx, float("nan")),
            bb_middle=self._val(self.bb_middle, idx, float("nan")),
            bb_lower=self._val(self.bb_lower, idx, float("nan")),
            bb_bandwidth=self._val(self.bb_bandwidth, idx, float("nan")),
            vwap=self._val(self.vwap, idx, close),
            volume_ratio=self._val(self.volume_ratio, idx, 1.0),
            ema_slope=self._val(self.ema_slope, idx, 0.0),
            supports=supports,
            resistances=resistances,
            structure=self._structure_at(idx),
        )


@dataclass(slots=True)
class MarketContext:
    """The complete multi-timeframe picture the strategy reasons over."""

    symbol: str
    htf: TimeframeView
    mtf: TimeframeView
    entry: TimeframeView
    spread_pct: float = 0.0
    quote_volume_24h: float = 0.0

    @property
    def price(self) -> float:
        return self.entry.close

    @property
    def timestamp(self):
        return self.entry.candle.close_dt

    @property
    def aligned_trend(self) -> Trend:
        """Trend only counts when 4H and 1H agree; disagreement means no trade.

        This is the core "trade with the higher timeframe" rule: the 4H sets
        direction and the 1H must not be fighting it.
        """
        return self.htf.trend if self.htf.trend is self.mtf.trend else Trend.NEUTRAL


def build_view(series: CandleSeries, cfg: StrategySettings, label: str) -> TimeframeView:
    """Convenience wrapper for live use: compute and read the latest bar."""
    return TimeframeIndicators(series, cfg, label).view_at(-1)


def build_context(
    htf: CandleSeries,
    mtf: CandleSeries,
    entry: CandleSeries,
    cfg: StrategySettings,
    spread_pct: float = 0.0,
    quote_volume_24h: float = 0.0,
) -> MarketContext:
    """Assemble the full multi-timeframe context from three candle series.

    Raises :class:`InsufficientData` while any timeframe is warming up; the
    engine treats that as "wait", never as "no signal".
    """
    return MarketContext(
        symbol=entry.symbol,
        htf=build_view(htf, cfg, cfg.htf_trend.value),
        mtf=build_view(mtf, cfg, cfg.mtf_trend.value),
        entry=build_view(entry, cfg, cfg.entry_tf.value),
        spread_pct=spread_pct,
        quote_volume_24h=quote_volume_24h,
    )
