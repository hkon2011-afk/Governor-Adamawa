"""Async Binance Spot REST client.

Implemented directly against the official Binance Spot API (``api.binance.com``)
using ``httpx``. Deliberately hand-rolled rather than wrapping a third-party
SDK, for reasons that matter in production:

* **Async all the way down.** Most Binance SDKs are synchronous, and a blocking
  HTTP call inside the event loop stalls the websocket feed -- which is how a
  bot ends up acting on stale prices.
* **Request-weight accounting.** Binance rate-limits on a weight budget, not a
  request count. This client tracks weight from the response headers and
  throttles itself before the exchange has to, because repeated 429s escalate
  to a timed IP ban.
* **Explicit error mapping.** Binance error codes are translated into the
  exception hierarchy the engine branches on, so a -2010 (insufficient balance)
  is handled differently from a -1021 (timestamp drift).

Security: the secret is only unwrapped inside :meth:`_sign` and is never
logged, never placed in a URL that gets logged, and never included in an
exception message.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import time
from typing import Any
from urllib.parse import urlencode

import httpx

from btcbot.config import BinanceSettings
from btcbot.core.enums import OrderSide, OrderStatus, OrderType
from btcbot.core.exceptions import (
    AuthenticationError,
    ExchangeError,
    ExchangeUnavailable,
    InsufficientBalance,
    OrderRejected,
    RateLimitError,
)
from btcbot.core.models import Candle, SymbolFilters
from btcbot.exchange.base import Balance, BookTicker, OrderResult
from btcbot.logging_setup import get_logger

log = get_logger("exchange.binance")

# Binance error codes worth handling specifically.
CODE_INSUFFICIENT_BALANCE = -2010
CODE_UNKNOWN_ORDER = -2011
CODE_TIMESTAMP_AHEAD = -1021
CODE_INVALID_SIGNATURE = -1022
CODE_TOO_MANY_REQUESTS = -1003

# Endpoint weights (Binance Spot API docs). Used for local throttling.
ENDPOINT_WEIGHTS = {
    "/api/v3/exchangeInfo": 20,
    "/api/v3/klines": 2,
    "/api/v3/ticker/bookTicker": 2,
    "/api/v3/ticker/24hr": 40,
    "/api/v3/account": 20,
    "/api/v3/order": 1,
    "/api/v3/openOrders": 6,
    "/api/v3/time": 1,
}


class WeightLimiter:
    """Sliding-window request-weight budget.

    Binance publishes the used weight in the ``X-MBX-USED-WEIGHT-1M`` header;
    that value is authoritative and overrides the local estimate whenever it
    arrives, so the two cannot drift apart.
    """

    def __init__(self, max_per_minute: int) -> None:
        self.max_per_minute = max_per_minute
        self._events: list[tuple[float, int]] = []
        self._reported: int = 0
        self._lock = asyncio.Lock()

    def _prune(self, now: float) -> None:
        cutoff = now - 60.0
        self._events = [(ts, w) for ts, w in self._events if ts > cutoff]

    @property
    def used(self) -> int:
        now = time.monotonic()
        self._prune(now)
        return max(sum(w for _, w in self._events), self._reported)

    async def acquire(self, weight: int) -> None:
        """Block until ``weight`` fits inside the budget."""
        async with self._lock:
            while True:
                now = time.monotonic()
                self._prune(now)
                current = max(sum(w for _, w in self._events), self._reported)
                if current + weight <= self.max_per_minute:
                    self._events.append((now, weight))
                    return
                oldest = min((ts for ts, _ in self._events), default=now)
                wait = max(0.5, 60.0 - (now - oldest))
                log.warning(
                    "request-weight budget reached (%d/%d); pausing %.1fs",
                    current, self.max_per_minute, wait,
                )
                await asyncio.sleep(wait)

    def report_used(self, used: int) -> None:
        """Adopt the exchange's own weight figure."""
        self._reported = used


