"""Position sizing.

Size is always derived from *risk*, never from a fixed coin quantity:

    qty = (equity * risk_pct / 100) / stop_distance

and is then clipped by notional caps, remaining portfolio exposure, remaining
daily-loss budget and exchange precision rules. If any clip drives the size
below the exchange minimum, the trade is skipped rather than shrunk into
something that cannot be managed.

There is deliberately no code path in which the size of a trade depends on the
outcome of previous trades in a *positive* direction (no martingale). Risk can
only be scaled **down** - by the reduced-risk multiplier or the drawdown
throttle.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from meanrev.config.schema import RiskConfig, Side


@dataclass(frozen=True)
class SymbolLimits:
    """Exchange trading rules for one market."""

    symbol: str
    price_tick: float = 0.01
    qty_step: float = 1e-6
    min_qty: float = 0.0
    min_notional: float = 0.0
    max_qty: float | None = None

    def round_price(self, price: float, *, side: Side | None = None,
                    conservative: bool = False) -> float:
        """Round to tick size. ``conservative`` rounds against the trader."""
        if self.price_tick <= 0:
            return float(price)
        steps = price / self.price_tick
        if conservative and side is not None:
            steps = np.ceil(steps) if side is Side.LONG else np.floor(steps)
        else:
            steps = np.round(steps)
        return float(steps * self.price_tick)

    def round_qty(self, qty: float) -> float:
        """Round *down* to the quantity step - never round a size up."""
        if self.qty_step <= 0:
            return float(qty)
        return float(np.floor(qty / self.qty_step) * self.qty_step)

    def is_tradeable(self, qty: float, price: float) -> bool:
        if qty <= 0:
            return False
        if self.min_qty and qty < self.min_qty - 1e-12:
            return False
        if self.min_notional and qty * price < self.min_notional - 1e-9:
            return False
        return True


@dataclass(frozen=True)
class SizingResult:
    """Outcome of a sizing request."""

    quantity: float
    notional: float
    risk_amount: float
    risk_pct: float
    constraint: str
    rejected_reason: str | None = None

    @property
    def ok(self) -> bool:
        return self.rejected_reason is None and self.quantity > 0


def size_position(
    *,
    equity: float,
    entry_price: float,
    stop_price: float,
    risk_cfg: RiskConfig,
    limits: SymbolLimits,
    risk_multiplier: float = 1.0,
    current_symbol_notional: float = 0.0,
    current_portfolio_notional: float = 0.0,
    remaining_risk_budget: float | None = None,
) -> SizingResult:
    """Compute a risk-based position size subject to every exposure cap.

    ``risk_multiplier`` may only reduce risk; values above 1 are clamped so that
    no caller can accidentally implement martingale behaviour.
    """
    if equity <= 0:
        return SizingResult(0.0, 0.0, 0.0, 0.0, "equity", "account equity is not positive")
    if not np.isfinite(entry_price) or entry_price <= 0:
        return SizingResult(0.0, 0.0, 0.0, 0.0, "price", "invalid entry price")

    stop_distance = abs(entry_price - stop_price)
    if not np.isfinite(stop_distance) or stop_distance <= 0:
        return SizingResult(0.0, 0.0, 0.0, 0.0, "stop", "stop distance must be positive")

    multiplier = float(min(max(risk_multiplier, 0.0), 1.0))  # never amplify
    risk_pct = risk_cfg.risk_per_trade_pct * multiplier
    risk_amount = equity * risk_pct / 100.0
    if remaining_risk_budget is not None:
        risk_amount = min(risk_amount, max(remaining_risk_budget, 0.0))
    if risk_amount <= 0:
        return SizingResult(0.0, 0.0, 0.0, 0.0, "risk_budget",
                            "no remaining risk budget for a new position")

    qty = risk_amount / stop_distance
    constraint = "risk"

    caps = {
        "max_position": equity * risk_cfg.max_position_pct / 100.0 / entry_price,
        "asset_exposure": max(
            equity * risk_cfg.max_exposure_per_asset_pct / 100.0 - current_symbol_notional, 0.0
        ) / entry_price,
        "portfolio_exposure": max(
            equity * risk_cfg.max_portfolio_exposure_pct / 100.0 - current_portfolio_notional,
            0.0,
        ) / entry_price,
    }
    if limits.max_qty is not None:
        caps["exchange_max_qty"] = limits.max_qty

    for name, cap in caps.items():
        if cap < qty:
            qty, constraint = cap, name

    qty = limits.round_qty(qty)
    notional = qty * entry_price
    if not limits.is_tradeable(qty, entry_price):
        return SizingResult(
            0.0, 0.0, 0.0, 0.0, constraint,
            f"size {qty:.10g} below exchange minimum "
            f"(min_qty={limits.min_qty}, min_notional={limits.min_notional}) "
            f"after '{constraint}' cap",
        )

    actual_risk = qty * stop_distance
    return SizingResult(
        quantity=float(qty),
        notional=float(notional),
        risk_amount=float(actual_risk),
        risk_pct=float(100.0 * actual_risk / equity),
        constraint=constraint,
    )


def scale_in_size(base_quantity: float, leg_index: int, size_scale: float) -> float:
    """Quantity for an additional scale-in leg.

    ``leg_index`` is 0-based for the first add-on. ``size_scale`` must be <= 1,
    so each leg is smaller than the previous one - the geometric opposite of
    martingale.
    """
    if size_scale > 1.0:
        raise ValueError("size_scale > 1.0 is martingale and is not permitted")
    if leg_index < 0:
        raise ValueError("leg_index must be >= 0")
    return float(base_quantity * (size_scale ** (leg_index + 1)))
