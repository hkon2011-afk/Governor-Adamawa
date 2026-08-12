"""Position reconciliation.

The exchange is the source of truth. The bot's local view is a cache, and a
cache that silently diverges from reality is how a "flat" bot discovers it has
been holding an unhedged position for six hours.

On every reconciliation cycle:

1. fetch positions and open orders from the venue;
2. compare with the local portfolio (symbol, side, quantity within tolerance);
3. on any mismatch: pause new entries, log the discrepancy, and adopt the
   exchange view (never the local one);
4. re-arm protective stops for any position that lacks one.

The pause is not lifted automatically by a subsequent clean cycle unless
``auto_resume`` is set - by default a human sees the discrepancy first.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import pandas as pd

from meanrev.config.schema import Side
from meanrev.exchange.base import Exchange, ExchangeError, ExchangePosition, Order, OrderType
from meanrev.risk.portfolio import Portfolio, Position

QUANTITY_TOLERANCE = 1e-6


@dataclass
class ReconciliationResult:
    """Outcome of one reconciliation pass."""

    status: str  # ok | mismatch | error
    discrepancies: list[str] = field(default_factory=list)
    exchange_positions: list[ExchangePosition] = field(default_factory=list)
    unprotected: list[str] = field(default_factory=list)
    orphan_orders: list[Order] = field(default_factory=list)
    error: str | None = None

    @property
    def ok(self) -> bool:
        return self.status == "ok"

    def describe(self) -> str:
        if self.ok:
            return "reconciled: local state matches the exchange"
        if self.status == "error":
            return f"reconciliation failed: {self.error}"
        return "state mismatch: " + "; ".join(self.discrepancies)


class Reconciler:
    """Compares local and venue state and repairs what it safely can."""

    def __init__(
        self,
        exchange: Exchange,
        *,
        quantity_tolerance: float = QUANTITY_TOLERANCE,
        auto_resume: bool = False,
    ) -> None:
        self.exchange = exchange
        self.quantity_tolerance = quantity_tolerance
        self.auto_resume = auto_resume
        self.paused = False
        self.last_result: ReconciliationResult | None = None

    def reconcile(
        self, portfolio: Portfolio, *, adopt_exchange_state: bool = True
    ) -> ReconciliationResult:
        try:
            exchange_positions = self.exchange.fetch_positions()
            open_orders = self.exchange.fetch_open_orders()
        except ExchangeError as exc:
            result = ReconciliationResult(status="error", error=str(exc))
            self.paused = True
            self.last_result = result
            return result

        by_symbol = {
            p.symbol: p for p in exchange_positions if abs(p.quantity) > self.quantity_tolerance
        }
        discrepancies: list[str] = []

        for symbol, local in list(portfolio.positions.items()):
            remote = by_symbol.get(symbol)
            if remote is None:
                discrepancies.append(
                    f"{symbol}: local position of {local.quantity:.8g} not present on exchange"
                )
                if adopt_exchange_state:
                    portfolio.positions.pop(symbol, None)
                continue
            if remote.side is not None and remote.side is not local.side:
                discrepancies.append(
                    f"{symbol}: side mismatch (local {local.side.value}, "
                    f"exchange {remote.side.value})"
                )
                if adopt_exchange_state:
                    local.side = remote.side
            if abs(remote.quantity - local.quantity) > self.quantity_tolerance:
                discrepancies.append(
                    f"{symbol}: quantity mismatch (local {local.quantity:.8g}, "
                    f"exchange {remote.quantity:.8g})"
                )
                if adopt_exchange_state:
                    local.quantity = remote.quantity

        for symbol, remote in by_symbol.items():
            if symbol not in portfolio.positions:
                discrepancies.append(
                    f"{symbol}: exchange holds {remote.quantity:.8g} with no local position"
                )
                if adopt_exchange_state:
                    portfolio.positions[symbol] = _adopt(remote)

        protective = {
            order.symbol
            for order in open_orders
            if order.type in (OrderType.STOP_MARKET, OrderType.STOP_LIMIT)
        }
        unprotected = [s for s in portfolio.positions if s not in protective]
        tracked = {
            pos.stop_order_id for pos in portfolio.positions.values() if pos.stop_order_id
        } | {
            pos.target_order_id for pos in portfolio.positions.values() if pos.target_order_id
        }
        orphans = [
            order for order in open_orders
            if order.symbol not in portfolio.positions and order.id not in tracked
        ]

        status = "ok" if not discrepancies else "mismatch"
        if discrepancies:
            self.paused = True
        elif self.auto_resume:
            self.paused = False

        result = ReconciliationResult(
            status=status,
            discrepancies=discrepancies,
            exchange_positions=exchange_positions,
            unprotected=unprotected,
            orphan_orders=orphans,
        )
        self.last_result = result
        return result

    def resume(self, *, acknowledged_by: str) -> None:
        """Clear the pause after a human has reviewed the discrepancy."""
        if not acknowledged_by:
            raise ValueError("resuming after a reconciliation mismatch requires an identity")
        self.paused = False


def _adopt(remote: ExchangePosition) -> Position:
    """Wrap an exchange-reported position so it can be managed and protected.

    The stop is intentionally left at the entry price and flagged: the caller
    must immediately place a real protective stop for an adopted position.
    """
    side = remote.side or Side.LONG
    entry = remote.entry_price or 0.0
    return Position(
        symbol=remote.symbol,
        side=side,
        quantity=abs(remote.quantity),
        entry_price=entry,
        stop_price=entry,
        target_price=entry,
        opened_at=pd.Timestamp.now(tz="UTC"),
        entry_reason="adopted from exchange during reconciliation",
        regime_at_entry="UNKNOWN",
    )
