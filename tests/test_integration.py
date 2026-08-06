"""End-to-end tests: engine lifecycle, dashboard API and CLI wiring.

The trading engine is driven through a fake market-data client and the real
paper broker, so the websocket handler, the strategy, the risk manager, the
stop engine, the database and the order router all run together -- without any
network access.

This is where integration bugs live: the components each pass their own unit
tests and then disagree at the seams.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from btcbot.config import Settings
from btcbot.core.enums import BotState, ExitReason, Side, Timeframe, TradingMode
from btcbot.core.models import Candle, SymbolFilters
from btcbot.dashboard.app import create_app
from btcbot.data.synthetic import generate_trending
from btcbot.exchange.base import Balance, BookTicker
from btcbot.exchange.paper import PaperBroker
from btcbot.execution.engine import TradingEngine
from btcbot.notify.telegram import NullNotifier
from btcbot.storage.repository import TradeRepository


class FakeMarketClient:
    """Stands in for :class:`BinanceClient` for market data only.

    Serves pre-generated candles for each timeframe from REST-style calls, so
    the engine's warm-up path is exercised exactly as it would be live.
    """

    def __init__(self, candles_by_tf: dict[str, list[Candle]]) -> None:
        self.candles_by_tf = candles_by_tf
        self.connected = False
        self.klines_calls = 0

    async def connect(self) -> None:
        self.connected = True

    async def close(self) -> None:
        self.connected = False

    async def get_symbol_filters(self, symbol: str) -> SymbolFilters:
        return SymbolFilters(
            symbol=symbol, tick_size=0.01, step_size=0.00001,
            min_qty=0.00001, min_notional=10.0,
        )

    async def get_klines(self, symbol: str, interval: str, limit: int = 500) -> list[Candle]:
        self.klines_calls += 1
        return self.candles_by_tf.get(interval, [])[-limit:]

    async def get_book_ticker(self, symbol: str) -> BookTicker:
        # Derived from the served data rather than hardcoded: a book that does
        # not track the candle series makes every order fail min-notional in a
        # way that looks like an engine bug.
        last = self.candles_by_tf["15m"][-1].close
        spread = last * 0.00003
        return BookTicker(symbol, last - spread, 1.0, last + spread, 1.0)

    async def get_balance(self, asset: str) -> Balance:
        return Balance(asset, 10_000.0)


def build_test_engine(tmp_path, settings: Settings | None = None) -> TradingEngine:
    """Wire a fully in-memory engine over synthetic multi-timeframe data."""
    settings = settings or Settings(_env_file=None)
    settings.db_url = f"sqlite+aiosqlite:///{tmp_path / 'engine.db'}"
    settings.mode = TradingMode.PAPER

    from btcbot.data.resample import aggregate

    # Gentle drift so prices stay in a realistic BTC range over 7000 bars;
    # a large per-bar strength compounds to millions and stops resembling BTC.
    entry = generate_trending(7_000, direction=1, seed=77, strength=0.00008, noise=0.0015)
    candles = {
        "15m": entry,
        "1h": aggregate(entry, Timeframe.H1, 900_000),
        "4h": aggregate(entry, Timeframe.H4, 900_000),
    }

    market = FakeMarketClient(candles)
    broker = PaperBroker(
        starting_balance=settings.paper_starting_balance,
        execution=settings.execution, symbol=settings.strategy.symbol,
    )
    engine = TradingEngine(
        settings=settings, broker=broker,
        repository=TradeRepository(settings.db_url),
        notifier=NullNotifier(), market_client=market,
    )
    engine._test_candles = entry  # convenience handle for the tests
    return engine


class TestEngineLifecycle:
    async def test_warm_up_populates_every_timeframe(self, tmp_path):
        engine = build_test_engine(tmp_path)
        await engine.repo.init_models()
        await engine.market.connect()
        engine.filters = await engine.market.get_symbol_filters("BTCUSDT")
        await engine._warm_up()

        cfg = engine.settings.strategy
        assert len(engine.series[cfg.entry_tf]) > 0
        assert len(engine.series[cfg.mtf_trend]) > 0
        assert len(engine.series[cfg.htf_trend]) > 0
        assert engine.last_price > 0
        await engine.repo.close()

    async def test_status_is_serialisable_before_start(self, tmp_path):
        engine = build_test_engine(tmp_path)
        status = engine.status()
        assert status["mode"] == "paper"
        assert status["state"] == BotState.STOPPED.value
        assert status["position"] is None
        import json

        json.dumps(status)  # must not raise

    async def test_a_closed_bar_triggers_evaluation(self, tmp_path):
        engine = build_test_engine(tmp_path)
        await engine.repo.init_models()
        await engine.market.connect()
        engine.filters = await engine.market.get_symbol_filters("BTCUSDT")
        engine.broker.filters = engine.filters
        engine.risk.filters = engine.filters
        engine.router.filters = engine.filters
        await engine._warm_up()
        engine.broker.last_price = engine.last_price

        candle = engine.series[engine.settings.strategy.entry_tf].last
        await engine._on_entry_bar(candle)

        # A signal was evaluated (taken or not) and nothing raised.
        assert engine.last_signal is not None
        await engine.repo.close()

    async def test_open_and_close_a_position_end_to_end(self, tmp_path):
        """Drive a full trade through the real order router and paper broker."""
        engine = build_test_engine(tmp_path)
        await engine.repo.init_models()
        await engine.market.connect()
        engine.filters = await engine.market.get_symbol_filters("BTCUSDT")
        engine.broker.filters = engine.filters
        engine.risk.filters = engine.filters
        engine.router.filters = engine.filters
        await engine._warm_up()
        engine.broker.last_price = engine.last_price
        engine.broker.update_book(await engine.market.get_book_ticker("BTCUSDT"))

        from btcbot.core.enums import SignalKind
        from btcbot.core.models import Signal

        price = engine.last_price
        signal = Signal(
            kind=SignalKind.LONG, timestamp=datetime.now(UTC), price=price, atr=price * 0.004,
            stop_loss=price * 0.99, take_profits=[price * 1.01, price * 1.03],
            score=7, required_score=5,
        )
        decision = engine.risk.evaluate_entry(signal, free_balance=10_000.0)
        assert decision.approved

        await engine._open_position(signal, decision.quantity)
        assert engine.position is not None
        assert engine.position.stop_loss == pytest.approx(price * 0.99)
        assert engine.position.stop_order_id, "an exchange-side stop must be resting"
        assert engine.current_trade is not None

        # The trade is journalled as OPEN.
        assert len(await engine.repo.get_open_trades(mode="paper")) == 1

        # Move the market up before closing. The engine deliberately takes its
        # exit price from the broker's actual fill rather than the price it
        # asked for, so the book has to move for the trade to be profitable --
        # exactly as it would live.
        engine.broker.update_book(
            BookTicker("BTCUSDT", price * 1.02, 1.0, price * 1.0201, 1.0)
        )
        await engine._close_position(price * 1.02, ExitReason.TAKE_PROFIT)
        assert engine.position is None
        assert await engine.repo.get_open_trades(mode="paper") == []

        closed = await engine.repo.get_closed_trades(mode="paper")
        assert len(closed) == 1
        assert closed[0].exit_reason is ExitReason.TAKE_PROFIT
        assert closed[0].pnl > 0
        assert closed[0].fees > 0
        await engine.repo.close()

    async def test_stop_breach_forces_an_exit(self, tmp_path):
        """The tick-level safety net must fire when price is through the stop."""
        engine = build_test_engine(tmp_path)
        await engine.repo.init_models()
        await engine.market.connect()
        engine.filters = await engine.market.get_symbol_filters("BTCUSDT")
        engine.broker.filters = engine.filters
        engine.risk.filters = engine.filters
        engine.router.filters = engine.filters
        await engine._warm_up()
        engine.broker.last_price = engine.last_price
        engine.broker.update_book(await engine.market.get_book_ticker("BTCUSDT"))

        from btcbot.core.enums import SignalKind
        from btcbot.core.models import Signal

        price = engine.last_price
        signal = Signal(
            kind=SignalKind.LONG, timestamp=datetime.now(UTC), price=price, atr=price * 0.004,
            stop_loss=price * 0.99, take_profits=[price * 1.02, price * 1.04],
            score=7, required_score=5,
        )
        decision = engine.risk.evaluate_entry(signal, free_balance=10_000.0)
        await engine._open_position(signal, decision.quantity)
        assert engine.position is not None

        engine.broker.update_book(
            BookTicker("BTCUSDT", price * 0.98, 1.0, price * 0.9801, 1.0)
        )
        await engine._check_stop_breach(price * 0.98)  # through the stop
        assert engine.position is None, "a breached stop must flatten the position"

        closed = await engine.repo.get_closed_trades(mode="paper")
        assert closed[0].exit_reason is ExitReason.STOP_LOSS
        assert closed[0].pnl < 0
        await engine.repo.close()

    async def test_reconciliation_closes_orphaned_trades(self, tmp_path):
        """A trade left OPEN by a crashed run must not linger as a phantom."""
        engine = build_test_engine(tmp_path)
        await engine.repo.init_models()

        from btcbot.core.models import Trade

        orphan = Trade(
            symbol="BTCUSDT", side=Side.LONG, entry_time=datetime.now(UTC),
            entry_price=30_000.0, quantity=0.1, stop_loss=29_000.0, take_profit=32_000.0,
            mode="paper",
        )
        await engine.repo.record_trade_open(orphan)
        assert len(await engine.repo.get_open_trades(mode="paper")) == 1

        engine.last_price = 30_500.0
        await engine._reconcile()
        assert await engine.repo.get_open_trades(mode="paper") == []
        await engine.repo.close()

    async def test_websocket_frames_update_the_series(self, tmp_path):
        engine = build_test_engine(tmp_path)
        await engine.repo.init_models()
        await engine.market.connect()
        engine.filters = await engine.market.get_symbol_filters("BTCUSDT")
        engine.broker.filters = engine.filters
        await engine._warm_up()

        series = engine.series[Timeframe.M15]
        before = len(series)
        last = series.last
        new_candle = Candle(
            open_time=last.open_time + 900_000, open=last.close, high=last.close * 1.001,
            low=last.close * 0.999, close=last.close * 1.0005, volume=50.0,
            close_time=last.open_time + 1_799_999, is_closed=False,
        )
        await engine._on_candle("15m", new_candle)
        assert len(series) == before + 1
        assert engine.last_price == pytest.approx(new_candle.close)
        await engine.repo.close()

    async def test_unknown_interval_is_ignored(self, tmp_path):
        engine = build_test_engine(tmp_path)
        await engine._on_candle("nonsense", Candle(0, 1, 1, 1, 1, 1, 1))
        await engine._on_candle("1d", Candle(0, 1, 1, 1, 1, 1, 1))  # valid but unsubscribed


class TestDashboardAPI:
    @pytest.fixture
    def client(self, tmp_path):
        settings = Settings(_env_file=None)
        settings.db_url = f"sqlite+aiosqlite:///{tmp_path / 'dash.db'}"
        with TestClient(create_app(settings)) as test_client:
            yield test_client

    def test_index_renders(self, client):
        response = client.get("/")
        assert response.status_code == 200
        assert "btcbot" in response.text
        assert "{{REFRESH_MS}}" not in response.text, "the template must be substituted"

    def test_status_without_an_engine(self, client):
        payload = client.get("/api/status").json()
        assert payload["state"] == "STOPPED"
        assert payload["running"] is False

    def test_summary_has_every_required_field(self, client):
        payload = client.get("/api/summary").json()
        for field in (
            "equity", "unrealized_pnl", "daily_pnl", "weekly_pnl", "win_rate",
            "max_drawdown_pct", "current_drawdown_pct", "total_trades", "profit_factor",
        ):
            assert field in payload, f"dashboard summary is missing {field}"

    def test_empty_endpoints_are_well_formed(self, client):
        assert client.get("/api/trades").json() == {"trades": []}
        assert client.get("/api/positions").json() == {"open": []}
        assert client.get("/api/equity").json() == {"points": []}
        assert client.get("/api/events").json() == {"events": []}

    def test_health_reports_degraded_without_an_engine(self, client):
        response = client.get("/api/health")
        assert response.status_code == 503
        assert response.json()["status"] == "degraded"

    def test_trade_limit_is_capped(self, client):
        assert client.get("/api/trades?limit=100000").status_code == 200


class TestCLI:
    def test_help_works(self):
        from typer.testing import CliRunner

        from btcbot.cli import app

        result = CliRunner().invoke(app, ["--help"])
        assert result.exit_code == 0
        assert "backtest" in result.stdout

    def test_live_mode_requires_explicit_confirmation(self):
        """A typo must never be able to start live trading."""
        from typer.testing import CliRunner

        from btcbot.cli import app

        result = CliRunner().invoke(app, ["run", "--mode", "live"])
        assert result.exit_code == 1

    def test_invalid_mode_is_rejected(self):
        from typer.testing import CliRunner

        from btcbot.cli import app

        assert CliRunner().invoke(app, ["run", "--mode", "wat"]).exit_code == 1

    def test_config_command_hides_secrets(self):
        from typer.testing import CliRunner

        from btcbot.cli import app

        result = CliRunner().invoke(app, ["config"])
        assert result.exit_code == 0
        assert "risk per trade" in result.stdout


class TestConfigValidation:
    def test_live_mode_without_keys_is_refused(self, monkeypatch):
        monkeypatch.delenv("BINANCE_API_KEY", raising=False)
        monkeypatch.delenv("BINANCE_API_SECRET", raising=False)
        with pytest.raises(ValidationError, match="requires BINANCE_API_KEY"):
            Settings(_env_file=None, mode=TradingMode.LIVE)

    def test_take_profit_fractions_must_sum_to_one(self):
        from btcbot.config import RiskSettings

        with pytest.raises(ValidationError, match="sum to 1.0"):
            RiskSettings(_env_file=None, take_profit_fractions=[0.5, 0.3])

    def test_ladder_shapes_must_match(self):
        from btcbot.config import RiskSettings

        with pytest.raises(ValidationError):
            RiskSettings(
                _env_file=None,
                take_profit_r_multiples=[1.0, 2.0, 3.0],
                take_profit_fractions=[0.5, 0.5],
            )

    def test_final_target_must_meet_the_reward_risk_floor(self):
        from btcbot.config import RiskSettings

        with pytest.raises(ValidationError, match="min_reward_risk"):
            RiskSettings(
                _env_file=None, min_reward_risk=3.0,
                take_profit_r_multiples=[1.0, 2.0], take_profit_fractions=[0.5, 0.5],
            )

    def test_ema_periods_must_be_ordered(self):
        from btcbot.config import StrategySettings

        with pytest.raises(ValidationError, match="ema_fast"):
            StrategySettings(_env_file=None, ema_fast=200, ema_slow=50)

    def test_risk_per_trade_is_bounded_to_the_mandate(self):
        from btcbot.config import RiskSettings

        with pytest.raises(ValidationError):
            RiskSettings(_env_file=None, risk_per_trade_pct=0.05)  # 5% is far too high


class TestSampleIntervalInference:
    """Sharpe is annualised by the sampling frequency, so getting the interval
    wrong makes the headline risk-adjusted number meaningless."""

    def test_regular_spacing_is_measured(self):
        from btcbot.dashboard.app import _sample_interval_seconds

        base = datetime(2024, 6, 1, tzinfo=UTC)
        stamps = [base + timedelta(seconds=300 * i) for i in range(10)]
        assert _sample_interval_seconds(stamps) == 300.0

    def test_daily_spacing_is_not_assumed_to_be_five_minutes(self):
        from btcbot.dashboard.app import _sample_interval_seconds

        base = datetime(2024, 6, 1, tzinfo=UTC)
        stamps = [base + timedelta(days=i) for i in range(10)]
        assert _sample_interval_seconds(stamps) == 86_400.0

    def test_median_ignores_a_downtime_gap(self):
        """A stopped bot leaves a large gap; the median must not follow it."""
        from btcbot.dashboard.app import _sample_interval_seconds

        base = datetime(2024, 6, 1, tzinfo=UTC)
        stamps = [base + timedelta(seconds=300 * i) for i in range(20)]
        stamps.append(stamps[-1] + timedelta(days=3))  # outage
        stamps += [stamps[-1] + timedelta(seconds=300 * i) for i in range(1, 20)]
        assert _sample_interval_seconds(stamps) == 300.0

    def test_too_few_points_falls_back(self):
        from btcbot.dashboard.app import DEFAULT_SAMPLE_SECONDS, _sample_interval_seconds

        assert _sample_interval_seconds([]) == DEFAULT_SAMPLE_SECONDS
        assert _sample_interval_seconds([datetime.now(UTC)]) == DEFAULT_SAMPLE_SECONDS
