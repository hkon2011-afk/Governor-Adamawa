"""Persistence tests: trades, rejections, orders, equity and state recovery."""

from __future__ import annotations

import pandas as pd
import pytest

from meanrev.backtest.engine import BacktestEngine
from meanrev.config.schema import Side, default_config
from meanrev.data.synthetic import mean_reverting_series
from meanrev.database.store import Database
from meanrev.exchange.base import Order, OrderStatus, OrderType
from meanrev.monitoring.logging_setup import RedactingFilter


@pytest.fixture
def db(tmp_path) -> Database:
    return Database(f"sqlite:///{tmp_path}/test.db")


def sample_trade() -> dict:
    return {
        "symbol": "BTC/USDT", "side": "long", "quantity": 0.01,
        "entry_time": pd.Timestamp("2024-01-01 00:00", tz="UTC"),
        "exit_time": pd.Timestamp("2024-01-01 04:00", tz="UTC"),
        "entry_price": 42_000.0, "exit_price": 42_500.0, "stop_price": 41_000.0,
        "target_price": 42_600.0, "gross_pnl": 5.0, "fees": 0.4, "slippage_cost": 0.1,
        "net_pnl": 4.6, "r_multiple": 0.46, "bars_held": 16, "holding_hours": 4.0,
        "regime_at_entry": "RANGE", "entry_reason": "band touch + RSI",
        "exit_reason": "target", "equity_before": 10_000.0, "equity_after": 10_004.6,
        "max_favourable": 6.0, "max_adverse": -2.0, "legs": 1,
        "f_rsi": 28.4, "f_atr": 350.0, "f_adx": 17.2, "f_zscore": -2.1,
        "f_bb_lower": 41_900.0, "f_bb_mid": 42_600.0,
    }


def test_schema_is_created_and_idempotent(db, tmp_path):
    db.migrate()
    tables = {
        row["name"] for row in db._conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table'"
        )
    }
    assert {"runs", "trades", "rejections", "orders", "equity_snapshots",
            "bot_state", "events", "reconciliations"} <= tables


def test_trade_roundtrip_preserves_the_indicator_snapshot(db):
    db.start_run("run-1", "backtest", default_config().to_dict())
    db.record_trade("run-1", sample_trade(), timeframe="15m")
    stored = db.load_trades("run-1")
    assert len(stored) == 1
    row = stored.iloc[0]
    assert row["symbol"] == "BTC/USDT"
    assert row["net_pnl"] == pytest.approx(4.6)
    assert row["rsi"] == pytest.approx(28.4)      # snapshot promoted to a column
    assert row["adx"] == pytest.approx(17.2)
    assert row["exit_reason"] == "target"
    assert "bb_mid" in row["features_json"]


def test_rejections_are_recorded_and_summarised(db):
    db.start_run("run-2", "backtest", default_config().to_dict())
    for code in ("rsi", "rsi", "regime", "news_blackout"):
        db.record_rejection("run-2", pd.Timestamp("2024-01-01", tz="UTC"),
                            "BTC/USDT", code, "detail", "RANGE")
    summary = db.rejection_summary("run-2")
    assert summary.iloc[0]["code"] == "rsi"
    assert summary.iloc[0]["count"] == 2


def test_backtest_artifacts_persist_end_to_end(db):
    cfg = default_config().replace(**{
        "entry.rsi_oversold": 40.0, "entry.rsi_overbought": 60.0,
        "entry.zscore_long": -1.3, "entry.zscore_short": 1.3,
        "entry.min_net_edge_bps": 8.0, "regime.adx_range_max": 25.0,
    })
    result = BacktestEngine(cfg).run(mean_reverting_series(n=12_000, seed=42),
                                     symbol="BTC/USDT")
    db.start_run("run-3", "backtest", cfg.to_dict(), symbols=result.symbols)
    written = db.record_trades_frame("run-3", result.trades, timeframe="15m")
    db.record_rejections_frame("run-3", result.rejections)
    db.finish_run("run-3")

    assert written == len(result.trades)
    assert len(db.load_trades("run-3")) == len(result.trades)
    assert not db.rejection_summary("run-3").empty


def test_order_recording_and_duplicate_detection(db):
    db.start_run("run-4", "paper", default_config().to_dict())
    order = Order(id="x1", client_id="c1", symbol="BTC/USDT", side=Side.LONG,
                  type=OrderType.MARKET, quantity=0.01, status=OrderStatus.FILLED,
                  filled_quantity=0.01, average_price=42_000.0, fee=0.4,
                  created_at=pd.Timestamp("2024-01-01", tz="UTC"))
    db.record_order("run-4", order)
    assert db.has_client_order("run-4", "c1")
    assert not db.has_client_order("run-4", "c2")
    # Re-recording the same client id must not raise (idempotent upsert).
    db.record_order("run-4", order)


def test_equity_snapshots_load_as_a_timeseries(db):
    db.start_run("run-5", "paper", default_config().to_dict())
    for i in range(5):
        db.record_equity("run-5", pd.Timestamp("2024-01-01", tz="UTC")
                         + pd.Timedelta(minutes=15 * i), 10_000.0 + i)
    curve = db.load_equity("run-5")
    assert len(curve) == 5
    assert curve.index.is_monotonic_increasing
    assert curve.iloc[-1] == pytest.approx(10_004.0)


def test_bot_state_survives_a_reopen(tmp_path):
    url = f"sqlite:///{tmp_path}/state.db"
    first = Database(url)
    first.save_state("risk_state:paper", {"equity": 9_500.0, "daily_halt": True})
    first.close()

    second = Database(url)
    restored = second.load_state("risk_state:paper")
    assert restored["equity"] == 9_500.0
    assert restored["daily_halt"] is True
    assert second.load_state("missing") is None


def test_events_and_reconciliations_are_logged(db):
    db.start_run("run-6", "paper", default_config().to_dict())
    db.log_event("run-6", "warning", "gate", "spread too wide", {"spread_bps": 42.0})
    db.record_reconciliation("run-6", "mismatch", {"BTC/USDT": 1.0}, [],
                             ["quantity mismatch"])
    events = db.recent_events("run-6")
    assert len(events) == 1
    assert events.iloc[0]["category"] == "gate"
    assert "42.0" in events.iloc[0]["payload_json"]


def test_postgres_url_is_rejected_with_guidance(tmp_path):
    with pytest.raises(NotImplementedError) as exc:
        Database("postgresql://user@host/db")
    assert "schema.sql" in str(exc.value)


# -- logging redaction ------------------------------------------------------------


def test_credentials_are_redacted_from_logs():
    import logging

    filt = RedactingFilter()
    record = logging.LogRecord(
        "test", logging.INFO, __file__, 1,
        "connecting with api_key=AKIAIOSFODNN7EXAMPLE and secret: wJalrXUtnFEMI", (), None,
    )
    filt.filter(record)
    assert "AKIAIOSFODNN7EXAMPLE" not in record.msg
    assert "wJalrXUtnFEMI" not in record.msg
    assert "REDACTED" in record.msg


def test_long_keylike_strings_are_redacted_anywhere():
    import logging

    filt = RedactingFilter()
    token = "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8s9t0"
    record = logging.LogRecord("t", logging.INFO, __file__, 1,
                               f"response included {token}", (), None)
    filt.filter(record)
    assert token not in record.msg
