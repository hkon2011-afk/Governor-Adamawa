"""Exchange-layer tests: order semantics, failure handling and reconciliation."""

from __future__ import annotations

import pandas as pd
import pytest

from meanrev.config.schema import CostConfig, Mode, Side, default_config
from meanrev.exchange.base import (
    OrderBookSnapshot,
    OrderStatus,
    OrderType,
    PermanentExchangeError,
    TemporaryExchangeError,
    Ticker,
)
from meanrev.exchange.ccxt_exchange import CcxtExchange, _classify, _precision_to_step
from meanrev.exchange.paper import PaperExchange
from meanrev.live.reconcile import Reconciler
from meanrev.risk.portfolio import Portfolio, Position
from meanrev.risk.sizing import SymbolLimits
from meanrev.strategy.universe import screen_symbol

SYMBOL = "BTC/USDT"


def bar(open_=100.0, high=101.0, low=99.0, close=100.0, volume=10.0) -> pd.Series:
    return pd.Series({"open": open_, "high": high, "low": low, "close": close,
                      "volume": volume})


@pytest.fixture
def exchange() -> PaperExchange:
    ex = PaperExchange(initial_balance=10_000.0, costs=CostConfig())
    ex.advance(SYMBOL, bar(), pd.Timestamp("2024-01-01", tz="UTC"))
    return ex


# -- paper exchange semantics -------------------------------------------------


def test_market_order_fills_immediately_with_costs(exchange):
    order = exchange.create_order(SYMBOL, Side.LONG, OrderType.MARKET, 1.0)
    assert order.status is OrderStatus.FILLED
    assert order.filled_quantity == pytest.approx(1.0)
    assert order.average_price > 100.0  # slippage + half spread against us
    assert order.fee > 0


def test_limit_order_rests_until_price_trades_through(exchange):
    order = exchange.create_order(SYMBOL, Side.LONG, OrderType.LIMIT, 1.0, price=95.0)
    assert order.status is OrderStatus.NEW

    exchange.advance(SYMBOL, bar(low=97.0), pd.Timestamp("2024-01-01 00:15", tz="UTC"))
    assert exchange.fetch_order(order.id, SYMBOL).status is OrderStatus.NEW

    exchange.advance(SYMBOL, bar(low=94.0), pd.Timestamp("2024-01-01 00:30", tz="UTC"))
    assert exchange.fetch_order(order.id, SYMBOL).status is OrderStatus.FILLED


def test_stop_order_triggers_and_fills_worse_than_the_trigger(exchange):
    exchange.create_order(SYMBOL, Side.LONG, OrderType.MARKET, 1.0)
    stop = exchange.create_order(SYMBOL, Side.SHORT, OrderType.STOP_MARKET, 1.0,
                                 stop_price=95.0, reduce_only=True)
    exchange.advance(SYMBOL, bar(low=94.0, close=94.5),
                     pd.Timestamp("2024-01-01 00:15", tz="UTC"))
    filled = exchange.fetch_order(stop.id, SYMBOL)
    assert filled.status is OrderStatus.FILLED
    assert filled.average_price < 95.0  # sold below the trigger


def test_order_without_required_price_is_rejected(exchange):
    with pytest.raises(PermanentExchangeError):
        exchange.create_order(SYMBOL, Side.LONG, OrderType.LIMIT, 1.0)
    with pytest.raises(PermanentExchangeError):
        exchange.create_order(SYMBOL, Side.SHORT, OrderType.STOP_MARKET, 1.0)


def test_order_below_exchange_minimum_is_rejected():
    ex = PaperExchange(limits={SYMBOL: SymbolLimits(SYMBOL, min_qty=0.001,
                                                    min_notional=10.0)})
    ex.advance(SYMBOL, bar(), pd.Timestamp("2024-01-01", tz="UTC"))
    with pytest.raises(PermanentExchangeError):
        ex.create_order(SYMBOL, Side.LONG, OrderType.MARKET, 0.0001)


def test_injected_rejection_and_outage_are_surfaced(exchange):
    exchange.faults.reject_next_order = True
    with pytest.raises(PermanentExchangeError):
        exchange.create_order(SYMBOL, Side.LONG, OrderType.MARKET, 1.0)
    # The fault is one-shot.
    assert exchange.create_order(SYMBOL, Side.LONG, OrderType.MARKET, 1.0)

    exchange.faults.offline = True
    with pytest.raises(TemporaryExchangeError):
        exchange.fetch_ticker(SYMBOL)
    with pytest.raises(TemporaryExchangeError):
        exchange.fetch_balance()


def test_partial_fill_is_represented(exchange):
    exchange.faults.partial_fill_ratio = 0.5
    order = exchange.create_order(SYMBOL, Side.LONG, OrderType.MARKET, 2.0)
    assert order.status is OrderStatus.PARTIALLY_FILLED
    assert order.filled_quantity == pytest.approx(1.0)
    assert order.remaining == pytest.approx(1.0)


