"""Stop-loss and take-profit level construction.

Both are derived from market structure and volatility, never from a fixed
percentage. A trade whose levels cannot be built is not taken - there is no
code path that opens a position without a stop.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Callable

import numpy as np

from meanrev.config.schema import CostConfig, EntryConfig, ExitConfig, Side
from meanrev.indicators.features import FeatureRow

MIN_STOP_ATR = 0.35  # a stop closer than this is inside the noise


@dataclass(frozen=True)
class TradePlan:
    """Fully specified trade geometry, before position sizing."""

    side: Side
    entry_price: float
    stop_price: float
    target_price: float
    atr: float
    stop_distance: float
    target_distance: float
    reward_risk: float
    expected_gross_bps: float
    expected_net_bps: float
    breakeven_win_rate: float
    stop_source: str
    target_source: str

    @property
    def risk_per_unit(self) -> float:
        return self.stop_distance

    @property
    def edge_at(self) -> Callable[[float], float]:
        """Expectancy in R at an assumed win rate - used for reporting."""

        def expectancy(win_rate: float) -> float:
            return win_rate * self.reward_risk - (1.0 - win_rate)

        return expectancy


@dataclass(frozen=True)
class PlanRejection:
    """Why a geometrically valid setup was still refused."""

    code: str
    detail: str


def build_stop(
    side: Side, entry_price: float, row: FeatureRow, cfg: ExitConfig
) -> tuple[float, str] | None:
    """Return ``(stop_price, source)`` or ``None`` when no valid stop exists.

    Candidates (long side; short is mirrored):

    * ``atr``   - ``entry - k * ATR``
    * ``band``  - below the lower Bollinger band with an ATR buffer: the price
      at which "we are inside a range" stops being true
    * ``swing`` - below the recent swing low with an ATR buffer
    * ``widest``- the furthest of the three, capped at ``max_stop_atr``

    The cap matters: an uncapped structural stop lets one trade carry many
    times the intended risk once the position is sized off it.
    """
    atr = row.get("atr")
    if not np.isfinite(atr) or atr <= 0:
        return None

    if side is Side.LONG:
        candidates = {
            "atr": entry_price - cfg.stop_atr_mult * atr,
            "band": row.get("bb_lower") - cfg.stop_band_buffer_atr * atr,
            "swing": row.get("swing_low") - cfg.stop_swing_buffer_atr * atr,
        }
    else:
        candidates = {
            "atr": entry_price + cfg.stop_atr_mult * atr,
            "band": row.get("bb_upper") + cfg.stop_band_buffer_atr * atr,
            "swing": row.get("swing_high") + cfg.stop_swing_buffer_atr * atr,
        }

    if cfg.stop_mode == "widest":
        usable = {k: v for k, v in candidates.items() if np.isfinite(v)}
        if not usable:
            return None
        source = (
            min(usable, key=usable.get) if side is Side.LONG else max(usable, key=usable.get)
        )
        price = usable[source]
        source = f"widest:{source}"
    else:
        price = candidates.get(cfg.stop_mode, float("nan"))
        source = cfg.stop_mode
        if not np.isfinite(price):
            return None

    # Enforce minimum and maximum distance in ATR units.
    distance = abs(entry_price - price)
    min_distance = MIN_STOP_ATR * atr
    max_distance = cfg.max_stop_atr * atr
    if distance < min_distance:
        distance = min_distance
        source += "+min"
    if distance > max_distance:
        distance = max_distance
        source += "+capped"
    price = entry_price - distance if side is Side.LONG else entry_price + distance

    if side is Side.LONG and price >= entry_price:
        return None
    if side is Side.SHORT and price <= entry_price:
        return None
    return float(price), source


def build_target(
    side: Side, entry_price: float, row: FeatureRow, cfg: ExitConfig
) -> tuple[float, str] | None:
    """Return ``(target_price, source)`` for the mean-reversion objective.

    ``conservative`` mode takes the *nearest* valid mean estimate rather than
    the most flattering one: assuming the full reversion completes is the most
    common way a mean-reversion backtest lies to its author.
    """
    atr = row.get("atr")
    if not np.isfinite(atr) or atr <= 0:
        return None

    candidates: dict[str, float] = {
        "bb_mid": row.get("bb_mid"),
        "rolling_mean": row.get("mean"),
        "vwap": row.get("vwap"),
        "atr": entry_price + side.sign * cfg.tp_atr_mult * atr,
    }
    shrink = cfg.tp_shrink_atr * atr

    if cfg.take_profit_mode != "conservative":
        price = candidates.get(cfg.take_profit_mode, float("nan"))
        if not np.isfinite(price):
            return None
        price = price - side.sign * shrink
        source = cfg.take_profit_mode
    else:
        viable = {
            name: value - side.sign * shrink
            for name, value in candidates.items()
            if np.isfinite(value)
        }
        # Keep only targets that lie in the profitable direction.
        def _profitable(value: float) -> bool:
            return value > entry_price if side is Side.LONG else value < entry_price

        viable = {name: value for name, value in viable.items() if _profitable(value)}
        if not viable:
            return None
        source_name = (
            min(viable, key=viable.get) if side is Side.LONG else max(viable, key=viable.get)
        )
        price = viable[source_name]
        source = f"conservative:{source_name}"

    if side is Side.LONG and price <= entry_price:
        return None
    if side is Side.SHORT and price >= entry_price:
        return None
    return float(price), source


def build_plan(
    side: Side,
    entry_price: float,
    row: FeatureRow,
    exit_cfg: ExitConfig,
    entry_cfg: EntryConfig,
    costs: CostConfig,
) -> TradePlan | PlanRejection:
    """Assemble and cost-check the full trade geometry."""
    if not np.isfinite(entry_price) or entry_price <= 0:
        return PlanRejection("bad_price", f"entry price {entry_price!r} is not usable")

    stop = build_stop(side, entry_price, row, exit_cfg)
    if stop is None:
        return PlanRejection("no_stop", "no valid stop level could be constructed")
    target = build_target(side, entry_price, row, exit_cfg)
    if target is None:
        return PlanRejection("no_target", "no mean estimate lies in the profitable direction")

    stop_price, stop_source = stop
    target_price, target_source = target
    stop_distance = abs(entry_price - stop_price)
    target_distance = abs(target_price - entry_price)
    if stop_distance <= 0:
        return PlanRejection("degenerate_stop", "stop distance is zero")

    reward_risk = target_distance / stop_distance
    gross_bps = 10_000.0 * target_distance / entry_price
    net_bps = gross_bps - costs.round_trip_cost_bps

    # Breakeven win rate after costs: the hit rate this geometry must achieve
    # just to avoid losing money. This, not raw R:R, is the economic constraint
    # that matters for a mean-reversion trade.
    cost_per_unit = entry_price * costs.round_trip_cost_bps * 1e-4
    net_win = target_distance - cost_per_unit
    net_loss = stop_distance + cost_per_unit
    if net_win <= 0:
        return PlanRejection(
            "insufficient_edge",
            f"target move {gross_bps:.1f}bps does not cover round-trip costs "
            f"{costs.round_trip_cost_bps:.1f}bps",
        )
    breakeven_win_rate = net_loss / (net_win + net_loss)

    if reward_risk < entry_cfg.min_reward_risk:
        return PlanRejection(
            "reward_risk",
            f"R:R {reward_risk:.2f} < required {entry_cfg.min_reward_risk:.2f}",
        )
    if breakeven_win_rate > entry_cfg.max_breakeven_win_rate:
        return PlanRejection(
            "breakeven_win_rate",
            f"this geometry needs a {breakeven_win_rate:.1%} win rate to break even "
            f"(limit {entry_cfg.max_breakeven_win_rate:.1%})",
        )
    if net_bps < entry_cfg.min_net_edge_bps:
        return PlanRejection(
            "insufficient_edge",
            f"net edge {net_bps:.1f}bps < required {entry_cfg.min_net_edge_bps:.1f}bps "
            f"(gross {gross_bps:.1f}bps, costs {costs.round_trip_cost_bps:.1f}bps)",
        )

    return TradePlan(
        side=side,
        entry_price=float(entry_price),
        stop_price=float(stop_price),
        target_price=float(target_price),
        atr=float(row.get("atr")),
        stop_distance=float(stop_distance),
        target_distance=float(target_distance),
        reward_risk=float(reward_risk),
        expected_gross_bps=float(gross_bps),
        expected_net_bps=float(net_bps),
        breakeven_win_rate=float(breakeven_win_rate),
        stop_source=stop_source,
        target_source=target_source,
    )
