"""FastAPI monitoring dashboard.

Read-only by design. The dashboard shows what the bot is doing; it cannot place
or cancel orders. That is a deliberate security decision: the web surface is the
most exposed part of the system, and giving it trading authority would make an
HTTP bug into a financial one. Operational control stays on the CLI and the
process signals.

**It has no authentication.** Bind it to loopback (the default) and reach it
over an SSH tunnel, or put a reverse proxy with TLS and auth in front. Never
expose it directly to the internet.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import HTMLResponse, JSONResponse

from btcbot.analytics.metrics import compute_report
from btcbot.config import Settings
from btcbot.core.enums import TradeStatus
from btcbot.logging_setup import get_logger
from btcbot.storage.repository import TradeRepository

log = get_logger("dashboard")

TEMPLATE_DIR = Path(__file__).parent / "templates"

# Fallback sampling interval when the spacing cannot be measured. Matches
# EQUITY_SNAPSHOT_SECONDS in the engine.
DEFAULT_SAMPLE_SECONDS = 300.0


def _sample_interval_seconds(timestamps: list[datetime]) -> float:
    """Median spacing between equity snapshots, in seconds.

    Sharpe is annualised by the sampling frequency, so assuming a fixed 300s
    interval produces a badly wrong number whenever the real spacing differs --
    and it routinely does, because snapshots stop while the bot is stopped and
    resume afterwards, leaving multi-hour gaps. Measuring the actual median
    spacing (robust to those gaps in a way the mean is not) keeps the ratio
    honest.
    """
    if len(timestamps) < 2:
        return DEFAULT_SAMPLE_SECONDS
    deltas = sorted(
        (b - a).total_seconds()
        for a, b in zip(timestamps, timestamps[1:], strict=False)
        if (b - a).total_seconds() > 0
    )
    if not deltas:
        return DEFAULT_SAMPLE_SECONDS
    return deltas[len(deltas) // 2]


def create_app(
    settings: Settings,
    repository: TradeRepository | None = None,
    engine=None,
) -> FastAPI:
    """Build the dashboard app.

    Args:
        settings: Runtime configuration.
        repository: Trade database. Created from ``settings`` when omitted.
        engine: Optional live :class:`~btcbot.execution.engine.TradingEngine`.
            When present the dashboard shows live in-memory state; when absent
            it falls back to the database, so the dashboard is still useful for
            reviewing history while the bot is stopped.
    """
    app = FastAPI(
        title="btcbot dashboard",
        description="Read-only monitoring for the BTC/USDT trading bot",
        version="1.0.0",
        docs_url="/api/docs",
    )
    repo = repository or TradeRepository(settings.db_url)
    app.state.settings = settings
    app.state.repo = repo
    app.state.engine = engine

    @app.on_event("startup")
    async def _startup() -> None:
        await repo.init_models()
        log.info(
            "dashboard listening on http://%s:%d",
            settings.dashboard.host, settings.dashboard.port,
        )

    # --- pages -----------------------------------------------------------

    @app.get("/", response_class=HTMLResponse)
    async def index() -> HTMLResponse:
        # The page is a static asset with a single substitution, so it is read
        # per request rather than templated -- editing the HTML takes effect
        # without a restart, which is handy while tuning the layout.
        html = (TEMPLATE_DIR / "dashboard.html").read_text(encoding="utf-8")
        html = html.replace("{{REFRESH_MS}}", str(settings.dashboard.refresh_seconds * 1000))
        return HTMLResponse(html)

    # --- API -------------------------------------------------------------

    @app.get("/api/status")
    async def status() -> JSONResponse:
        """Live engine state, or a stopped placeholder when no engine is attached."""
        if app.state.engine is not None:
            return JSONResponse(app.state.engine.status())
        return JSONResponse({
            "mode": settings.mode.value,
            "symbol": settings.strategy.symbol,
            "state": "STOPPED",
            "running": False,
            "equity": 0.0,
            "unrealized_pnl": 0.0,
            "last_price": 0.0,
            "position": None,
            "risk": {},
            "note": "No engine attached -- showing database history only.",
        })

    @app.get("/api/summary")
    async def summary() -> JSONResponse:
        """Headline figures: balance, P&L windows, win rate, drawdown."""
        mode = settings.mode.value
        now = datetime.now(UTC)
        day_start = now.replace(hour=0, minute=0, second=0, microsecond=0)
        week_start = day_start - timedelta(days=day_start.weekday())

        trades = await repo.get_closed_trades(mode=mode, limit=5000)
        counts = await repo.trade_counts(mode=mode)
        daily_pnl = await repo.pnl_since(day_start, mode=mode)
        weekly_pnl = await repo.pnl_since(week_start, mode=mode)

        curve = await repo.get_equity_curve(mode=mode, limit=5000)
        equity_values = [row.equity for row in curve]
        timestamps = [
            row.timestamp if row.timestamp.tzinfo else row.timestamp.replace(tzinfo=UTC)
            for row in curve
        ]

        starting = settings.paper_starting_balance
        report = compute_report(
            trades=trades,
            equity_curve=equity_values or [starting],
            timestamps=timestamps or [now],
            starting_equity=starting,
            bar_seconds=_sample_interval_seconds(timestamps),
        )

        engine = app.state.engine
        current_equity = engine.equity if engine is not None else (
            equity_values[-1] if equity_values else starting
        )

        return JSONResponse({
            "mode": mode,
            "symbol": settings.strategy.symbol,
            "equity": round(current_equity, 2),
            "starting_equity": round(starting, 2),
            "total_return_pct": round(report.total_return_pct, 4),
            "unrealized_pnl": round(engine.unrealized_pnl if engine else 0.0, 2),
            "daily_pnl": round(daily_pnl, 2),
            "weekly_pnl": round(weekly_pnl, 2),
            "win_rate": round(counts.get("win_rate", 0.0), 4),
            "total_trades": counts.get("total", 0),
            "wins": counts.get("wins", 0),
            "losses": counts.get("losses", 0),
            "profit_factor": round(report.profit_factor, 2),
            "sharpe_ratio": round(report.sharpe_ratio, 2),
            "max_drawdown_pct": round(report.max_drawdown_pct, 4),
            "current_drawdown_pct": round(
                engine.account.drawdown_pct if engine else 0.0, 4
            ),
            "expectancy_r": round(report.expectancy_r, 3),
            "avg_win": round(report.avg_win, 2),
            "avg_loss": round(report.avg_loss, 2),
        })

    @app.get("/api/positions")
    async def positions() -> JSONResponse:
        engine = app.state.engine
        if engine is not None and engine.position is not None:
            return JSONResponse({"open": [engine.status()["position"]]})
        open_rows = await repo.get_trades(
            mode=settings.mode.value, status=TradeStatus.OPEN, limit=10
        )
        return JSONResponse({"open": [
            {
                "side": t.side.value,
                "entry_price": t.entry_price,
                "quantity": t.quantity,
                "stop_loss": t.stop_loss,
                "opened_at": t.entry_time.isoformat(),
                "conditions": t.conditions,
            } for t in open_rows
        ]})

    @app.get("/api/trades")
    async def trades(limit: int = 25) -> JSONResponse:
        rows = await repo.get_trades(
            mode=settings.mode.value, status=TradeStatus.CLOSED, limit=min(limit, 200)
        )
        return JSONResponse({"trades": [
            {
                "id": t.id,
                "side": t.side.value,
                "entry_time": t.entry_time.isoformat(),
                "exit_time": t.exit_time.isoformat() if t.exit_time else None,
                "entry_price": round(t.entry_price, 2),
                "exit_price": round(t.exit_price, 2) if t.exit_price else None,
                "pnl": round(t.pnl, 2),
                "pnl_pct": round(t.pnl_pct, 4),
                "r_multiple": round(t.r_multiple, 2),
                "exit_reason": t.exit_reason.value if t.exit_reason else None,
                "duration_hours": round(t.duration_hours, 1),
                "conditions": t.conditions,
            } for t in rows
        ]})

    @app.get("/api/equity")
    async def equity(limit: int = 500) -> JSONResponse:
        curve = await repo.get_equity_curve(mode=settings.mode.value, limit=min(limit, 5000))
        return JSONResponse({"points": [
            {
                "t": (r.timestamp if r.timestamp.tzinfo
                      else r.timestamp.replace(tzinfo=UTC)).isoformat(),
                "equity": round(r.equity, 2),
                "drawdown": round(r.drawdown_pct, 4),
            } for r in curve
        ]})

    @app.get("/api/events")
    async def events(limit: int = 20) -> JSONResponse:
        rows = await repo.get_events(limit=min(limit, 100))
        return JSONResponse({"events": [
            {
                "timestamp": (r.timestamp if r.timestamp.tzinfo
                              else r.timestamp.replace(tzinfo=UTC)).isoformat(),
                "level": r.level,
                "event": r.event,
                "message": r.message,
            } for r in rows
        ]})

    @app.get("/api/health")
    async def health() -> JSONResponse:
        engine = app.state.engine
        healthy = engine is not None and engine.state.value not in ("HALTED_ERROR", "STOPPED")
        return JSONResponse(
            {
                "status": "ok" if healthy else "degraded",
                "engine_attached": engine is not None,
                "state": engine.state.value if engine else "STOPPED",
                "stream_connected": (
                    engine.status()["stream"].get("connected", False) if engine else False
                ),
            },
            status_code=200 if healthy else 503,
        )

    return app