def test_position_flips_and_realises_pnl(exchange):
    exchange.create_order(SYMBOL, Side.LONG, OrderType.MARKET, 1.0)
    exchange.advance(SYMBOL, bar(open_=110.0, high=111.0, low=109.0, close=110.0),
                     pd.Timestamp("2024-01-01 00:15", tz="UTC"))
    exchange.create_order(SYMBOL, Side.SHORT, OrderType.MARKET, 1.0, reduce_only=True)
    assert SYMBOL not in exchange.positions
    assert exchange.realised_pnl > 0


def test_cancel_is_idempotent(exchange):
    order = exchange.create_order(SYMBOL, Side.LONG, OrderType.LIMIT, 1.0, price=90.0)
    cancelled = exchange.cancel_order(order.id, SYMBOL)
    assert cancelled.status is OrderStatus.CANCELED
    assert exchange.cancel_order(order.id, SYMBOL).status is OrderStatus.CANCELED
    with pytest.raises(PermanentExchangeError):
        exchange.cancel_order("nope", SYMBOL)


def test_stale_data_fault_is_visible_in_the_ticker(exchange):
    exchange.faults.stale_data = True
    ticker = exchange.fetch_ticker(SYMBOL)
    assert (exchange.now - ticker.timestamp).total_seconds() > 600


def test_paper_exchange_is_never_live(exchange):
    assert exchange.is_live is False


# -- ticker / order book helpers -------------------------------------------------


def test_spread_and_depth_calculations():
    ticker = Ticker(SYMBOL, bid=99.95, ask=100.05, last=100.0,
                    timestamp=pd.Timestamp("2024-01-01", tz="UTC"))
    assert ticker.mid == pytest.approx(100.0)
    assert ticker.spread_bps == pytest.approx(10.0)

    book = OrderBookSnapshot(
        SYMBOL,
        bids=[(99.0, 1.0), (98.0, 2.0)],
        asks=[(101.0, 1.0), (102.0, 2.0)],
        timestamp=pd.Timestamp("2024-01-01", tz="UTC"),
    )
    assert book.depth_quote() == pytest.approx(min(99.0 + 196.0, 101.0 + 204.0))
    assert book.expected_slippage_bps(50.0, Side.LONG) == pytest.approx(0.0)
    deep = book.expected_slippage_bps(200.0, Side.LONG)
    assert deep > 0
    assert book.expected_slippage_bps(1e9, Side.LONG) == float("inf")


# -- universe screening -----------------------------------------------------------


def test_liquid_symbol_passes_the_screen():
    cfg = default_config().universe
    assessment = screen_symbol(
        SYMBOL, cfg, quote_volume_24h=1e9, spread_bps=1.0, depth_quote=1e6,
        expected_slippage_bps=2.0, atr_pct=0.8,
    )
    assert assessment.eligible and assessment.score > 0


@pytest.mark.parametrize(
    "kwargs,expected",
    [
        ({"quote_volume_24h": 1e5}, "volume"),
        ({"spread_bps": 50.0}, "spread"),
        ({"depth_quote": 1.0}, "depth"),
        ({"expected_slippage_bps": 100.0}, "slippage"),
        ({"atr_pct": 0.01}, "ATR"),
        ({"atr_pct": 25.0}, "ATR"),
    ],
)
def test_illiquid_or_unsuitable_symbols_are_refused(kwargs, expected):
    cfg = default_config().universe
    base = dict(quote_volume_24h=1e9, spread_bps=1.0, depth_quote=1e6,
                expected_slippage_bps=2.0, atr_pct=0.8)
    base.update(kwargs)
    assessment = screen_symbol(SYMBOL, cfg, **base)
    assert not assessment.eligible
    assert any(expected in reason for reason in assessment.reasons)


# -- reconciliation -------------------------------------------------------------------


def make_position(symbol=SYMBOL, qty=1.0) -> Position:
    return Position(symbol=symbol, side=Side.LONG, quantity=qty, entry_price=100.0,
                    stop_price=95.0, target_price=105.0,
                    opened_at=pd.Timestamp("2024-01-01", tz="UTC"))


def test_reconciliation_reports_ok_when_states_agree(exchange):
    exchange.create_order(SYMBOL, Side.LONG, OrderType.MARKET, 1.0)
    portfolio = Portfolio(initial_equity=10_000.0)
    portfolio.open_position(make_position())

    result = Reconciler(exchange).reconcile(portfolio)
    assert result.ok
    assert "reconciled" in result.describe()


def test_reconciliation_detects_a_position_missing_on_the_exchange(exchange):
    portfolio = Portfolio(initial_equity=10_000.0)
    portfolio.open_position(make_position())

    reconciler = Reconciler(exchange)
    result = reconciler.reconcile(portfolio)
    assert not result.ok
    assert "not present on exchange" in result.discrepancies[0]
    assert reconciler.paused                       # new entries are blocked
    assert not portfolio.has_position(SYMBOL)      # exchange view wins


