-- Mean-reversion bot storage schema (SQLite dialect; PostgreSQL-compatible
-- apart from AUTOINCREMENT -> BIGSERIAL and TEXT timestamps -> TIMESTAMPTZ).
--
-- Design notes:
--  * Timestamps are stored as ISO-8601 UTC strings so they are readable,
--    sortable and timezone-unambiguous.
--  * `trades` holds every field the specification requires for post-hoc
--    analysis, including the indicator snapshot at entry.
--  * `rejections` is deliberately as important as `trades`: knowing why the
--    bot did NOT trade is what makes the strategy improvable.
--  * `bot_state` persists risk state so a restart cannot reset the daily-loss
--    limit by accident.

CREATE TABLE IF NOT EXISTS runs (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id          TEXT    NOT NULL UNIQUE,
    mode            TEXT    NOT NULL,           -- backtest | paper | live
    started_at      TEXT    NOT NULL,
    finished_at     TEXT,
    exchange        TEXT,
    symbols         TEXT,
    config_json     TEXT    NOT NULL,
    git_revision    TEXT,
    notes           TEXT
);

CREATE TABLE IF NOT EXISTS trades (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id              TEXT    NOT NULL,
    symbol              TEXT    NOT NULL,
    timeframe           TEXT    NOT NULL,
    side                TEXT    NOT NULL,       -- long | short
    quantity            REAL    NOT NULL,
    entry_time          TEXT    NOT NULL,
    exit_time           TEXT,
    entry_price         REAL    NOT NULL,
    exit_price          REAL,
    stop_price          REAL    NOT NULL,
    target_price        REAL    NOT NULL,
    gross_pnl           REAL,
    fees                REAL    NOT NULL DEFAULT 0,
    slippage_cost       REAL    NOT NULL DEFAULT 0,
    net_pnl             REAL,
    r_multiple          REAL,
    bars_held           INTEGER,
    holding_hours       REAL,
    regime_at_entry     TEXT,
    entry_reason        TEXT,
    exit_reason         TEXT,
    equity_before       REAL,
    equity_after        REAL,
    max_favourable      REAL,
    max_adverse         REAL,
    legs                INTEGER NOT NULL DEFAULT 1,
    -- indicator snapshot at entry (specification section 27)
    rsi                 REAL,
    bb_upper            REAL,
    bb_mid              REAL,
    bb_lower            REAL,
    bb_width            REAL,
    atr                 REAL,
    adx                 REAL,
    zscore              REAL,
    ema_trend           REAL,
    vwap                REAL,
    features_json       TEXT,
    FOREIGN KEY (run_id) REFERENCES runs(run_id)
);

CREATE INDEX IF NOT EXISTS idx_trades_run     ON trades(run_id);
CREATE INDEX IF NOT EXISTS idx_trades_symbol  ON trades(symbol, entry_time);
CREATE INDEX IF NOT EXISTS idx_trades_regime  ON trades(regime_at_entry);

CREATE TABLE IF NOT EXISTS rejections (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id      TEXT NOT NULL,
    timestamp   TEXT NOT NULL,
    symbol      TEXT NOT NULL,
    code        TEXT NOT NULL,      -- machine-readable reason
    detail      TEXT,
    regime      TEXT,
    side        TEXT
);

CREATE INDEX IF NOT EXISTS idx_rejections_run  ON rejections(run_id, code);
CREATE INDEX IF NOT EXISTS idx_rejections_time ON rejections(timestamp);

CREATE TABLE IF NOT EXISTS orders (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id              TEXT NOT NULL,
    exchange_order_id   TEXT,
    client_id           TEXT,
    symbol              TEXT NOT NULL,
    side                TEXT NOT NULL,
    order_type          TEXT NOT NULL,
    quantity            REAL NOT NULL,
    price               REAL,
    stop_price          REAL,
    status              TEXT NOT NULL,
    filled_quantity     REAL NOT NULL DEFAULT 0,
    average_price       REAL,
    fee                 REAL NOT NULL DEFAULT 0,
    created_at          TEXT NOT NULL,
    updated_at          TEXT,
    raw_json            TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_client ON orders(run_id, client_id);

CREATE TABLE IF NOT EXISTS equity_snapshots (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id          TEXT NOT NULL,
    timestamp       TEXT NOT NULL,
    equity          REAL NOT NULL,
    cash            REAL,
    unrealised_pnl  REAL,
    open_positions  INTEGER NOT NULL DEFAULT 0,
    gross_exposure  REAL,
    drawdown_pct    REAL,
    daily_pnl_pct   REAL,
    state           TEXT
);

CREATE INDEX IF NOT EXISTS idx_equity_run ON equity_snapshots(run_id, timestamp);

CREATE TABLE IF NOT EXISTS bot_state (
    key         TEXT PRIMARY KEY,
    value_json  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id      TEXT NOT NULL,
    timestamp   TEXT NOT NULL,
    level       TEXT NOT NULL,      -- INFO | WARNING | ERROR | CRITICAL
    category    TEXT NOT NULL,      -- gate | reconcile | news | breaker | order | risk
    message     TEXT NOT NULL,
    payload_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_events_run ON events(run_id, timestamp);

CREATE TABLE IF NOT EXISTS reconciliations (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id          TEXT NOT NULL,
    timestamp       TEXT NOT NULL,
    status          TEXT NOT NULL,   -- ok | mismatch | error
    local_json      TEXT,
    exchange_json   TEXT,
    discrepancies   TEXT
);
