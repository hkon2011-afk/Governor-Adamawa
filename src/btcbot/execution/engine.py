"""The live/paper trading engine.

Orchestrates everything: market data in, strategy evaluation, risk approval,
order routing, position management, persistence and notifications.

Both live and paper modes run this exact code. They differ only in which
:class:`~btcbot.exchange.base.Broker` is behind the router, so paper trading
exercises the real websocket handling, the real reconnection logic, the real
risk manager and the real database -- everything except the order actually
reaching Binance.

Protection is layered, deliberately:

1. an **exchange-side stop order**, which survives the bot crashing;
2. a **local stop check on every price tick**, which fires an emergency market
   close if the exchange stop somehow did not;
3. a **bar-close stop engine** run on each closed entry bar, which handles
   take-profit legs, break-even and trailing.

Take-profit legs are executed by the bot as market orders rather than resting
on the exchange. Spot OCO cannot express a multi-leg ladder alongside a moving
stop without risking a double fill, and a double fill on the sell side would
leave a short position on a spot account. The cost of this choice is that
take-profits do not fill while the bot is down -- an upside cost only, since
the stop still protects the downside.
"""

from __future__ import annotations

import asyncio
import contextlib
from datetime import datetime, timedelta

from btcbot.config import Settings
from btcbot.core.enums import (
    BotState,
    ExitReason,
    OrderSide,
    Side,
    Timeframe,
    TradeStatus,
    TradingMode,
)
from btcbot.core.exceptions import ExchangeError, InsufficientData, TransientError
from btcbot.core.models import (
    Candle,
    Position,
    Signal,
    SymbolFilters,
    Trade,
    utcnow,
)
from btcbot.data.candles import CandleSeries
from btcbot.exchange.base import Broker
from btcbot.exchange.binance_client import BinanceClient
from btcbot.exchange.binance_ws import KlineStream
from btcbot.exchange.paper import PaperBroker
from btcbot.execution.order_router import OrderRouter, close_side
from btcbot.logging_setup import get_logger
from btcbot.notify.telegram import TelegramNotifier
from btcbot.risk.guards import GuardViolation, validate_position
from btcbot.risk.manager import RiskManager, build_account
from btcbot.risk.stops import StopEngine, apply_exit, build_take_profit_legs
from btcbot.storage.repository import TradeRepository
from btcbot.strategy.confluence import ConfluenceStrategy
from btcbot.strategy.context import MarketContext, build_view

log = get_logger("execution.engine")
trade_log = get_logger("btcbot.trades")

# Candles kept per timeframe. Enough for a 200-EMA plus structure lookback,
# bounded so a process running for months does not grow without limit.
SERIES_MAXLEN = 600

# How often to persist an equity snapshot for the dashboard chart.
EQUITY_SNAPSHOT_SECONDS = 300


