"""Live and paper trading loop.

The same class runs both modes; the only difference is which :class:`Exchange`
implementation is injected. Paper mode uses :class:`PaperExchange`, which
cannot place a real order even if asked.

Control flow of one cycle:

    1. refresh candles (per symbol) and check staleness
    2. settle any protective order the venue filled while we were away
    3. reconcile local state against the exchange
    4. evaluate the trading gate (news, volatility, spreads, API, clock, risk)
    5. manage open positions - exits are NEVER gated
    6. if the gate is green, evaluate signals and open at most one new position
    7. persist equity, state and events

Key safety properties:

* exits and stop management run before, and independently of, the gate;
* protective stop orders are placed on the exchange when supported, so an
  unreachable bot still has downside protection;
* the risk manager's state is persisted every cycle, so a restart resumes with
  the same daily-loss and drawdown limits;
* a client order id derived from (symbol, bar timestamp, side) makes duplicate
  submission after a reconnect a no-op.
"""

from __future__ import annotations

import logging
import time
import uuid
from dataclasses import dataclass, field
from typing import Callable

import numpy as np
import pandas as pd

from meanrev.config.schema import Config, Mode, Regime, Side
from meanrev.data import ohlcv as ohlcv_mod
from meanrev.database.store import Database
from meanrev.exchange.base import (
    Exchange,
    ExchangeError,
    Order,
    OrderType,
    PermanentExchangeError,
)
from meanrev.indicators.features import FeatureRow, build_feature_set
from meanrev.news.manager import NewsFilter
from meanrev.risk.gate import MarketHealth, TradingGate
from meanrev.risk.manager import RiskManager
from meanrev.risk.portfolio import Portfolio, Position
from meanrev.risk.sizing import size_position
from meanrev.live.reconcile import Reconciler
from meanrev.strategy.regime import classify
from meanrev.strategy.signals import SignalEngine

logger = logging.getLogger(__name__)

STATE_KEY = "risk_state"


@dataclass
class PendingEntry:
    """An entry order that has been submitted but has not yet become a position.

    A resting limit order is a live liability: if it fills while the bot is not
    looking and nothing is tracking it, the account holds a position the bot
    does not know about - unprotected by any stop, and invisible to every risk
    limit. Every submitted entry is tracked here until it is either adopted as
    a position or cancelled.
    """

    order_id: str
    client_id: str
    symbol: str
    side: Side
    stop_price: float
    target_price: float
    reason: str
    regime: str
    features: dict[str, float]
    submitted_at: pd.Timestamp
    submitted_bar: pd.Timestamp


@dataclass
class SymbolState:
    """Per-symbol cached market view."""

    candles: pd.DataFrame = field(default_factory=ohlcv_mod.empty_frame)
    features: pd.DataFrame = field(default_factory=pd.DataFrame)
    last_bar: pd.Timestamp | None = None
    last_signal_bar: pd.Timestamp | None = None
    cooldown_until: pd.Timestamp | None = None
    regime: Regime = Regime.UNKNOWN
    pending_entry: PendingEntry | None = None


@dataclass
class TraderStatus:
    """Snapshot consumed by the dashboard and the monitoring endpoint."""

    mode: str
    state: str
    equity: float
    cash: float
    unrealised_pnl: float
    daily_pnl_pct: float
    weekly_pnl_pct: float
    drawdown_pct: float
    open_positions: int
    trades_today: int
    consecutive_losses: int
    gate_reasons: tuple[str, ...]
    gate_warnings: tuple[str, ...]
    news_status: str
    regimes: dict[str, str]
    symbols: tuple[str, ...]
    last_update: str
    win_rate_pct: float = 0.0
    realised_pnl: float = 0.0
    positions: list[dict] = field(default_factory=list)
    indicators: dict[str, dict[str, float]] = field(default_factory=dict)

    def to_dict(self) -> dict:
        data = dict(self.__dict__)
        data["gate_reasons"] = list(self.gate_reasons)
        data["gate_warnings"] = list(self.gate_warnings)
        data["symbols"] = list(self.symbols)
        return data


