"""Live/paper trading loop integration tests.

Every scenario here is a failure mode that has emptied real accounts:
restarts that forget the daily loss limit, exits that get blocked by the same
gate that blocks entries, duplicate orders after a reconnect, and positions
left without a stop.
"""

from __future__ import annotations

import numpy as np
import pandas as pd
import pytest

from meanrev.config.schema import Mode, Side, default_config
from meanrev.data.synthetic import mean_reverting_series
from meanrev.database.store import Database
from meanrev.exchange.base import OrderType, PermanentExchangeError
from meanrev.exchange.paper import PaperExchange
from meanrev.live.trader import Trader
from meanrev.news.base import NewsEvent
from meanrev.news.manager import NewsFilter
from meanrev.risk.manager import RiskState
from meanrev.risk.portfolio import Position

SYMBOL = "BTC/USDT"


def live_config(**overrides):
    base = {
        "universe.symbols": [SYMBOL],
        "entry.rsi_oversold": 40.0,
        "entry.rsi_overbought": 60.0,
        "entry.zscore_long": -1.3,
        "entry.zscore_short": 1.3,
        "entry.min_net_edge_bps": 8.0,
        "regime.adx_range_max": 25.0,
        "backtest.initial_equity": 10_000.0,
    }
    base.update(overrides)
    return default_config().replace(**base)


class DrivenExchange(PaperExchange):
    """Paper exchange that replays a candle series under test control."""

    def __init__(self, candles: pd.DataFrame, **kwargs) -> None:
        super().__init__(**kwargs)
        self.series = candles
        self.cursor = len(candles) - 1
        self.load(SYMBOL, candles)
        self.advance(SYMBOL, candles.iloc[self.cursor], candles.index[self.cursor])

    def set_cursor(self, index: int) -> None:
        self.cursor = index
        self.advance(SYMBOL, self.series.iloc[index], self.series.index[index])


@pytest.fixture(scope="module")
def candles() -> pd.DataFrame:
    return mean_reverting_series(n=6_000, seed=42)


@pytest.fixture
def setup(candles, tmp_path):
    cfg = live_config()
    exchange = DrivenExchange(candles, initial_balance=10_000.0, costs=cfg.costs)
    db = Database(f"sqlite:///{tmp_path}/test.db")
    trader = Trader(cfg, exchange, database=db,
                    clock=lambda: exchange.now, run_id="test-run")
    return trader, exchange, db


# -- basic cycle -------------------------------------------------------------


def test_cycle_produces_a_status_snapshot(setup):
    trader, _, _ = setup
    status = trader.run_cycle()
    assert status.mode == Mode.PAPER.value
    assert status.state in (RiskState.GREEN, RiskState.YELLOW, RiskState.RED)
    assert status.equity == pytest.approx(10_000.0)
    assert SYMBOL in status.indicators
    assert status.last_update


def test_paper_mode_never_places_real_orders(setup):
    trader, exchange, _ = setup
    assert not exchange.is_live
    assert trader.config.mode is Mode.PAPER


def test_live_exchange_without_confirmation_is_refused(candles):
    class FakeLive(PaperExchange):
        @property
        def is_live(self) -> bool:
            return True

    exchange = FakeLive()
    exchange.advance(SYMBOL, candles.iloc[-1], candles.index[-1])
    with pytest.raises(PermanentExchangeError):
        Trader(live_config(), exchange)


# -- gating -------------------------------------------------------------------


def test_stale_data_blocks_new_entries(setup):
    trader, exchange, _ = setup
    exchange.faults.stale_data = True
    trader.clock = lambda: exchange.now + pd.Timedelta(hours=6)
    status = trader.run_cycle()
    assert status.state == RiskState.RED
    assert any("stale" in reason for reason in status.gate_reasons)


def test_api_outage_blocks_entries_but_does_not_crash(setup):
    trader, exchange, _ = setup
    exchange.faults.offline = True
    status = trader.run_cycle()
    assert status.state == RiskState.RED
    assert status.gate_reasons


def test_news_blackout_blocks_entries(setup, candles):
    trader, exchange, _ = setup
    news = NewsFilter(trader.config.news)
    news.load_events(
        [NewsEvent(timestamp=exchange.now, title="FOMC rate decision", impact="high")],
        at=exchange.now,
    )
    trader.news_filter = news
    status = trader.run_cycle()
    assert any("news blackout" in r for r in status.gate_reasons)
    assert trader.portfolio.open_count == 0


def test_missing_news_provider_fails_safe(setup):
    trader, _, _ = setup
    trader.news_filter = NewsFilter(trader.config.news, provider=None)
    status = trader.run_cycle()
    assert any("news" in r for r in status.gate_reasons)


