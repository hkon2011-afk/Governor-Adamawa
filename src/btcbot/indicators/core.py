"""Technical indicators, implemented directly on numpy arrays.

Why not TA-Lib or pandas-ta? Three reasons that matter for a trading system:

1. **No C build step.** TA-Lib needs a system library; that turns a one-line
   Docker build into a multi-stage one and breaks on some VPS images.
2. **Known conventions.** Wilder's smoothing versus a plain EMA changes RSI and
   ATR values materially. Implementing it here means the exact formula is
   visible, versioned and unit-tested against reference values.
3. **Identical maths in backtest and live.** One code path, no library version
   drift silently changing historical results.

Every function returns an array the same length as its input, left-padded with
``NaN`` for the warm-up region. That padding is what keeps indicator index *i*
aligned with candle index *i* -- silently returning a shorter array is a classic
source of look-ahead bugs.
"""

from __future__ import annotations

import numpy as np

from btcbot.core.exceptions import InsufficientData


def _as_float_array(values) -> np.ndarray:
    arr = np.asarray(values, dtype=np.float64)
    if arr.ndim != 1:
        raise ValueError("expected a 1-D array of prices")
    return arr


def sma(values, period: int) -> np.ndarray:
    """Simple moving average."""
    arr = _as_float_array(values)
    out = np.full(arr.size, np.nan)
    if period <= 0 or arr.size < period:
        return out
    # Cumulative-sum trick: O(n) instead of O(n*period).
    cumsum = np.cumsum(np.insert(arr, 0, 0.0))
    out[period - 1:] = (cumsum[period:] - cumsum[:-period]) / period
    return out


def ema(values, period: int) -> np.ndarray:
    """Exponential moving average, seeded with the SMA of the first ``period``.

    Seeding with an SMA (rather than the first price) is the convention used by
    TradingView and most charting packages, so the numbers here match what a
    human sees when they check a signal on a chart.
    """
    arr = _as_float_array(values)
    out = np.full(arr.size, np.nan)
    if period <= 0 or arr.size < period:
        return out

    alpha = 2.0 / (period + 1.0)
    out[period - 1] = arr[:period].mean()
    for i in range(period, arr.size):
        out[i] = alpha * arr[i] + (1.0 - alpha) * out[i - 1]
    return out


def wilder_smooth(values, period: int) -> np.ndarray:
    """Wilder's smoothing (an EMA with alpha = 1/period).

    Used by RSI, ATR and ADX. Seeded with the SMA of the first ``period`` values,
    which is what Wilder specified in *New Concepts in Technical Trading Systems*.
    """
    arr = _as_float_array(values)
    out = np.full(arr.size, np.nan)
    if period <= 0 or arr.size < period:
        return out

    out[period - 1] = arr[:period].mean()
    for i in range(period, arr.size):
        out[i] = (out[i - 1] * (period - 1) + arr[i]) / period
    return out


def rsi(close, period: int = 14) -> np.ndarray:
    """Relative Strength Index (Wilder).

    Returns values in [0, 100]. A flat series with no losses yields 100, which
    is the mathematically correct limit rather than a divide-by-zero.
    """
    arr = _as_float_array(close)
    out = np.full(arr.size, np.nan)
    if arr.size <= period:
        return out

    delta = np.diff(arr)
    gains = np.where(delta > 0, delta, 0.0)
    losses = np.where(delta < 0, -delta, 0.0)

    avg_gain = wilder_smooth(gains, period)
    avg_loss = wilder_smooth(losses, period)

    with np.errstate(divide="ignore", invalid="ignore"):
        rs = np.divide(avg_gain, avg_loss)
        rsi_vals = 100.0 - (100.0 / (1.0 + rs))
    # avg_loss == 0 means no downside at all over the window -> RSI 100.
    rsi_vals = np.where((avg_loss == 0) & ~np.isnan(avg_gain), 100.0, rsi_vals)
    rsi_vals = np.where((avg_gain == 0) & (avg_loss == 0), 50.0, rsi_vals)

    # diff() dropped one element; shift back so index i aligns with close[i].
    out[1:] = rsi_vals
    return out


