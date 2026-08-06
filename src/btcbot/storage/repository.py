"""Async database access layer.

Every persistence concern lives behind :class:`TradeRepository`, so the trading
engine never touches SQLAlchemy directly and can be tested with an in-memory
database (or none at all).

A deliberate durability choice: a *failed database write never stops trading*.
Losing a journal row is bad; refusing to place a stop-loss because the disk is
full is far worse. Write failures are logged loudly and swallowed, and the
exchange remains the source of truth for positions.
"""

from __future__ import annotations

from collections.abc import AsyncIterator, Sequence
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path

from sqlalchemy import delete, func, select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from btcbot.core.enums import ExitReason, Side, Timeframe, TradeStatus
from btcbot.core.models import Trade
from btcbot.logging_setup import get_logger
from btcbot.storage.models import (
    Base,
    BotEvent,
    DailyStat,
    EquitySnapshot,
    SignalRow,
    TradeRow,
)

log = get_logger("storage.repository")


def _ensure_sqlite_dir(db_url: str) -> None:
    """Create the parent directory for a SQLite file before connecting."""
    if not db_url.startswith("sqlite"):
        return
    _, _, path_part = db_url.partition(":///")
    if path_part and path_part != ":memory:":
        Path(path_part).parent.mkdir(parents=True, exist_ok=True)


def _to_aware(value: datetime | None) -> datetime | None:
    """SQLite drops tzinfo on round-trip; restore UTC so comparisons work."""
    if value is None:
        return None
    return value if value.tzinfo else value.replace(tzinfo=UTC)


