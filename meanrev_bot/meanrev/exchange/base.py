"""Exchange abstraction.

The strategy, risk and execution layers depend only on this interface, so the
same code drives a paper simulator and a real venue. Everything that varies
between exchanges - symbol formats, precision rules, order-type names, error
taxonomies - is confined to the adapter.

All methods are synchronous by design: the live loop is a slow control loop
(seconds), and synchronous code with explicit retries is far easier to reason
about under failure than partially-cancelled coroutines. The ccxt adapter uses
ccxt's synchronous client for the same reason.
"""

from __future__ import annotations

import abc
from dataclasses import dataclass, field
from enum import Enum
from typing import Any

import pandas as pd

from meanrev.config.schema import Side
from meanrev.risk.sizing import SymbolLimits


class OrderType(str, Enum):
    MARKET = "market"
    LIMIT = "limit"
    STOP_MARKET = "stop_market"
    STOP_LIMIT = "stop_limit"
    TAKE_PROFIT = "take_profit"


class OrderStatus(str, Enum):
    NEW = "new"
    PARTIALLY_FILLED = "partially_filled"
    FILLED = "filled"
    CANCELED = "canceled"
    REJECTED = "rejected"
    EXPIRED = "expired"

    @property
    def is_open(self) -> bool:
        return self in (OrderStatus.NEW, OrderStatus.PARTIALLY_FILLED)

    @property
    def is_done(self) -> bool:
        return not self.is_open


@dataclass
class Order:
    """Normalised order record."""

    id: str
    client_id: str
    symbol: str
    side: Side
    type: OrderType
    quantity: float
    price: float | None = None
    stop_price: float | None = None
    status: OrderStatus = OrderStatus.NEW
    filled_quantity: float = 0.0
    average_price: float = 0.0
    fee: float = 0.0
    created_at: pd.Timestamp | None = None
    updated_at: pd.Timestamp | None = None
    reduce_only: bool = False
    raw: dict[str, Any] = field(default_factory=dict)

    @property
    def remaining(self) -> float:
        return max(self.quantity - self.filled_quantity, 0.0)

    @property
    def is_filled(self) -> bool:
        return self.status is OrderStatus.FILLED


@dataclass
class Balance:
    """Account balances in the quote currency."""

    total: float
    free: float
    used: float = 0.0
    currency: str = "USDT"


@dataclass
class ExchangePosition:
    """Position as reported by the venue (the source of truth for reconciliation)."""

    symbol: str
    side: Side | None
    quantity: float
    entry_price: float
    unrealised_pnl: float = 0.0
    liquidation_price: float | None = None
    raw: dict[str, Any] = field(default_factory=dict)


@dataclass
class Ticker:
    """Top-of-book snapshot."""

    symbol: str
    bid: float
    ask: float
    last: float
    timestamp: pd.Timestamp
    bid_volume: float = 0.0
    ask_volume: float = 0.0
    quote_volume_24h: float = 0.0

    @property
    def mid(self) -> float:
        return (self.bid + self.ask) / 2.0 if self.bid and self.ask else self.last

    @property
    def spread_bps(self) -> float:
        mid = self.mid
        return 10_000.0 * (self.ask - self.bid) / mid if mid > 0 else float("inf")


@dataclass
class OrderBookSnapshot:
    """Aggregated depth, used for the liquidity screen."""

    symbol: str
    bids: list[tuple[float, float]]
    asks: list[tuple[float, float]]
    timestamp: pd.Timestamp

    def depth_quote(self, levels: int = 10) -> float:
        bid_depth = sum(p * q for p, q in self.bids[:levels])
        ask_depth = sum(p * q for p, q in self.asks[:levels])
        return float(min(bid_depth, ask_depth))

    def expected_slippage_bps(self, notional: float, side: Side) -> float:
        """Walk the book to estimate the cost of a market order of ``notional``."""
        levels = self.asks if side is Side.LONG else self.bids
        if not levels or notional <= 0:
            return float("inf")
        best = levels[0][0]
        remaining = notional
        cost = 0.0
        filled = 0.0
        for price, qty in levels:
            available = price * qty
            take = min(remaining, available)
            cost += take
            filled += take / price
            remaining -= take
            if remaining <= 0:
                break
        if remaining > 0 or filled <= 0:
            return float("inf")
        avg_price = cost / filled
        return abs(10_000.0 * (avg_price - best) / best)


class ExchangeError(RuntimeError):
    """Base class for adapter failures."""


class TemporaryExchangeError(ExchangeError):
    """Retryable: network blip, rate limit, 5xx."""


class PermanentExchangeError(ExchangeError):
    """Not retryable: bad symbol, insufficient balance, invalid parameters."""


class Exchange(abc.ABC):
    """Interface every adapter implements."""

    name: str = "exchange"

    # -- market data --------------------------------------------------------
    @abc.abstractmethod
    def fetch_ohlcv(
        self, symbol: str, timeframe: str, *, limit: int = 500,
        since: pd.Timestamp | None = None
    ) -> pd.DataFrame:
        """Return a canonical OHLCV frame (see :mod:`meanrev.data.ohlcv`)."""

    @abc.abstractmethod
    def fetch_ticker(self, symbol: str) -> Ticker:
        ...

    @abc.abstractmethod
    def fetch_order_book(self, symbol: str, limit: int = 20) -> OrderBookSnapshot:
        ...

    # -- account -------------------------------------------------------------
    @abc.abstractmethod
    def fetch_balance(self) -> Balance:
        ...

    @abc.abstractmethod
    def fetch_positions(self) -> list[ExchangePosition]:
        ...

    @abc.abstractmethod
    def fetch_open_orders(self, symbol: str | None = None) -> list[Order]:
        ...

    # -- trading --------------------------------------------------------------
    @abc.abstractmethod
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
        ...

    @abc.abstractmethod
    def cancel_order(self, order_id: str, symbol: str) -> Order:
        ...

    @abc.abstractmethod
    def fetch_order(self, order_id: str, symbol: str) -> Order:
        ...

    # -- metadata --------------------------------------------------------------
    @abc.abstractmethod
    def symbol_limits(self, symbol: str) -> SymbolLimits:
        ...

    def server_time(self) -> pd.Timestamp:
        """Venue clock; used for the skew check. Defaults to local time."""
        return pd.Timestamp.now(tz="UTC")

    def clock_skew_ms(self) -> float:
        local = pd.Timestamp.now(tz="UTC")
        return float((self.server_time() - local).total_seconds() * 1000.0)

    def health(self) -> bool:
        """Cheap liveness probe used by the trading gate."""
        try:
            self.server_time()
            return True
        except ExchangeError:
            return False

    @property
    def is_live(self) -> bool:
        """True only for adapters that submit real orders with real money."""
        return False
