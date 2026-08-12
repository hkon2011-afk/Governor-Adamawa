"""Signal generation: the single decision core shared by backtest, paper and live.

Every entry must clear an ordered gauntlet of conditions. The engine records
*why* a setup was refused, not just that it was: rejection statistics are the
main diagnostic for whether a parameter set is too loose or too tight.

The conditions, in evaluation order (long side; short is mirrored):

  1. features warmed up
  2. regime is RANGE (or WEAK_TREND aligned with the side, if permitted)
  3. price touched / penetrated the lower Bollinger band recently
  4. RSI oversold
  5. z-score <= configured negative threshold
  6. price below its rolling mean
  7. ADX below the trend threshold
  8. higher-timeframe filter not in a severe bearish regime
  9. confirmation pattern satisfied (configurable)
 10. trade geometry valid and R:R + net edge after costs sufficient

Liquidity, spread, news, volatility circuit breakers, daily loss limits and
exposure caps are enforced by :mod:`meanrev.risk.gate` and
:mod:`meanrev.risk.manager`, which run *before* and *after* this engine
respectively. Keeping them separate is what lets the same signal logic be
replayed offline against recorded market state.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Sequence

import numpy as np
import pandas as pd

from meanrev.config.schema import Config, Regime, Side
from meanrev.indicators.features import FeatureRow
from meanrev.strategy.levels import PlanRejection, TradePlan, build_plan
from meanrev.strategy.regime import RegimeAssessment, classify


@dataclass(frozen=True)
class Rejection:
    """A refused setup, with a machine-readable code for aggregation."""

    code: str
    detail: str
    side: Side | None = None

    def __str__(self) -> str:
        prefix = f"{self.side.value} " if self.side else ""
        return f"{prefix}{self.code}: {self.detail}"


@dataclass(frozen=True)
class Signal:
    """An approved entry, carrying the full evidence trail for the trade log."""

    symbol: str
    timestamp: pd.Timestamp
    side: Side
    plan: TradePlan
    regime: Regime
    reason: str
    features: dict[str, float] = field(default_factory=dict)

    def snapshot(self) -> dict[str, float | str]:
        """The indicator values recorded with every trade (see logging spec)."""
        keys = (
            "close", "bb_upper", "bb_mid", "bb_lower", "bb_width", "bb_width_pct",
            "bb_pctb", "rsi", "atr", "atr_pct", "adx", "zscore", "mean", "std",
            "vwap", "ema_fast", "ema_trend", "ema_distance_atr", "c_rsi", "c_adx",
            "t_adx", "t_ema_trend", "t_ema_distance_atr",
        )
        snap: dict[str, float | str] = {
            k: float(self.features.get(k, float("nan"))) for k in keys
        }
        snap["regime"] = self.regime.value
        snap["stop_source"] = self.plan.stop_source
        snap["target_source"] = self.plan.target_source
        return snap


@dataclass(frozen=True)
class Evaluation:
    """Outcome of evaluating one bar: at most one signal, plus all rejections."""

    timestamp: pd.Timestamp
    symbol: str
    regime: RegimeAssessment
    signal: Signal | None = None
    rejections: tuple[Rejection, ...] = ()

    @property
    def accepted(self) -> bool:
        return self.signal is not None


class SignalEngine:
    """Stateless-per-bar evaluator (touch history is passed in explicitly)."""

    def __init__(self, config: Config) -> None:
        self.config = config

    # -- helpers ----------------------------------------------------------
    def _touched_band(self, side: Side, window: Sequence[FeatureRow]) -> bool:
        """Did price reach the band within ``max_bars_since_touch`` bars?"""
        cfg = self.config.entry
        if not cfg.require_band_touch:
            return True
        for row in window:
            atr = row.get("atr")
            if not np.isfinite(atr):
                continue
            buffer = cfg.band_penetration_atr * atr
            if side is Side.LONG:
                if row.get("low") <= row.get("bb_lower") - buffer:
                    return True
            else:
                if row.get("high") >= row.get("bb_upper") + buffer:
                    return True
        return False

    def _confirmed(self, side: Side, row: FeatureRow, prev: FeatureRow | None) -> tuple[bool, str]:
        """Apply the configured confirmation filter to the just-closed bar."""
        mode = self.config.entry.confirmation
        if mode == "none":
            return True, "no confirmation required"

        close, open_ = row.get("close"), row.get("open")
        rsi, rsi_prev = row.get("rsi"), row.get("rsi_prev")
        upper, lower = row.get("bb_upper"), row.get("bb_lower")

        candle_ok = close > open_ if side is Side.LONG else close < open_
        rsi_ok = (
            np.isfinite(rsi) and np.isfinite(rsi_prev)
            and (rsi > rsi_prev if side is Side.LONG else rsi < rsi_prev)
        )
        inside_ok = close > lower if side is Side.LONG else close < upper
        # "Rejection of the band": wick beyond the band but close back inside.
        wick_ok = (
            row.get("low") <= lower and close > lower
            if side is Side.LONG
            else row.get("high") >= upper and close < upper
        )

        if mode == "candle":
            return candle_ok, "bullish close" if side is Side.LONG else "bearish close"
        if mode == "rsi_turn":
            return rsi_ok, f"RSI turning ({rsi_prev:.1f} -> {rsi:.1f})"
        if mode == "close_back_inside":
            return inside_ok, "close reclaimed the band"
        if mode == "strict":
            ok = candle_ok and rsi_ok and inside_ok
            return ok, "candle + RSI turn + close back inside band"
        return False, f"unknown confirmation mode {mode!r}"  # pragma: no cover

    # -- main evaluation --------------------------------------------------
    def evaluate(
        self,
        symbol: str,
        row: FeatureRow,
        *,
        history: Sequence[FeatureRow] = (),
        prev: FeatureRow | None = None,
        allowed_sides: Sequence[Side] | None = None,
        regime_override: RegimeAssessment | None = None,
    ) -> Evaluation:
        """Evaluate one closed bar and return a signal or the reasons against it.

        ``history`` is the recent window (most recent last, excluding ``row``)
        used for band-touch detection.
        """
        cfg = self.config
        rejections: list[Rejection] = []

        assessment = regime_override or classify(row, cfg.regime)
        if assessment.regime is Regime.UNKNOWN:
            return Evaluation(
                row.timestamp, symbol, assessment,
                rejections=(Rejection("not_warmed_up", "; ".join(assessment.reasons)),),
            )

        if allowed_sides is not None:
            sides: list[Side] = list(allowed_sides)
        else:
            sides = [Side.LONG] + ([Side.SHORT] if cfg.entry.allow_shorts else [])

        window = list(history) + [row]
        window = window[-(cfg.entry.max_bars_since_touch + 1):]

        for side in sides:
            side_rejections = self._evaluate_side(symbol, side, row, prev, window, assessment)
            if isinstance(side_rejections, Signal):
                return Evaluation(row.timestamp, symbol, assessment, signal=side_rejections,
                                  rejections=tuple(rejections))
            rejections.extend(side_rejections)

        return Evaluation(row.timestamp, symbol, assessment, rejections=tuple(rejections))

    def _evaluate_side(
        self,
        symbol: str,
        side: Side,
        row: FeatureRow,
        prev: FeatureRow | None,
        window: Sequence[FeatureRow],
        assessment: RegimeAssessment,
    ) -> Signal | list[Rejection]:
        cfg = self.config
        entry_cfg = cfg.entry
        rejections: list[Rejection] = []

        # 1. Regime -------------------------------------------------------
        if not assessment.allows(side):
            return [Rejection("regime", f"{assessment.regime.value}: "
                                        f"{'; '.join(assessment.reasons)}", side)]

        # 2. Band interaction ---------------------------------------------
        if not self._touched_band(side, window):
            rejections.append(
                Rejection("no_band_touch",
                          f"no band interaction within {entry_cfg.max_bars_since_touch} bars",
                          side)
            )

        # The extremity conditions (RSI, z-score, band touch) are evaluated over
        # the touch window rather than on the confirmation bar alone. Requiring
        # both "z <= -2" and "close back inside the lower band" on the *same*
        # bar is unsatisfiable whenever bb_period == zscore_period and
        # bb_std == |zscore_long|, because z <= -2 is then algebraically
        # identical to "close is at or below the lower band". The setup is:
        # extreme deviation happened recently -> price is now turning back.
        z_window = _window_extreme(window, "zscore", minimum=side is Side.LONG)
        rsi_window = _window_extreme(window, "rsi", minimum=side is Side.LONG)

        # 3. RSI ------------------------------------------------------------
        rsi = row.get("rsi")
        if side is Side.LONG and not rsi_window <= entry_cfg.rsi_oversold:
            rejections.append(
                Rejection("rsi",
                          f"window RSI low {rsi_window:.1f} > oversold "
                          f"{entry_cfg.rsi_oversold:.1f}", side)
            )
        if side is Side.SHORT and not rsi_window >= entry_cfg.rsi_overbought:
            rejections.append(
                Rejection("rsi",
                          f"window RSI high {rsi_window:.1f} < overbought "
                          f"{entry_cfg.rsi_overbought:.1f}", side)
            )

        # 4. Statistical deviation -------------------------------------------
        z = row.get("zscore")
        threshold = entry_cfg.zscore_long if side is Side.LONG else entry_cfg.zscore_short
        if side is Side.LONG and not z_window <= threshold:
            rejections.append(
                Rejection("zscore", f"window z low {z_window:.2f} > {threshold:.2f}", side)
            )
        if side is Side.SHORT and not z_window >= threshold:
            rejections.append(
                Rejection("zscore", f"window z high {z_window:.2f} < {threshold:.2f}", side)
            )

        # 5. Position relative to the mean -----------------------------------
        close, mean = row.get("close"), row.get("mean")
        if side is Side.LONG and not close < mean:
            rejections.append(Rejection("above_mean", f"close {close:.4f} >= mean {mean:.4f}",
                                        side))
        if side is Side.SHORT and not close > mean:
            rejections.append(Rejection("below_mean", f"close {close:.4f} <= mean {mean:.4f}",
                                        side))

        # 6. Trend strength ---------------------------------------------------
        adx = row.get("adx")
        if adx >= cfg.regime.adx_trend_min:
            rejections.append(Rejection("adx", f"ADX {adx:.1f} indicates a trend", side))

        # 7. Higher-timeframe severity ---------------------------------------
        htf_dist = row.get("t_ema_distance_atr", 0.0)
        if np.isfinite(htf_dist):
            severe = cfg.regime.ema_distance_strong_atr
            if side is Side.LONG and htf_dist <= -severe:
                rejections.append(
                    Rejection("htf_trend", f"HTF {htf_dist:.2f} ATR below 200 EMA", side)
                )
            if side is Side.SHORT and htf_dist >= severe:
                rejections.append(
                    Rejection("htf_trend", f"HTF {htf_dist:.2f} ATR above 200 EMA", side)
                )

        # 8. Confirmation -------------------------------------------------------
        confirmed, confirm_detail = self._confirmed(side, row, prev)
        if not confirmed:
            rejections.append(Rejection("unconfirmed", f"awaiting {confirm_detail}", side))

        if rejections:
            return rejections

        # 9. Geometry and cost check ---------------------------------------------
        plan = build_plan(side, close, row, cfg.exit, entry_cfg, cfg.costs)
        if isinstance(plan, PlanRejection):
            return [Rejection(plan.code, plan.detail, side)]

        reason = (
            f"{assessment.regime.value}; "
            f"{'lower' if side is Side.LONG else 'upper'} band interaction; "
            f"RSI {rsi:.1f} (window {rsi_window:.1f}); "
            f"z {z:.2f} (window {z_window:.2f}); ADX {adx:.1f}; {confirm_detail}; "
            f"R:R {plan.reward_risk:.2f}; net edge {plan.expected_net_bps:.1f}bps; "
            f"breakeven win rate {plan.breakeven_win_rate:.0%}"
        )
        return Signal(
            symbol=symbol,
            timestamp=row.timestamp,
            side=side,
            plan=plan,
            regime=assessment.regime,
            reason=reason,
            features=dict(row.values),
        )


def _window_extreme(window: Sequence[FeatureRow], key: str, *, minimum: bool) -> float:
    """Most extreme finite value of ``key`` across the touch window.

    Returns +/-inf when nothing is finite, which fails the comparison it feeds
    into - unknown data never satisfies an entry condition.
    """
    values = [row.get(key) for row in window]
    finite = [v for v in values if np.isfinite(v)]
    if not finite:
        return float("inf") if minimum else float("-inf")
    return float(min(finite) if minimum else max(finite))