def test_unreconciled_state_blocks_new_entries(setup):
    trader, exchange, _ = setup
    # An untracked exchange position forces a mismatch.
    exchange.create_order(SYMBOL, Side.LONG, OrderType.MARKET, 0.01)
    status = trader.run_cycle()
    assert trader.reconciler.paused
    assert status.state == RiskState.RED


def test_risk_halt_shows_as_red(setup):
    trader, exchange, _ = setup
    trader.risk.on_bar(exchange.now, 10_000.0)
    trader.risk.daily_halt = True
    trader.risk.halt_reasons.append("daily loss limit reached")
    status = trader.run_cycle()
    assert status.state == RiskState.RED


# -- position lifecycle ---------------------------------------------------------


def open_test_position(trader, exchange, *, stop=None, target=None) -> Position:
    price = float(exchange.current_bar[SYMBOL]["close"])
    order = exchange.create_order(SYMBOL, Side.LONG, OrderType.MARKET, 0.5)
    position = Position(
        symbol=SYMBOL, side=Side.LONG, quantity=order.filled_quantity,
        entry_price=order.average_price, stop_price=stop if stop else price * 0.97,
        target_price=target if target else price * 1.03,
        opened_at=exchange.now, fees_paid=order.fee, client_id="test-position",
        entry_reason="test", regime_at_entry="RANGE",
    )
    trader.portfolio.open_position(position)
    return position


def test_stop_exit_closes_the_position(setup):
    trader, exchange, db = setup
    position = open_test_position(trader, exchange)
    position.stop_price = float(exchange.current_bar[SYMBOL]["close"]) * 1.05  # already through
    trader.run_cycle()
    assert not trader.portfolio.has_position(SYMBOL)
    trades = db.load_trades("test-run")
    assert len(trades) == 1
    assert trades.iloc[0]["exit_reason"] == "stop"


def test_exits_are_not_blocked_by_the_gate(setup):
    """The most important safety property of the loop."""
    trader, exchange, _ = setup
    position = open_test_position(trader, exchange)
    position.stop_price = float(exchange.current_bar[SYMBOL]["close"]) * 1.05

    # Slam every gate shut.
    trader.risk.daily_halt = True
    trader.news_filter = NewsFilter(trader.config.news, provider=None)
    exchange.faults.stale_data = True

    trader.run_cycle()
    assert not trader.portfolio.has_position(SYMBOL)


def test_target_exit_is_recorded(setup):
    trader, exchange, db = setup
    price = float(exchange.current_bar[SYMBOL]["close"])
    position = open_test_position(trader, exchange, stop=price * 0.9, target=price * 0.99)
    trader.run_cycle()
    assert not trader.portfolio.has_position(SYMBOL)
    assert db.load_trades("test-run").iloc[0]["exit_reason"] == "target"


def test_time_stop_closes_a_stale_position(setup):
    trader, exchange, db = setup
    price = float(exchange.current_bar[SYMBOL]["close"])
    position = open_test_position(trader, exchange, stop=price * 0.5, target=price * 2.0)
    position.opened_at = exchange.now - pd.Timedelta(days=30)
    trader.run_cycle()
    assert not trader.portfolio.has_position(SYMBOL)
    assert db.load_trades("test-run").iloc[0]["exit_reason"] == "time_stop"


def test_protective_stop_is_placed_on_the_exchange(setup):
    trader, exchange, _ = setup
    position = open_test_position(trader, exchange)
    trader._place_protective_orders(position)
    stops = [o for o in exchange.fetch_open_orders(SYMBOL)
             if o.type is OrderType.STOP_MARKET]
    assert len(stops) == 1
    assert position.stop_order_id == stops[0].id


def test_flatten_all_closes_everything_and_stops(setup):
    trader, exchange, _ = setup
    open_test_position(trader, exchange)
    trader.flatten_all("emergency")
    assert trader.portfolio.open_count == 0
    assert not trader.running


def test_failed_exit_order_keeps_the_position_and_logs_critically(setup):
    trader, exchange, db = setup
    open_test_position(trader, exchange)
    exchange.faults.reject_next_order = True
    trader.close_position(SYMBOL, "test_exit")
    assert trader.portfolio.has_position(SYMBOL)  # still open - not silently dropped
    events = db.recent_events("test-run", limit=10)
    assert (events["level"] == "CRITICAL").any()


# -- restart / persistence ------------------------------------------------------


