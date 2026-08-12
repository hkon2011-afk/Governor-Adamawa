"""SQLite persistence.

Deliberately built on the standard library's ``sqlite3`` rather than an ORM:
the schema is small, the queries are simple, and a trading bot's storage layer
should have no surprising behaviour. The same SQL runs on PostgreSQL with the
two dialect changes noted at the top of ``schema.sql``.

What is persisted, and why it matters:

* trades and rejections - the research record
* equity snapshots      - drawdown and daily-loss enforcement across restarts
* orders                - reconciliation and duplicate-submission detection
* bot_state             - risk state, so a restart cannot reset the daily loss
  limit by simply forgetting it happened
"""

from __future__ import annotations

import json
import sqlite3
from contextlib import contextmanager
from dataclasses import asdict, is_dataclass
from pathlib import Path
from typing import Any, Iterable, Iterator, Mapping

import pandas as pd

SCHEMA_PATH = Path(__file__).with_name("schema.sql")

_SNAPSHOT_FEATURES = (
    "rsi", "bb_upper", "bb_mid", "bb_lower", "bb_width", "atr", "adx", "zscore",
    "ema_trend", "vwap",
)


def _json_default(value: Any) -> Any:
    if isinstance(value, (pd.Timestamp,)):
        return value.isoformat()
    if is_dataclass(value):
        return asdict(value)
    if hasattr(value, "item"):
        try:
            return value.item()
        except Exception:  # pragma: no cover
            pass
    return str(value)


def _dumps(value: Any) -> str:
    return json.dumps(value, default=_json_default)


def _iso(value: Any) -> str | None:
    if value is None:
        return None
    ts = pd.Timestamp(value)
    if ts.tzinfo is None:
        ts = ts.tz_localize("UTC")
    return ts.isoformat()


