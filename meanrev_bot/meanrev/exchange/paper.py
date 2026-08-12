"""Paper-trading exchange: a deterministic simulator behind the real interface.

This is the default execution venue. It models the things that actually break
naive bots:

* limit orders that rest until price trades through them
* stop orders that fill at a *worse* price than the trigger
* partial fills and rejections at configurable rates
* an injectable fault mode so failure handling can be tested on demand

It is driven by candles pushed in with :meth:`advance`, so paper trading over
recorded data is reproducible bar-for-bar. When wrapped around a live data
feed (``PaperExchange(feed=live_exchange)``), it becomes a genuine paper-trading
venue using real prices and no real money.
"""

from __future__ import annotations

import itertools
from dataclasses import dataclass

import pandas as pd

from meanrev.config.schema import CostConfig, Side
from meanrev.data import ohlcv as ohlcv_mod
from meanrev.exchange.base import (
    Balance,
    Exchange,
    ExchangePosition,
    Order,
    OrderBookSnapshot,
    OrderStatus,
    OrderType,
    PermanentExchangeError,
    Ticker,
    TemporaryExchangeError,
)
from meanrev.execution import costs as cost_model
from meanrev.risk.sizing import SymbolLimits


@dataclass
class FaultInjection:
    """Deterministic failure modes for testing resilience."""

    reject_next_order: bool = False
    fail_next_fetch: bool = False
    partial_fill_ratio: float = 0.0   # 0 disables
    latency_bars: int = 0
    offline: bool = False
    stale_data: bool = False


@dataclass
class _SimPosition:
    symbol: str
    side: Side
    quantity: float
    entry_price: float


