"""Broker interface shared by the live and paper implementations.

The trading engine is written against this protocol and nothing else. That is
what makes ``--mode paper`` a genuine rehearsal rather than a different code
path: the same engine, the same strategy, the same risk manager, with only the
object behind this interface swapped out.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Protocol, runtime_checkable

from btcbot.core.enums import OrderSide, OrderStatus, OrderType
from btcbot.core.models import Candle, SymbolFilters, utcnow


@dataclass(slots=True)
class OrderResult:
    """Normalised order response, identical in shape across brokers."""

    order_id: str
    client_order_id: str
    symbol: str
    side: OrderSide
    type: OrderType
    status: OrderStatus
    quantity: float
    filled_quantity: float = 0.0
    price: float = 0.0
    average_price: float = 0.0
    fee: float = 0.0
    fee_asset: str = "USDT"
    created_at: datetime = field(default_factory=utcnow)
    raw: dict = field(default_factory=dict)

    @property
    def is_filled(self) -> bool:
        return self.status is OrderStatus.FILLED

    @property
    def is_active(self) -> bool:
        return self.status in (OrderStatus.NEW, OrderStatus.PARTIALLY_FILLED)


@dataclass(slots=True)
class Balance:
    asset: str
    free: float
    locked: float = 0.0

    @property
    def total(self) -> float:
        return self.free + self.locked


@dataclass(slots=True)
class BookTicker:
    """Top of book. Used for the spread filter and for mark pricing."""

    symbol: str
    bid_price: float
    bid_qty: float
    ask_price: float
    ask_qty: float

    @property
    def mid(self) -> float:
        return (self.bid_price + self.ask_price) / 2.0

    @property
    def spread_pct(self) -> float:
        mid = self.mid
        return (self.ask_price - self.bid_price) / mid if mid > 0 else 0.0


@runtime_checkable
class Broker(Protocol):
    """Everything the engine needs from an execution venue."""

    async def connect(self) -> None: ...

    async def close(self) -> None: ...

    async def get_symbol_filters(self, symbol: str) -> SymbolFilters: ...

    async def get_balance(self, asset: str) -> Balance: ...

    async def get_book_ticker(self, symbol: str) -> BookTicker: ...

    async def get_klines(
        self, symbol: str, interval: str, limit: int = 500
    ) -> list[Candle]: ...

    async def market_order(
        self, symbol: str, side: OrderSide, quantity: float, client_order_id: str = ""
    ) -> OrderResult: ...

    async def stop_loss_order(
        self,
        symbol: str,
        side: OrderSide,
        quantity: float,
        stop_price: float,
        limit_price: float,
        client_order_id: str = "",
    ) -> OrderResult: ...

    async def cancel_order(self, symbol: str, order_id: str) -> OrderResult: ...

    async def get_order(self, symbol: str, order_id: str) -> OrderResult: ...

    async def open_orders(self, symbol: str) -> list[OrderResult]: ...