class TradeRepository:
    """Async repository for trades, signals, equity and operational events."""

    def __init__(self, db_url: str, echo: bool = False) -> None:
        _ensure_sqlite_dir(db_url)
        self.db_url = db_url
        self._engine = create_async_engine(db_url, echo=echo, future=True)
        self._session_factory = async_sessionmaker(
            self._engine, class_=AsyncSession, expire_on_commit=False
        )

    async def init_models(self) -> None:
        """Create tables if they do not exist."""
        async with self._engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        log.info("database ready at %s", self.db_url.split("://")[0])

    async def close(self) -> None:
        await self._engine.dispose()

    @asynccontextmanager
    async def session(self) -> AsyncIterator[AsyncSession]:
        async with self._session_factory() as session:
            yield session

    # --- trades -------------------------------------------------------------

    @staticmethod
    def _row_to_trade(row: TradeRow) -> Trade:
        return Trade(
            id=row.id,
            symbol=row.symbol,
            side=Side(row.side),
            entry_time=_to_aware(row.entry_time),
            entry_price=row.entry_price,
            quantity=row.quantity,
            stop_loss=row.stop_loss,
            take_profit=row.take_profit,
            status=TradeStatus(row.status),
            exit_time=_to_aware(row.exit_time),
            exit_price=row.exit_price,
            exit_reason=ExitReason(row.exit_reason) if row.exit_reason else None,
            pnl=row.pnl,
            pnl_pct=row.pnl_pct,
            r_multiple=row.r_multiple,
            fees=row.fees,
            mfe_r=row.mfe_r,
            mae_r=row.mae_r,
            bars_held=row.bars_held,
            entry_atr=row.entry_atr,
            conditions=list(row.conditions or []),
            entry_timeframe=Timeframe(row.entry_timeframe),
            mode=row.mode,
            notes=row.notes or "",
        )

    async def record_trade_open(self, trade: Trade) -> int | None:
        """Persist a newly-opened trade; returns its database id."""
        try:
            async with self.session() as session:
                row = TradeRow(
                    symbol=trade.symbol, side=trade.side.value, mode=trade.mode,
                    status=TradeStatus.OPEN.value,
                    entry_time=trade.entry_time, entry_price=trade.entry_price,
                    quantity=trade.quantity, stop_loss=trade.stop_loss,
                    take_profit=trade.take_profit, entry_atr=trade.entry_atr,
                    entry_timeframe=trade.entry_timeframe.value,
                    conditions=list(trade.conditions), notes=trade.notes,
                )
                session.add(row)
                await session.commit()
                trade.id = row.id
                return row.id
        except SQLAlchemyError:
            # Never let a journal failure block trading; the exchange is truth.
            log.exception("failed to persist trade open (trading continues)")
            return None

    async def record_trade_close(self, trade: Trade) -> None:
        """Update a trade row with its exit details."""
        if trade.id is None:
            log.warning("closing a trade with no database id; inserting a new row")
            await self._insert_closed(trade)
            return
        try:
            async with self.session() as session:
                row = await session.get(TradeRow, trade.id)
                if row is None:
                    await self._insert_closed(trade)
                    return
                row.status = TradeStatus.CLOSED.value
                row.exit_time = trade.exit_time
                row.exit_price = trade.exit_price
                row.exit_reason = trade.exit_reason.value if trade.exit_reason else None
                row.pnl = trade.pnl
                row.pnl_pct = trade.pnl_pct
                row.r_multiple = trade.r_multiple
                row.fees = trade.fees
                row.mfe_r = trade.mfe_r
                row.mae_r = trade.mae_r
                row.bars_held = trade.bars_held
                row.quantity = trade.quantity
                await session.commit()
        except SQLAlchemyError:
            log.exception("failed to persist trade close (trading continues)")

    async def _insert_closed(self, trade: Trade) -> None:
        try:
            async with self.session() as session:
                session.add(TradeRow(
                    symbol=trade.symbol, side=trade.side.value, mode=trade.mode,
                    status=TradeStatus.CLOSED.value,
                    entry_time=trade.entry_time, entry_price=trade.entry_price,
                    quantity=trade.quantity, stop_loss=trade.stop_loss,
                    take_profit=trade.take_profit, exit_time=trade.exit_time,
                    exit_price=trade.exit_price,
                    exit_reason=trade.exit_reason.value if trade.exit_reason else None,
                    pnl=trade.pnl, pnl_pct=trade.pnl_pct, r_multiple=trade.r_multiple,
                    fees=trade.fees, mfe_r=trade.mfe_r, mae_r=trade.mae_r,
                    bars_held=trade.bars_held, entry_atr=trade.entry_atr,
                    entry_timeframe=trade.entry_timeframe.value,
                    conditions=list(trade.conditions), notes=trade.notes,
                ))
                await session.commit()
        except SQLAlchemyError:
            log.exception("failed to insert closed trade")

    async def get_trades(
        self,
        mode: str | None = None,
        status: TradeStatus | None = None,
        limit: int = 100,
        since: datetime | None = None,
    ) -> list[Trade]:
        async with self.session() as session:
            stmt = select(TradeRow).order_by(TradeRow.entry_time.desc()).limit(limit)
            if mode:
                stmt = stmt.where(TradeRow.mode == mode)
            if status:
                stmt = stmt.where(TradeRow.status == status.value)
            if since:
                stmt = stmt.where(TradeRow.entry_time >= since)
            rows = (await session.execute(stmt)).scalars().all()
            return [self._row_to_trade(r) for r in rows]

    async def get_open_trades(self, mode: str | None = None) -> list[Trade]:
        return await self.get_trades(mode=mode, status=TradeStatus.OPEN, limit=50)

    async def get_closed_trades(
        self, mode: str | None = None, limit: int = 1000, since: datetime | None = None
    ) -> list[Trade]:
        trades = await self.get_trades(
            mode=mode, status=TradeStatus.CLOSED, limit=limit, since=since
        )
        return list(reversed(trades))  # chronological order for analytics

    async def pnl_since(self, since: datetime, mode: str | None = None) -> float:
        """Realised P&L for trades closed after ``since``."""
        async with self.session() as session:
            stmt = select(func.coalesce(func.sum(TradeRow.pnl), 0.0)).where(
                TradeRow.status == TradeStatus.CLOSED.value, TradeRow.exit_time >= since
            )
            if mode:
                stmt = stmt.where(TradeRow.mode == mode)
            return float((await session.execute(stmt)).scalar_one())

    async def trade_counts(self, mode: str | None = None) -> dict:
        """Aggregate win/loss counts without loading every row."""
        async with self.session() as session:
            base = select(func.count()).select_from(TradeRow).where(
                TradeRow.status == TradeStatus.CLOSED.value
            )
            if mode:
                base = base.where(TradeRow.mode == mode)
            total = (await session.execute(base)).scalar_one()
            wins = (await session.execute(base.where(TradeRow.pnl > 0))).scalar_one()
            losses = (await session.execute(base.where(TradeRow.pnl < 0))).scalar_one()
            return {
                "total": int(total),
                "wins": int(wins),
                "losses": int(losses),
                "win_rate": (wins / total) if total else 0.0,
            }

    # --- signals -------------------------------------------------------------

    async def record_signal(
        self, signal, accepted: bool, symbol: str = "BTCUSDT"
    ) -> None:
        """Log a signal, whether or not it was traded."""
        try:
            async with self.session() as session:
                session.add(SignalRow(
                    timestamp=signal.timestamp, symbol=symbol, kind=signal.kind.value,
                    price=signal.price, score=signal.score,
                    required_score=signal.required_score, accepted=accepted,
                    rejected_by=(signal.rejected_by or "")[:200] or None,
                    stop_loss=signal.stop_loss,
                    take_profit=signal.take_profits[-1] if signal.take_profits else 0.0,
                    conditions=[c.name for c in signal.conditions if c.passed],
                    meta=dict(signal.meta),
                ))
                await session.commit()
        except SQLAlchemyError:
            log.exception("failed to persist signal")

    async def prune_signals(self, keep_days: int = 30) -> int:
        """Delete old rejected signals.

        Rejected signals accumulate at roughly one row per bar; on a 5m
        timeframe that is ~100k rows a year. Accepted signals are kept forever
        because they correspond to real trades.
        """
        cutoff = datetime.now(UTC) - timedelta(days=keep_days)
        try:
            async with self.session() as session:
                result = await session.execute(
                    delete(SignalRow).where(
                        SignalRow.timestamp < cutoff, SignalRow.accepted.is_(False)
                    )
                )
                await session.commit()
                return int(result.rowcount or 0)
        except SQLAlchemyError:
            log.exception("failed to prune signals")
            return 0

    # --- equity and events ----------------------------------------------------

    async def record_equity(
        self,
        equity: float,
        mode: str,
        realized_equity: float = 0.0,
        unrealized: float = 0.0,
        drawdown_pct: float = 0.0,
        open_positions: int = 0,
        timestamp: datetime | None = None,
    ) -> None:
        try:
            async with self.session() as session:
                session.add(EquitySnapshot(
                    timestamp=timestamp or datetime.now(UTC), mode=mode, equity=equity,
                    realized_equity=realized_equity, unrealized_pnl=unrealized,
                    drawdown_pct=drawdown_pct, open_positions=open_positions,
                ))
                await session.commit()
        except SQLAlchemyError:
            log.exception("failed to persist equity snapshot")

    async def get_equity_curve(
        self, mode: str | None = None, limit: int = 2000
    ) -> list[EquitySnapshot]:
        async with self.session() as session:
            stmt = select(EquitySnapshot).order_by(EquitySnapshot.timestamp.desc()).limit(limit)
            if mode:
                stmt = stmt.where(EquitySnapshot.mode == mode)
            rows = (await session.execute(stmt)).scalars().all()
            return list(reversed(rows))

    async def record_event(
        self, event: str, message: str = "", level: str = "INFO", payload: dict | None = None
    ) -> None:
        try:
            async with self.session() as session:
                session.add(BotEvent(
                    event=event, message=message, level=level, payload=payload or {}
                ))
                await session.commit()
        except SQLAlchemyError:
            log.exception("failed to persist bot event")

    async def get_events(self, limit: int = 50) -> Sequence[BotEvent]:
        async with self.session() as session:
            stmt = select(BotEvent).order_by(BotEvent.timestamp.desc()).limit(limit)
            return (await session.execute(stmt)).scalars().all()

    # --- daily stats ----------------------------------------------------------

    async def upsert_daily(self, day: str, **fields) -> None:
        """Insert or update the row for one UTC trading day."""
        try:
            async with self.session() as session:
                row = (
                    await session.execute(select(DailyStat).where(DailyStat.day == day))
                ).scalar_one_or_none()
                if row is None:
                    row = DailyStat(day=day)
                    session.add(row)
                for key, value in fields.items():
                    if hasattr(row, key):
                        setattr(row, key, value)
                await session.commit()
        except SQLAlchemyError:
            log.exception("failed to upsert daily stats")

    async def get_daily_stats(self, limit: int = 60) -> Sequence[DailyStat]:
        async with self.session() as session:
            stmt = select(DailyStat).order_by(DailyStat.day.desc()).limit(limit)
            return (await session.execute(stmt)).scalars().all()
