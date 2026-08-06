"""Market structure: swing pivots, support/resistance and trend classification.

Support and resistance here are derived from *confirmed swing pivots* clustered
by proximity, not from round numbers or arbitrary lines. A pivot only counts
once ``lookback`` bars have printed on both sides of it, which means a level is
never known before it could have been known in reality -- the repainting trap
that makes many backtests look better than the live system ever does.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from btcbot.core.enums import Side
from btcbot.indicators.core import _as_float_array


@dataclass(slots=True, frozen=True)
class Level:
    """A horizontal support or resistance level."""

    price: float
    kind: str  # "support" | "resistance"
    touches: int
    last_touch_index: int

    @property
    def strength(self) -> float:
        """More touches means a level more market participants are watching.
        Capped at 5 so a single much-tested level cannot dominate scoring."""
        return min(self.touches, 5) / 5.0


def find_swing_highs(high, lookback: int = 5) -> np.ndarray:
    """Indices of confirmed swing highs.

    A bar is a swing high when its high is the strict maximum of the window
    spanning ``lookback`` bars either side.
    """
    h = _as_float_array(high)
    n = h.size
    if n < 2 * lookback + 1:
        return np.array([], dtype=np.int64)

    idx = []
    for i in range(lookback, n - lookback):
        window = h[i - lookback: i + lookback + 1]
        if h[i] == window.max() and (window == h[i]).sum() == 1:
            idx.append(i)
    return np.array(idx, dtype=np.int64)


def find_swing_lows(low, lookback: int = 5) -> np.ndarray:
    """Indices of confirmed swing lows (mirror of :func:`find_swing_highs`)."""
    lo = _as_float_array(low)
    n = lo.size
    if n < 2 * lookback + 1:
        return np.array([], dtype=np.int64)

    idx = []
    for i in range(lookback, n - lookback):
        window = lo[i - lookback: i + lookback + 1]
        if lo[i] == window.min() and (window == lo[i]).sum() == 1:
            idx.append(i)
    return np.array(idx, dtype=np.int64)


def _cluster(prices: list[tuple[float, int]], tolerance: float, kind: str) -> list[Level]:
    """Group nearby pivot prices into single levels.

    ``prices`` is ``(price, bar_index)``; ``tolerance`` is an absolute price
    distance (callers pass a fraction of ATR so it scales with volatility).
    """
    if not prices:
        return []

    ordered = sorted(prices, key=lambda p: p[0])
    levels: list[Level] = []
    bucket = [ordered[0]]

    def flush(items: list[tuple[float, int]]) -> Level:
        mean_price = sum(p for p, _ in items) / len(items)
        return Level(
            price=mean_price,
            kind=kind,
            touches=len(items),
            last_touch_index=max(i for _, i in items),
        )

    for price, index in ordered[1:]:
        if abs(price - bucket[-1][0]) <= tolerance:
            bucket.append((price, index))
        else:
            levels.append(flush(bucket))
            bucket = [(price, index)]
    levels.append(flush(bucket))
    return levels


def support_resistance(
    high,
    low,
    lookback: int = 5,
    tolerance: float = 0.0,
    max_levels: int = 8,
) -> tuple[list[Level], list[Level]]:
    """Derive ``(supports, resistances)`` from confirmed swing pivots.

    Levels are ranked by touch count first (more tested = more meaningful) and
    recency second, then truncated to ``max_levels`` per side.
    """
    h = _as_float_array(high)
    lo = _as_float_array(low)
    if tolerance <= 0:
        # Fall back to 0.25% of mean price when no ATR-based tolerance is given.
        tolerance = float(np.nanmean(h)) * 0.0025 if h.size else 1.0

    high_idx = find_swing_highs(h, lookback)
    low_idx = find_swing_lows(lo, lookback)

    resistances = _cluster([(float(h[i]), int(i)) for i in high_idx], tolerance, "resistance")
    supports = _cluster([(float(lo[i]), int(i)) for i in low_idx], tolerance, "support")

    key = lambda lv: (lv.touches, lv.last_touch_index)  # noqa: E731
    resistances.sort(key=key, reverse=True)
    supports.sort(key=key, reverse=True)
    return supports[:max_levels], resistances[:max_levels]


def nearest_level(levels: list[Level], price: float, below: bool) -> Level | None:
    """Closest level strictly below (``below=True``) or above the given price."""
    candidates = [lv for lv in levels if (lv.price < price if below else lv.price > price)]
    if not candidates:
        return None
    return min(candidates, key=lambda lv: abs(lv.price - price))


def distance_in_atr(price: float, level_price: float, atr_value: float) -> float:
    """Distance to a level, measured in ATRs. Infinite when ATR is unusable."""
    if atr_value <= 0:
        return float("inf")
    return abs(price - level_price) / atr_value


def structure_bias(high, low, lookback: int = 5, swings: int = 3) -> Side | None:
    """Classify structure as higher-highs/higher-lows or the inverse.

    Returns ``Side.LONG`` for an uptrend structure, ``Side.SHORT`` for a
    downtrend, and ``None`` when structure is mixed -- which, importantly, is
    treated as "no trade" rather than as a weak signal.
    """
    h = _as_float_array(high)
    lo = _as_float_array(low)
    high_idx = find_swing_highs(h, lookback)
    low_idx = find_swing_lows(lo, lookback)
    if high_idx.size < swings or low_idx.size < swings:
        return None

    recent_highs = h[high_idx[-swings:]]
    recent_lows = lo[low_idx[-swings:]]

    rising_highs = bool(np.all(np.diff(recent_highs) > 0))
    rising_lows = bool(np.all(np.diff(recent_lows) > 0))
    falling_highs = bool(np.all(np.diff(recent_highs) < 0))
    falling_lows = bool(np.all(np.diff(recent_lows) < 0))

    if rising_highs and rising_lows:
        return Side.LONG
    if falling_highs and falling_lows:
        return Side.SHORT
    return None


def recent_swing_low(low, lookback: int = 5, default: float | None = None) -> float | None:
    """Price of the most recent confirmed swing low (stop-placement anchor)."""
    lo = _as_float_array(low)
    idx = find_swing_lows(lo, lookback)
    if idx.size == 0:
        return default
    return float(lo[idx[-1]])


def recent_swing_high(high, lookback: int = 5, default: float | None = None) -> float | None:
    """Price of the most recent confirmed swing high."""
    h = _as_float_array(high)
    idx = find_swing_highs(h, lookback)
    if idx.size == 0:
        return default
    return float(h[idx[-1]])
