"""Causal technical indicators implemented directly on pandas/NumPy.

Deliberately dependency-free (no pandas-ta / TA-Lib) for three reasons:

1. **Auditability** - every formula is visible and unit-tested against known
   reference values; a silent library change cannot alter live behaviour.
2. **Causality** - each function uses only information up to and including the
   current bar. No centred windows, no ``shift(-n)``, no ``bfill``.
3. **Determinism** - identical results in backtest, paper and live code paths,
   which is what makes reconciliation and replay meaningful.

Wilder's smoothing (RSI/ATR/ADX) is implemented as an EWM with ``alpha=1/n``,
matching the original definitions used by virtually all charting platforms.
"""

from __future__ import annotations

import numpy as np
import pandas as pd


def _series(values: pd.Series | np.ndarray, name: str = "value") -> pd.Series:
    if isinstance(values, pd.Series):
        return values.astype("float64")
    return pd.Series(np.asarray(values, dtype="float64"), name=name)


def sma(close: pd.Series, period: int) -> pd.Series:
    """Simple moving average."""
    _check_period(period)
    return _series(close).rolling(period, min_periods=period).mean()


def ema(close: pd.Series, period: int) -> pd.Series:
    """Exponential moving average (standard 2/(n+1) smoothing).

    The first ``period-1`` values are NaN so that an EMA is never reported from
    an under-filled window.
    """
    _check_period(period)
    s = _series(close)
    out = s.ewm(span=period, adjust=False, min_periods=period).mean()
    return out


def wilder_ema(values: pd.Series, period: int) -> pd.Series:
    """Wilder's smoothing: alpha = 1/period."""
    _check_period(period)
    return _series(values).ewm(alpha=1.0 / period, adjust=False, min_periods=period).mean()


def rolling_std(close: pd.Series, period: int, ddof: int = 0) -> pd.Series:
    """Rolling standard deviation (population by default, as used by Bollinger)."""
    _check_period(period)
    return _series(close).rolling(period, min_periods=period).std(ddof=ddof)


def bollinger(
    close: pd.Series, period: int = 20, num_std: float = 2.0
) -> pd.DataFrame:
    """Bollinger Bands plus band width and %B.

    Returns columns: ``bb_mid, bb_upper, bb_lower, bb_width, bb_pctb``.
    ``bb_width`` is normalised by the middle band so it is comparable across
    assets and price levels.
    """
    if num_std <= 0:
        raise ValueError("num_std must be > 0")
    mid = sma(close, period)
    sd = rolling_std(close, period)
    upper = mid + num_std * sd
    lower = mid - num_std * sd
    width = (upper - lower) / mid.replace(0.0, np.nan)
    span = (upper - lower).replace(0.0, np.nan)
    pctb = (_series(close) - lower) / span
    return pd.DataFrame(
        {
            "bb_mid": mid,
            "bb_upper": upper,
            "bb_lower": lower,
            "bb_width": width,
            "bb_pctb": pctb,
        }
    )


def rsi(close: pd.Series, period: int = 14) -> pd.Series:
    """Wilder's Relative Strength Index in [0, 100]."""
    _check_period(period)
    s = _series(close)
    delta = s.diff()
    gain = delta.clip(lower=0.0)
    loss = (-delta).clip(lower=0.0)
    avg_gain = wilder_ema(gain, period)
    avg_loss = wilder_ema(loss, period)
    rs = avg_gain / avg_loss.replace(0.0, np.nan)
    out = 100.0 - (100.0 / (1.0 + rs))
    # avg_loss == 0 with positive gains -> RSI 100; both zero -> neutral 50.
    flat = (avg_loss == 0) & (avg_gain == 0)
    out = out.where(~(avg_loss == 0), 100.0)
    out = out.where(~flat, 50.0)
    return out.where(avg_gain.notna() & avg_loss.notna())


def true_range(high: pd.Series, low: pd.Series, close: pd.Series) -> pd.Series:
    """True range: max(h-l, |h-prev_close|, |l-prev_close|)."""
    h, l, c = _series(high), _series(low), _series(close)
    prev_close = c.shift(1)
    ranges = pd.concat(
        [h - l, (h - prev_close).abs(), (l - prev_close).abs()], axis=1
    )
    tr = ranges.max(axis=1, skipna=False)
    tr.iloc[0] = (h.iloc[0] - l.iloc[0]) if len(h) else np.nan
    return tr


def atr(high: pd.Series, low: pd.Series, close: pd.Series, period: int = 14) -> pd.Series:
    """Average True Range (Wilder)."""
    return wilder_ema(true_range(high, low, close), period)


def adx(
    high: pd.Series, low: pd.Series, close: pd.Series, period: int = 14
) -> pd.DataFrame:
    """Average Directional Index with +DI / -DI.

    Returns columns ``adx, plus_di, minus_di``. ADX is the smoothed absolute
    directional-index spread; values below ~20 indicate no dominant trend.
    """
    _check_period(period)
    h, l = _series(high), _series(low)
    up_move = h.diff()
    down_move = -l.diff()
    plus_dm = ((up_move > down_move) & (up_move > 0)).astype("float64") * up_move.fillna(0.0)
    minus_dm = ((down_move > up_move) & (down_move > 0)).astype("float64") * down_move.fillna(0.0)

    tr = true_range(high, low, close)
    atr_n = wilder_ema(tr, period)
    plus_di = 100.0 * wilder_ema(plus_dm, period) / atr_n.replace(0.0, np.nan)
    minus_di = 100.0 * wilder_ema(minus_dm, period) / atr_n.replace(0.0, np.nan)
    denom = (plus_di + minus_di).replace(0.0, np.nan)
    dx = 100.0 * (plus_di - minus_di).abs() / denom
    adx_line = wilder_ema(dx.fillna(0.0), period).where(dx.notna().cummax())
    return pd.DataFrame({"adx": adx_line, "plus_di": plus_di, "minus_di": minus_di})