def macd(
    close, fast: int = 12, slow: int = 26, signal: int = 9
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """MACD line, signal line and histogram.

    The signal line is an EMA of the MACD line computed only over the region
    where the MACD line is defined, then padded back into place -- otherwise
    the leading NaNs would poison the whole signal series.
    """
    arr = _as_float_array(close)
    ema_fast = ema(arr, fast)
    ema_slow = ema(arr, slow)
    macd_line = ema_fast - ema_slow

    signal_line = np.full(arr.size, np.nan)
    valid = ~np.isnan(macd_line)
    if valid.sum() >= signal:
        first = int(np.argmax(valid))
        signal_line[first:] = ema(macd_line[first:], signal)

    histogram = macd_line - signal_line
    return macd_line, signal_line, histogram


def true_range(high, low, close) -> np.ndarray:
    """Wilder's True Range: max(H-L, |H-Cprev|, |L-Cprev|)."""
    h = _as_float_array(high)
    lo = _as_float_array(low)
    c = _as_float_array(close)
    if not (h.size == lo.size == c.size):
        raise ValueError("high/low/close must be the same length")

    out = np.empty(h.size)
    if h.size == 0:
        return out
    out[0] = h[0] - lo[0]  # no previous close for the first bar
    prev_close = c[:-1]
    out[1:] = np.maximum.reduce([
        h[1:] - lo[1:],
        np.abs(h[1:] - prev_close),
        np.abs(lo[1:] - prev_close),
    ])
    return out


def atr(high, low, close, period: int = 14) -> np.ndarray:
    """Average True Range (Wilder-smoothed)."""
    tr = true_range(high, low, close)
    return wilder_smooth(tr, period)


def atr_percent(high, low, close, period: int = 14) -> np.ndarray:
    """ATR expressed as a fraction of price.

    This is the volatility measure the filters use, because a $900 ATR means
    something very different at $16k than at $100k.
    """
    arr = atr(high, low, close, period)
    c = _as_float_array(close)
    with np.errstate(divide="ignore", invalid="ignore"):
        return np.divide(arr, c, out=np.full(arr.size, np.nan), where=c > 0)


def bollinger_bands(
    close, period: int = 20, num_std: float = 2.0
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Bollinger Bands -- returns ``(upper, middle, lower)``.

    Uses the population standard deviation (ddof=0), matching the original
    definition and every mainstream charting implementation.
    """
    arr = _as_float_array(close)
    middle = sma(arr, period)
    std = np.full(arr.size, np.nan)
    if arr.size >= period and period > 0:
        # Rolling std via a strided view: no Python loop.
        windows = np.lib.stride_tricks.sliding_window_view(arr, period)
        std[period - 1:] = windows.std(axis=1, ddof=0)
    return middle + num_std * std, middle, middle - num_std * std


def bollinger_bandwidth(close, period: int = 20, num_std: float = 2.0) -> np.ndarray:
    """(upper - lower) / middle. A proxy for volatility compression/expansion."""
    upper, middle, lower = bollinger_bands(close, period, num_std)
    with np.errstate(divide="ignore", invalid="ignore"):
        return np.divide(
            upper - lower, middle, out=np.full(middle.size, np.nan), where=middle > 0
        )


def vwap(high, low, close, volume, open_time=None, session_ms: int = 86_400_000) -> np.ndarray:
    """Session-anchored VWAP, resetting every ``session_ms`` (default: daily).

    Crypto trades 24/7, so "session" is a convention rather than an exchange
    fact; anchoring daily at 00:00 UTC matches how most desks read it. Without
    timestamps the anchor is cumulative from the first bar.
    """
    h = _as_float_array(high)
    lo = _as_float_array(low)
    c = _as_float_array(close)
    v = _as_float_array(volume)
    typical = (h + lo + c) / 3.0

    out = np.full(c.size, np.nan)
    if c.size == 0:
        return out

    if open_time is None:
        session_id = np.zeros(c.size, dtype=np.int64)
    else:
        times = np.asarray(open_time, dtype=np.int64)
        session_id = times // int(session_ms)

    cum_pv = 0.0
    cum_v = 0.0
    current = session_id[0]
    for i in range(c.size):
        if session_id[i] != current:
            current = session_id[i]
            cum_pv = 0.0
            cum_v = 0.0
        cum_pv += typical[i] * v[i]
        cum_v += v[i]
        out[i] = cum_pv / cum_v if cum_v > 0 else typical[i]
    return out


def adx(high, low, close, period: int = 14) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Average Directional Index -- returns ``(adx, plus_di, minus_di)``.

    ADX is this system's trend-strength gate: below the configured threshold the
    market is treated as ranging and no entries are taken. It is the single most
    effective filter against the chop that kills trend-following systems.
    """
    h = _as_float_array(high)
    lo = _as_float_array(low)
    c = _as_float_array(close)
    n = h.size
    nan = np.full(n, np.nan)
    if n < period * 2:
        return nan.copy(), nan.copy(), nan.copy()

    up_move = np.zeros(n)
    down_move = np.zeros(n)
    up_move[1:] = h[1:] - h[:-1]
    down_move[1:] = lo[:-1] - lo[1:]

    # Directional movement is only counted when it exceeds the other direction.
    plus_dm = np.where((up_move > down_move) & (up_move > 0), up_move, 0.0)
    minus_dm = np.where((down_move > up_move) & (down_move > 0), down_move, 0.0)

    tr = true_range(h, lo, c)
    atr_s = wilder_smooth(tr, period)
    plus_dm_s = wilder_smooth(plus_dm, period)
    minus_dm_s = wilder_smooth(minus_dm, period)

    with np.errstate(divide="ignore", invalid="ignore"):
        plus_di = 100.0 * np.divide(plus_dm_s, atr_s, out=nan.copy(), where=atr_s > 0)
        minus_di = 100.0 * np.divide(minus_dm_s, atr_s, out=nan.copy(), where=atr_s > 0)
        di_sum = plus_di + minus_di
        dx = 100.0 * np.divide(
            np.abs(plus_di - minus_di), di_sum, out=nan.copy(), where=di_sum > 0
        )

    # ADX = Wilder smoothing of DX, starting where DX first becomes valid.
    adx_vals = np.full(n, np.nan)
    valid = ~np.isnan(dx)
    if valid.sum() >= period:
        first = int(np.argmax(valid))
        adx_vals[first:] = wilder_smooth(dx[first:], period)
    return adx_vals, plus_di, minus_di


def volume_ratio(volume, period: int = 20) -> np.ndarray:
    """Volume divided by its own moving average.

    Values above 1 mean participation is above normal -- the confirmation this
    strategy demands before acting on a breakout or a pullback entry.
    """
    v = _as_float_array(volume)
    avg = sma(v, period)
    with np.errstate(divide="ignore", invalid="ignore"):
        return np.divide(v, avg, out=np.full(v.size, np.nan), where=avg > 0)


def rolling_slope(values, period: int = 20) -> np.ndarray:
    """Least-squares slope over a rolling window, normalised by the mean level.

    Returns fractional change per bar, so it is comparable across price regimes.
    """
    arr = _as_float_array(values)
    out = np.full(arr.size, np.nan)
    if arr.size < period or period < 2:
        return out

    x = np.arange(period, dtype=np.float64)
    x_centered = x - x.mean()
    denom = float((x_centered**2).sum())

    windows = np.lib.stride_tricks.sliding_window_view(arr, period)
    means = windows.mean(axis=1)
    slopes = (windows - means[:, None]) @ x_centered / denom
    with np.errstate(divide="ignore", invalid="ignore"):
        out[period - 1:] = np.divide(
            slopes, means, out=np.full(means.size, np.nan), where=means != 0
        )
    return out


def zscore(values, period: int = 20) -> np.ndarray:
    """Rolling z-score. Used to flag statistically unusual volatility."""
    arr = _as_float_array(values)
    out = np.full(arr.size, np.nan)
    if arr.size < period or period < 2:
        return out
    windows = np.lib.stride_tricks.sliding_window_view(arr, period)
    mean = windows.mean(axis=1)
    std = windows.std(axis=1, ddof=0)
    with np.errstate(divide="ignore", invalid="ignore"):
        out[period - 1:] = np.divide(
            arr[period - 1:] - mean, std, out=np.full(mean.size, np.nan), where=std > 0
        )
    return out


def last_valid(arr: np.ndarray, offset: int = 0) -> float:
    """Return the value at ``-1 - offset``, raising if it is NaN.

    Indicator consumers should never silently branch on NaN; an explicit error
    surfaces a warm-up bug immediately instead of producing a phantom signal.
    """
    if arr.size <= offset:
        raise InsufficientData(f"array of size {arr.size} has no element at offset {offset}")
    value = float(arr[-1 - offset])
    if np.isnan(value):
        raise InsufficientData(f"indicator value at offset {offset} is NaN (warm-up incomplete)")
    return value


def safe_last(arr: np.ndarray, default: float = float("nan"), offset: int = 0) -> float:
    """Non-raising variant of :func:`last_valid` for optional indicators."""
    try:
        return last_valid(arr, offset)
    except InsufficientData:
        return default
