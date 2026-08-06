"""Binance websocket streams with automatic reconnection.

A trading bot that silently stops receiving data is more dangerous than one
that crashes, because it holds positions while believing the market has stopped
moving. This module therefore treats *silence* as a failure:

* a **watchdog** reconnects if no message arrives within a timeout, even though
  the TCP connection still looks healthy -- the common failure mode for a
  long-lived websocket behind a NAT or load balancer;
* **exponential backoff with jitter** on reconnect, so a fleet of bots does not
  synchronise into a thundering herd against the exchange;
* **automatic re-warm** after reconnection, since candles that closed while
  disconnected must be back-filled over REST before the strategy runs again;
* the **user data stream keeps its listen key alive** on a 30-minute timer
  (Binance expires it at 60).

Binance also closes every stream after 24 hours by design. That is not an error
and is handled by the same reconnect path.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import random
from collections.abc import Awaitable, Callable

import websockets
from websockets.exceptions import ConnectionClosed, WebSocketException

from btcbot.core.models import Candle
from btcbot.logging_setup import get_logger

log = get_logger("exchange.ws")

# Reconnect backoff bounds, in seconds.
MIN_BACKOFF = 1.0
MAX_BACKOFF = 60.0

# If no frame arrives in this long, assume the stream is dead and reconnect.
# Binance sends kline updates every ~1-2s for an active symbol, so 90s of
# silence is unambiguous.
WATCHDOG_TIMEOUT = 90.0

# Binance expires a user-stream listen key after 60 minutes.
LISTEN_KEY_REFRESH = 30 * 60


class ReconnectingStream:
    """Base class implementing the connect/consume/backoff loop."""

    def __init__(self, url: str, name: str = "stream") -> None:
        self.url = url
        self.name = name
        self._task: asyncio.Task | None = None
        self._running = False
        self._backoff = MIN_BACKOFF
        self.connected = False
        self.reconnect_count = 0
        self.messages_received = 0

    async def _handle(self, message: dict) -> None:  # pragma: no cover - overridden
        raise NotImplementedError

    async def _on_reconnect(self) -> None:
        """Hook for subclasses that must resynchronise after a gap."""

    async def _run(self) -> None:
        while self._running:
            try:
                async with websockets.connect(
                    self.url,
                    ping_interval=20,
                    ping_timeout=20,
                    close_timeout=5,
                    max_queue=512,
                ) as ws:
                    was_reconnect = self.reconnect_count > 0
                    self.connected = True
                    self._backoff = MIN_BACKOFF
                    log.info("%s connected", self.name)
                    if was_reconnect:
                        await self._on_reconnect()

                    while self._running:
                        try:
                            raw = await asyncio.wait_for(ws.recv(), timeout=WATCHDOG_TIMEOUT)
                        except TimeoutError:
                            log.warning(
                                "%s: no data for %.0fs; forcing reconnect",
                                self.name, WATCHDOG_TIMEOUT,
                            )
                            break
                        self.messages_received += 1
                        try:
                            await self._handle(json.loads(raw))
                        except json.JSONDecodeError:
                            log.warning("%s: could not decode frame", self.name)
                        except Exception:
                            # A bad handler must not kill the feed.
                            log.exception("%s: handler raised", self.name)

            except asyncio.CancelledError:
                raise
            except (ConnectionClosed, WebSocketException, OSError) as exc:
                log.warning("%s disconnected: %s", self.name, exc)
            except Exception:
                log.exception("%s: unexpected stream error", self.name)

            self.connected = False
            if not self._running:
                break

            self.reconnect_count += 1
            # Full jitter: spreads reconnect attempts across the window.
            delay = random.uniform(0, self._backoff)
            log.info(
                "%s reconnecting in %.1fs (attempt %d)", self.name, delay, self.reconnect_count
            )
            await asyncio.sleep(delay)
            self._backoff = min(self._backoff * 2, MAX_BACKOFF)

    async def start(self) -> None:
        if self._task is not None:
            return
        self._running = True
        self._task = asyncio.create_task(self._run(), name=f"ws-{self.name}")

    async def stop(self) -> None:
        self._running = False
        if self._task is not None:
            self._task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._task
            self._task = None
        self.connected = False
        log.info("%s stopped", self.name)

    @property
    def status(self) -> dict:
        return {
            "name": self.name,
            "connected": self.connected,
            "reconnects": self.reconnect_count,
            "messages": self.messages_received,
        }


class KlineStream(ReconnectingStream):
    """Subscribes to one or more ``<symbol>@kline_<interval>`` streams.

    ``on_candle`` receives every update, closed or not. The consumer decides
    what to act on; this class does not filter, because the in-progress bar is
    still useful for mark-to-market pricing even though it must never drive a
    trading decision.
    """

    def __init__(
        self,
        base_url: str,
        symbol: str,
        intervals: list[str],
        on_candle: Callable[[str, Candle], Awaitable[None]],
        on_reconnect: Callable[[], Awaitable[None]] | None = None,
    ) -> None:
        streams = "/".join(f"{symbol.lower()}@kline_{i}" for i in intervals)
        super().__init__(f"{base_url}/{streams}", name=f"kline[{symbol} {','.join(intervals)}]")
        self.symbol = symbol.upper()
        self.intervals = intervals
        self.on_candle = on_candle
        self._on_reconnect_cb = on_reconnect

    async def _on_reconnect(self) -> None:
        if self._on_reconnect_cb is not None:
            log.info("%s: re-warming candles after reconnect", self.name)
            await self._on_reconnect_cb()

    async def _handle(self, message: dict) -> None:
        # Combined streams wrap the payload in {"stream": ..., "data": ...}.
        payload = message.get("data", message)
        if payload.get("e") != "kline":
            return
        kline = payload.get("k")
        if not kline:
            return
        await self.on_candle(str(kline["i"]), Candle.from_ws(kline))


class UserDataStream(ReconnectingStream):
    """User data stream: order updates, fills and balance changes.

    Without this the bot only learns about a stop fill on its next poll. With
    it, an exchange-side stop that triggers at 03:00 is reflected in local state
    within milliseconds -- which matters, because a bot that thinks it still
    holds a position it no longer holds will size its next trade wrongly.
    """

    def __init__(
        self,
        base_url: str,
        listen_key: str,
        on_execution: Callable[[dict], Awaitable[None]],
        keepalive: Callable[[str], Awaitable[None]] | None = None,
        relisten: Callable[[], Awaitable[str]] | None = None,
    ) -> None:
        super().__init__(f"{base_url}/{listen_key}", name="userdata")
        self.listen_key = listen_key
        self.on_execution = on_execution
        self._keepalive = keepalive
        self._relisten = relisten
        self._keepalive_task: asyncio.Task | None = None

    async def _handle(self, message: dict) -> None:
        event = message.get("e")
        if event in ("executionReport", "outboundAccountPosition", "balanceUpdate"):
            await self.on_execution(message)

    async def _keepalive_loop(self) -> None:
        """Refresh the listen key so the stream is not expired out from under us."""
        while self._running:
            await asyncio.sleep(LISTEN_KEY_REFRESH)
            if self._keepalive is None:
                continue
            try:
                await self._keepalive(self.listen_key)
                log.debug("listen key refreshed")
            except Exception as exc:
                log.warning("listen key keepalive failed: %s", exc)
                # A dead key means the stream will stop delivering; mint a new
                # one and let the reconnect loop pick it up.
                if self._relisten is not None:
                    with contextlib.suppress(Exception):
                        self.listen_key = await self._relisten()
                        self.url = self.url.rsplit("/", 1)[0] + f"/{self.listen_key}"
                        log.info("obtained a fresh listen key")

    async def start(self) -> None:
        await super().start()
        if self._keepalive_task is None:
            self._keepalive_task = asyncio.create_task(
                self._keepalive_loop(), name="ws-listenkey-keepalive"
            )

    async def stop(self) -> None:
        if self._keepalive_task is not None:
            self._keepalive_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._keepalive_task
            self._keepalive_task = None
        await super().stop()
