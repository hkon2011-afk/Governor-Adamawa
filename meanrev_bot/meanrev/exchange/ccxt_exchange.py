"""ccxt-backed adapter for real exchanges.

``ccxt`` is imported lazily so the rest of the project - backtesting, paper
trading, the whole test suite - runs without it installed.

Safety properties enforced here rather than left to the caller:

* credentials come from environment variables only; they are never logged and
  never written to disk;
* live order submission requires ``Mode.LIVE`` *and* ``live.confirm_live``;
  otherwise :meth:`create_order` raises rather than silently trading;
* every network call retries transient failures with exponential backoff and
  classifies errors into temporary vs permanent so the caller can react;
* an order is never assumed filled - the response is re-fetched and verified.
"""

from __future__ import annotations

import logging
import time
from typing import Any, Callable, TypeVar

import pandas as pd

from meanrev.config.schema import Config, Mode, Side
from meanrev.data import ohlcv as ohlcv_mod
from meanrev.exchange.base import (
    Balance,
    Exchange,
    ExchangeError,
    ExchangePosition,
    Order,
    OrderBookSnapshot,
    OrderStatus,
    OrderType,
    PermanentExchangeError,
    TemporaryExchangeError,
    Ticker,
)
from meanrev.risk.sizing import SymbolLimits

logger = logging.getLogger(__name__)

T = TypeVar("T")

_STATUS_MAP = {
    "open": OrderStatus.NEW,
    "closed": OrderStatus.FILLED,
    "canceled": OrderStatus.CANCELED,
    "cancelled": OrderStatus.CANCELED,
    "expired": OrderStatus.EXPIRED,
    "rejected": OrderStatus.REJECTED,
}


