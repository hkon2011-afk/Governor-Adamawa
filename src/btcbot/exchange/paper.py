"""Paper-trading broker.

Simulates fills locally while consuming **real** live market data. That
combination is the point: paper mode exercises the entire live code path --
websockets, reconnection, the strategy, the risk manager, the database, the
notifications -- and differs only in that no order reaches the exchange.

Fill model:

* market orders fill at the current best bid/ask plus configured slippage,
  which is more honest than filling at the mid;
* stop orders rest locally and trigger on the next price update, filling at the
  trigger price plus slippage;
* fees are charged at the configured taker/maker rate.

What it cannot simulate: order-book depth (a large order would move the market),
queue position for limit orders, and exchange outages. Paper results are
therefore still optimistic relative to live, just far less so than a backtest.
"""

from __future__ import annotations

import itertools
from dataclasses import dataclass, field

from btcbot.config import ExecutionSettings
from btcbot.core.enums import OrderSide, OrderStatus, OrderType
from btcbot.core.exceptions import InsufficientBalance, OrderRejected
from btcbot.core.models import Candle, SymbolFilters, utcnow
from btcbot.exchange.base import Balance, BookTicker, OrderResult
from btcbot.logging_setup import get_logger

log = get_logger("exchange.paper")


@dataclass(slots=True)
class RestingOrder:
    """A locally-held stop order awaiting its trigger."""

    order: OrderResult
    stop_price: float
    limit_price: float


