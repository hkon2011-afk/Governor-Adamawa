"""Feature construction: raw candles -> the exact inputs the strategy consumes.

Two entry points:

* :func:`compute_features` - single-timeframe indicator block.
* :func:`build_feature_set`  - execution/confirmation/trend timeframes merged
  onto the execution index with correct causality, producing one wide frame.

Column naming: execution-timeframe features keep their plain names; the
confirmation and trend timeframes are prefixed ``c_`` and ``t_`` respectively.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np
import pandas as pd

from meanrev.config.schema import IndicatorConfig, TimeframeConfig
from meanrev.data import ohlcv as ohlcv_mod
from meanrev.indicators import core

EXEC_PREFIX = ""
CONF_PREFIX = "c_"
TREND_PREFIX = "t_"


def compute_features(
    candles: pd.DataFrame, cfg: IndicatorConfig, *, extended: bool = False
) -> pd.DataFrame:
    """Compute the indicator block for one timeframe.

    ``extended`` adds the slower diagnostics (Hurst, half-life) which are
    expensive to compute; the strategy does not depend on them.
    """
    if candles.empty:
        return pd.DataFrame(index=candles.index)

    close, high, low, volume = (
        candles["close"], candles["high"], candles["low"], candles["volume"]
    )

    bands = core.bollinger(close, cfg.bb_period, cfg.bb_std)
    adx_block = core.adx(high, low, close, cfg.adx_period)
    atr_fast = core.atr(high, low, close, cfg.atr_period)
    atr_slow = core.atr(high, low, close, cfg.atr_baseline_period)

    out = pd.DataFrame(index=candles.index)
    out["open"] = candles["open"]
    out["high"] = high
    out["low"] = low
    out["close"] = close
    out["volume"] = volume

    out[["bb_mid", "bb_upper", "bb_lower", "bb_width", "bb_pctb"]] = bands
    out["bb_width_pct"] = core.rolling_percentile(bands["bb_width"], cfg.bbw_percentile_lookback)
    out["rsi"] = core.rsi(close, cfg.rsi_period)
    out["rsi_prev"] = out["rsi"].shift(1)
    out["atr"] = atr_fast
    out["atr_pct"] = 100.0 * atr_fast / close.replace(0.0, np.nan)
    out["atr_baseline"] = atr_slow
    out["atr_ratio"] = atr_fast / atr_slow.replace(0.0, np.nan)
    out[["adx", "plus_di", "minus_di"]] = adx_block
    out["zscore"] = core.zscore(close, cfg.zscore_period)
    out["mean"] = core.sma(close, cfg.zscore_period)
    out["std"] = core.rolling_std(close, cfg.zscore_period)
    out["vwap"] = core.rolling_vwap(high, low, close, volume, cfg.vwap_period)
    out["ema_fast"] = core.ema(close, cfg.ema_fast_period)
    out["ema_trend"] = core.ema(close, cfg.ema_trend_period)
    out["ema_trend_slope"] = core.slope_pct(out["ema_trend"], cfg.roc_period)
    out["ema_distance_atr"] = (close - out["ema_trend"]) / atr_fast.replace(0.0, np.nan)
    out["roc"] = core.roc(close, cfg.roc_period)
    out["swing_high"] = core.swing_high(high, cfg.swing_lookback)
    out["swing_low"] = core.swing_low(low, cfg.swing_lookback)
    out["bull_candle"] = (close > candles["open"]).astype("float64")
    out["range_pct"] = 100.0 * (high - low) / close.replace(0.0, np.nan)

    if extended:
        out["hurst"] = core.hurst_exponent(close, cfg.atr_baseline_period)
        out["half_life"] = core.half_life(close, cfg.atr_baseline_period)

    return out


def build_feature_set(
    candles_by_timeframe: dict[str, pd.DataFrame],
    indicators: IndicatorConfig,
    timeframes: TimeframeConfig,
    *,
    extended: bool = False,
) -> pd.DataFrame:
    """Merge execution / confirmation / trend features onto the execution index.

    ``candles_by_timeframe`` must contain the execution timeframe; the higher
    timeframes are resampled from it when absent (which is how the backtest
    normally runs: one download of 15m candles feeds all three views).
    """
    exec_tf, conf_tf, trend_tf = (
        timeframes.execution, timeframes.confirmation, timeframes.trend
    )
    if exec_tf not in candles_by_timeframe:
        raise KeyError(f"execution timeframe {exec_tf!r} missing from candle set")

    base = ohlcv_mod.normalise(candles_by_timeframe[exec_tf])
    if base.empty:
        return pd.DataFrame()

    features = compute_features(base, indicators, extended=extended)

    for tf, prefix in ((conf_tf, CONF_PREFIX), (trend_tf, TREND_PREFIX)):
        source = candles_by_timeframe.get(tf)
        if source is None or source.empty:
            source = ohlcv_mod.resample(base, tf)
        htf_features = compute_features(ohlcv_mod.normalise(source), indicators,
                                        extended=extended)
        if htf_features.empty:
            continue
        aligned = ohlcv_mod.align_to_index(htf_features, features.index, tf)
        aligned.columns = [f"{prefix}{c}" for c in aligned.columns]
        features = features.join(aligned)

    return features


@dataclass(frozen=True)
class FeatureRow:
    """A typed view over one row of the feature frame.

    The strategy reads this instead of raw dict lookups so that a renamed or
    missing column fails loudly rather than silently evaluating to NaN.
    """

    timestamp: pd.Timestamp
    values: dict[str, float]

    def get(self, key: str, default: float = float("nan")) -> float:
        value = self.values.get(key, default)
        return float(value) if value is not None else float("nan")

    def require(self, key: str) -> float:
        if key not in self.values:
            raise KeyError(f"feature {key!r} not present in feature set")
        value = self.values[key]
        return float("nan") if value is None else float(value)

    def is_ready(self, keys: tuple[str, ...]) -> bool:
        """True when every required feature is present and finite."""
        for key in keys:
            value = self.values.get(key)
            if value is None or not np.isfinite(float(value)):
                return False
        return True

    @classmethod
    def from_frame(cls, frame: pd.DataFrame, position: int) -> "FeatureRow":
        row = frame.iloc[position]
        return cls(timestamp=frame.index[position], values=row.to_dict())


REQUIRED_FEATURES: tuple[str, ...] = (
    "close", "bb_mid", "bb_upper", "bb_lower", "bb_width", "bb_width_pct",
    "rsi", "atr", "atr_pct", "adx", "zscore", "mean", "std", "ema_trend",
    "ema_trend_slope", "ema_distance_atr", "swing_high", "swing_low",
)

REQUIRED_HTF_FEATURES: tuple[str, ...] = (
    "c_adx", "c_rsi", "t_close", "t_ema_trend", "t_ema_trend_slope",
    "t_ema_distance_atr", "t_adx", "t_atr",
)