def test_restart_restores_risk_limits(candles, tmp_path):
    cfg = live_config()
    db = Database(f"sqlite:///{tmp_path}/state.db")
    exchange = DrivenExchange(candles, costs=cfg.costs)

    first = Trader(cfg, exchange, database=db, clock=lambda: exchange.now)
    # The first mark of a day establishes that day's starting equity, so the
    # loss has to happen after it.
    first.risk.on_bar(exchange.now, 10_000.0)
    first.risk.on_bar(exchange.now + pd.Timedelta(hours=1), 9_700.0)  # -3%
    first.risk.consecutive_losses = 2
    first.run_cycle()
    assert first.risk.daily_halt

    # A fresh process must not start with a clean slate.
    second = Trader(cfg, exchange, database=db, clock=lambda: exchange.now)
    assert second.risk.daily_halt
    assert second.risk.consecutive_losses == 2
    assert second.risk.peak_equity == pytest.approx(first.risk.peak_equity)


def test_duplicate_client_order_is_suppressed(setup):
    trader, exchange, db = setup
    client_id = "test-run-BTCUSDT-123-long"
    order = exchange.create_order(SYMBOL, Side.LONG, OrderType.MARKET, 0.01,
                                  client_id=client_id)
    db.record_order("test-run", order)
    assert db.has_client_order("test-run", client_id)
    assert not db.has_client_order("test-run", "other-id")


def test_run_forever_survives_an_unhandled_error(setup, monkeypatch):
    trader, _, db = setup

    def boom():
        raise RuntimeError("simulated catastrophe")

    monkeypatch.setattr(trader, "run_cycle", boom)
    monkeypatch.setattr(trader.config.live.__class__, "poll_seconds", 1, raising=False)
    trader.run_forever(max_cycles=1)
    assert trader.reconciler.paused  # entries paused rather than continuing blind
    events = db.recent_events(trader.run_id, limit=5)
    assert (events["level"] == "CRITICAL").any()


def test_equity_snapshots_are_persisted(setup):
    trader, _, db = setup
    trader.run_cycle()
    curve = db.load_equity("test-run")
    assert len(curve) >= 1
    assert curve.iloc[-1] == pytest.approx(10_000.0, rel=1e-6)


def test_status_reports_positions_and_indicators(setup):
    trader, exchange, _ = setup
    open_test_position(trader, exchange)
    status = trader.run_cycle()
    if status.positions:  # the position may have exited during the cycle
        entry = status.positions[0]
        assert {"symbol", "side", "quantity", "stop_price", "unrealised_pnl"} <= set(entry)
    assert np.isfinite(status.indicators[SYMBOL]["rsi"])


# -- exchange-side protective orders ------------------------------------------


def test_exchange_side_stop_fill_is_detected_not_duplicated(setup):
    """A stop that the venue already filled must close the position locally.

    Regression test: without this, the bot sends its own exit for a position the
    exchange no longer holds, which opens an equal position on the OPPOSITE
    side and then trips reconciliation.
    """
    trader, exchange, db = setup
    price = float(exchange.current_bar[SYMBOL]["close"])
    position = open_test_position(trader, exchange, stop=price * 0.98, target=price * 1.10)
    trader._place_protective_orders(position)
    assert position.stop_order_id

    # Price trades through the stop: the venue fills it while the bot is idle.
    low_bar = exchange.current_bar[SYMBOL].copy()
    low_bar["low"] = price * 0.95
    low_bar["close"] = price * 0.96
    exchange.advance(SYMBOL, low_bar, exchange.now + pd.Timedelta(minutes=15))
    assert SYMBOL not in exchange.positions        # venue is flat

    trader.run_cycle()

    assert not trader.portfolio.has_position(SYMBOL)
    assert SYMBOL not in exchange.positions        # no phantom opposite position
    trades = db.load_trades("test-run")
    assert len(trades) == 1
    assert trades.iloc[0]["exit_reason"] == "stop_exchange"


def test_closing_an_already_flat_position_sends_no_order(setup):
    trader, exchange, db = setup
    open_test_position(trader, exchange)
    exchange.positions.clear()  # venue flat, local view stale
    before = len(exchange.orders)

    trader.close_position(SYMBOL, "manual")

    assert not trader.portfolio.has_position(SYMBOL)
    assert len(exchange.orders) == before  # nothing submitted
    assert "already_flat" in db.load_trades("test-run").iloc[0]["exit_reason"]


def test_sibling_protective_order_is_cancelled_on_fill(setup):
    trader, exchange, _ = setup
    price = float(exchange.current_bar[SYMBOL]["close"])
    position = open_test_position(trader, exchange, stop=price * 0.98, target=price * 1.02)
    trader._place_protective_orders(position)
    target = exchange.create_order(SYMBOL, Side.SHORT, OrderType.TAKE_PROFIT,
                                   position.quantity, stop_price=position.target_price,
                                   reduce_only=True)
    position.target_order_id = target.id

    low_bar = exchange.current_bar[SYMBOL].copy()
    low_bar["low"] = price * 0.95
    low_bar["close"] = price * 0.96
    exchange.advance(SYMBOL, low_bar, exchange.now + pd.Timedelta(minutes=15))
    trader.run_cycle()

    assert exchange.fetch_order(target.id, SYMBOL).status.is_done