class Trader:
    """Paper/live trading engine."""

    def __init__(
        self,
        config: Config,
        exchange: Exchange,
        *,
        database: Database | None = None,
        news_filter: NewsFilter | None = None,
        run_id: str | None = None,
        clock: Callable[[], pd.Timestamp] = lambda: pd.Timestamp.now(tz="UTC"),
    ) -> None:
        self.config = config.validate()
        if self.config.mode is Mode.LIVE and not exchange.is_live:
            logger.warning(
                "mode is 'live' but the injected exchange is not a live venue; "
                "no real orders will be submitted"
            )
        if exchange.is_live and not self.config.live.confirm_live:
            raise PermanentExchangeError(
                "live exchange supplied without live.confirm_live=true"
            )

        self.exchange = exchange
        self.database = database
        self.news_filter = news_filter
        self.clock = clock
        self.run_id = run_id or f"{config.mode.value}-{uuid.uuid4().hex[:8]}"

        self.signal_engine = SignalEngine(config)
        self.gate = TradingGate(config)
        self.reconciler = Reconciler(exchange)
        self.portfolio = Portfolio(initial_equity=config.backtest.initial_equity)
        self.risk = RiskManager(config.risk, config.backtest.initial_equity)
        self.symbols: list[str] = list(config.universe.symbols)
        self.states: dict[str, SymbolState] = {s: SymbolState() for s in self.symbols}
        self.last_status: TraderStatus | None = None
        self.running = False
        if self.database is not None:
            # Register the run immediately: trades, orders and events all
            # reference it, and a single cycle (not just run_forever) must be
            # able to persist its results.
            self.database.start_run(
                self.run_id, self.config.mode.value, self.config.to_dict(),
                exchange=self.exchange.name, symbols=self.symbols,
            )
        self._restore_state()

    # -- persistence ---------------------------------------------------------
    def _restore_state(self) -> None:
        """Resume risk limits after a restart; never start from a clean slate."""
        if self.database is None:
            return
        stored = self.database.load_state(f"{STATE_KEY}:{self.config.mode.value}")
        if stored:
            self.risk = RiskManager.from_dict(self.config.risk, stored)
            logger.info(
                "restored risk state: equity %.2f, drawdown %.2f%%, halts d=%s w=%s dd=%s",
                self.risk.equity, self.risk.drawdown_pct, self.risk.daily_halt,
                self.risk.weekly_halt, self.risk.drawdown_halt,
            )

    def _persist_state(self) -> None:
        if self.database is None:
            return
        self.database.save_state(f"{STATE_KEY}:{self.config.mode.value}", self.risk.to_dict())

    def _log_event(self, level: str, category: str, message: str, **payload) -> None:
        getattr(logger, level.lower(), logger.info)("%s: %s", category, message)
        if self.database is not None:
            self.database.log_event(self.run_id, level, category, message, payload)

    # -- market data ----------------------------------------------------------
    def refresh_market_data(self, symbol: str) -> bool:
        """Fetch the latest candles for ``symbol``. Returns False on failure."""
        state = self.states[symbol]
        try:
            candles = self.exchange.fetch_ohlcv(
                symbol, self.config.timeframes.execution,
                limit=max(self.config.warmup_bars + 50, 500),
            )
        except ExchangeError as exc:
            self._log_event("warning", "data", f"{symbol}: candle fetch failed: {exc}")
            return False
        if candles.empty:
            return False

        state.candles = ohlcv_mod.merge(state.candles, candles)
        state.features = build_feature_set(
            {self.config.timeframes.execution: state.candles},
            self.config.indicators,
            self.config.timeframes,
        )
        state.last_bar = state.candles.index[-1]
        if len(state.features):
            row = FeatureRow.from_frame(state.features, len(state.features) - 1)
            state.regime = classify(row, self.config.regime).regime
        return True

    def market_health(self, symbol: str) -> MarketHealth:
        """Assemble the inputs the trading gate needs for ``symbol``."""
        state = self.states[symbol]
        now = self.clock()
        age = float("inf")
        if state.last_bar is not None:
            # A bar is 'current' until its own close plus one interval.
            from meanrev.data.timeframes import timeframe_to_seconds

            step = timeframe_to_seconds(self.config.timeframes.execution)
            age = max((now - state.last_bar).total_seconds() - step, 0.0)

        spread = float("nan")
        depth = float("nan")
        volume = float("nan")
        api_ok = True
        try:
            ticker = self.exchange.fetch_ticker(symbol)
            spread = ticker.spread_bps
            volume = ticker.quote_volume_24h
            book = self.exchange.fetch_order_book(symbol, limit=20)
            depth = book.depth_quote()
        except ExchangeError as exc:
            api_ok = False
            self._log_event("warning", "data", f"{symbol}: market snapshot failed: {exc}")

        atr_ratio = bbw_pct = move_pct = float("nan")
        if len(state.features):
            last = state.features.iloc[-1]
            atr_ratio = float(last.get("atr_ratio", np.nan))
            bbw_pct = float(last.get("bb_width_pct", np.nan))
            move_pct = float(last.get("roc", np.nan))

        try:
            skew = self.exchange.clock_skew_ms()
        except ExchangeError:
            skew = 0.0
            api_ok = False

        return MarketHealth(
            data_age_seconds=age,
            spread_bps=spread,
            book_depth_quote=depth,
            quote_volume_24h=volume,
            atr_ratio=atr_ratio,
            bb_width_pct=bbw_pct,
            recent_move_pct=move_pct,
            clock_skew_ms=skew,
            api_healthy=api_ok,
            reconciled=not self.reconciler.paused,
        )

    # -- main cycle ------------------------------------------------------------
    def run_cycle(self) -> TraderStatus:
        """Execute one full decision cycle. Safe to call repeatedly."""
        now = self.clock()

        for symbol in self.symbols:
            self.refresh_market_data(symbol)

        # Settle everything the venue did while we were away BEFORE reconciling.
        # Reconciliation adopts the exchange's view, so if it runs first it
        # would drop a local position as a phantom - losing the trade record
        # entirely, and hiding the loss from the daily-loss limit - or adopt a
        # filled entry as an untracked, unprotected holding.
        for symbol in self.symbols:
            self._settle_pending_entry(symbol, now)
        for symbol in list(self.portfolio.positions):
            self._protective_order_filled(symbol, now)

        reconciliation = self.reconciler.reconcile(self.portfolio)
        if not reconciliation.ok:
            self._log_event(
                "error" if reconciliation.status == "error" else "warning",
                "reconcile",
                reconciliation.describe(),
                discrepancies=reconciliation.discrepancies,
            )
            if self.database is not None:
                self.database.record_reconciliation(
                    self.run_id,
                    reconciliation.status,
                    {s: p.__dict__ for s, p in self.portfolio.positions.items()},
                    [p.__dict__ for p in reconciliation.exchange_positions],
                    reconciliation.discrepancies,
                )

        prices = self._current_prices()
        equity = self.portfolio.equity(prices)
        self.risk.on_bar(now, equity)

        # Exits are never gated: protection runs regardless of the gate state.
        for symbol in list(self.portfolio.positions):
            self._manage_position(symbol, now)

        news_status = (
            self.news_filter.status(now) if self.news_filter is not None else None
        )
        gate_status = self.gate.evaluate(
            timestamp=now,
            health=self._aggregate_health(),
            news_blocked=bool(news_status and news_status.blocked),
            news_reason=news_status.reason if news_status else "",
            news_available=bool(news_status.available) if news_status else True,
            risk_state=self.risk.state,
            risk_reason="; ".join(self.risk.halt_reasons[-2:]),
        )

        if gate_status.can_open:
            for symbol in self.symbols:
                if self._try_enter(symbol, now, gate_status):
                    break  # at most one new position per cycle
        elif gate_status.blocking:
            self._log_event("info", "gate", gate_status.describe())

        status = self._build_status(now, gate_status, news_status)
        self.last_status = status
        self._persist_state()
        if self.database is not None:
            self.database.record_equity(
                self.run_id,
                now,
                status.equity,
                cash=status.cash,
                unrealised_pnl=status.unrealised_pnl,
                open_positions=status.open_positions,
                gross_exposure=self.portfolio.gross_exposure(prices),
                drawdown_pct=status.drawdown_pct,
                daily_pnl_pct=status.daily_pnl_pct,
                state=status.state,
            )
        return status

    def run_forever(self, *, max_cycles: int | None = None) -> None:
        """Poll loop. Any unexpected error pauses trading rather than exiting hot."""
        self.running = True
        cycles = 0
        try:
            while self.running:
                started = time.monotonic()
                try:
                    status = self.run_cycle()
                    logger.info(
                        "%s | equity %.2f | %d open | %s",
                        status.state, status.equity, status.open_positions,
                        status.gate_reasons[0] if status.gate_reasons else "clear",
                    )
                except Exception as exc:  # never let the loop die silently
                    self.reconciler.paused = True
                    self._log_event(
                        "critical", "loop",
                        f"unhandled error; new entries paused pending review: {exc}",
                    )
                cycles += 1
                if max_cycles is not None and cycles >= max_cycles:
                    break
                elapsed = time.monotonic() - started
                time.sleep(max(self.config.live.poll_seconds - elapsed, 0.5))
        finally:
            self.running = False
            if self.database is not None:
                self.database.finish_run(self.run_id)

    def stop(self) -> None:
        self.running = False

    # -- entries ----------------------------------------------------------------
    def _try_enter(self, symbol: str, now: pd.Timestamp, gate_status) -> bool:
        state = self.states[symbol]
        if state.features is None or len(state.features) < self.config.warmup_bars:
            return False
        if state.pending_entry is not None:
            return False  # an order is already working for this symbol
        if state.cooldown_until is not None and now < state.cooldown_until:
            return False

        # Only act once per closed bar.
        last_index = len(state.features) - 1
        bar_time = state.features.index[last_index]
        if state.last_signal_bar is not None and bar_time <= state.last_signal_bar:
            return False

        decision = self.risk.can_open(
            symbol=symbol,
            timestamp=now,
            portfolio=self.portfolio,
            prices=self._current_prices(),
            max_entries_per_symbol_per_day=self.config.entry.max_entries_per_symbol_per_day,
        )
        if not decision.allowed:
            self._record_rejection(symbol, now, "risk_limit", decision.reason, state.regime.value)
            return False

        row = FeatureRow.from_frame(state.features, last_index)
        history = [
            FeatureRow.from_frame(state.features, i)
            for i in range(
                max(0, last_index - self.config.entry.max_bars_since_touch), last_index
            )
        ]
        evaluation = self.signal_engine.evaluate(
            symbol, row, history=history, prev=history[-1] if history else None
        )
        state.last_signal_bar = bar_time
        if evaluation.signal is None:
            for rejection in evaluation.rejections:
                self._record_rejection(
                    symbol, now, rejection.code, rejection.detail, evaluation.regime.regime.value
                )
            return False

        signal = evaluation.signal
        plan = signal.plan
        prices = self._current_prices()
        equity = self.portfolio.equity(prices)
        limits = self.exchange.symbol_limits(symbol)
        sizing = size_position(
            equity=equity,
            entry_price=plan.entry_price,
            stop_price=plan.stop_price,
            risk_cfg=self.config.risk,
            limits=limits,
            risk_multiplier=decision.risk_multiplier,
            current_symbol_notional=self.portfolio.symbol_notional(symbol),
            current_portfolio_notional=self.portfolio.gross_exposure(prices),
        )
        if not sizing.ok:
            self._record_rejection(symbol, now, "sizing", sizing.rejected_reason or "",
                                   signal.regime.value)
            return False

        client_id = f"{self.run_id}-{symbol.replace('/', '')}-{bar_time.value}-{signal.side.value}"
        if self.database is not None and self.database.has_client_order(self.run_id, client_id):
            self._log_event("warning", "order",
                            f"duplicate entry suppressed for {symbol} at {bar_time}")
            return False

        try:
            order = self.exchange.create_order(
                symbol,
                signal.side,
                OrderType.MARKET if self.config.costs.entry_order_type == "market"
                else OrderType.LIMIT,
                sizing.quantity,
                price=limits.round_price(plan.entry_price, side=signal.side, conservative=True),
                client_id=client_id,
            )
        except ExchangeError as exc:
            self._log_event("error", "order", f"{symbol}: entry order failed: {exc}")
            return False

        if self.database is not None:
            self.database.record_order(self.run_id, order)

        pending = PendingEntry(
            order_id=order.id,
            client_id=client_id,
            symbol=symbol,
            side=signal.side,
            stop_price=plan.stop_price,
            target_price=plan.target_price,
            reason=signal.reason,
            regime=signal.regime.value,
            features=signal.snapshot(),
            submitted_at=now,
            submitted_bar=bar_time,
        )
        state.pending_entry = pending

        if order.filled_quantity <= 0:
            self._log_event(
                "info", "order",
                f"{symbol}: entry order resting ({order.status.value}); tracked as "
                f"pending and cancelled if unfilled by the next bar",
            )
            return True  # the slot is taken for this cycle either way

        self._adopt_entry(pending, order, now)
        return True

    def _adopt_entry(self, pending: PendingEntry, order: Order, now: pd.Timestamp) -> None:
        """Turn a filled (or partially filled) entry order into a live position."""
        position = Position(
            symbol=pending.symbol,
            side=pending.side,
            quantity=order.filled_quantity,
            entry_price=order.average_price,
            stop_price=pending.stop_price,
            target_price=pending.target_price,
            opened_at=now,
            fees_paid=order.fee,
            initial_stop_price=pending.stop_price,
            entry_reason=pending.reason,
            regime_at_entry=pending.regime,
            features_at_entry=pending.features,
            client_id=pending.client_id,
        )
        self.portfolio.open_position(position)
        self.risk.register_entry(pending.symbol, now)
        self._place_protective_orders(position)
        state = self.states.get(pending.symbol)
        if state is not None:
            state.pending_entry = None
        self._log_event(
            "info", "order",
            f"opened {pending.side.value} {pending.symbol} "
            f"qty={position.quantity:.8g} @ {position.entry_price:.6g} "
            f"stop={position.stop_price:.6g} target={position.target_price:.6g}",
            reason=pending.reason,
        )

    def _settle_pending_entry(self, symbol: str, now: pd.Timestamp) -> None:
        """Adopt, or cancel, an entry order submitted on an earlier cycle.

        A limit entry is only valid for the bar that produced it: the setup it
        was based on has expired by the next bar. Anything that filled is
        adopted (and immediately given a protective stop); anything still
        resting is cancelled.
        """
        state = self.states.get(symbol)
        if state is None or state.pending_entry is None:
            return
        pending = state.pending_entry

        try:
            order = self.exchange.fetch_order(pending.order_id, symbol)
        except ExchangeError as exc:
            self._log_event("warning", "order",
                            f"{symbol}: cannot read pending entry {pending.order_id}: {exc}")
            return

        if order.filled_quantity > 0 and not self.portfolio.has_position(symbol):
            if order.status.is_open:  # partial fill - stop chasing the remainder
                try:
                    self.exchange.cancel_order(order.id, symbol)
                except ExchangeError:
                    pass
                self._log_event(
                    "info", "order",
                    f"{symbol}: entry partially filled "
                    f"({order.filled_quantity:.8g}/{order.quantity:.8g}); "
                    f"remainder cancelled",
                )
            self._adopt_entry(pending, order, now)
            return

        if order.status.is_open and state.last_bar is not None \
                and state.last_bar > pending.submitted_bar:
            try:
                self.exchange.cancel_order(order.id, symbol)
                self._log_event("info", "order",
                                f"{symbol}: unfilled entry cancelled (setup expired)")
            except ExchangeError as exc:
                self._log_event("warning", "order",
                                f"{symbol}: could not cancel stale entry: {exc}")
                return
        if not order.status.is_open:
            state.pending_entry = None

    def _place_protective_orders(self, position: Position) -> None:
        """Put the stop on the exchange so protection survives a bot outage."""
        if not self.config.live.place_exchange_stops:
            return
        try:
            stop_order = self.exchange.create_order(
                position.symbol,
                position.side.opposite,
                OrderType.STOP_MARKET,
                position.quantity,
                stop_price=position.stop_price,
                client_id=f"{position.client_id}-stop",
                reduce_only=True,
            )
            position.stop_order_id = stop_order.id
            if self.database is not None:
                self.database.record_order(self.run_id, stop_order)
        except ExchangeError as exc:
            self._log_event(
                "error", "order",
                f"{position.symbol}: FAILED to place protective stop ({exc}); "
                f"position is protected by the bot-side stop only",
            )

    # -- exits ---------------------------------------------------------------------
    def _protective_order_filled(self, symbol: str, now: pd.Timestamp) -> bool:
        """Detect a protective order that the venue already executed.

        An exchange-side stop can fill while the bot is between cycles (or was
        offline entirely - that is the whole point of placing it). If that fill
        is not noticed, the bot still believes it holds the position and sends
        its own exit order, which does not close anything: it opens an equal
        position on the opposite side. Reconciliation then reports a phantom
        holding and trading halts.

        So: check the protective orders first, and if one filled, book the exit
        from that fill instead of sending anything.
        """
        position = self.portfolio.positions.get(symbol)
        if position is None:
            return False

        for order_id, label in (
            (position.stop_order_id, "stop_exchange"),
            (position.target_order_id, "target_exchange"),
        ):
            if not order_id:
                continue
            try:
                order = self.exchange.fetch_order(order_id, symbol)
            except ExchangeError as exc:
                self._log_event("warning", "order",
                                f"{symbol}: could not read protective order {order_id}: {exc}")
                continue
            if order.filled_quantity <= 0:
                continue

            # Cancel the sibling so it cannot fire against a flat book.
            for sibling in (position.stop_order_id, position.target_order_id):
                if sibling and sibling != order_id:
                    try:
                        self.exchange.cancel_order(sibling, symbol)
                    except ExchangeError:
                        pass

            fill_price = order.average_price or position.stop_price
            self._book_exit(symbol, fill_price, order.fee, label, now)
            self._log_event(
                "info", "order",
                f"{symbol}: exchange-side {label} filled at {fill_price:.6g}; "
                f"position closed without sending an exit order",
            )
            return True
        return False

    def _book_exit(
        self, symbol: str, exit_price: float, fee: float, reason: str, now: pd.Timestamp
    ) -> None:
        """Record a closed trade locally. The single accounting path for exits."""
        position = self.portfolio.positions.get(symbol)
        if position is None:
            return
        equity_before = self.portfolio.equity(self._current_prices())
        trade = self.portfolio.close_position(
            symbol,
            exit_price=exit_price,
            exit_time=now,
            fee=fee,
            slippage_cost=0.0,
            reason=reason,
            equity_before=equity_before,
        )
        self.risk.register_exit(trade)
        state = self.states.get(symbol)
        if state is not None:
            from meanrev.data.timeframes import timeframe_to_seconds

            step = timeframe_to_seconds(self.config.timeframes.execution)
            state.cooldown_until = now + pd.Timedelta(
                seconds=step * self.config.entry.cooldown_bars_after_exit
            )
        if self.database is not None:
            self.database.record_trade(self.run_id, trade.to_row(),
                                       timeframe=self.config.timeframes.execution)
        self._log_event(
            "info", "order",
            f"closed {symbol} ({reason}) pnl={trade.net_pnl:+.2f} R={trade.r_multiple:+.2f}",
        )

    def _manage_position(self, symbol: str, now: pd.Timestamp) -> None:
        if self._protective_order_filled(symbol, now):
            return
        position = self.portfolio.positions.get(symbol)
        state = self.states.get(symbol)
        if position is None or state is None or state.features is None or state.features.empty:
            return

        last = state.features.iloc[-1]
        price = float(last["close"])
        if not np.isfinite(price):
            return
        position.update_excursions(float(last["high"]), float(last["low"]))

        reason: str | None = None
        if position.side is Side.LONG and price <= position.stop_price:
            reason = "stop"
        elif position.side is Side.SHORT and price >= position.stop_price:
            reason = "stop"
        elif position.side is Side.LONG and price >= position.target_price:
            reason = "target"
        elif position.side is Side.SHORT and price <= position.target_price:
            reason = "target"
        else:
            bars = self._bars_since(position.opened_at, now)
            if self.config.exit.time_stop_bars and bars >= self.config.exit.time_stop_bars:
                reason = "time_stop"
            elif self.config.exit.exit_on_regime_invalid:
                assessment = classify(FeatureRow(now, last.to_dict()), self.config.regime)
                bad = (
                    assessment.regime is Regime.HIGH_VOLATILITY
                    or (assessment.regime is Regime.STRONG_BEAR and position.side is Side.LONG)
                    or (assessment.regime is Regime.STRONG_BULL and position.side is Side.SHORT)
                )
                if bad:
                    reason = f"regime_invalid:{assessment.regime.value}"

        if reason is None:
            return
        self.close_position(symbol, reason, now)

    def close_position(self, symbol: str, reason: str, now: pd.Timestamp | None = None) -> None:
        """Flatten a position and cancel its resting protective orders."""
        position = self.portfolio.positions.get(symbol)
        if position is None:
            return
        now = now or self.clock()

        for order_id in (position.stop_order_id, position.target_order_id):
            if order_id:
                try:
                    self.exchange.cancel_order(order_id, symbol)
                except ExchangeError as exc:
                    self._log_event("warning", "order",
                                    f"{symbol}: could not cancel {order_id}: {exc}")
        # The venue is the source of truth on whether anything is left to close.
        # Sending a "close" for a position the exchange no longer holds would
        # open the opposite side instead.
        quantity = position.quantity
        try:
            remote = {p.symbol: p for p in self.exchange.fetch_positions()}.get(symbol)
            if remote is None or abs(remote.quantity) <= 1e-12:
                self._book_exit(
                    symbol,
                    self._current_prices().get(symbol, position.entry_price),
                    0.0,
                    f"{reason}:already_flat",
                    now,
                )
                return
            quantity = min(quantity, abs(remote.quantity))
        except ExchangeError as exc:
            self._log_event("warning", "order",
                            f"{symbol}: could not verify position before exit: {exc}")

        try:
            order = self.exchange.create_order(
                symbol,
                position.side.opposite,
                OrderType.MARKET,
                quantity,
                client_id=f"{position.client_id}-exit-{int(now.value)}",
                reduce_only=True,
            )
        except ExchangeError as exc:
            self._log_event("critical", "order",
                            f"{symbol}: EXIT ORDER FAILED ({exc}); position still open")
            return

        exit_price = order.average_price or self._current_prices().get(symbol,
                                                                      position.entry_price)
        self._book_exit(symbol, exit_price, order.fee, reason, now)
        if self.database is not None:
            self.database.record_order(self.run_id, order)

    def flatten_all(self, reason: str = "manual_flatten") -> None:
        """Emergency shutdown: close everything, then stop the loop."""
        for symbol in list(self.portfolio.positions):
            self.close_position(symbol, reason)
        self.stop()

    # -- helpers -------------------------------------------------------------------
    def _bars_since(self, opened_at: pd.Timestamp, now: pd.Timestamp) -> int:
        from meanrev.data.timeframes import timeframe_to_seconds

        step = timeframe_to_seconds(self.config.timeframes.execution)
        return int(max((now - opened_at).total_seconds(), 0) // step)

    def _current_prices(self) -> dict[str, float]:
        prices: dict[str, float] = {}
        for symbol, state in self.states.items():
            if state.features is not None and len(state.features):
                value = float(state.features["close"].iloc[-1])
                if np.isfinite(value):
                    prices[symbol] = value
        return prices

    def _aggregate_health(self) -> MarketHealth:
        """Worst-case health across the traded symbols - one bad market gates all."""
        healths = [self.market_health(symbol) for symbol in self.symbols]
        if not healths:
            return MarketHealth(data_age_seconds=float("inf"), api_healthy=False)
        return MarketHealth(
            data_age_seconds=max(h.data_age_seconds for h in healths),
            spread_bps=_nanmax([h.spread_bps for h in healths]),
            book_depth_quote=_nanmin([h.book_depth_quote for h in healths]),
            quote_volume_24h=_nanmin([h.quote_volume_24h for h in healths]),
            atr_ratio=_nanmax([h.atr_ratio for h in healths]),
            bb_width_pct=_nanmax([h.bb_width_pct for h in healths]),
            recent_move_pct=_nanmax([abs(h.recent_move_pct) for h in healths]),
            clock_skew_ms=max((abs(h.clock_skew_ms) for h in healths), default=0.0),
            api_healthy=all(h.api_healthy for h in healths),
            reconciled=not self.reconciler.paused,
        )

    def _record_rejection(
        self, symbol: str, now: pd.Timestamp, code: str, detail: str, regime: str
    ) -> None:
        if self.database is not None:
            self.database.record_rejection(self.run_id, now, symbol, code, detail, regime)

    def _build_status(self, now: pd.Timestamp, gate_status, news_status) -> TraderStatus:
        prices = self._current_prices()
        equity = self.portfolio.equity(prices)
        unrealised = equity - self.portfolio.cash
        trades = self.portfolio.closed_trades
        wins = sum(1 for t in trades if t.net_pnl > 0)

        indicators: dict[str, dict[str, float]] = {}
        for symbol, state in self.states.items():
            if state.features is None or state.features.empty:
                continue
            last = state.features.iloc[-1]
            indicators[symbol] = {
                key: float(last.get(key, np.nan))
                for key in ("close", "bb_upper", "bb_mid", "bb_lower", "rsi", "atr",
                            "atr_pct", "adx", "zscore", "ema_trend", "bb_width_pct")
            }

        return TraderStatus(
            mode=self.config.mode.value,
            state=gate_status.state,
            equity=equity,
            cash=self.portfolio.cash,
            unrealised_pnl=unrealised,
            daily_pnl_pct=self.risk.daily_pnl_pct,
            weekly_pnl_pct=self.risk.weekly_pnl_pct,
            drawdown_pct=self.risk.drawdown_pct,
            open_positions=self.portfolio.open_count,
            trades_today=self.risk.trades_today,
            consecutive_losses=self.risk.consecutive_losses,
            gate_reasons=gate_status.blocking,
            gate_warnings=gate_status.warnings,
            news_status=news_status.reason if news_status else "disabled",
            regimes={s: st.regime.value for s, st in self.states.items()},
            symbols=tuple(self.symbols),
            last_update=now.isoformat(),
            win_rate_pct=100.0 * wins / len(trades) if trades else 0.0,
            realised_pnl=self.portfolio.realised_pnl,
            positions=[
                {
                    "symbol": s,
                    "side": p.side.value,
                    "quantity": p.quantity,
                    "entry_price": p.entry_price,
                    "stop_price": p.stop_price,
                    "target_price": p.target_price,
                    "unrealised_pnl": p.unrealised_pnl(prices.get(s, p.entry_price)),
                    "unrealised_r": p.unrealised_r(prices.get(s, p.entry_price)),
                    "bars_held": p.bars_held,
                    "regime_at_entry": p.regime_at_entry,
                }
                for s, p in self.portfolio.positions.items()
            ],
            indicators=indicators,
        )


def _nanmax(values: list[float]) -> float:
    finite = [v for v in values if np.isfinite(v)]
    return float(max(finite)) if finite else float("nan")


def _nanmin(values: list[float]) -> float:
    finite = [v for v in values if np.isfinite(v)]
    return float(min(finite)) if finite else float("nan")