@dataclass(slots=True)
class PaperBroker:
    """In-memory broker implementing the :class:`~btcbot.exchange.base.Broker` protocol."""

    starting_balance: float
    execution: ExecutionSettings
    symbol: str = "BTCUSDT"
    filters: SymbolFilters = field(default_factory=SymbolFilters)

    quote_balance: float = 0.0
    base_balance: float = 0.0
    last_price: float = 0.0
    book: BookTicker | None = None

    orders: dict[str, OrderResult] = field(default_factory=dict)
    resting: dict[str, RestingOrder] = field(default_factory=dict)
    fills: list[OrderResult] = field(default_factory=list)
    _ids: itertools.count = field(default_factory=lambda: itertools.count(1))

    def __post_init__(self) -> None:
        if self.quote_balance == 0.0:
            self.quote_balance = self.starting_balance

    # --- lifecycle ---------------------------------------------------------

    async def connect(self) -> None:
        log.info(
            "paper broker ready: %.2f %s, fees taker %.3f%% / maker %.3f%%, slippage %.1fbps",
            self.quote_balance, self.filters.quote_asset,
            self.execution.taker_fee * 100, self.execution.maker_fee * 100,
            self.execution.slippage_bps,
        )

    async def close(self) -> None:
        log.info(
            "paper broker closed: %.2f %s + %.8f %s",
            self.quote_balance, self.filters.quote_asset,
            self.base_balance, self.filters.base_asset,
        )

    # --- market data --------------------------------------------------------

    def update_price(self, price: float, candle: Candle | None = None) -> list[OrderResult]:
        """Feed a new price in and trigger any resting stops it crosses.

        When a full candle is supplied its high/low are used for triggering, so
        a stop inside the bar fires even if the close is back on the safe side.
        Returns the orders that filled.
        """
        self.last_price = price
        low = candle.low if candle else price
        high = candle.high if candle else price

        triggered: list[OrderResult] = []
        for order_id, resting in list(self.resting.items()):
            hit = (
                low <= resting.stop_price
                if resting.order.side is OrderSide.SELL
                else high >= resting.stop_price
            )
            if not hit:
                continue
            filled = self._fill(resting.order, resting.stop_price, taker=True)
            triggered.append(filled)
            del self.resting[order_id]
            log.info("paper stop triggered at %.2f (order %s)", resting.stop_price, order_id)
        return triggered

    def update_book(self, book: BookTicker) -> None:
        self.book = book
        self.last_price = book.mid

    async def get_symbol_filters(self, symbol: str) -> SymbolFilters:
        return self.filters

    async def get_balance(self, asset: str) -> Balance:
        asset = asset.upper()
        if asset == self.filters.quote_asset:
            return Balance(asset, self.quote_balance)
        if asset == self.filters.base_asset:
            return Balance(asset, self.base_balance)
        return Balance(asset, 0.0)

    async def get_book_ticker(self, symbol: str) -> BookTicker:
        if self.book is not None:
            return self.book
        # Synthesise a book from the last trade price when none has been fed.
        spread = self.last_price * 0.00005
        return BookTicker(
            symbol=symbol.upper(),
            bid_price=self.last_price - spread / 2, bid_qty=1.0,
            ask_price=self.last_price + spread / 2, ask_qty=1.0,
        )

    async def get_klines(self, symbol: str, interval: str, limit: int = 500) -> list[Candle]:
        raise NotImplementedError("paper broker consumes candles from the live data feed")

    # --- order handling ------------------------------------------------------

    def _next_id(self) -> str:
        return f"paper-{next(self._ids)}"

    def _slipped(self, price: float, side: OrderSide) -> float:
        bps = self.execution.slippage_bps / 10_000.0
        return price * (1 + bps) if side is OrderSide.BUY else price * (1 - bps)

    def _fill(self, order: OrderResult, price: float, taker: bool) -> OrderResult:
        """Settle an order against the simulated balances."""
        fill_price = self._slipped(price, order.side)
        notional = fill_price * order.quantity
        fee_rate = self.execution.taker_fee if taker else self.execution.maker_fee
        fee = notional * fee_rate

        if order.side is OrderSide.BUY:
            if notional + fee > self.quote_balance + 1e-9:
                order.status = OrderStatus.REJECTED
                raise InsufficientBalance(
                    f"paper: need {notional + fee:.2f}, have {self.quote_balance:.2f}"
                )
            self.quote_balance -= notional + fee
            self.base_balance += order.quantity
        else:
            if order.quantity > self.base_balance + 1e-12:
                order.status = OrderStatus.REJECTED
                raise InsufficientBalance(
                    f"paper: need {order.quantity:.8f} base, have {self.base_balance:.8f}"
                )
            self.base_balance -= order.quantity
            self.quote_balance += notional - fee

        order.status = OrderStatus.FILLED
        order.filled_quantity = order.quantity
        order.average_price = fill_price
        order.fee = fee
        order.fee_asset = self.filters.quote_asset
        self.orders[order.order_id] = order
        self.fills.append(order)
        return order

    async def market_order(
        self, symbol: str, side: OrderSide, quantity: float, client_order_id: str = ""
    ) -> OrderResult:
        quantity = self.filters.round_qty(quantity)
        reference = self.last_price
        if self.book is not None:
            # Cross the spread, as a real market order does.
            reference = self.book.ask_price if side is OrderSide.BUY else self.book.bid_price
        if reference <= 0:
            raise OrderRejected("paper broker has no price yet")
        if not self.filters.is_valid_order(quantity, reference):
            raise OrderRejected(
                f"order fails exchange filters: qty={quantity} notional={quantity * reference:.2f}"
            )

        order = OrderResult(
            order_id=self._next_id(),
            client_order_id=client_order_id or self._next_id(),
            symbol=symbol.upper(), side=side, type=OrderType.MARKET,
            status=OrderStatus.NEW, quantity=quantity, created_at=utcnow(),
        )
        return self._fill(order, reference, taker=True)

    async def stop_loss_order(
        self,
        symbol: str,
        side: OrderSide,
        quantity: float,
        stop_price: float,
        limit_price: float,
        client_order_id: str = "",
    ) -> OrderResult:
        quantity = self.filters.round_qty(quantity)
        order = OrderResult(
            order_id=self._next_id(),
            client_order_id=client_order_id or self._next_id(),
            symbol=symbol.upper(), side=side, type=OrderType.STOP_LOSS_LIMIT,
            status=OrderStatus.NEW, quantity=quantity, price=limit_price, created_at=utcnow(),
        )
        self.orders[order.order_id] = order
        self.resting[order.order_id] = RestingOrder(order, stop_price, limit_price)
        log.info("paper stop resting at %.2f for %.8f", stop_price, quantity)
        return order

    async def cancel_order(self, symbol: str, order_id: str) -> OrderResult:
        order = self.orders.get(order_id)
        if order is None:
            raise OrderRejected(f"unknown order {order_id}")
        self.resting.pop(order_id, None)
        if order.is_active:
            order.status = OrderStatus.CANCELED
        return order

    async def get_order(self, symbol: str, order_id: str) -> OrderResult:
        order = self.orders.get(order_id)
        if order is None:
            raise OrderRejected(f"unknown order {order_id}")
        return order

    async def open_orders(self, symbol: str) -> list[OrderResult]:
        return [r.order for r in self.resting.values()]

    async def cancel_all_orders(self, symbol: str) -> list[OrderResult]:
        cancelled = []
        for order_id in list(self.resting):
            cancelled.append(await self.cancel_order(symbol, order_id))
        return cancelled

    # --- reporting -----------------------------------------------------------

    def equity(self, mark_price: float | None = None) -> float:
        """Total account value in quote currency."""
        price = mark_price if mark_price is not None else self.last_price
        return self.quote_balance + self.base_balance * price