# -- pending entry orders ------------------------------------------------------


def test_resting_entry_order_is_tracked_and_adopted_when_it_fills(setup):
    """A limit entry that fills later must become a tracked, protected position.

    Regression test: an untracked resting order that fills leaves the account
    holding a position with no stop, invisible to every risk limit.
    """
    trader, exchange, _ = setup
    state = trader.states[SYMBOL]
    price = float(exchange.current_bar[SYMBOL]["close"])
    order = exchange.create_order(SYMBOL, Side.LONG, OrderType.LIMIT, 0.5,
                                  price=price * 0.98, client_id="pending-1")
    assert order.filled_quantity == 0

    from meanrev.live.trader import PendingEntry

    state.pending_entry = PendingEntry(
        order_id=order.id, client_id="pending-1", symbol=SYMBOL, side=Side.LONG,
        stop_price=price * 0.95, target_price=price * 1.02, reason="test",
        regime="RANGE", features={}, submitted_at=exchange.now,
        submitted_bar=exchange.now,
    )

    # Price trades through the limit: the venue fills it between cycles.
    bar = exchange.current_bar[SYMBOL].copy()
    bar["low"] = price * 0.97
    exchange.advance(SYMBOL, bar, exchange.now + pd.Timedelta(minutes=15))

    trader._settle_pending_entry(SYMBOL, exchange.now)

    assert trader.portfolio.has_position(SYMBOL)
    position = trader.portfolio.positions[SYMBOL]
    assert position.stop_price == pytest.approx(price * 0.95)
    assert position.stop_order_id is not None      # protected immediately
    assert state.pending_entry is None
    assert trader.risk.trades_today == 1           # counted against the daily limit


def test_unfilled_entry_order_is_cancelled_when_its_bar_passes(setup):
    trader, exchange, _ = setup
    state = trader.states[SYMBOL]
    price = float(exchange.current_bar[SYMBOL]["close"])
    order = exchange.create_order(SYMBOL, Side.LONG, OrderType.LIMIT, 0.5,
                                  price=price * 0.5, client_id="pending-2")

    from meanrev.live.trader import PendingEntry

    submitted_bar = exchange.now
    state.pending_entry = PendingEntry(
        order_id=order.id, client_id="pending-2", symbol=SYMBOL, side=Side.LONG,
        stop_price=price * 0.4, target_price=price * 1.02, reason="test",
        regime="RANGE", features={}, submitted_at=submitted_bar,
        submitted_bar=submitted_bar,
    )
    state.last_bar = submitted_bar + pd.Timedelta(minutes=15)  # a new bar closed

    trader._settle_pending_entry(SYMBOL, exchange.now)

    assert exchange.fetch_order(order.id, SYMBOL).status.is_done
    assert not trader.portfolio.has_position(SYMBOL)


def test_no_second_entry_while_one_is_pending(setup):
    trader, exchange, _ = setup
    state = trader.states[SYMBOL]
    from meanrev.live.trader import PendingEntry

    state.pending_entry = PendingEntry(
        order_id="x", client_id="c", symbol=SYMBOL, side=Side.LONG, stop_price=1.0,
        target_price=2.0, reason="", regime="RANGE", features={},
        submitted_at=exchange.now, submitted_bar=exchange.now,
    )
    assert trader._try_enter(SYMBOL, exchange.now, None) is False


def test_paper_replay_stays_reconciled_over_many_cycles(candles, tmp_path):
    """End-to-end: hundreds of cycles must not produce a phantom position."""
    cfg = live_config()
    exchange = PaperExchange(initial_balance=10_000.0, costs=cfg.costs)
    exchange.load(SYMBOL, candles)
    db = Database(f"sqlite:///{tmp_path}/replay.db")
    trader = Trader(cfg, exchange, database=db, clock=lambda: exchange.now,
                    run_id="replay")

    for i in range(len(candles) - 400, len(candles)):
        exchange.advance(SYMBOL, candles.iloc[i], candles.index[i])
        trader.run_cycle()

    assert not trader.reconciler.paused, trader.reconciler.last_result.describe()
    # Local and venue views agree at the end of the replay.
    remote = {p.symbol: p.quantity for p in exchange.fetch_positions()}
    local = {s: p.quantity for s, p in trader.portfolio.positions.items()}
    assert set(remote) == set(local)
    for symbol, qty in remote.items():
        assert local[symbol] == pytest.approx(qty, rel=1e-6)