class Database:
    """Thin repository over SQLite."""

    def __init__(self, url: str = "sqlite:///data/meanrev.db") -> None:
        self.path = self._resolve(url)
        if self.path != ":memory:":
            Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(self.path, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.execute("PRAGMA foreign_keys=ON")
        self.migrate()

    @staticmethod
    def _resolve(url: str) -> str:
        if url.startswith("sqlite:///"):
            return url[len("sqlite:///"):]
        if url in (":memory:", "sqlite://:memory:", "sqlite:///:memory:"):
            return ":memory:"
        if url.startswith("postgres"):
            raise NotImplementedError(
                "PostgreSQL support: run schema.sql against your database and "
                "swap this class for a psycopg-backed implementation. The rest "
                "of the bot only uses the methods defined here."
            )
        return url

    def migrate(self) -> None:
        self._conn.executescript(SCHEMA_PATH.read_text(encoding="utf-8"))
        self._conn.commit()

    @contextmanager
    def transaction(self) -> Iterator[sqlite3.Connection]:
        try:
            yield self._conn
            self._conn.commit()
        except Exception:
            self._conn.rollback()
            raise

    def close(self) -> None:
        self._conn.close()

    # -- runs ----------------------------------------------------------------
    def start_run(
        self, run_id: str, mode: str, config: Mapping[str, Any], *,
        exchange: str = "", symbols: Iterable[str] = (), notes: str = "",
        git_revision: str = "",
    ) -> str:
        with self.transaction() as conn:
            conn.execute(
                """INSERT OR REPLACE INTO runs
                   (run_id, mode, started_at, exchange, symbols, config_json,
                    git_revision, notes)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    run_id, mode, _iso(pd.Timestamp.now(tz="UTC")), exchange,
                    ",".join(symbols), _dumps(config), git_revision, notes,
                ),
            )
        return run_id

    def finish_run(self, run_id: str) -> None:
        with self.transaction() as conn:
            conn.execute(
                "UPDATE runs SET finished_at = ? WHERE run_id = ?",
                (_iso(pd.Timestamp.now(tz="UTC")), run_id),
            )

    # -- trades ---------------------------------------------------------------
    def record_trade(self, run_id: str, trade: Mapping[str, Any], *, timeframe: str = "") -> None:
        features = {
            key[2:]: value for key, value in trade.items() if key.startswith("f_")
        }
        with self.transaction() as conn:
            conn.execute(
                """INSERT INTO trades (
                    run_id, symbol, timeframe, side, quantity, entry_time, exit_time,
                    entry_price, exit_price, stop_price, target_price, gross_pnl, fees,
                    slippage_cost, net_pnl, r_multiple, bars_held, holding_hours,
                    regime_at_entry, entry_reason, exit_reason, equity_before,
                    equity_after, max_favourable, max_adverse, legs,
                    rsi, bb_upper, bb_mid, bb_lower, bb_width, atr, adx, zscore,
                    ema_trend, vwap, features_json
                ) VALUES (""" + ",".join("?" * 37) + ")",
                (
                    run_id,
                    trade.get("symbol"),
                    timeframe,
                    trade.get("side"),
                    trade.get("quantity"),
                    _iso(trade.get("entry_time")),
                    _iso(trade.get("exit_time")),
                    trade.get("entry_price"),
                    trade.get("exit_price"),
                    trade.get("stop_price"),
                    trade.get("target_price"),
                    trade.get("gross_pnl"),
                    trade.get("fees", 0.0),
                    trade.get("slippage_cost", 0.0),
                    trade.get("net_pnl"),
                    trade.get("r_multiple"),
                    trade.get("bars_held"),
                    trade.get("holding_hours"),
                    trade.get("regime_at_entry"),
                    trade.get("entry_reason"),
                    trade.get("exit_reason"),
                    trade.get("equity_before"),
                    trade.get("equity_after"),
                    trade.get("max_favourable"),
                    trade.get("max_adverse"),
                    trade.get("legs", 1),
                    *[features.get(name) for name in _SNAPSHOT_FEATURES],
                    _dumps(features),
                ),
            )

    def record_trades_frame(self, run_id: str, trades: pd.DataFrame, *, timeframe: str = "") -> int:
        if trades is None or trades.empty:
            return 0
        for record in trades.to_dict("records"):
            self.record_trade(run_id, record, timeframe=timeframe)
        return len(trades)

    def load_trades(self, run_id: str | None = None) -> pd.DataFrame:
        query = "SELECT * FROM trades"
        params: tuple = ()
        if run_id:
            query += " WHERE run_id = ?"
            params = (run_id,)
        return pd.read_sql_query(query + " ORDER BY entry_time", self._conn, params=params)

    # -- rejections -------------------------------------------------------------
    def record_rejection(
        self, run_id: str, timestamp: Any, symbol: str, code: str, detail: str,
        regime: str = "", side: str = "",
    ) -> None:
        with self.transaction() as conn:
            conn.execute(
                """INSERT INTO rejections (run_id, timestamp, symbol, code, detail,
                                           regime, side)
                   VALUES (?, ?, ?, ?, ?, ?, ?)""",
                (run_id, _iso(timestamp), symbol, code, detail, regime, side),
            )

    def record_rejections_frame(self, run_id: str, rejections: pd.DataFrame) -> int:
        if rejections is None or rejections.empty:
            return 0
        rows = [
            (
                run_id, _iso(r.get("timestamp")), r.get("symbol", ""), r.get("code", ""),
                r.get("detail", ""), r.get("regime", ""), r.get("side", ""),
            )
            for r in rejections.to_dict("records")
        ]
        with self.transaction() as conn:
            conn.executemany(
                """INSERT INTO rejections (run_id, timestamp, symbol, code, detail,
                                           regime, side)
                   VALUES (?, ?, ?, ?, ?, ?, ?)""",
                rows,
            )
        return len(rows)

    def rejection_summary(self, run_id: str | None = None) -> pd.DataFrame:
        query = "SELECT code, COUNT(*) AS count FROM rejections"
        params: tuple = ()
        if run_id:
            query += " WHERE run_id = ?"
            params = (run_id,)
        return pd.read_sql_query(
            query + " GROUP BY code ORDER BY count DESC", self._conn, params=params
        )

    # -- orders ------------------------------------------------------------------
    def record_order(self, run_id: str, order: Any) -> None:
        with self.transaction() as conn:
            conn.execute(
                """INSERT OR REPLACE INTO orders (
                    run_id, exchange_order_id, client_id, symbol, side, order_type,
                    quantity, price, stop_price, status, filled_quantity,
                    average_price, fee, created_at, updated_at, raw_json
                ) VALUES (""" + ",".join("?" * 16) + ")",
                (
                    run_id,
                    getattr(order, "id", None),
                    getattr(order, "client_id", None),
                    getattr(order, "symbol", None),
                    getattr(getattr(order, "side", None), "value", None),
                    getattr(getattr(order, "type", None), "value", None),
                    getattr(order, "quantity", None),
                    getattr(order, "price", None),
                    getattr(order, "stop_price", None),
                    getattr(getattr(order, "status", None), "value", None),
                    getattr(order, "filled_quantity", 0.0),
                    getattr(order, "average_price", 0.0),
                    getattr(order, "fee", 0.0),
                    _iso(getattr(order, "created_at", None) or pd.Timestamp.now(tz="UTC")),
                    _iso(getattr(order, "updated_at", None)),
                    _dumps(getattr(order, "raw", {})),
                ),
            )

    def has_client_order(self, run_id: str, client_id: str) -> bool:
        """Duplicate-submission guard: a client id is used at most once per run."""
        row = self._conn.execute(
            "SELECT 1 FROM orders WHERE run_id = ? AND client_id = ? LIMIT 1",
            (run_id, client_id),
        ).fetchone()
        return row is not None

    # -- equity / events ------------------------------------------------------------
    def record_equity(
        self, run_id: str, timestamp: Any, equity: float, *, cash: float = 0.0,
        unrealised_pnl: float = 0.0, open_positions: int = 0, gross_exposure: float = 0.0,
        drawdown_pct: float = 0.0, daily_pnl_pct: float = 0.0, state: str = "",
    ) -> None:
        with self.transaction() as conn:
            conn.execute(
                """INSERT INTO equity_snapshots (
                    run_id, timestamp, equity, cash, unrealised_pnl, open_positions,
                    gross_exposure, drawdown_pct, daily_pnl_pct, state
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    run_id, _iso(timestamp), equity, cash, unrealised_pnl, open_positions,
                    gross_exposure, drawdown_pct, daily_pnl_pct, state,
                ),
            )

    def load_equity(self, run_id: str) -> pd.Series:
        frame = pd.read_sql_query(
            "SELECT timestamp, equity FROM equity_snapshots WHERE run_id = ? "
            "ORDER BY timestamp",
            self._conn,
            params=(run_id,),
        )
        if frame.empty:
            return pd.Series(dtype="float64")
        series = pd.Series(
            frame["equity"].to_numpy(),
            index=pd.DatetimeIndex(pd.to_datetime(frame["timestamp"], utc=True)),
            name="equity",
        )
        return series

    def log_event(
        self, run_id: str, level: str, category: str, message: str,
        payload: Mapping[str, Any] | None = None, timestamp: Any = None,
    ) -> None:
        with self.transaction() as conn:
            conn.execute(
                """INSERT INTO events (run_id, timestamp, level, category, message,
                                       payload_json)
                   VALUES (?, ?, ?, ?, ?, ?)""",
                (
                    run_id,
                    _iso(timestamp or pd.Timestamp.now(tz="UTC")),
                    level.upper(),
                    category,
                    message,
                    _dumps(payload or {}),
                ),
            )

    def recent_events(self, run_id: str, limit: int = 50) -> pd.DataFrame:
        return pd.read_sql_query(
            "SELECT * FROM events WHERE run_id = ? ORDER BY id DESC LIMIT ?",
            self._conn,
            params=(run_id, limit),
        )

    # -- state ----------------------------------------------------------------------
    def save_state(self, key: str, value: Mapping[str, Any]) -> None:
        with self.transaction() as conn:
            conn.execute(
                """INSERT INTO bot_state (key, value_json, updated_at)
                   VALUES (?, ?, ?)
                   ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json,
                                                  updated_at = excluded.updated_at""",
                (key, _dumps(value), _iso(pd.Timestamp.now(tz="UTC"))),
            )

    def load_state(self, key: str) -> dict[str, Any] | None:
        row = self._conn.execute(
            "SELECT value_json FROM bot_state WHERE key = ?", (key,)
        ).fetchone()
        return json.loads(row["value_json"]) if row else None

    def record_reconciliation(
        self, run_id: str, status: str, local: Any, exchange: Any,
        discrepancies: Iterable[str] = (), timestamp: Any = None,
    ) -> None:
        with self.transaction() as conn:
            conn.execute(
                """INSERT INTO reconciliations (run_id, timestamp, status, local_json,
                                                exchange_json, discrepancies)
                   VALUES (?, ?, ?, ?, ?, ?)""",
                (
                    run_id,
                    _iso(timestamp or pd.Timestamp.now(tz="UTC")),
                    status,
                    _dumps(local),
                    _dumps(exchange),
                    "; ".join(discrepancies),
                ),
            )