class TradingEngine:
    """Runs the strategy against a live (or simulated) market."""

    def __init__(
        self,
        settings: Settings,
        broker: Broker,
        repository: TradeRepository,
        notifier: TelegramNotifier,
        market_client: BinanceClient,
    ) -> None:
        self.settings = settings
        self.broker = broker
        self.repo = repository
        self.notifier = notifier
        self.market = market_client

        cfg = settings.strategy
        self.symbol = cfg.symbol
        self.filters = SymbolFilters(symbol=cfg.symbol)
        self.strategy = ConfluenceStrategy(cfg, settings.risk)
        self.stops = StopEngine(settings.risk)
        self.account = build_account(settings.paper_starting_balance)
        self.risk = RiskManager(settings.risk, self.account, self.filters)
        self.router = OrderRouter(broker, self.filters, settings.execution)

        self.series: dict[Timeframe, CandleSeries] = {
            tf: CandleSeries(cfg.symbol, tf.value, SERIES_MAXLEN, tf.milliseconds)
            for tf in (cfg.htf_trend, cfg.mtf_trend, cfg.entry_tf)
        }

        self.position: Position | None = None
        self.current_trade: Trade | None = None
        self._entry_fee = 0.0
        self._net_pnl = 0.0
        self.last_price = 0.0
        self.last_signal: Signal | None = None
        self.started_at: datetime | None = None

        self._stream: KlineStream | None = None
        self._running = False
        self._eval_lock = asyncio.Lock()
        self._last_snapshot = 0.0
        self._tasks: list[asyncio.Task] = []

    # --- properties for the dashboard --------------------------------------

    @property
    def mode(self) -> str:
        return self.settings.mode.value

    @property
    def state(self) -> BotState:
        if not self._running:
            return BotState.STOPPED
        if self.position is not None:
            return BotState.IN_POSITION
        return self.risk.state

    @property
    def unrealized_pnl(self) -> float:
        if self.position is None or self.last_price <= 0:
            return 0.0
        return self.position.total_pnl(self.last_price)

    @property
    def equity(self) -> float:
        return self.account.equity + self.unrealized_pnl

    # --- lifecycle -----------------------------------------------------------

    async def start(self) -> None:
        """Connect, warm up indicators, reconcile, then begin streaming."""
        self._running = True
        self.started_at = utcnow()
        log.info("starting engine: %s", self.settings.describe())

        await self.repo.init_models()
        await self.market.connect()
        await self.broker.connect()

        # Exchange trading rules must be loaded before any sizing happens.
        self.filters = await self.market.get_symbol_filters(self.symbol)
        self.risk.filters = self.filters
        self.router.filters = self.filters
        if isinstance(self.broker, PaperBroker):
            self.broker.filters = self.filters

        await self._init_equity()
        await self._warm_up()
        await self._reconcile()

        cfg = self.settings.strategy
        intervals = [cfg.htf_trend.value, cfg.mtf_trend.value, cfg.entry_tf.value]
        self._stream = KlineStream(
            self.settings.binance.ws_base_url, self.symbol, intervals,
            on_candle=self._on_candle, on_reconnect=self._warm_up,
        )
        await self._stream.start()

        await self.repo.record_event("startup", self.settings.describe())
        await self.notifier.startup(self.settings.describe())
        log.info("engine running -- waiting for closed %s bars", cfg.entry_tf.value)

    async def stop(self, close_positions: bool = True) -> None:
        """Shut down cleanly, optionally flattening any open position.

        ``close_positions=False`` leaves the position and its exchange stop in
        place, which is what you want when restarting for a deploy: the stop
        keeps protecting the trade while the bot is down.
        """
        log.info("stopping engine (close_positions=%s)", close_positions)
        self._running = False

        if self._stream is not None:
            await self._stream.stop()
        for task in self._tasks:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
        self._tasks.clear()

        if close_positions and self.position is not None:
            with contextlib.suppress(Exception):
                await self._close_position(self.last_price, ExitReason.SHUTDOWN)

        await self.repo.record_event("shutdown", "engine stopped")
        await self.notifier.shutdown()
        await self.notifier.stop()
        await self.broker.close()
        await self.market.close()
        await self.repo.close()
        log.info("engine stopped")

    async def _init_equity(self) -> None:
        """Establish starting equity from the broker."""
        if self.settings.mode is TradingMode.LIVE:
            balance = await self.broker.get_balance(self.filters.quote_asset)
            equity = balance.total
            if equity <= 0:
                raise ExchangeError(
                    f"live mode requires a positive {self.filters.quote_asset} balance"
                )
        else:
            equity = self.settings.paper_starting_balance

        self.account = build_account(equity)
        self.risk.account = self.account
        log.info("starting equity: %.2f %s", equity, self.filters.quote_asset)

    async def _warm_up(self) -> None:
        """Load recent history for every timeframe over REST.

        Also called after a websocket reconnect, because bars that closed while
        disconnected must be back-filled before the strategy runs again --
        otherwise the EMAs would be computed over a series with a hole in it.
        """
        cfg = self.settings.strategy
        needed = min(cfg.warmup_bars + 50, 1000)
        for tf in (cfg.htf_trend, cfg.mtf_trend, cfg.entry_tf):
            try:
                candles = await self.market.get_klines(self.symbol, tf.value, needed)
            except (ExchangeError, TransientError) as exc:
                log.error("warm-up failed for %s: %s", tf.value, exc)
                continue

            series = self.series[tf]
            series.clear()
            series.extend(candles)
            gaps = series.find_gaps()
            if gaps:
                log.warning("%s series has %d gap(s) after warm-up", tf.value, len(gaps))
            log.info("warmed up %s with %d candles", tf.value, len(series))

        if self.series[cfg.entry_tf]:
            self.last_price = self.series[cfg.entry_tf].last_price

    async def _reconcile(self) -> None:
        """Detect state left behind by a previous run.

        A bot that restarts believing it is flat, while the exchange holds a
        position and a stop order, will size its next trade against the wrong
        balance and may end up doubly exposed. This surfaces that loudly.
        """
        try:
            open_orders = await self.broker.open_orders(self.symbol)
        except ExchangeError as exc:
            log.warning("could not list open orders during reconciliation: %s", exc)
            return

        if open_orders:
            log.warning(
                "found %d pre-existing open order(s) for %s; cancelling them so the engine "
                "starts from a known state", len(open_orders), self.symbol,
            )
            canceller = getattr(self.broker, "cancel_all_orders", None)
            if canceller is not None:
                with contextlib.suppress(ExchangeError):
                    await canceller(self.symbol)

        if self.settings.mode is TradingMode.LIVE:
            base = await self.broker.get_balance(self.filters.base_asset)
            if base.total * max(self.last_price, 1.0) > self.filters.min_notional:
                log.warning(
                    "account holds %.8f %s that this engine did not open. It will NOT be "
                    "managed or counted as a position. Flatten it manually, or restart "
                    "after selling, if it was meant to be a bot position.",
                    base.total, self.filters.base_asset,
                )
                await self.repo.record_event(
                    "reconcile_warning",
                    f"untracked {self.filters.base_asset} balance {base.total:.8f}",
                    level="WARNING",
                )

        open_trades = await self.repo.get_open_trades(mode=self.mode)
        if open_trades:
            log.warning(
                "%d trade(s) left OPEN in the database by a previous run; marking abandoned",
                len(open_trades),
            )
            for trade in open_trades:
                trade.status = TradeStatus.CLOSED
                trade.exit_time = utcnow()
                trade.exit_price = self.last_price
                trade.exit_reason = ExitReason.SHUTDOWN
                trade.notes = "closed by reconciliation on restart"
                await self.repo.record_trade_close(trade)

    # --- market data ---------------------------------------------------------

    async def _on_candle(self, interval: str, candle: Candle) -> None:
        """Handle a websocket kline frame."""
        try:
            timeframe = Timeframe(interval)
        except ValueError:
            return
        series = self.series.get(timeframe)
        if series is None:
            return

        closed = series.upsert(candle)
        self.last_price = candle.close

        if isinstance(self.broker, PaperBroker):
            self.broker.update_price(candle.close, candle if closed else None)

        # Tick-level safety net: fire immediately if the local stop is breached.
        if self.position is not None:
            await self._check_stop_breach(candle.close)

        if closed and timeframe is self.settings.strategy.entry_tf:
            await self._on_entry_bar(candle)

        await self._maybe_snapshot()

    async def _check_stop_breach(self, price: float) -> None:
        """Emergency exit if price is through the stop and we are still holding.

        This is the backstop for the exchange stop order failing to fire (a
        rejected order, a cancelled stop, a limit that did not fill). It uses a
        market order because at this point getting out matters more than price.
        """
        position = self.position
        if position is None:
            return
        breached = (
            price <= position.stop_loss
            if position.side is Side.LONG
            else price >= position.stop_loss
        )
        if not breached:
            return

        log.warning(
            "price %.2f is through the stop %.2f -- closing at market",
            price, position.stop_loss,
        )
        reason = ExitReason.TRAILING_STOP if position.trailing_active else ExitReason.STOP_LOSS
        await self._close_position(price, reason)

    async def _on_entry_bar(self, candle: Candle) -> None:
        """Run on every closed entry-timeframe bar: manage, then look for entries."""
        async with self._eval_lock:
            rolled = self.risk.roll_period(candle.close_dt)
            if rolled:
                await self._send_daily_summary()

            try:
                if self.position is not None:
                    await self._manage_position(candle)
                if self.position is None:
                    await self._look_for_entry(candle)
            except InsufficientData as exc:
                log.debug("waiting for more data: %s", exc)
            except GuardViolation:
                log.exception("RISK GUARD VIOLATED -- halting trading")
                self.risk.state = BotState.HALTED_ERROR
                await self.notifier.risk_alert("Guard violation", "Trading halted; see logs.")
            except Exception as exc:
                log.exception("error while processing bar")
                await self.repo.record_event("error", str(exc), level="ERROR")
                await self.notifier.error("Error processing bar", str(exc))

    # --- position management --------------------------------------------------

    async def _manage_position(self, candle: Candle) -> None:
        """Apply the stop engine to the newly-closed bar."""
        position = self.position
        if position is None:
            return

        entry_view = build_view(
            self.series[self.settings.strategy.entry_tf], self.settings.strategy,
            self.settings.strategy.entry_tf.value,
        )
        previous_stop = position.stop_loss
        outcome = self.stops.process_bar(position, candle, entry_view.atr)

        for event in outcome.exits:
            if event.quantity >= position.quantity - 1e-12:
                await self._close_position(event.price, event.reason)
                return
            await self._take_partial(event.price, event.quantity, event.reason)

        if outcome.stop_moved_to is not None and self.position is not None:
            await self._sync_exchange_stop(previous_stop)
            await self.notifier.stop_moved(
                self.position, outcome.stop_moved_to, outcome.stop_move_reason
            )

        # Higher-timeframe invalidation: the thesis, not just the price, failed.
        if self.position is not None:
            try:
                ctx = self._build_context()
            except InsufficientData:
                return
            if self.strategy.should_exit_on_trend_flip(ctx, self.position.side):
                log.info("higher-timeframe trend flipped against the position; exiting")
                await self._close_position(candle.close, ExitReason.TREND_INVALIDATION)

    async def _sync_exchange_stop(self, previous_stop: float) -> None:
        """Move the resting exchange stop to match the local one."""
        position = self.position
        if position is None or not self.settings.execution.use_exchange_stop_orders:
            return
        try:
            order = await self.router.replace_stop(
                self.symbol, position.side, position.quantity,
                position.stop_loss, position.stop_order_id,
            )
            position.stop_order_id = order.order_id if order else None
            if order is None:
                log.error(
                    "exchange stop could not be re-placed after moving %.2f -> %.2f; "
                    "the local stop remains active", previous_stop, position.stop_loss,
                )
        except ExchangeError as exc:
            log.error("failed to sync exchange stop: %s", exc)

    async def _take_partial(self, price: float, quantity: float, reason: ExitReason) -> None:
        """Scale out of part of the position at a take-profit level."""
        position = self.position
        if position is None:
            return
        try:
            order = await self.router.market(
                self.symbol, close_side(position.side), quantity, purpose="tp"
            )
        except Exception as exc:
            log.error("partial take-profit failed: %s", exc)
            await self.notifier.error("Take-profit order failed", str(exc))
            return

        fill = order.average_price or price
        from btcbot.risk.stops import ExitEvent

        self._net_pnl += apply_exit(
            position, ExitEvent(reason, fill, order.filled_quantity or quantity, True),
            self.settings.execution.taker_fee,
        )
        log.info(
            "scaled out %.8f @ %.2f (%s); %.8f remains",
            order.filled_quantity or quantity, fill, reason.value, position.quantity,
        )
        # The remaining size no longer matches the resting stop, so replace it.
        await self._sync_exchange_stop(position.stop_loss)

    async def _close_position(self, price: float, reason: ExitReason) -> None:
        """Flatten the position, record the trade and update risk state."""
        position = self.position
        if position is None:
            return

        quantity = position.quantity
        fill = price
        if quantity > 0:
            try:
                order = await self.router.market(
                    self.symbol, close_side(position.side), quantity, purpose="exit"
                )
                fill = order.average_price or price
                quantity = order.filled_quantity or quantity
            except Exception as exc:
                log.critical("FAILED TO CLOSE POSITION: %s", exc)
                await self.notifier.error(
                    "FAILED TO CLOSE POSITION -- manual intervention needed", str(exc)
                )
                return

        # Cancel the now-redundant exchange stop.
        if position.stop_order_id:
            with contextlib.suppress(ExchangeError):
                await self.broker.cancel_order(self.symbol, position.stop_order_id)

        from btcbot.risk.stops import ExitEvent

        self._net_pnl += apply_exit(
            position, ExitEvent(reason, fill, quantity), self.settings.execution.taker_fee
        )

        trade = self.current_trade
        if trade is None:
            trade = Trade(
                symbol=self.symbol, side=position.side, entry_time=position.opened_at,
                entry_price=position.entry_price, quantity=position.initial_quantity,
                stop_loss=position.initial_stop_loss,
                take_profit=position.take_profits[-1].price if position.take_profits else 0.0,
                mode=self.mode,
            )

        net = self._net_pnl - self._entry_fee
        risk_amount = position.risk_per_unit * position.initial_quantity
        notional = position.entry_price * position.initial_quantity

        trade.status = TradeStatus.CLOSED
        trade.exit_time = utcnow()
        trade.exit_price = fill
        trade.exit_reason = reason
        trade.pnl = net
        trade.pnl_pct = net / notional if notional > 0 else 0.0
        trade.r_multiple = net / risk_amount if risk_amount > 0 else 0.0
        trade.fees = position.fees_paid
        trade.mfe_r = position.mfe_r
        trade.mae_r = position.mae_r
        trade.bars_held = position.bars_held

        await self.repo.record_trade_close(trade)
        trade_log.info(
            "trade closed",
            extra={
                "symbol": trade.symbol, "side": trade.side.value,
                "entry": trade.entry_price, "exit": trade.exit_price,
                "pnl": trade.pnl, "r": trade.r_multiple,
                "reason": reason.value, "mode": self.mode,
            },
        )

        self.position = None
        self.current_trade = None
        self._net_pnl = 0.0
        self._entry_fee = 0.0

        self.risk.register_trade_closed(trade, trade.exit_time)
        await self.notifier.trade_closed(trade, self.account.equity)

        if self.risk.state is BotState.PAUSED_DAILY_LOSS:
            await self.notifier.risk_alert(
                "Daily loss limit reached",
                f"Day P&L {self.account.daily_pnl_pct:.2%}. Trading stops until 00:00 UTC.",
            )
        elif self.risk.state is BotState.PAUSED_LOSS_STREAK:
            await self.notifier.risk_alert(
                "Consecutive loss limit reached",
                f"{self.account.consecutive_losses} losses in a row. Paused for "
                f"{self.settings.risk.loss_streak_cooldown_hours:.0f}h.",
            )
        elif self.risk.state is BotState.HALTED_ERROR:
            await self.notifier.risk_alert("Kill switch", self.risk.halt_reason)

    # --- entries ---------------------------------------------------------------

    def _build_context(self) -> MarketContext:
        cfg = self.settings.strategy
        return MarketContext(
            symbol=self.symbol,
            htf=build_view(self.series[cfg.htf_trend], cfg, cfg.htf_trend.value),
            mtf=build_view(self.series[cfg.mtf_trend], cfg, cfg.mtf_trend.value),
            entry=build_view(self.series[cfg.entry_tf], cfg, cfg.entry_tf.value),
            spread_pct=0.0,
        )

    async def _look_for_entry(self, candle: Candle) -> None:
        """Evaluate the strategy and open a position if everything agrees."""
        if not self.risk.can_trade:
            return

        ctx = self._build_context()

        # Live spread, so a wide book blocks the entry.
        with contextlib.suppress(ExchangeError, NotImplementedError):
            book = await self.broker.get_book_ticker(self.symbol)
            ctx.spread_pct = book.spread_pct

        signal = self.strategy.evaluate(ctx, candle.close_dt)
        self.last_signal = signal

        if not signal.is_actionable:
            await self.repo.record_signal(signal, accepted=False, symbol=self.symbol)
            return

        balance = await self.broker.get_balance(self.filters.quote_asset)
        decision = self.risk.evaluate_entry(
            signal, open_positions=0, now=candle.close_dt, free_balance=balance.free
        )
        await self.repo.record_signal(signal, accepted=decision.approved, symbol=self.symbol)

        if not decision.approved:
            log.info("signal rejected by risk: %s", decision.reason)
            return

        await self._open_position(signal, decision.quantity)

    async def _open_position(self, signal: Signal, quantity: float) -> None:
        """Submit the entry, then immediately protect it.

        If the protective stop cannot be placed, the position is closed again at
        once. Holding an unprotected position is not an acceptable state, and
        "we will place the stop on the next loop" is how accounts get destroyed.
        """
        side = signal.side
        if side is None:
            return

        try:
            order = await self.router.market(
                self.symbol, OrderSide.BUY if side is Side.LONG else OrderSide.SELL,
                quantity, purpose="entry",
            )
        except Exception as exc:
            log.error("entry order failed: %s", exc)
            await self.notifier.error("Entry order failed", str(exc))
            return

        filled = order.filled_quantity or quantity
        entry_price = order.average_price or signal.price
        if filled <= 0:
            log.error("entry order did not fill; abandoning setup")
            return

        position = Position(
            symbol=self.symbol, side=side, entry_price=entry_price, quantity=filled,
            stop_loss=signal.stop_loss, initial_stop_loss=signal.stop_loss,
            opened_at=utcnow(), entry_atr=signal.atr, initial_quantity=filled,
            client_order_id=order.client_order_id,
            signal_conditions=signal.passed_conditions, meta=dict(signal.meta),
        )
        position.take_profits = build_take_profit_legs(signal, filled, self.settings.risk)
        self._entry_fee = order.fee or entry_price * filled * self.settings.execution.taker_fee
        position.fees_paid = self._entry_fee
        self._net_pnl = 0.0

        try:
            validate_position(position, self.settings.risk.risk_per_trade_pct * 1.5,
                              self.account.equity)
        except GuardViolation as exc:
            log.critical("position failed its guards after fill (%s); closing immediately", exc)
            with contextlib.suppress(Exception):
                await self.router.emergency_close(
                    self.symbol, side, filled, "failed post-fill validation"
                )
            return

        stop_order = await self.router.place_stop(
            self.symbol, side, filled, signal.stop_loss
        )
        if stop_order is None and self.settings.execution.use_exchange_stop_orders:
            log.critical("could not place protective stop; closing the position immediately")
            await self.notifier.error(
                "Protective stop rejected", "Position closed immediately for safety."
            )
            with contextlib.suppress(Exception):
                await self.router.emergency_close(
                    self.symbol, side, filled, "no protective stop"
                )
            return
        position.stop_order_id = stop_order.order_id if stop_order else None

        self.position = position
        self.risk.register_trade_opened()

        trade = Trade(
            symbol=self.symbol, side=side, entry_time=position.opened_at,
            entry_price=entry_price, quantity=filled, stop_loss=signal.stop_loss,
            take_profit=signal.take_profits[-1] if signal.take_profits else 0.0,
            status=TradeStatus.OPEN, entry_atr=signal.atr,
            conditions=signal.passed_conditions,
            entry_timeframe=self.settings.strategy.entry_tf, mode=self.mode,
        )
        trade.id = await self.repo.record_trade_open(trade)
        self.current_trade = trade

        log.info(
            "OPENED %s %.8f @ %.2f | stop %.2f | targets %s | %d/%d conditions",
            side.value, filled, entry_price, signal.stop_loss,
            [round(t, 2) for t in signal.take_profits], signal.score, signal.required_score,
        )
        trade_log.info(
            "trade opened",
            extra={
                "symbol": self.symbol, "side": side.value, "entry": entry_price,
                "qty": filled, "stop": signal.stop_loss,
                "conditions": signal.passed_conditions, "mode": self.mode,
            },
        )
        await self.notifier.trade_opened(position, signal, self.account.equity)

    # --- periodic work -----------------------------------------------------------

    async def _maybe_snapshot(self) -> None:
        """Persist an equity point at a fixed cadence.

        Uses the loop's monotonic clock rather than wall time, so an NTP step
        cannot make the cadence stall or fire in a burst.
        """
        now = asyncio.get_running_loop().time()
        if now - self._last_snapshot < EQUITY_SNAPSHOT_SECONDS:
            return
        self._last_snapshot = now
        self.risk.mark_to_market(self.unrealized_pnl)
        await self.repo.record_equity(
            equity=self.equity, mode=self.mode, realized_equity=self.account.equity,
            unrealized=self.unrealized_pnl, drawdown_pct=self.account.drawdown_pct,
            open_positions=1 if self.position else 0,
        )

    async def _send_daily_summary(self) -> None:
        """Compose and send the end-of-day report.

        Called on a UTC day rollover, so the day being summarised is the one
        that just ended, not the one starting.
        """
        day = (utcnow() - timedelta(days=1)).strftime("%Y-%m-%d")
        counts = await self.repo.trade_counts(mode=self.mode)

        stats = {
            "day": day,
            "equity": self.equity,
            "realized_pnl": self.account.realized_pnl_today,
            "pnl_pct": self.account.daily_pnl_pct,
            "trades": self.account.trades_today,
            "wins": counts.get("wins", 0),
            "losses": counts.get("losses", 0),
            "win_rate": counts.get("win_rate", 0.0),
            "drawdown_pct": self.account.drawdown_pct,
            "state": self.state.value,
        }
        await self.repo.upsert_daily(
            day=day, mode=self.mode, end_equity=self.equity,
            realized_pnl=self.account.realized_pnl_today,
            trades=self.account.trades_today,
            max_drawdown_pct=self.account.drawdown_pct,
        )
        await self.notifier.daily_summary(stats)

    async def run_forever(self) -> None:
        """Block until stopped, with a periodic health heartbeat."""
        while self._running:
            await asyncio.sleep(60)
            if self._stream is not None and not self._stream.connected:
                log.warning("market data stream is disconnected (auto-reconnect in progress)")
            self.risk.expire_cooldown()

    def status(self) -> dict:
        """Full snapshot for the dashboard API."""
        position = None
        if self.position is not None:
            p = self.position
            position = {
                "side": p.side.value,
                "entry_price": round(p.entry_price, 2),
                "quantity": round(p.quantity, 8),
                "stop_loss": round(p.stop_loss, 2),
                "initial_stop": round(p.initial_stop_loss, 2),
                "take_profits": [
                    {"price": round(leg.price, 2), "r": leg.r_multiple, "filled": leg.filled}
                    for leg in p.take_profits
                ],
                "unrealized_pnl": round(self.unrealized_pnl, 2),
                "r_multiple": round(p.r_multiple(self.last_price), 2),
                "bars_held": p.bars_held,
                "opened_at": p.opened_at.isoformat(),
                "trailing_active": p.trailing_active,
                "breakeven_moved": p.breakeven_moved,
                "conditions": p.signal_conditions,
            }

        return {
            "mode": self.mode,
            "symbol": self.symbol,
            "state": self.state.value,
            "running": self._running,
            "started_at": self.started_at.isoformat() if self.started_at else None,
            "last_price": round(self.last_price, 2),
            "equity": round(self.equity, 2),
            "realized_equity": round(self.account.equity, 2),
            "unrealized_pnl": round(self.unrealized_pnl, 2),
            "position": position,
            "risk": self.risk.status(),
            "stream": self._stream.status if self._stream else {"connected": False},
            "last_signal": {
                "kind": self.last_signal.kind.value,
                "score": self.last_signal.score,
                "required": self.last_signal.required_score,
                "rejected_by": self.last_signal.rejected_by,
                "timestamp": self.last_signal.timestamp.isoformat(),
            } if self.last_signal else None,
            "candles": {
                tf.value: len(series) for tf, series in self.series.items()
            },
        }


def build_engine(settings: Settings) -> TradingEngine:
    """Wire up an engine for the configured mode.

    Market data always comes from the real Binance API -- including in paper
    mode, which is the entire point of paper trading. Only order execution is
    swapped for the simulator.
    """
    market_client = BinanceClient(settings.binance)
    repository = TradeRepository(settings.db_url)
    notifier = TelegramNotifier(settings.telegram)

    broker: Broker
    if settings.mode is TradingMode.LIVE:
        broker = market_client
        log.warning(
            "LIVE MODE: orders will be sent to %s with real funds",
            settings.binance.rest_base_url,
        )
    else:
        broker = PaperBroker(
            starting_balance=settings.paper_starting_balance,
            execution=settings.execution,
            symbol=settings.strategy.symbol,
        )

    return TradingEngine(settings, broker, repository, notifier, market_client)
