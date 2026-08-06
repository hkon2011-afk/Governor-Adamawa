"""Database repository tests, run against a real temporary SQLite file.

Not mocked. A repository test that mocks the database tests nothing useful --
the interesting failures are schema mismatches, timezone round-tripping and
transaction behaviour, all of which a mock hides.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy.exc import SQLAlchemyError

from btcbot.core.enums import ExitReason, Side, SignalKind, Timeframe, TradeStatus
from btcbot.core.models import Signal, Trade
from btcbot.storage.repository import TradeRepository

NOW = datetime(2024, 6, 1, 12, 0, tzinfo=UTC)


@pytest.fixture
async def repo(tmp_path):
    repository = TradeRepository(f"sqlite+aiosqlite:///{tmp_path / 'test.db'}")
    await repository.init_models()
    yield repository
    await repository.close()


def make_trade(pnl: float = 100.0, mode: str = "paper", offset_hours: int = 0) -> Trade:
    entry = NOW + timedelta(hours=offset_hours)
    return Trade(
        symbol="BTCUSDT", side=Side.LONG, entry_time=entry, entry_price=30_000.0,
        quantity=0.1, stop_loss=29_700.0, take_profit=30_600.0,
        entry_atr=150.0, conditions=["ema_alignment", "rsi_zone"],
        entry_timeframe=Timeframe.M15, mode=mode,
    )


def close_trade(trade: Trade, pnl: float) -> Trade:
    trade.status = TradeStatus.CLOSED
    trade.exit_time = trade.entry_time + timedelta(hours=4)
    trade.exit_price = 30_600.0 if pnl > 0 else 29_700.0
    trade.exit_reason = ExitReason.TAKE_PROFIT if pnl > 0 else ExitReason.STOP_LOSS
    trade.pnl = pnl
    trade.r_multiple = 2.0 if pnl > 0 else -1.0
    trade.fees = 3.0
    return trade


class TestTradePersistence:
    async def test_open_then_close_round_trip(self, repo):
        trade = make_trade()
        trade_id = await repo.record_trade_open(trade)
        assert trade_id is not None

        open_trades = await repo.get_open_trades(mode="paper")
        assert len(open_trades) == 1
        assert open_trades[0].entry_price == pytest.approx(30_000.0)

        await repo.record_trade_close(close_trade(trade, 150.0))
        assert await repo.get_open_trades(mode="paper") == []

        closed = await repo.get_closed_trades(mode="paper")
        assert len(closed) == 1
        assert closed[0].pnl == pytest.approx(150.0)
        assert closed[0].exit_reason is ExitReason.TAKE_PROFIT

    async def test_timestamps_come_back_timezone_aware(self, repo):
        """SQLite drops tzinfo; the repository must restore it.

        A naive datetime here would silently break every "since" comparison in
        the daily P&L and the dashboard.
        """
        trade = make_trade()
        await repo.record_trade_open(trade)
        await repo.record_trade_close(close_trade(trade, 50.0))
        stored = (await repo.get_closed_trades(mode="paper"))[0]
        assert stored.entry_time.tzinfo is not None
        assert stored.exit_time.tzinfo is not None

    async def test_conditions_survive_the_json_round_trip(self, repo):
        trade = make_trade()
        await repo.record_trade_open(trade)
        stored = (await repo.get_open_trades(mode="paper"))[0]
        assert stored.conditions == ["ema_alignment", "rsi_zone"]

    async def test_modes_are_kept_separate(self, repo):
        """Paper and live results must never be mixed in one report."""
        for mode in ("paper", "live"):
            trade = make_trade(mode=mode)
            await repo.record_trade_open(trade)
            await repo.record_trade_close(close_trade(trade, 100.0))
        assert len(await repo.get_closed_trades(mode="paper")) == 1
        assert len(await repo.get_closed_trades(mode="live")) == 1

    async def test_closed_trades_are_chronological(self, repo):
        for i in range(5):
            trade = make_trade(offset_hours=i)
            await repo.record_trade_open(trade)
            await repo.record_trade_close(close_trade(trade, 10.0))
        trades = await repo.get_closed_trades(mode="paper")
        times = [t.entry_time for t in trades]
        assert times == sorted(times)

    async def test_counts_are_aggregated_correctly(self, repo):
        for pnl in (100.0, 100.0, -50.0):
            trade = make_trade()
            await repo.record_trade_open(trade)
            await repo.record_trade_close(close_trade(trade, pnl))
        counts = await repo.trade_counts(mode="paper")
        assert counts == {"total": 3, "wins": 2, "losses": 1, "win_rate": pytest.approx(2 / 3)}

    async def test_pnl_since_respects_the_cutoff(self, repo):
        old = make_trade(offset_hours=-100)
        await repo.record_trade_open(old)
        await repo.record_trade_close(close_trade(old, 500.0))

        recent = make_trade(offset_hours=1)
        await repo.record_trade_open(recent)
        await repo.record_trade_close(close_trade(recent, 75.0))

        total = await repo.pnl_since(NOW, mode="paper")
        assert total == pytest.approx(75.0), "the older trade must be excluded"

    async def test_closing_an_unsaved_trade_still_records_it(self, repo):
        """A journal write must never be lost because the open write failed."""
        trade = close_trade(make_trade(), 42.0)
        trade.id = None
        await repo.record_trade_close(trade)
        assert len(await repo.get_closed_trades(mode="paper")) == 1


class TestSignalLog:
    async def test_rejected_signals_are_recorded(self, repo):
        signal = Signal(
            kind=SignalKind.NONE, timestamp=NOW, price=30_000.0, atr=150.0,
            stop_loss=0.0, rejected_by="ADX 15.0 < 20.0", score=3, required_score=5,
        )
        await repo.record_signal(signal, accepted=False)
        async with repo.session() as session:
            from sqlalchemy import select

            from btcbot.storage.models import SignalRow

            rows = (await session.execute(select(SignalRow))).scalars().all()
        assert len(rows) == 1
        assert rows[0].accepted is False
        assert "ADX" in rows[0].rejected_by

    async def test_pruning_keeps_accepted_signals(self, repo):
        """History of *taken* setups is permanent; noise is disposable."""
        old = NOW - timedelta(days=90)
        for accepted in (True, False):
            await repo.record_signal(
                Signal(kind=SignalKind.LONG, timestamp=old, price=1.0, atr=1.0, stop_loss=0.5),
                accepted=accepted,
            )
        removed = await repo.prune_signals(keep_days=30)
        assert removed == 1

        async with repo.session() as session:
            from sqlalchemy import select

            from btcbot.storage.models import SignalRow

            rows = (await session.execute(select(SignalRow))).scalars().all()
        assert len(rows) == 1 and rows[0].accepted is True


class TestEquityAndEvents:
    async def test_equity_curve_is_returned_chronologically(self, repo):
        for i in range(5):
            await repo.record_equity(
                equity=10_000.0 + i * 10, mode="paper", timestamp=NOW + timedelta(minutes=i)
            )
        curve = await repo.get_equity_curve(mode="paper")
        assert [row.equity for row in curve] == [10_000.0, 10_010.0, 10_020.0, 10_030.0, 10_040.0]

    async def test_events_are_newest_first(self, repo):
        await repo.record_event("startup", "one")
        await repo.record_event("shutdown", "two")
        events = await repo.get_events()
        assert events[0].event == "shutdown"

    async def test_daily_stats_upsert_in_place(self, repo):
        await repo.upsert_daily("2024-06-01", realized_pnl=50.0, trades=2)
        await repo.upsert_daily("2024-06-01", realized_pnl=120.0, trades=3)
        stats = await repo.get_daily_stats()
        assert len(stats) == 1
        assert stats[0].realized_pnl == pytest.approx(120.0)
        assert stats[0].trades == 3


class TestResilience:
    async def test_a_broken_database_does_not_raise_into_the_trading_path(self, tmp_path):
        """Losing a journal row must never stop the bot from managing a position.

        The database is made genuinely unopenable by pointing the URL at a
        directory. (Calling ``dispose()`` would not do it -- SQLAlchemy simply
        opens a fresh connection on the next use.)
        """
        blocked = tmp_path / "blocked.db"
        blocked.mkdir()  # a directory where SQLite expects a file
        repo = TradeRepository(f"sqlite+aiosqlite:///{blocked}")

        # Every write path must swallow its error rather than propagating.
        assert await repo.record_trade_open(make_trade()) is None
        await repo.record_trade_close(close_trade(make_trade(), 10.0))
        await repo.record_event("test", "unwritable database")
        await repo.record_equity(equity=1.0, mode="paper")
        await repo.upsert_daily("2024-06-01", trades=1)
        await repo.record_signal(
            Signal(kind=SignalKind.NONE, timestamp=NOW, price=1.0, atr=1.0, stop_loss=0.0),
            accepted=False,
        )
        assert await repo.prune_signals() == 0
        await repo.close()

    async def test_read_paths_surface_errors(self, tmp_path):
        """Reads are NOT swallowed: the dashboard should show a failure loudly
        rather than silently render an empty, misleading account history."""
        blocked = tmp_path / "blocked2.db"
        blocked.mkdir()
        repo = TradeRepository(f"sqlite+aiosqlite:///{blocked}")
        with pytest.raises(SQLAlchemyError):
            await repo.get_closed_trades(mode="paper")
        await repo.close()