def test_reconciliation_adopts_an_untracked_exchange_position(exchange):
    exchange.create_order(SYMBOL, Side.LONG, OrderType.MARKET, 2.0)
    portfolio = Portfolio(initial_equity=10_000.0)

    result = Reconciler(exchange).reconcile(portfolio)
    assert not result.ok
    assert portfolio.has_position(SYMBOL)
    assert portfolio.positions[SYMBOL].quantity == pytest.approx(2.0)
    assert "adopted" in portfolio.positions[SYMBOL].entry_reason
    assert SYMBOL in result.unprotected  # caller must place a stop immediately


def test_reconciliation_detects_quantity_drift(exchange):
    exchange.create_order(SYMBOL, Side.LONG, OrderType.MARKET, 1.5)
    portfolio = Portfolio(initial_equity=10_000.0)
    portfolio.open_position(make_position(qty=1.0))

    result = Reconciler(exchange).reconcile(portfolio)
    assert any("quantity mismatch" in d for d in result.discrepancies)
    assert portfolio.positions[SYMBOL].quantity == pytest.approx(1.5)


def test_reconciliation_failure_pauses_trading(exchange):
    exchange.faults.offline = True
    reconciler = Reconciler(exchange)
    result = reconciler.reconcile(Portfolio(initial_equity=10_000.0))
    assert result.status == "error"
    assert reconciler.paused
    assert "reconciliation failed" in result.describe()


def test_resume_requires_an_acknowledging_identity(exchange):
    reconciler = Reconciler(exchange)
    reconciler.paused = True
    with pytest.raises(ValueError):
        reconciler.resume(acknowledged_by="")
    reconciler.resume(acknowledged_by="operator")
    assert not reconciler.paused


def test_unprotected_positions_are_reported(exchange):
    exchange.create_order(SYMBOL, Side.LONG, OrderType.MARKET, 1.0)
    portfolio = Portfolio(initial_equity=10_000.0)
    portfolio.open_position(make_position())

    result = Reconciler(exchange).reconcile(portfolio)
    assert SYMBOL in result.unprotected

    exchange.create_order(SYMBOL, Side.SHORT, OrderType.STOP_MARKET, 1.0,
                          stop_price=95.0, reduce_only=True)
    result2 = Reconciler(exchange).reconcile(portfolio)
    assert SYMBOL not in result2.unprotected


# -- ccxt adapter (no network) ------------------------------------------------------


def test_live_orders_are_refused_without_explicit_confirmation():
    cfg = default_config()  # paper mode
    exchange = CcxtExchange(cfg, client=object())
    with pytest.raises(PermanentExchangeError) as exc:
        exchange.create_order(SYMBOL, Side.LONG, OrderType.MARKET, 1.0)
    assert "refusing to submit a real order" in str(exc.value)
    assert not exchange.is_live


def test_error_classification_splits_retryable_from_fatal():
    class NetworkError(Exception):
        pass

    class InsufficientFunds(Exception):
        pass

    class Weird(Exception):
        pass

    assert isinstance(_classify(NetworkError("blip")), TemporaryExchangeError)
    assert isinstance(_classify(InsufficientFunds("no")), PermanentExchangeError)
    assert isinstance(_classify(TimeoutError("slow")), TemporaryExchangeError)
    assert not isinstance(_classify(Weird("?")), (TemporaryExchangeError,
                                                  PermanentExchangeError))


def test_retry_backoff_retries_temporary_errors_then_succeeds(monkeypatch):
    cfg = default_config().replace(**{"exchange.max_retries": 3,
                                      "exchange.retry_backoff_s": 0.0})
    exchange = CcxtExchange(cfg, client=object())
    calls = {"n": 0}

    class NetworkError(Exception):
        pass

    def flaky():
        calls["n"] += 1
        if calls["n"] < 3:
            raise NetworkError("blip")
        return "ok"

    assert exchange._call(flaky) == "ok"
    assert calls["n"] == 3


def test_permanent_errors_are_not_retried():
    cfg = default_config().replace(**{"exchange.max_retries": 3,
                                      "exchange.retry_backoff_s": 0.0})
    exchange = CcxtExchange(cfg, client=object())
    calls = {"n": 0}

    class BadSymbol(Exception):
        pass

    def always_fails():
        calls["n"] += 1
        raise BadSymbol("no such market")

    with pytest.raises(PermanentExchangeError):
        exchange._call(always_fails)
    assert calls["n"] == 1


def test_precision_conversion_handles_both_ccxt_conventions():
    assert _precision_to_step(8) == pytest.approx(1e-8)     # decimal places
    assert _precision_to_step(0.001) == pytest.approx(0.001)  # tick size
    assert _precision_to_step(None) == pytest.approx(1e-8)


def test_live_exchange_requires_confirm_live_flag():
    cfg = default_config().replace(**{"mode": Mode.LIVE.value,
                                      "live.confirm_live": True})
    exchange = CcxtExchange(cfg, client=object())
    assert exchange.is_live
