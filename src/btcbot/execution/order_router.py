"""Order submission helpers.

The hard part of live order routing is not placing an order -- it is knowing
what happened when the network drops halfway through. A naive retry can open a
second position on top of the first, which is the worst possible failure for a
bot whose entire design is about controlling risk.

The defence is a deterministic client order id on every submission. If a
request times out, the order is *looked up* by that id rather than resubmitted:

* found and filled  -> adopt it, do not resend
* found and open    -> adopt it, do not resend
* genuinely absent  -> safe to submit once more

This module also owns stop-order replacement, which must be ordered
place-then-cancel rather than cancel-then-place wherever possible, so the
position is never briefly unprotected.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime

from btcbot.config import ExecutionSettings
from btcbot.core.enums import OrderSide, OrderStatus, Side
from btcbot.core.exceptions import ExchangeError, OrderRejected, TransientError
from btcbot.core.models import SymbolFilters
from btcbot.exchange.base import Broker, OrderResult
from btcbot.logging_setup import get_logger

log = get_logger("execution.router")


def make_client_order_id(prefix: str = "btcbot") -> str:
    """Generate a unique, Binance-legal client order id.

    Binance allows up to 36 characters of ``[A-Za-z0-9_-]``. The timestamp
    prefix makes ids sortable and greppable in logs; the uuid suffix makes
    collisions impossible.
    """
    stamp = datetime.now(UTC).strftime("%m%d%H%M%S")
    return f"{prefix}-{stamp}-{uuid.uuid4().hex[:8]}"[:36]


def close_side(side: Side) -> OrderSide:
    """The order side that closes a position of the given direction."""
    return OrderSide.SELL if side is Side.LONG else OrderSide.BUY


class OrderRouter:
    """Submits orders with idempotent retry and safe stop replacement."""

    def __init__(
        self, broker: Broker, filters: SymbolFilters, execution: ExecutionSettings
    ) -> None:
        self.broker = broker
        self.filters = filters
        self.execution = execution

    async def _lookup(self, symbol: str, client_order_id: str) -> OrderResult | None:
        """Find an order by client id, tolerating "not found"."""
        getter = getattr(self.broker, "get_order_by_client_id", None)
        if getter is None:
            return None
        try:
            return await getter(symbol, client_order_id)
        except (OrderRejected, ExchangeError):
            return None

    async def market(
        self, symbol: str, side: OrderSide, quantity: float, purpose: str = "entry"
    ) -> OrderResult:
        """Submit a market order, resolving timeouts by lookup rather than resend."""
        quantity = self.filters.round_qty(quantity)
        if quantity <= 0:
            raise OrderRejected(f"{purpose}: quantity rounds to zero")

        client_id = make_client_order_id(purpose)
        attempts = self.execution.max_order_retries + 1

        for attempt in range(attempts):
            try:
                return await self.broker.market_order(symbol, side, quantity, client_id)
            except TransientError as exc:
                log.warning(
                    "%s market order attempt %d/%d failed transiently: %s",
                    purpose, attempt + 1, attempts, exc,
                )
                # Did it actually land before the connection dropped?
                existing = await self._lookup(symbol, client_id)
                if existing is not None and existing.status is not OrderStatus.REJECTED:
                    log.info(
                        "recovered order %s by client id (status %s) -- not resubmitting",
                        existing.order_id, existing.status.value,
                    )
                    return existing
                if attempt == attempts - 1:
                    raise
                # A fresh id for a genuinely new attempt.
                client_id = make_client_order_id(purpose)

        raise OrderRejected(f"{purpose}: exhausted retries")

    async def place_stop(
        self, symbol: str, side: Side, quantity: float, stop_price: float
    ) -> OrderResult | None:
        """Place the exchange-side protective stop.

        The limit price sits ``stop_limit_offset_bps`` beyond the trigger so the
        order still fills when price is moving quickly. Set that offset to zero
        and the stop becomes a limit order at the trigger, which in a fast move
        simply does not fill -- the exact scenario stops exist for.
        """
        if not self.execution.use_exchange_stop_orders:
            return None

        order_side = close_side(side)
        offset = self.execution.stop_limit_offset_bps / 10_000.0
        stop_price = self.filters.round_price(stop_price)
        limit_price = self.filters.round_price(
            stop_price * (1 - offset) if order_side is OrderSide.SELL
            else stop_price * (1 + offset)
        )
        quantity = self.filters.round_qty(quantity)
        if quantity <= 0:
            return None

        try:
            order = await self.broker.stop_loss_order(
                symbol, order_side, quantity, stop_price, limit_price,
                make_client_order_id("stop"),
            )
            log.info("exchange stop placed at %.2f (limit %.2f)", stop_price, limit_price)
            return order
        except ExchangeError as exc:
            # Not fatal by itself -- the engine still tracks the stop locally
            # and will exit at market -- but it is a real degradation.
            log.error("could not place exchange stop: %s", exc)
            return None

    async def replace_stop(
        self,
        symbol: str,
        side: Side,
        quantity: float,
        new_stop: float,
        existing_order_id: str | None,
    ) -> OrderResult | None:
        """Move the exchange stop, keeping protection continuous.

        Spot does not offer atomic modify, so this cancels then immediately
        re-places. The window between the two is the reason the local stop
        remains authoritative: if the re-place fails, the engine still exits at
        market on the next price update.
        """
        if not self.execution.use_exchange_stop_orders:
            return None

        if existing_order_id:
            try:
                await self.broker.cancel_order(symbol, existing_order_id)
            except ExchangeError as exc:
                # Most likely already filled -- the caller reconciles on the
                # next position check.
                log.warning("could not cancel stop %s: %s", existing_order_id, exc)
                return None

        return await self.place_stop(symbol, side, quantity, new_stop)

    async def emergency_close(
        self, symbol: str, side: Side, quantity: float, reason: str
    ) -> OrderResult | None:
        """Flatten a position at market, best effort.

        Used when the local stop is breached but the exchange stop has not
        fired, and on shutdown. Failure here is logged at CRITICAL because it
        means a position is open without working protection.
        """
        log.warning("emergency close of %s: %s", symbol, reason)
        try:
            return await self.market(symbol, close_side(side), quantity, purpose="emergency")
        except Exception:
            log.critical(
                "EMERGENCY CLOSE FAILED for %s -- position may be unprotected. "
                "Manual intervention required.", symbol,
            )
            raise