class PaperExchange(Exchange):
    """In-memory venue with realistic order semantics."""

    name = "paper"

    def __init__(
        self,
        *,
        initial_balance: float = 10_000.0,
        costs: CostConfig | None = None,
        limits: dict[str, SymbolLimits] | None = None,
        spread_bps: float | None = None,
        book_depth_quote: float = 250_000.0,
    ) -> None:
        self.costs = costs or CostConfig()
        self.balance = Balance(total=initial_balance, free=initial_balance)
        self.limits = limits or {}
        self.spread_bps = self.costs.spread_bps if spread_bps is None else spread_bps
        # Quote-currency depth synthesised per book level. The default models a
        # liquid major pair; lower it to simulate a thin market (and to watch
        # the liquidity screen refuse to trade it).
        self.book_depth_quote = book_depth_quote
        self.faults = FaultInjection()

        self.candles: dict[str, pd.DataFrame] = {}
        self.current_bar: dict[str, pd.Series] = {}
        self.now: pd.Timestamp = pd.Timestamp.now(tz="UTC")
        self.orders: dict[str, Order] = {}
        self.positions: dict[str, _SimPosition] = {}
        self.fills: list[dict] = []
        self.realised_pnl = 0.0
        self._ids = itertools.count(1)

    # -- simulation control --------------------------------------------------
    def load(self, symbol: str, candles: pd.DataFrame) -> None:
        self.candles[symbol] = ohlcv_mod.normalise(candles)

    def advance(self, symbol: str, bar: pd.Series, timestamp: pd.Timestamp) -> list[Order]:
        """Feed one bar; returns orders that filled on it."""
        self.now = pd.Timestamp(timestamp)
        self.current_bar[symbol] = bar
        return self._match_orders(symbol, bar)

    def push_price(self, symbol: str, price: float, timestamp: pd.Timestamp | None = None) -> list[Order]:
        """Feed a single price tick (used when driving from a live feed)."""
        bar = pd.Series({"open": price, "high": price, "low": price, "close": price,
                         "volume": 0.0})
        return self.advance(symbol, bar, timestamp or pd.Timestamp.now(tz="UTC"))

    def _check_online(self) -> None:
        if self.faults.offline:
            raise TemporaryExchangeError("paper exchange is offline (fault injection)")
        if self.faults.fail_next_fetch:
            self.faults.fail_next_fetch = False
            raise TemporaryExchangeError("simulated fetch failure")

    # -- market data ----------------------------------------------------------
    def fetch_ohlcv(
        self, symbol: str, timeframe: str, *, limit: int = 500,
        since: pd.Timestamp | None = None
    ) -> pd.DataFrame:
        self._check_online()
        frame = self.candles.get(symbol)
        if frame is None:
            raise PermanentExchangeError(f"no candles loaded for {symbol}")
        if since is not None:
            frame = frame[frame.index >= since]
        if self.now is not None:
            frame = frame[frame.index <= self.now]
        return frame.tail(limit).copy()

    def fetch_ticker(self, symbol: str) -> Ticker:
        self._check_online()
        bar = self.current_bar.get(symbol)
        if bar is None:
            raise PermanentExchangeError(f"no market state for {symbol}")
        last = float(bar["close"])
        half = last * self.spread_bps / 2.0 / 10_000.0
        timestamp = self.now - pd.Timedelta(hours=1) if self.faults.stale_data else self.now
        return Ticker(
            symbol=symbol,
            bid=last - half,
            ask=last + half,
            last=last,
            timestamp=timestamp,
            quote_volume_24h=float(bar.get("volume", 0.0)) * last * 96,
        )

    def fetch_order_book(self, symbol: str, limit: int = 20) -> OrderBookSnapshot:
        self._check_online()
        ticker = self.fetch_ticker(symbol)
        depth_per_level = max(self.book_depth_quote, 1.0)
        bids = [
            (ticker.bid * (1 - 0.0005 * i), depth_per_level / ticker.last)
            for i in range(limit)
        ]
        asks = [
            (ticker.ask * (1 + 0.0005 * i), depth_per_level / ticker.last)
            for i in range(limit)
        ]
        return OrderBookSnapshot(symbol, bids, asks, self.now)

    # -- account ----------------------------------------------------------------
    def fetch_balance(self) -> Balance:
        self._check_online()
        unrealised = sum(
            (self._mark(symbol) - pos.entry_price) * pos.quantity * pos.side.sign
            for symbol, pos in self.positions.items()
        )
        total = self.balance.free + unrealised
        return Balance(total=total, free=self.balance.free, used=abs(unrealised),
                       currency=self.balance.currency)

    def fetch_positions(self) -> list[ExchangePosition]:
        self._check_online()
        out = []
        for symbol, pos in self.positions.items():
            mark = self._mark(symbol)
            out.append(
                ExchangePosition(
                    symbol=symbol,
                    side=pos.side,
                    quantity=pos.quantity,
                    entry_price=pos.entry_price,
                    unrealised_pnl=(mark - pos.entry_price) * pos.quantity * pos.side.sign,
                )
            )
        return out

    def fetch_open_orders(self, symbol: str | None = None) -> list[Order]:
        self._check_online()
        return [
            o for o in self.orders.values()
            if o.status.is_open and (symbol is None or o.symbol == symbol)
        ]

    # -- trading ------------------------------------------------------------------
    def create_order(
        self,
        symbol: str,
        side: Side,
        order_type: OrderType,
        quantity: float,
        *,
        price: float | None = None,
        stop_price: float | None = None,
        client_id: str | None = None,
        reduce_only: bool = False,
    ) -> Order:
        self._check_online()
        if self.faults.reject_next_order:
            self.faults.reject_next_order = False
            raise PermanentExchangeError("order rejected (fault injection)")

        limits = self.symbol_limits(symbol)
        quantity = limits.round_qty(quantity)
        mark = self._mark(symbol)
        if not limits.is_tradeable(quantity, mark):
            raise PermanentExchangeError(
                f"quantity {quantity} below exchange minimum for {symbol}"
            )
        if order_type in (OrderType.LIMIT, OrderType.STOP_LIMIT) and price is None:
            raise PermanentExchangeError(f"{order_type.value} order requires a price")
        if order_type in (OrderType.STOP_MARKET, OrderType.STOP_LIMIT, OrderType.TAKE_PROFIT):
            if stop_price is None:
                raise PermanentExchangeError(f"{order_type.value} order requires a stop price")

        order = Order(
            id=f"paper-{next(self._ids)}",
            client_id=client_id or f"c-{next(self._ids)}",
            symbol=symbol,
            side=side,
            type=order_type,
            quantity=quantity,
            price=price,
            stop_price=stop_price,
            created_at=self.now,
            updated_at=self.now,
            reduce_only=reduce_only,
        )
        self.orders[order.id] = order

        if order_type is OrderType.MARKET and self.faults.latency_bars == 0:
            self._fill(order, mark, is_stop=False)
        return order

    def cancel_order(self, order_id: str, symbol: str) -> Order:
        self._check_online()
        order = self.orders.get(order_id)
        if order is None:
            raise PermanentExchangeError(f"unknown order {order_id}")
        if order.status.is_done:
            return order
        order.status = OrderStatus.CANCELED
        order.updated_at = self.now
        return order

    def fetch_order(self, order_id: str, symbol: str) -> Order:
        self._check_online()
        order = self.orders.get(order_id)
        if order is None:
            raise PermanentExchangeError(f"unknown order {order_id}")
        return order

    def symbol_limits(self, symbol: str) -> SymbolLimits:
        return self.limits.get(symbol, SymbolLimits(symbol))

    def server_time(self) -> pd.Timestamp:
        return self.now

    def clock_skew_ms(self) -> float:
        """Zero by definition: the simulator *is* the clock.

        The base implementation compares venue time to local wall-clock time,
        which would report an enormous skew whenever the simulator replays
        historical bars - and would trip the gate on every cycle.
        """
        return 0.0

    @property
    def is_live(self) -> bool:
        return False

    # -- matching engine -----------------------------------------------------------
    def _mark(self, symbol: str) -> float:
        bar = self.current_bar.get(symbol)
        if bar is None:
            raise PermanentExchangeError(f"no market state for {symbol}")
        return float(bar["close"])

    def _match_orders(self, symbol: str, bar: pd.Series) -> list[Order]:
        """Fill resting orders against this bar's range."""
        high, low = float(bar["high"]), float(bar["low"])
        filled: list[Order] = []
        for order in list(self.orders.values()):
            if order.symbol != symbol or not order.status.is_open:
                continue
            if order.type is OrderType.MARKET:
                self._fill(order, float(bar["open"]), is_stop=False)
                filled.append(order)
            elif order.type is OrderType.LIMIT:
                crossed = (
                    low <= order.price if order.side is Side.LONG else high >= order.price
                )
                if crossed:
                    self._fill(order, float(order.price), is_stop=False)
                    filled.append(order)
            elif order.type in (OrderType.STOP_MARKET, OrderType.STOP_LIMIT):
                triggered = (
                    high >= order.stop_price if order.side is Side.LONG
                    else low <= order.stop_price
                )
                if triggered:
                    self._fill(order, float(order.stop_price), is_stop=True)
                    filled.append(order)
            elif order.type is OrderType.TAKE_PROFIT:
                reached = (
                    high >= order.stop_price if order.side is Side.LONG
                    else low <= order.stop_price
                )
                if reached:
                    self._fill(order, float(order.stop_price), is_stop=False)
                    filled.append(order)
        return filled

    def _fill(self, order: Order, reference_price: float, *, is_stop: bool) -> None:
        quantity = order.remaining
        if self.faults.partial_fill_ratio > 0 and order.filled_quantity == 0:
            quantity = self.symbol_limits(order.symbol).round_qty(
                quantity * self.faults.partial_fill_ratio
            )
            if quantity <= 0:
                return

        # `order.side` is the order's direction (buy/sell), not a position side:
        # a protective stop on a long is a SELL order. Using the directional
        # primitive keeps slippage pushing against us in both cases.
        cost = cost_model.execute_directional(
            reference_price=reference_price,
            quantity=quantity,
            is_buy=order.side is Side.LONG,
            cfg=self.costs,
            entering=not order.reduce_only,
            is_stop=is_stop,
        )
        order.filled_quantity += quantity
        total = order.filled_quantity
        order.average_price = (
            (order.average_price * (total - quantity) + cost.fill_price * quantity) / total
        )
        order.fee += cost.fee
        order.status = (
            OrderStatus.FILLED if order.remaining <= 1e-12 else OrderStatus.PARTIALLY_FILLED
        )
        order.updated_at = self.now

        self.balance.free -= cost.fee
        self._apply_position(order.symbol, order.side, quantity, cost.fill_price)
        self.fills.append(
            {
                "timestamp": self.now,
                "order_id": order.id,
                "symbol": order.symbol,
                "side": order.side.value,
                "quantity": quantity,
                "price": cost.fill_price,
                "fee": cost.fee,
                "is_stop": is_stop,
            }
        )

    def _apply_position(self, symbol: str, side: Side, quantity: float, price: float) -> None:
        existing = self.positions.get(symbol)
        if existing is None:
            self.positions[symbol] = _SimPosition(symbol, side, quantity, price)
            return
        if existing.side is side:
            total = existing.quantity + quantity
            existing.entry_price = (
                (existing.entry_price * existing.quantity + price * quantity) / total
            )
            existing.quantity = total
            return
        # Opposite side: reduce or flip.
        closing = min(existing.quantity, quantity)
        pnl = (price - existing.entry_price) * closing * existing.side.sign
        self.realised_pnl += pnl
        self.balance.free += pnl
        existing.quantity -= closing
        remainder = quantity - closing
        if existing.quantity <= 1e-12:
            del self.positions[symbol]
            if remainder > 1e-12:
                self.positions[symbol] = _SimPosition(symbol, side, remainder, price)