class BinanceClient:
    """Async client for the Binance Spot REST API."""

    def __init__(self, settings: BinanceSettings, timeout: float = 15.0) -> None:
        self.settings = settings
        self.timeout = timeout
        self._client: httpx.AsyncClient | None = None
        self._limiter = WeightLimiter(settings.max_request_weight_per_minute)
        self._time_offset_ms = 0
        self._filters_cache: dict[str, SymbolFilters] = {}

    # --- lifecycle ---------------------------------------------------------

    async def connect(self) -> None:
        """Open the HTTP session and synchronise the server clock."""
        if self._client is None:
            self._client = httpx.AsyncClient(
                base_url=self.settings.rest_base_url,
                timeout=self.timeout,
                headers={"X-MBX-APIKEY": self.settings.api_key.get_secret_value()}
                if self.settings.has_credentials
                else {},
            )
        await self.sync_time()
        log.info("connected to %s", self.settings.rest_base_url)

    async def close(self) -> None:
        if self._client is not None:
            await self._client.aclose()
            self._client = None

    async def __aenter__(self) -> BinanceClient:
        await self.connect()
        return self

    async def __aexit__(self, *exc_info) -> None:
        await self.close()

    @property
    def client(self) -> httpx.AsyncClient:
        if self._client is None:
            raise ExchangeError("client is not connected; call connect() first")
        return self._client

    # --- signing -----------------------------------------------------------

    def _timestamp(self) -> int:
        """Local time corrected by the measured server offset.

        Binance rejects requests whose timestamp is outside ``recvWindow``, and
        VPS clocks drift. Correcting locally avoids a class of -1021 failures
        that are otherwise maddening to diagnose.
        """
        return int(time.time() * 1000) + self._time_offset_ms

    def _sign(self, params: dict[str, Any]) -> str:
        """HMAC-SHA256 over the urlencoded query string, per Binance spec."""
        if not self.settings.has_credentials:
            raise AuthenticationError("API credentials are required for this endpoint")
        query = urlencode(params, doseq=True)
        signature = hmac.new(
            self.settings.api_secret.get_secret_value().encode(),
            query.encode(),
            hashlib.sha256,
        ).hexdigest()
        return signature

    async def sync_time(self) -> int:
        """Measure and store the offset between local and exchange clocks."""
        try:
            response = await self._request("GET", "/api/v3/time", signed=False)
            server_ms = int(response["serverTime"])
            self._time_offset_ms = server_ms - int(time.time() * 1000)
            if abs(self._time_offset_ms) > 1000:
                log.warning("clock offset vs Binance is %dms", self._time_offset_ms)
            return self._time_offset_ms
        except ExchangeError as exc:
            log.warning("could not sync server time: %s", exc)
            return 0

    # --- request plumbing ---------------------------------------------------

    def _raise_for_payload(self, status: int, payload: Any) -> None:
        """Translate a Binance error body into the local exception hierarchy."""
        if not isinstance(payload, dict) or "code" not in payload:
            raise ExchangeError(f"unexpected error response: {payload}", status=status)

        code = int(payload.get("code", 0))
        message = str(payload.get("msg", "unknown error"))

        if code in (CODE_INVALID_SIGNATURE,) or status in (401, 403):
            raise AuthenticationError(message, code=code, status=status)
        if code == CODE_INSUFFICIENT_BALANCE:
            raise InsufficientBalance(f"{message} (code {code})")
        if code == CODE_TIMESTAMP_AHEAD:
            raise ExchangeError(
                f"{message} -- local clock is out of sync with Binance", code=code, status=status
            )
        if code == CODE_TOO_MANY_REQUESTS or status in (429, 418):
            raise RateLimitError(message, code=code, status=status)
        if status >= 500:
            raise ExchangeUnavailable(message, code=code, status=status)
        raise OrderRejected(f"{message} (code {code})")

    async def _request(
        self,
        method: str,
        path: str,
        params: dict[str, Any] | None = None,
        signed: bool = False,
        retries: int = 3,
    ) -> Any:
        """Issue a request with weight throttling, retries and error mapping.

        Only *transient* failures are retried, and only with exponential
        backoff. An order rejection is never retried: resubmitting an order the
        exchange refused is how duplicate positions happen.
        """
        params = dict(params or {})
        weight = ENDPOINT_WEIGHTS.get(path, 1)

        for attempt in range(retries + 1):
            await self._limiter.acquire(weight)

            request_params = dict(params)
            if signed:
                request_params["timestamp"] = self._timestamp()
                request_params["recvWindow"] = self.settings.recv_window_ms
                request_params["signature"] = self._sign(request_params)

            try:
                response = await self.client.request(method, path, params=request_params)
            except (httpx.TimeoutException, httpx.NetworkError) as exc:
                if attempt >= retries:
                    raise ExchangeUnavailable(f"{method} {path} failed: {exc}") from exc
                backoff = 2**attempt
                log.warning("%s %s network error (%s); retrying in %ds", method, path, exc, backoff)
                await asyncio.sleep(backoff)
                continue

            used = response.headers.get("x-mbx-used-weight-1m")
            if used and used.isdigit():
                self._limiter.report_used(int(used))

            if response.status_code == 200:
                return response.json()

            try:
                payload = response.json()
            except ValueError:
                payload = {"code": 0, "msg": response.text[:300]}

            if response.status_code in (429, 418):
                retry_after = float(response.headers.get("Retry-After", 60))
                if attempt >= retries:
                    raise RateLimitError(
                        "rate limited by Binance", retry_after=retry_after,
                        status=response.status_code,
                    )
                log.warning("rate limited; backing off %.0fs", retry_after)
                await asyncio.sleep(retry_after)
                continue

            if response.status_code >= 500 and attempt < retries:
                backoff = 2**attempt
                log.warning("Binance %d on %s; retrying in %ds",
                            response.status_code, path, backoff)
                await asyncio.sleep(backoff)
                continue

            self._raise_for_payload(response.status_code, payload)

        raise ExchangeUnavailable(f"{method} {path} exhausted {retries} retries")

    # --- market data --------------------------------------------------------

    async def get_symbol_filters(self, symbol: str) -> SymbolFilters:
        """Fetch and cache the exchange's trading rules for a symbol.

        Cached because ``exchangeInfo`` costs 20 weight and the rules change
        only rarely -- but they *do* change, so a restart re-reads them.
        """
        symbol = symbol.upper()
        if symbol in self._filters_cache:
            return self._filters_cache[symbol]

        data = await self._request("GET", "/api/v3/exchangeInfo", {"symbol": symbol})
        entries = data.get("symbols") or []
        if not entries:
            raise ExchangeError(f"symbol {symbol} not found on the exchange")
        info = entries[0]

        filters = SymbolFilters(
            symbol=symbol,
            base_asset=info.get("baseAsset", "BTC"),
            quote_asset=info.get("quoteAsset", "USDT"),
        )
        for f in info.get("filters", []):
            kind = f.get("filterType")
            if kind == "PRICE_FILTER":
                filters.tick_size = float(f["tickSize"])
            elif kind == "LOT_SIZE":
                filters.step_size = float(f["stepSize"])
                filters.min_qty = float(f["minQty"])
            elif kind in ("MIN_NOTIONAL", "NOTIONAL"):
                filters.min_notional = float(f.get("minNotional", f.get("notional", 10.0)))

        self._filters_cache[symbol] = filters
        log.info(
            "%s filters: tick=%s step=%s minQty=%s minNotional=%s",
            symbol, filters.tick_size, filters.step_size,
            filters.min_qty, filters.min_notional,
        )
        return filters

    async def get_klines(self, symbol: str, interval: str, limit: int = 500) -> list[Candle]:
        """Fetch recent candles. Used to warm up indicators at start-up."""
        rows = await self._request(
            "GET", "/api/v3/klines",
            {"symbol": symbol.upper(), "interval": interval, "limit": min(limit, 1000)},
        )
        candles = [Candle.from_rest(row) for row in rows]
        # The final kline is the bar currently forming; mark it accordingly so
        # nothing downstream treats it as a closed bar.
        if candles:
            last = candles[-1]
            now_ms = int(time.time() * 1000) + self._time_offset_ms
            if last.close_time > now_ms:
                candles[-1] = Candle(
                    open_time=last.open_time, open=last.open, high=last.high, low=last.low,
                    close=last.close, volume=last.volume, close_time=last.close_time,
                    quote_volume=last.quote_volume, trades=last.trades, is_closed=False,
                )
        return candles

    async def get_book_ticker(self, symbol: str) -> BookTicker:
        data = await self._request(
            "GET", "/api/v3/ticker/bookTicker", {"symbol": symbol.upper()}
        )
        return BookTicker(
            symbol=data["symbol"],
            bid_price=float(data["bidPrice"]), bid_qty=float(data["bidQty"]),
            ask_price=float(data["askPrice"]), ask_qty=float(data["askQty"]),
        )

    async def get_24h_stats(self, symbol: str) -> dict:
        return await self._request("GET", "/api/v3/ticker/24hr", {"symbol": symbol.upper()})

    # --- account ------------------------------------------------------------

    async def get_account(self) -> dict:
        return await self._request("GET", "/api/v3/account", signed=True)

    async def get_balance(self, asset: str) -> Balance:
        account = await self.get_account()
        for entry in account.get("balances", []):
            if entry["asset"] == asset.upper():
                return Balance(asset.upper(), float(entry["free"]), float(entry["locked"]))
        return Balance(asset.upper(), 0.0, 0.0)

    # --- orders -------------------------------------------------------------

    @staticmethod
    def _to_order_result(data: dict) -> OrderResult:
        """Normalise a Binance order payload.

        Average fill price is computed from ``cummulativeQuoteQty`` (Binance's
        spelling) rather than the order's limit price, because a market order's
        actual fill is what determines P&L.
        """
        executed = float(data.get("executedQty", 0) or 0)
        quote = float(data.get("cummulativeQuoteQty", 0) or 0)
        average = quote / executed if executed > 0 else float(data.get("price", 0) or 0)

        fee = 0.0
        fee_asset = "USDT"
        for fill in data.get("fills", []) or []:
            fee += float(fill.get("commission", 0) or 0)
            fee_asset = fill.get("commissionAsset", fee_asset)

        return OrderResult(
            order_id=str(data.get("orderId", "")),
            client_order_id=str(data.get("clientOrderId", "")),
            symbol=data.get("symbol", ""),
            side=OrderSide(data.get("side", "BUY")),
            type=OrderType(data.get("type", "MARKET")),
            status=OrderStatus(data.get("status", "NEW")),
            quantity=float(data.get("origQty", 0) or 0),
            filled_quantity=executed,
            price=float(data.get("price", 0) or 0),
            average_price=average,
            fee=fee,
            fee_asset=fee_asset,
            raw=data,
        )

    async def market_order(
        self, symbol: str, side: OrderSide, quantity: float, client_order_id: str = ""
    ) -> OrderResult:
        """Submit a market order.

        ``newClientOrderId`` is always set by the caller so that a network
        timeout can be reconciled against the exchange instead of blindly
        resubmitting and risking a doubled position.
        """
        params: dict[str, Any] = {
            "symbol": symbol.upper(),
            "side": side.value,
            "type": OrderType.MARKET.value,
            "quantity": quantity,
            "newOrderRespType": "FULL",
        }
        if client_order_id:
            params["newClientOrderId"] = client_order_id

        log.info("submitting MARKET %s %s qty=%s", side.value, symbol, quantity)
        data = await self._request("POST", "/api/v3/order", params, signed=True, retries=0)
        result = self._to_order_result(data)
        log.info(
            "market order %s filled %.8f @ %.2f (fee %.6f %s)",
            result.order_id, result.filled_quantity, result.average_price,
            result.fee, result.fee_asset,
        )
        return result

    async def stop_loss_order(
        self,
        symbol: str,
        side: OrderSide,
        quantity: float,
        stop_price: float,
        limit_price: float,
        client_order_id: str = "",
    ) -> OrderResult:
        """Place a resting STOP_LOSS_LIMIT order on the exchange.

        The bot also tracks the stop locally, but this exchange-side order is
        what protects the position if the process dies, the VPS reboots, or the
        network drops. A limit (rather than market) stop avoids catastrophic
        fills in a thin book -- at the cost of possibly not filling in a violent
        move, which is why ``stop_limit_offset_bps`` should not be too tight.
        """
        params: dict[str, Any] = {
            "symbol": symbol.upper(),
            "side": side.value,
            "type": OrderType.STOP_LOSS_LIMIT.value,
            "timeInForce": "GTC",
            "quantity": quantity,
            "stopPrice": stop_price,
            "price": limit_price,
        }
        if client_order_id:
            params["newClientOrderId"] = client_order_id

        log.info(
            "submitting STOP_LOSS_LIMIT %s %s qty=%s stop=%s limit=%s",
            side.value, symbol, quantity, stop_price, limit_price,
        )
        data = await self._request("POST", "/api/v3/order", params, signed=True, retries=0)
        return self._to_order_result(data)

    async def cancel_order(self, symbol: str, order_id: str) -> OrderResult:
        data = await self._request(
            "DELETE", "/api/v3/order",
            {"symbol": symbol.upper(), "orderId": order_id}, signed=True,
        )
        return self._to_order_result(data)

    async def get_order(self, symbol: str, order_id: str) -> OrderResult:
        data = await self._request(
            "GET", "/api/v3/order",
            {"symbol": symbol.upper(), "orderId": order_id}, signed=True,
        )
        return self._to_order_result(data)

    async def get_order_by_client_id(self, symbol: str, client_order_id: str) -> OrderResult:
        """Look an order up by our own id -- the key to safe retry after a timeout."""
        data = await self._request(
            "GET", "/api/v3/order",
            {"symbol": symbol.upper(), "origClientOrderId": client_order_id}, signed=True,
        )
        return self._to_order_result(data)

    async def open_orders(self, symbol: str) -> list[OrderResult]:
        rows = await self._request(
            "GET", "/api/v3/openOrders", {"symbol": symbol.upper()}, signed=True
        )
        return [self._to_order_result(row) for row in rows]

    async def cancel_all_orders(self, symbol: str) -> list[OrderResult]:
        """Cancel every open order for a symbol (used on shutdown/reconciliation)."""
        results = []
        for order in await self.open_orders(symbol):
            try:
                results.append(await self.cancel_order(symbol, order.order_id))
            except ExchangeError as exc:
                log.warning("could not cancel order %s: %s", order.order_id, exc)
        return results

    # --- user data stream ----------------------------------------------------

    async def create_listen_key(self) -> str:
        data = await self._request("POST", "/api/v3/userDataStream", signed=False)
        return str(data["listenKey"])

    async def keepalive_listen_key(self, listen_key: str) -> None:
        """Refresh the user-stream key. Binance expires it after 60 minutes."""
        await self._request(
            "PUT", "/api/v3/userDataStream", {"listenKey": listen_key}, signed=False
        )

    async def close_listen_key(self, listen_key: str) -> None:
        await self._request(
            "DELETE", "/api/v3/userDataStream", {"listenKey": listen_key}, signed=False
        )
