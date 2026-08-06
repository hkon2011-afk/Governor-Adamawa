"""Telegram notifications.

Alerts are best-effort by design: a failed notification is logged and dropped,
never retried into a blocking loop and never allowed to raise into the trading
path. A bot that stops managing a live position because Telegram is down would
be a much worse bug than a missed message.

Messages are queued and sent by a background worker so that a slow Telegram API
call cannot delay an order. The queue is bounded -- if alerts back up badly,
old ones are dropped rather than growing memory without limit.
"""

from __future__ import annotations

import asyncio
import contextlib
import html

import httpx

from btcbot.config import TelegramSettings
from btcbot.core.enums import ExitReason, Side
from btcbot.core.models import Position, Signal, Trade
from btcbot.logging_setup import get_logger

log = get_logger("notify.telegram")

TELEGRAM_API = "https://api.telegram.org"
MAX_QUEUE = 200
MAX_MESSAGE_CHARS = 4000  # Telegram's hard limit is 4096


def _esc(text: str) -> str:
    """Escape for Telegram's HTML parse mode."""
    return html.escape(str(text), quote=False)


class TelegramNotifier:
    """Fire-and-forget Telegram alert sender."""

    def __init__(self, settings: TelegramSettings, timeout: float = 10.0) -> None:
        self.settings = settings
        self.timeout = timeout
        self._client: httpx.AsyncClient | None = None
        self._queue: asyncio.Queue[str] = asyncio.Queue(maxsize=MAX_QUEUE)
        self._worker: asyncio.Task | None = None
        self.sent = 0
        self.failed = 0
        self.dropped = 0

    @property
    def enabled(self) -> bool:
        return self.settings.is_configured

    async def start(self) -> None:
        if not self.enabled:
            log.info("Telegram notifications are disabled")
            return
        self._client = httpx.AsyncClient(timeout=self.timeout)
        self._worker = asyncio.create_task(self._run(), name="telegram-worker")
        log.info("Telegram notifier started")

    async def stop(self) -> None:
        if self._worker is not None:
            # Give queued messages a brief chance to flush before shutting down.
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(self._queue.join(), timeout=5.0)
            self._worker.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._worker
            self._worker = None
        if self._client is not None:
            await self._client.aclose()
            self._client = None

    async def _run(self) -> None:
        while True:
            text = await self._queue.get()
            try:
                await self._deliver(text)
            except Exception as exc:
                self.failed += 1
                log.warning("Telegram delivery failed: %s", exc)
            finally:
                self._queue.task_done()

    async def _deliver(self, text: str) -> None:
        if self._client is None:
            return
        token = self.settings.bot_token.get_secret_value()
        response = await self._client.post(
            f"{TELEGRAM_API}/bot{token}/sendMessage",
            json={
                "chat_id": self.settings.chat_id,
                "text": text[:MAX_MESSAGE_CHARS],
                "parse_mode": "HTML",
                "disable_web_page_preview": True,
            },
        )
        if response.status_code == 429:
            retry_after = float(response.json().get("parameters", {}).get("retry_after", 5))
            log.warning("Telegram rate limited; waiting %.0fs", retry_after)
            await asyncio.sleep(retry_after)
            return
        response.raise_for_status()
        self.sent += 1

    async def send(self, text: str) -> None:
        """Queue a message. Never raises, never blocks on a full queue."""
        if not self.enabled:
            return
        try:
            self._queue.put_nowait(text)
        except asyncio.QueueFull:
            self.dropped += 1
            log.warning("Telegram queue is full; dropping message")

    # --- formatted alerts ---------------------------------------------------

    async def trade_opened(self, position: Position, signal: Signal, equity: float) -> None:
        if not self.settings.notify_trade_open:
            return
        arrow = "\U0001f7e2 LONG" if position.side is Side.LONG else "\U0001f534 SHORT"
        risk = position.risk_per_unit * position.quantity
        targets = " / ".join(f"{leg.price:,.2f}" for leg in position.take_profits) or "n/a"
        conditions = ", ".join(signal.passed_conditions) or "n/a"

        await self.send(
            f"<b>{arrow} OPENED</b> {_esc(position.symbol)}\n"
            f"Entry: <code>{position.entry_price:,.2f}</code>\n"
            f"Size: <code>{position.quantity:.6f}</code> "
            f"(<code>{position.notional:,.2f}</code> USDT)\n"
            f"Stop: <code>{position.stop_loss:,.2f}</code>\n"
            f"Targets: <code>{targets}</code>\n"
            f"Risk: <code>{risk:,.2f}</code> USDT ({risk / equity:.2%} of equity)\n"
            f"R:R: <code>{signal.reward_risk:.2f}</code>\n"
            f"Confluence: {signal.score}/{signal.required_score}\n"
            f"<i>{_esc(conditions)}</i>"
        )

    async def trade_closed(self, trade: Trade, equity: float) -> None:
        if not self.settings.notify_trade_close:
            return
        icons = {
            ExitReason.TAKE_PROFIT: "\U0001f3af",
            ExitReason.STOP_LOSS: "\U0001f6d1",
            ExitReason.TRAILING_STOP: "\U0001f4c8",
            ExitReason.TIME_STOP: "⏱",
            ExitReason.TREND_INVALIDATION: "\U0001f504",
            ExitReason.SHUTDOWN: "⏹",
            ExitReason.MANUAL: "✋",
        }
        icon = icons.get(trade.exit_reason, "✅" if trade.pnl > 0 else "❌")
        verdict = "WIN" if trade.pnl > 0 else ("LOSS" if trade.pnl < 0 else "FLAT")
        reason = trade.exit_reason.value if trade.exit_reason else "CLOSED"

        await self.send(
            f"<b>{icon} {verdict}</b> {_esc(trade.symbol)} ({_esc(reason)})\n"
            f"Entry <code>{trade.entry_price:,.2f}</code> "
            f"-> Exit <code>{trade.exit_price or 0:,.2f}</code>\n"
            f"P&amp;L: <b>{trade.pnl:+,.2f}</b> USDT "
            f"({trade.pnl_pct:+.2%}, <b>{trade.r_multiple:+.2f}R</b>)\n"
            f"Fees: <code>{trade.fees:,.2f}</code>\n"
            f"Held: {trade.duration_hours:.1f}h ({trade.bars_held} bars)\n"
            f"Equity: <b>{equity:,.2f}</b> USDT"
        )

    async def stop_moved(self, position: Position, new_stop: float, reason: str) -> None:
        await self.send(
            f"\U0001f512 <b>Stop tightened</b> {_esc(position.symbol)}\n"
            f"New stop: <code>{new_stop:,.2f}</code> ({_esc(reason)})\n"
            f"Locked in: <code>{(new_stop - position.entry_price) * position.side.sign:+,.2f}</code> "
            f"per unit"
        )

    async def daily_summary(self, stats: dict) -> None:
        if not self.settings.notify_daily_summary:
            return
        pnl = stats.get("realized_pnl", 0.0)
        icon = "\U0001f4c8" if pnl > 0 else ("\U0001f4c9" if pnl < 0 else "➡")
        await self.send(
            f"<b>{icon} Daily summary {_esc(stats.get('day', ''))}</b>\n"
            f"Equity: <b>{stats.get('equity', 0):,.2f}</b> USDT\n"
            f"Realised P&amp;L: <b>{pnl:+,.2f}</b> ({stats.get('pnl_pct', 0):+.2%})\n"
            f"Trades: {stats.get('trades', 0)} "
            f"({stats.get('wins', 0)}W / {stats.get('losses', 0)}L)\n"
            f"Win rate (all time): {stats.get('win_rate', 0):.1%}\n"
            f"Drawdown: {stats.get('drawdown_pct', 0):.2%}\n"
            f"State: <code>{_esc(stats.get('state', 'UNKNOWN'))}</code>"
        )

    async def risk_alert(self, title: str, detail: str) -> None:
        """Circuit-breaker notification -- always sent, regardless of settings.

        A daily-loss halt or kill switch is exactly the moment a human needs to
        know, so this one bypasses the per-category toggles.
        """
        if not self.enabled:
            return
        await self.send(
            f"⚠️ <b>RISK: {_esc(title)}</b>\n{_esc(detail)}\n"
            f"<i>Trading is paused. Review before resuming.</i>"
        )

    async def error(self, message: str, detail: str = "") -> None:
        if not self.settings.notify_errors:
            return
        body = f"\U0001f6a8 <b>Error</b>\n{_esc(message)}"
        if detail:
            body += f"\n<pre>{_esc(detail[:600])}</pre>"
        await self.send(body)

    async def startup(self, description: str) -> None:
        await self.send(f"▶️ <b>btcbot started</b>\n<code>{_esc(description)}</code>")

    async def shutdown(self, reason: str = "clean shutdown") -> None:
        await self.send(f"⏹ <b>btcbot stopped</b>\n{_esc(reason)}")


class NullNotifier(TelegramNotifier):
    """No-op notifier for backtests and tests."""

    def __init__(self) -> None:
        super().__init__(TelegramSettings(enabled=False))

    @property
    def enabled(self) -> bool:
        return False

    async def start(self) -> None:
        return

    async def stop(self) -> None:
        return

    async def send(self, text: str) -> None:
        return