def zscore(close: pd.Series, period: int = 20) -> pd.Series:
    """Rolling z-score of price against its own mean: (p - mu) / sigma."""
    _check_period(period)
    s = _series(close)
    mu = s.rolling(period, min_periods=period).mean()
    sd = s.rolling(period, min_periods=period).std(ddof=0)
    return (s - mu) / sd.replace(0.0, np.nan)


def rolling_vwap(
    high: pd.Series, low: pd.Series, close: pd.Series, volume: pd.Series, period: int = 96
) -> pd.Series:
    """Rolling volume-weighted average price over ``period`` bars."""
    _check_period(period)
    typical = (_series(high) + _series(low) + _series(close)) / 3.0
    vol = _series(volume)
    pv = (typical * vol).rolling(period, min_periods=period).sum()
    v = vol.rolling(period, min_periods=period).sum()
    out = pv / v.replace(0.0, np.nan)
    # Zero-volume windows fall back to the typical-price mean.
    return out.fillna(typical.rolling(period, min_periods=period).mean())


def roc(close: pd.Series, period: int = 12) -> pd.Series:
    """Rate of change in percent over ``period`` bars."""
    _check_period(period)
    s = _series(close)
    return 100.0 * (s / s.shift(period) - 1.0)


def slope_pct(values: pd.Series, lookback: int) -> pd.Series:
    """Percent change of a series over ``lookback`` bars (EMA slope proxy)."""
    _check_period(lookback)
    s = _series(values)
    return 100.0 * (s / s.shift(lookback) - 1.0)


def rolling_percentile(values: pd.Series, lookback: int) -> pd.Series:
    """Fraction of the trailing window that the current value exceeds, in [0, 1].

    Uses only past observations (the window ends at the current bar), so it is
    safe for live use.
    """
    _check_period(lookback)
    s = _series(values)

    def _rank(window: np.ndarray) -> float:
        current = window[-1]
        if not np.isfinite(current):
            return np.nan
        valid = window[np.isfinite(window)]
        if valid.size < 2:
            return np.nan
        return float((valid <= current).sum() - 1) / float(valid.size - 1)

    return s.rolling(lookback, min_periods=max(10, lookback // 5)).apply(_rank, raw=True)


def swing_high(high: pd.Series, lookback: int = 20) -> pd.Series:
    """Highest high of the trailing ``lookback`` bars (inclusive)."""
    _check_period(lookback)
    return _series(high).rolling(lookback, min_periods=2).max()


def swing_low(low: pd.Series, lookback: int = 20) -> pd.Series:
    """Lowest low of the trailing ``lookback`` bars (inclusive)."""
    _check_period(lookback)
    return _series(low).rolling(lookback, min_periods=2).min()


def hurst_exponent(close: pd.Series, period: int = 100, max_lag: int = 20) -> pd.Series:
    """Rolling Hurst exponent estimate via the variance-of-lagged-differences method.

    H < 0.5 suggests mean reversion, H ~ 0.5 a random walk, H > 0.5 trending.
    Used as a diagnostic in regime reporting, not as a hard gate: rolling
    estimates on short windows are noisy.
    """
    _check_period(period)
    s = _series(close)
    log_p = np.log(s.replace(0.0, np.nan))
    lags = np.arange(2, max(3, min(max_lag, period // 4)))

    def _hurst(window: np.ndarray) -> float:
        if not np.isfinite(window).all():
            return np.nan
        taus = []
        for lag in lags:
            diff = window[lag:] - window[:-lag]
            if diff.size < 2:
                return np.nan
            std = np.std(diff)
            taus.append(std if std > 0 else np.nan)
        taus_arr = np.asarray(taus, dtype="float64")
        if not np.isfinite(taus_arr).all():
            return np.nan
        poly = np.polyfit(np.log(lags), np.log(taus_arr), 1)
        return float(poly[0])

    return log_p.rolling(period, min_periods=period).apply(_hurst, raw=True)


def half_life(close: pd.Series, period: int = 100) -> pd.Series:
    """Rolling Ornstein-Uhlenbeck half-life of mean reversion, in bars.

    Fits ``dP_t = lambda * (P_{t-1} - mu) + eps`` by OLS; half-life is
    ``-ln(2)/ln(1+lambda)``. A short half-life relative to the holding horizon
    is what makes a mean-reversion target realistic. NaN when the fit implies
    no reversion (lambda >= 0).
    """
    _check_period(period)
    s = _series(close)

    def _hl(window: np.ndarray) -> float:
        if not np.isfinite(window).all() or window.size < 10:
            return np.nan
        y = np.diff(window)
        x = window[:-1]
        x_centered = x - x.mean()
        denom = float((x_centered**2).sum())
        if denom <= 0:
            return np.nan
        lam = float((x_centered * (y - y.mean())).sum() / denom)
        if lam >= 0 or lam <= -1:
            return np.nan
        return float(-np.log(2.0) / np.log(1.0 + lam))

    return s.rolling(period, min_periods=period).apply(_hl, raw=True)


def _check_period(period: int) -> None:
    if not isinstance(period, (int, np.integer)) or period < 2:
        raise ValueError(f"period must be an integer >= 2, got {period!r}")
