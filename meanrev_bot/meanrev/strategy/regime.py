"""Market-regime classifier.

Mean reversion is a *conditional* edge: it exists inside ranges and is
systematically destroyed by trends and volatility shocks. The classifier is
therefore the most important risk control in the system - more important than
the entry trigger itself.

Priority order (first match wins):

1. ``HIGH_VOLATILITY`` - ATR expansion, band-width blow-out or an abnormal
   short-window move. Statistical bands are meaningless while variance is
   exploding, so nothing is tradeable.
2. ``STRONG_BULL`` / ``STRONG_BEAR`` - the higher timeframe shows a directional
   regime (price on one side of the 200 EMA, EMA sloping, ADX elevated or
   price far from the EMA in ATR units). Fading these is how mean-reversion
   accounts die.
3. ``WEAK_TREND`` - directional but not extreme. Trading is allowed only
   *with* the drift by default (configurable), never against a rising ADX.
4. ``RANGE`` - the approved regime.

``NEWS_RISK`` is injected by the trading gate rather than derived from price.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

from meanrev.config.schema import Regime, RegimeConfig, Side
from meanrev.indicators.features import FeatureRow

_REQUIRED = (
    "close", "atr", "atr_ratio", "adx", "bb_width_pct", "ema_trend",
    "ema_trend_slope", "ema_distance_atr", "roc",
)
_REQUIRED_HTF = ("t_close", "t_ema_trend", "t_ema_trend_slope", "t_ema_distance_atr", "t_adx")


@dataclass(frozen=True)
class RegimeAssessment:
    """Result of classification, with the evidence that produced it."""

    regime: Regime
    reasons: tuple[str, ...] = ()
    metrics: dict[str, float] = field(default_factory=dict)

    @property
    def is_tradeable(self) -> bool:
        return self.regime is Regime.RANGE

    @property
    def trend_direction(self) -> int:
        """+1 bullish, -1 bearish, 0 neutral."""
        if self.regime is Regime.STRONG_BULL:
            return 1
        if self.regime is Regime.STRONG_BEAR:
            return -1
        return int(np.sign(self.metrics.get("htf_bias", 0.0)))

    def allows(self, side: Side) -> bool:
        """Whether a mean-reversion entry in ``side`` is permitted."""
        if self.regime is Regime.RANGE:
            return True
        if self.regime is Regime.WEAK_TREND:
            # Only fade *with* the prevailing drift, never against it.
            return self.trend_direction == 0 or self.trend_direction == side.sign
        return False


def classify(
    row: FeatureRow,
    cfg: RegimeConfig,
    *,
    allow_weak_trend: bool = True,
) -> RegimeAssessment:
    """Classify the current bar's regime from execution- and trend-timeframe features."""
    if not row.is_ready(_REQUIRED):
        return RegimeAssessment(Regime.UNKNOWN, ("features not warmed up",))

    has_htf = row.is_ready(_REQUIRED_HTF)
    if cfg.require_htf_alignment and not has_htf:
        return RegimeAssessment(Regime.UNKNOWN, ("higher-timeframe features unavailable",))

    close = row.require("close")
    atr_ratio = row.require("atr_ratio")
    adx = row.require("adx")
    bbw_pct = row.require("bb_width_pct")
    roc = row.require("roc")
    ema_slope = row.require("ema_trend_slope")
    ema_dist = row.require("ema_distance_atr")

    t_close = row.get("t_close", close)
    t_ema = row.get("t_ema_trend", row.require("ema_trend"))
    t_slope = row.get("t_ema_trend_slope", ema_slope)
    t_dist = row.get("t_ema_distance_atr", ema_dist)
    t_adx = row.get("t_adx", adx)

    htf_bias = float(np.sign(t_close - t_ema)) if np.isfinite(t_ema) else 0.0
    metrics = {
        "adx": adx,
        "t_adx": t_adx,
        "atr_ratio": atr_ratio,
        "bb_width_pct": bbw_pct,
        "ema_slope": ema_slope,
        "t_ema_slope": t_slope,
        "ema_distance_atr": ema_dist,
        "t_ema_distance_atr": t_dist,
        "roc": roc,
        "htf_bias": htf_bias,
    }

    # 1. Volatility / abnormality --------------------------------------------
    vol_reasons: list[str] = []
    if np.isfinite(atr_ratio) and atr_ratio >= cfg.atr_expansion_ratio:
        vol_reasons.append(f"ATR expansion {atr_ratio:.2f}x >= {cfg.atr_expansion_ratio}x")
    if np.isfinite(bbw_pct) and bbw_pct >= cfg.bbw_percentile_high:
        vol_reasons.append(
            f"band width at {bbw_pct:.0%} percentile >= {cfg.bbw_percentile_high:.0%}"
        )
    if np.isfinite(roc) and abs(roc) >= cfg.abnormal_move_pct:
        vol_reasons.append(f"abnormal move {roc:+.2f}% over ROC window")
    if vol_reasons:
        return RegimeAssessment(Regime.HIGH_VOLATILITY, tuple(vol_reasons), metrics)

    # 2. Strong directional regime -------------------------------------------
    strong_slope = abs(t_slope) >= cfg.ema_slope_strong_pct if np.isfinite(t_slope) else False
    far_from_ema = abs(t_dist) >= cfg.ema_distance_strong_atr if np.isfinite(t_dist) else False
    trending_adx = max(
        t_adx if np.isfinite(t_adx) else 0.0, adx if np.isfinite(adx) else 0.0
    ) >= cfg.adx_trend_min

    if htf_bias != 0 and strong_slope and (far_from_ema or trending_adx):
        reasons = (
            f"HTF price {'above' if htf_bias > 0 else 'below'} 200 EMA",
            f"EMA slope {t_slope:+.2f}% over lookback",
            f"ADX {max(adx, t_adx):.1f}" if trending_adx else
            f"distance {t_dist:+.2f} ATR from 200 EMA",
        )
        regime = Regime.STRONG_BULL if htf_bias > 0 else Regime.STRONG_BEAR
        return RegimeAssessment(regime, reasons, metrics)

    # An exploding local trend counts even when the HTF has not caught up.
    if trending_adx and far_from_ema:
        regime = Regime.STRONG_BULL if (t_dist or ema_dist) > 0 else Regime.STRONG_BEAR
        return RegimeAssessment(
            regime,
            (f"ADX {max(adx, t_adx):.1f} with price {t_dist:+.2f} ATR from 200 EMA",),
            metrics,
        )

    # 3. Weak trend -----------------------------------------------------------
    if adx >= cfg.adx_range_max or strong_slope:
        if not allow_weak_trend:
            return RegimeAssessment(
                Regime.WEAK_TREND, (f"ADX {adx:.1f} above range threshold",), metrics
            )
        return RegimeAssessment(
            Regime.WEAK_TREND,
            (f"ADX {adx:.1f} >= {cfg.adx_range_max} or EMA slope {t_slope:+.2f}%",),
            metrics,
        )

    # 4. Range ---------------------------------------------------------------
    reasons = (
        f"ADX {adx:.1f} < {cfg.adx_range_max}",
        f"band width percentile {bbw_pct:.0%}",
        f"ATR ratio {atr_ratio:.2f}x",
    )
    return RegimeAssessment(Regime.RANGE, reasons, metrics)


def regime_series(features, cfg: RegimeConfig):
    """Classify an entire feature frame (vectorised wrapper for reporting).

    Returns a pandas Series of regime names indexed like ``features``.
    """
    import pandas as pd

    values = []
    for i in range(len(features)):
        row = FeatureRow.from_frame(features, i)
        values.append(classify(row, cfg).regime.value)
    return pd.Series(values, index=features.index, name="regime")