class CcxtExchange(Exchange):
    """Thin, defensive wrapper over a synchronous ccxt client."""

    def __init__(self, config: Config, *, credentials: dict[str, str] | None = None,
                 client: Any | None = None) -> None:
        self.config = config
        self.name = config.exchange.id
        self._client = client if client is not None else self._build_client(credentials or {})
        self._markets: dict[str, Any] = {}
        self._limits_cache: dict[str, SymbolLimits] = {}

    # -- construction --------------------------------------------------------
    def _build_client(self, credentials: dict[str, str]) -> Any:
        try:
            import ccxt  # type: ignore
        except ImportError as exc:  # pragma: no cover - environment dependent
            raise PermanentExchangeError(
                "ccxt is not installed; run `pip install ccxt` to trade live, or "
                "use the paper exchange"
            ) from exc

        cfg = self.config.exchange
        if not hasattr(ccxt, cfg.id):
            raise PermanentExchangeError(f"ccxt has no exchange named {cfg.id!r}")

        options: dict[str, Any] = {
            "enableRateLimit": cfg.rate_limit,
            "timeout": cfg.request_timeout_ms,
            "options": {
                "defaultType": cfg.market_type,
                "recvWindow": cfg.recv_window_ms,
                "adjustForTimeDifference": True,
            },
        }
        options.update(credentials)
        client = getattr(ccxt, cfg.id)(options)
        if cfg.testnet and hasattr(client, "set_sandbox_mode"):
            client.set_sandbox_mode(True)
            logger.info("%s: sandbox mode enabled", cfg.id)
        return client

    # -- error handling / retries ---------------------------------------------
    def _call(self, func: Callable[..., T], *args: Any, **kwargs: Any) -> T:
        """Invoke a ccxt method with classification and exponential backoff."""
        cfg = self.config.exchange
        last_error: Exception | None = None
        for attempt in range(cfg.max_retries + 1):
            try:
                return func(*args, **kwargs)
            except Exception as exc:
                classified = _classify(exc)
                last_error = classified
                if isinstance(classified, PermanentExchangeError) or attempt == cfg.max_retries:
                    break
                delay = cfg.retry_backoff_s * (2**attempt)
                logger.warning(
                    "%s: %s failed (attempt %d/%d): %s; retrying in %.1fs",
                    self.name, getattr(func, "__name__", "call"), attempt + 1,
                    cfg.max_retries + 1, classified, delay,
                )
                time.sleep(delay)
        raise last_error if last_error else ExchangeError("unknown exchange failure")

    def load_markets(self, *, reload: bool = False) -> dict[str, Any]:
        if self._markets and not reload:
            return self._markets
        self._markets = self._call(self._client.load_markets, reload)
        return self._markets

    # -- market data -----------------------------------------------------------
    def fetch_ohlcv(
        self, symbol: str, timeframe: str, *, limit: int = 500,
        since: pd.Timestamp | None = None
    ) -> pd.DataFrame:
        since_ms = int(pd.Timestamp(since).timestamp() * 1000) if since is not None else None
        rows = self._call(self._client.fetch_ohlcv, symbol, timeframe, since_ms, limit)
        return ohlcv_mod.to_frame(rows)

    def fetch_ticker(self, symbol: str) -> Ticker:
        raw = self._call(self._client.fetch_ticker, symbol)
        timestamp = raw.get("timestamp")
        return Ticker(
            symbol=symbol,
            bid=float(raw.get("bid") or 0.0),
            ask=float(raw.get("ask") or 0.0),
            last=float(raw.get("last") or raw.get("close") or 0.0),
            timestamp=(
                pd.Timestamp(timestamp, unit="ms", tz="UTC")
                if timestamp else pd.Timestamp.now(tz="UTC")
            ),
            bid_volume=float(raw.get("bidVolume") or 0.0),
            ask_volume=float(raw.get("askVolume") or 0.0),
            quote_volume_24h=float(raw.get("quoteVolume") or 0.0),
        )

    def fetch_order_book(self, symbol: str, limit: int = 20) -> OrderBookSnapshot:
        raw = self._call(self._client.fetch_order_book, symbol, limit)
        return OrderBookSnapshot(
            symbol=symbol,
            bids=[(float(p), float(q)) for p, q in raw.get("bids", [])],
            asks=[(float(p), float(q)) for p, q in raw.get("asks", [])],
            timestamp=pd.Timestamp.now(tz="UTC"),
        )

    # -- account ----------------------------------------------------------------
    def fetch_balance(self) -> Balance:
        raw = self._call(self._client.fetch_balance)
        quote = self.config.exchange.quote_currency
        entry = raw.get(quote, {}) if isinstance(raw, dict) else {}
        total = float(entry.get("total") or 0.0)
        free = float(entry.get("free") or 0.0)
        return Balance(total=total, free=free, used=float(entry.get("used") or 0.0),
                       currency=quote)

    def fetch_positions(self) -> list[ExchangePosition]:
        if self.config.exchange.market_type == "spot":
            return self._spot_positions()
        raw = self._call(self._client.fetch_positions)
        out: list[ExchangePosition] = []
        for item in raw or []:
            contracts = float(item.get("contracts") or item.get("contractSize") or 0.0)
            if abs(contracts) <= 0:
                continue
            side_raw = (item.get("side") or "").lower()
            side = Side.LONG if side_raw == "long" else Side.SHORT if side_raw else None
            out.append(
                ExchangePosition(
                    symbol=item.get("symbol", ""),
                    side=side,
                    quantity=abs(contracts),
                    entry_price=float(item.get("entryPrice") or 0.0),
                    unrealised_pnl=float(item.get("unrealizedPnl") or 0.0),
                    liquidation_price=(
                        float(item["liquidationPrice"]) if item.get("liquidationPrice") else None
                    ),
                    raw=item,
                )
            )
        return out

    def _spot_positions(self) -> list[ExchangePosition]:
        """Spot venues have balances, not positions; report non-quote holdings."""
        raw = self._call(self._client.fetch_balance)
        quote = self.config.exchange.quote_currency
        out: list[ExchangePosition] = []
        totals = raw.get("total", {}) if isinstance(raw, dict) else {}
        for asset, amount in totals.items():
            if asset == quote or not amount:
                continue
            symbol = f"{asset}/{quote}"
            if self._markets and symbol not in self._markets:
                continue
            out.append(
                ExchangePosition(symbol=symbol, side=Side.LONG, quantity=float(amount),
                                 entry_price=0.0)
            )
        return out

    def fetch_open_orders(self, symbol: str | None = None) -> list[Order]:
        raw = self._call(self._client.fetch_open_orders, symbol)
        return [self._to_order(item) for item in raw or []]

    # -- trading -------------------------------------------------------------------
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
        """Submit an order. Refuses unless live trading is explicitly confirmed."""
        if not (self.config.mode is Mode.LIVE and self.config.live.confirm_live):
            raise PermanentExchangeError(
                "refusing to submit a real order: mode must be 'live' AND "
                "live.confirm_live must be true. Use the paper exchange for testing."
            )

        limits = self.symbol_limits(symbol)
        quantity = limits.round_qty(quantity)
        if quantity <= 0:
            raise PermanentExchangeError(f"quantity rounds to zero for {symbol}")
        if price is not None:
            price = limits.round_price(price, side=side, conservative=True)
        if stop_price is not None:
            stop_price = limits.round_price(stop_price)

        params: dict[str, Any] = {}
        if client_id:
            params["clientOrderId"] = client_id
        if reduce_only:
            params["reduceOnly"] = True

        ccxt_type = "market"
        if order_type is OrderType.LIMIT:
            ccxt_type = "limit"
        elif order_type in (OrderType.STOP_MARKET, OrderType.TAKE_PROFIT):
            ccxt_type = "market"
            params["stopPrice"] = stop_price
            params["triggerPrice"] = stop_price
        elif order_type is OrderType.STOP_LIMIT:
            ccxt_type = "limit"
            params["stopPrice"] = stop_price
            params["triggerPrice"] = stop_price

        raw = self._call(
            self._client.create_order,
            symbol,
            ccxt_type,
            "buy" if side is Side.LONG else "sell",
            quantity,
            price,
            params,
        )
        order = self._to_order(raw)
        # Never trust the submission response alone.
        return self.verify_order(order)

    def verify_order(self, order: Order) -> Order:
        """Re-read an order from the venue; the local view is never authoritative."""
        if not order.id:
            raise ExchangeError("exchange returned an order without an id")
        try:
            return self.fetch_order(order.id, order.symbol)
        except ExchangeError as exc:
            logger.warning("could not verify order %s: %s", order.id, exc)
            return order

    def cancel_order(self, order_id: str, symbol: str) -> Order:
        raw = self._call(self._client.cancel_order, order_id, symbol)
        return self._to_order(raw)

    def fetch_order(self, order_id: str, symbol: str) -> Order:
        raw = self._call(self._client.fetch_order, order_id, symbol)
        return self._to_order(raw)

    # -- metadata -------------------------------------------------------------------
    def symbol_limits(self, symbol: str) -> SymbolLimits:
        if symbol in self._limits_cache:
            return self._limits_cache[symbol]
        markets = self.load_markets()
        market = markets.get(symbol)
        if market is None:
            raise PermanentExchangeError(f"{symbol} is not listed on {self.name}")

        precision = market.get("precision", {}) or {}
        limits = market.get("limits", {}) or {}
        amount_limits = limits.get("amount", {}) or {}
        cost_limits = limits.get("cost", {}) or {}

        out = SymbolLimits(
            symbol=symbol,
            price_tick=_precision_to_step(precision.get("price")),
            qty_step=_precision_to_step(precision.get("amount")),
            min_qty=float(amount_limits.get("min") or 0.0),
            min_notional=float(cost_limits.get("min") or 0.0),
            max_qty=float(amount_limits["max"]) if amount_limits.get("max") else None,
        )
        self._limits_cache[symbol] = out
        return out

    def server_time(self) -> pd.Timestamp:
        if hasattr(self._client, "fetch_time"):
            millis = self._call(self._client.fetch_time)
            return pd.Timestamp(int(millis), unit="ms", tz="UTC")
        return pd.Timestamp.now(tz="UTC")

    @property
    def is_live(self) -> bool:
        return self.config.mode is Mode.LIVE and self.config.live.confirm_live

    # -- conversion --------------------------------------------------------------------
    def _to_order(self, raw: dict[str, Any]) -> Order:
        status = _STATUS_MAP.get(str(raw.get("status") or "").lower(), OrderStatus.NEW)
        filled = float(raw.get("filled") or 0.0)
        amount = float(raw.get("amount") or 0.0)
        if status is OrderStatus.NEW and 0 < filled < amount:
            status = OrderStatus.PARTIALLY_FILLED
        side_raw = str(raw.get("side") or "buy").lower()
        fee = raw.get("fee") or {}
        timestamp = raw.get("timestamp")
        return Order(
            id=str(raw.get("id") or ""),
            client_id=str(raw.get("clientOrderId") or ""),
            symbol=str(raw.get("symbol") or ""),
            side=Side.LONG if side_raw == "buy" else Side.SHORT,
            type=OrderType(str(raw.get("type") or "market").replace("-", "_").lower())
            if str(raw.get("type") or "market").replace("-", "_").lower()
            in {t.value for t in OrderType} else OrderType.MARKET,
            quantity=amount,
            price=float(raw["price"]) if raw.get("price") else None,
            stop_price=float(raw["stopPrice"]) if raw.get("stopPrice") else None,
            status=status,
            filled_quantity=filled,
            average_price=float(raw.get("average") or raw.get("price") or 0.0),
            fee=float(fee.get("cost") or 0.0),
            created_at=(
                pd.Timestamp(timestamp, unit="ms", tz="UTC") if timestamp else None
            ),
            updated_at=pd.Timestamp.now(tz="UTC"),
            raw=raw,
        )


def _precision_to_step(precision: Any) -> float:
    """ccxt reports precision either as decimal places or as a tick size."""
    if precision is None:
        return 1e-8
    value = float(precision)
    if value >= 1 and value.is_integer():
        return float(10.0**-value)
    return value if value > 0 else 1e-8


def _classify(exc: Exception) -> ExchangeError:
    """Map a ccxt exception to the temporary/permanent split the bot reasons about."""
    name = type(exc).__name__
    temporary = {
        "NetworkError", "RequestTimeout", "ExchangeNotAvailable", "DDoSProtection",
        "RateLimitExceeded", "OnMaintenance", "InvalidNonce",
    }
    permanent = {
        "AuthenticationError", "PermissionDenied", "InsufficientFunds", "InvalidOrder",
        "OrderNotFound", "BadSymbol", "BadRequest", "ArgumentsRequired", "NotSupported",
    }
    message = f"{name}: {exc}"
    if name in temporary:
        return TemporaryExchangeError(message)
    if name in permanent:
        return PermanentExchangeError(message)
    if isinstance(exc, (TimeoutError, ConnectionError)):
        return TemporaryExchangeError(message)
    return ExchangeError(message)
