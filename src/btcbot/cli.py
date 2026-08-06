"""Command-line interface.

    btcbot run --mode paper          # trade with live data, simulated fills
    btcbot run --mode live           # trade for real (requires API keys)
    btcbot backtest --years 3        # historical simulation
    btcbot optimize                  # walk-forward parameter analysis
    btcbot data download --years 3   # populate the local data cache
    btcbot dashboard                 # monitoring UI only
    btcbot report                    # performance report from the database
    btcbot config                    # show effective configuration

Live trading requires an explicit confirmation flag. That is deliberate
friction: a typo in a shell command should not be able to start risking real
money.
"""

# ruff: noqa: B008
#   Typer's API is built on function-call defaults (`typer.Option(...)`), so
#   B008 -- correct in general -- is wrong for every Typer command signature.

from __future__ import annotations

import asyncio
import contextlib
import json
import signal
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path

import typer

from btcbot.analytics.metrics import compute_report, format_monthly_table
from btcbot.config import Settings, get_settings
from btcbot.core.enums import Timeframe, TradingMode
from btcbot.core.exceptions import BotError
from btcbot.logging_setup import get_logger, setup_logging

app = typer.Typer(
    add_completion=False,
    help="A conservative, confluence-based BTC/USDT trading bot for Binance.",
    no_args_is_help=True,
)
data_app = typer.Typer(help="Download and inspect historical market data.")
app.add_typer(data_app, name="data")

log = get_logger("cli")


def _load_settings(mode: str | None = None) -> Settings:
    """Load settings, optionally overriding the trading mode."""
    settings = get_settings()
    if mode:
        settings = settings.model_copy(update={"mode": TradingMode(mode)})
        settings = Settings.model_validate(settings.model_dump())
    settings.ensure_directories()
    setup_logging(settings.log_level, settings.log_dir, settings.log_json)
    return settings


def _fail(message: str) -> None:
    typer.secho(f"error: {message}", fg=typer.colors.RED, err=True)
    raise typer.Exit(code=1)


# --- run -------------------------------------------------------------------


@app.command()
def run(
    mode: str = typer.Option("paper", "--mode", "-m", help="paper or live"),
    dashboard: bool = typer.Option(True, help="Serve the monitoring dashboard."),
    yes_i_understand_the_risk: bool = typer.Option(
        False, "--yes-i-understand-the-risk",
        help="Required to start LIVE trading with real funds.",
    ),
) -> None:
    """Start the trading engine."""
    if mode not in ("paper", "live"):
        _fail("--mode must be 'paper' or 'live'")
    if mode == "live" and not yes_i_understand_the_risk:
        _fail(
            "live trading needs --yes-i-understand-the-risk.\n"
            "  Before you use it: read docs/risk_disclaimer.md, run paper mode for at "
            "least a month,\n  and start with an amount you are fully prepared to lose."
        )

    try:
        settings = _load_settings(mode)
    except Exception as exc:
        _fail(str(exc))
        return

    typer.secho(f"btcbot starting: {settings.describe()}", fg=typer.colors.CYAN)
    if settings.mode is TradingMode.LIVE and not settings.binance.testnet:
        typer.secho(
            "LIVE MODE ON MAINNET -- real orders, real money.", fg=typer.colors.RED, bold=True
        )

    asyncio.run(_run_async(settings, dashboard))


async def _run_async(settings: Settings, serve_dashboard: bool) -> None:
    """Run the engine and (optionally) the dashboard until interrupted."""
    from btcbot.execution.engine import build_engine

    engine = build_engine(settings)
    stop_event = asyncio.Event()

    def _signal_handler() -> None:
        log.info("shutdown signal received")
        stop_event.set()

    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        with contextlib.suppress(NotImplementedError):
            loop.add_signal_handler(sig, _signal_handler)

    server_task: asyncio.Task | None = None
    try:
        await engine.notifier.start()
        await engine.start()

        if serve_dashboard and settings.dashboard.enabled:
            import uvicorn

            from btcbot.dashboard.app import create_app

            api = create_app(settings, engine.repo, engine)
            config = uvicorn.Config(
                api, host=settings.dashboard.host, port=settings.dashboard.port,
                log_level="warning", access_log=False,
            )
            server = uvicorn.Server(config)
            server_task = asyncio.create_task(server.serve(), name="dashboard")
            typer.secho(
                f"dashboard: http://{settings.dashboard.host}:{settings.dashboard.port}",
                fg=typer.colors.GREEN,
            )

        heartbeat = asyncio.create_task(engine.run_forever(), name="heartbeat")
        await stop_event.wait()
        heartbeat.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await heartbeat

    except BotError as exc:
        log.critical("fatal error: %s", exc)
        with contextlib.suppress(Exception):
            await engine.notifier.error("Fatal error -- bot stopping", str(exc))
        raise typer.Exit(code=1) from exc
    finally:
        if server_task is not None:
            server_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await server_task
        # Positions are left open on purpose: the exchange-side stop keeps
        # protecting them across a restart or redeploy. Use `btcbot close` to
        # flatten deliberately.
        await engine.stop(close_positions=False)


# --- backtest ---------------------------------------------------------------


@app.command()
def backtest(
    data_file: Path | None = typer.Option(None, "--data", help="CSV of entry-timeframe candles."),
    years: float = typer.Option(3.0, help="Years of history to use if downloading."),
    equity: float = typer.Option(10_000.0, help="Starting equity."),
    timeframe: str = typer.Option("15m", help="Entry timeframe (5m or 15m)."),
    synthetic: bool = typer.Option(
        False, "--synthetic",
        help="Use generated data. NOT market data -- for smoke-testing only.",
    ),
    output: Path | None = typer.Option(None, "--output", "-o", help="Write a JSON report."),
    monthly: bool = typer.Option(True, help="Print the monthly returns table."),
) -> None:
    """Run a historical backtest."""
    settings = _load_settings()
    settings.strategy.entry_tf = Timeframe(timeframe)
    asyncio.run(_backtest_async(settings, data_file, years, equity, synthetic, output, monthly))


async def _backtest_async(
    settings: Settings,
    data_file: Path | None,
    years: float,
    equity: float,
    synthetic: bool,
    output: Path | None,
    monthly: bool,
) -> None:
    from btcbot.backtest.engine import Backtester
    from btcbot.data.loader import ensure_dataset, load_csv

    tf = settings.strategy.entry_tf

    if synthetic:
        from btcbot.data.synthetic import generate_ohlcv

        typer.secho(
            "WARNING: synthetic data is NOT market data. Results say whether the code "
            "runs, not whether the strategy works.",
            fg=typer.colors.YELLOW, bold=True,
        )
        bars = int(years * 365.25 * 24 * 60 / (tf.milliseconds / 60_000))
        candles = generate_ohlcv(bars, tf)
    elif data_file:
        candles = load_csv(data_file)
    else:
        try:
            candles = await ensure_dataset(
                settings.data_dir, settings.strategy.symbol, tf, years
            )
        except Exception as exc:
            _fail(
                f"could not obtain market data: {exc}\n"
                "  Run 'btcbot data download' first, pass --data <file>, or use "
                "--synthetic for a smoke test."
            )
            return

    if not candles:
        _fail("no candles to test")
        return

    result = Backtester(settings).run(candles, starting_equity=equity, progress=True)
    typer.echo("")
    typer.echo(result.summary())
    if monthly and result.report.monthly_returns:
        typer.echo("")
        typer.echo(format_monthly_table(result.report.monthly_returns))

    typer.echo("")
    typer.secho(
        "Backtests overstate live performance. See docs/risk_disclaimer.md.",
        fg=typer.colors.YELLOW,
    )

    if output:
        payload = {
            "params": result.params,
            "start": result.start.isoformat() if result.start else None,
            "end": result.end.isoformat() if result.end else None,
            "bars": result.bars_processed,
            "report": result.report.to_dict(),
            "rejections": result.rejections,
            "trades": [
                {
                    "entry_time": t.entry_time.isoformat(),
                    "exit_time": t.exit_time.isoformat() if t.exit_time else None,
                    "side": t.side.value, "entry": t.entry_price, "exit": t.exit_price,
                    "pnl": t.pnl, "r": t.r_multiple,
                    "reason": t.exit_reason.value if t.exit_reason else None,
                    "conditions": t.conditions,
                } for t in result.trades
            ],
        }
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(json.dumps(payload, indent=2), encoding="utf-8")
        typer.secho(f"report written to {output}", fg=typer.colors.GREEN)


# --- optimize ----------------------------------------------------------------


@app.command()
def optimize(
    data_file: Path | None = typer.Option(None, "--data", help="CSV of entry-timeframe candles."),
    years: float = typer.Option(3.0, help="Years of history to use if downloading."),
    train_days: int = typer.Option(270, help="In-sample window length in days."),
    test_days: int = typer.Option(90, help="Out-of-sample window length in days."),
    anchored: bool = typer.Option(False, help="Grow the training window instead of rolling it."),
    synthetic: bool = typer.Option(False, "--synthetic", help="Use generated data (smoke test)."),
    output: Path | None = typer.Option(None, "--output", "-o", help="Write a JSON report."),
) -> None:
    """Run a walk-forward optimisation (out-of-sample parameter analysis)."""
    settings = _load_settings()
    asyncio.run(
        _optimize_async(settings, data_file, years, train_days, test_days,
                        anchored, synthetic, output)
    )


async def _optimize_async(
    settings: Settings,
    data_file: Path | None,
    years: float,
    train_days: int,
    test_days: int,
    anchored: bool,
    synthetic: bool,
    output: Path | None,
) -> None:
    from btcbot.backtest.walkforward import DEFAULT_GRID, run_walk_forward
    from btcbot.data.loader import ensure_dataset, load_csv

    tf = settings.strategy.entry_tf
    if synthetic:
        from btcbot.data.synthetic import generate_ohlcv

        typer.secho("WARNING: synthetic data -- smoke test only.", fg=typer.colors.YELLOW)
        candles = generate_ohlcv(int(years * 365.25 * 96), tf)
    elif data_file:
        candles = load_csv(data_file)
    else:
        try:
            candles = await ensure_dataset(
                settings.data_dir, settings.strategy.symbol, tf, years
            )
        except Exception as exc:
            _fail(f"could not obtain market data: {exc}")
            return

    result = run_walk_forward(
        settings, candles, DEFAULT_GRID,
        train_days=train_days, test_days=test_days, anchored=anchored,
        bar_minutes=tf.milliseconds // 60_000,
    )
    typer.echo("")
    typer.echo(result.summary())
    typer.echo("")
    typer.secho(
        "Only the out-of-sample figures carry information. A walk-forward efficiency "
        "below ~0.5 means the parameters are fitted to noise.",
        fg=typer.colors.YELLOW,
    )

    if output:
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(json.dumps({
            "efficiency": result.efficiency,
            "combined": result.combined_report.to_dict() if result.combined_report else None,
            "windows": [
                {
                    "index": w.index,
                    "train": [w.train_start.isoformat(), w.train_end.isoformat()],
                    "test": [w.test_start.isoformat(), w.test_end.isoformat()],
                    "params": w.best_params,
                    "is_cagr": w.train_report.cagr if w.train_report else None,
                    "oos_cagr": w.test_report.cagr if w.test_report else None,
                } for w in result.windows
            ],
            "stability": result.param_stability,
        }, indent=2, default=str), encoding="utf-8")
        typer.secho(f"report written to {output}", fg=typer.colors.GREEN)


# --- data ----------------------------------------------------------------------


@data_app.command("download")
def data_download(
    years: float = typer.Option(3.0, help="Years of history to fetch."),
    timeframe: str = typer.Option("15m", help="Kline interval."),
    symbol: str = typer.Option("BTCUSDT", help="Trading pair."),
    force: bool = typer.Option(False, help="Re-download even if a cache exists."),
) -> None:
    """Download historical klines into the local cache."""
    settings = _load_settings()

    async def _go() -> None:
        from btcbot.data.loader import cache_path, ensure_dataset, validate_series

        tf = Timeframe(timeframe)
        typer.echo(f"downloading {years:.1f}y of {symbol} {tf.value} data...")
        try:
            candles = await ensure_dataset(settings.data_dir, symbol, tf, years, force)
        except Exception as exc:
            _fail(
                f"download failed: {exc}\n"
                "  This usually means no network access to data.binance.vision or "
                "api.binance.com\n  (corporate proxy, firewall, or a region where Binance "
                "is blocked)."
            )
            return

        stats = validate_series(candles, tf.milliseconds)
        typer.secho(
            f"saved {len(candles):,} candles to {cache_path(settings.data_dir, symbol, tf)}",
            fg=typer.colors.GREEN,
        )
        typer.echo(
            f"  {candles[0].open_dt:%Y-%m-%d} -> {candles[-1].open_dt:%Y-%m-%d} | "
            f"gaps: {stats['gaps']} ({stats['missing_bars']} missing bars) | "
            f"duplicates: {stats['duplicates']}"
        )

    asyncio.run(_go())


@data_app.command("info")
def data_info(
    timeframe: str = typer.Option("15m", help="Kline interval."),
    symbol: str = typer.Option("BTCUSDT", help="Trading pair."),
) -> None:
    """Show what is in the local data cache."""
    settings = _load_settings()
    from btcbot.data.loader import cache_path, load_csv, validate_series

    tf = Timeframe(timeframe)
    path = cache_path(settings.data_dir, symbol, tf)
    if not path.exists():
        _fail(f"no cached data at {path}. Run 'btcbot data download' first.")
        return

    candles = load_csv(path)
    stats = validate_series(candles, tf.milliseconds)
    span_days = (candles[-1].open_dt - candles[0].open_dt).days if len(candles) > 1 else 0
    typer.echo(f"file      : {path}")
    typer.echo(f"candles   : {len(candles):,} ({span_days} days, {span_days / 365.25:.2f} years)")
    typer.echo(f"range     : {candles[0].open_dt:%Y-%m-%d %H:%M} -> "
               f"{candles[-1].open_dt:%Y-%m-%d %H:%M} UTC")
    typer.echo(f"gaps      : {stats['gaps']} ({stats['missing_bars']} missing bars)")
    typer.echo(f"duplicates: {stats['duplicates']}")


# --- dashboard / report / config -------------------------------------------------


@app.command()
def dashboard(
    host: str | None = typer.Option(None, help="Bind address."),
    port: int | None = typer.Option(None, help="Port."),
) -> None:
    """Serve the monitoring dashboard against the trade database (no trading)."""
    import uvicorn

    from btcbot.dashboard.app import create_app

    settings = _load_settings()
    bind_host = host or settings.dashboard.host
    bind_port = port or settings.dashboard.port

    if bind_host not in ("127.0.0.1", "localhost", "::1"):
        typer.secho(
            f"WARNING: binding to {bind_host}. The dashboard has NO authentication -- "
            "put a TLS reverse proxy with auth in front of it.",
            fg=typer.colors.YELLOW, bold=True,
        )

    typer.secho(f"dashboard: http://{bind_host}:{bind_port}", fg=typer.colors.GREEN)
    uvicorn.run(create_app(settings), host=bind_host, port=bind_port, log_level="warning")


@app.command()
def report(
    days: int = typer.Option(90, help="How far back to include."),
    mode: str = typer.Option("paper", help="Which mode's trades to report on."),
) -> None:
    """Print a performance report from the trade database."""
    settings = _load_settings()

    async def _go() -> None:
        from btcbot.storage.repository import TradeRepository

        repo = TradeRepository(settings.db_url)
        await repo.init_models()
        try:
            since = datetime.now(UTC) - timedelta(days=days)
            trades = await repo.get_closed_trades(mode=mode, limit=10_000, since=since)
            if not trades:
                typer.secho(f"no closed {mode} trades in the last {days} days",
                            fg=typer.colors.YELLOW)
                return

            curve = await repo.get_equity_curve(mode=mode, limit=20_000)
            equity_values = [r.equity for r in curve] or [settings.paper_starting_balance]
            timestamps = [
                (r.timestamp if r.timestamp.tzinfo else r.timestamp.replace(tzinfo=UTC))
                for r in curve
            ] or [datetime.now(UTC)]

            from btcbot.dashboard.app import _sample_interval_seconds

            result = compute_report(
                trades, equity_values, timestamps,
                settings.paper_starting_balance,
                bar_seconds=_sample_interval_seconds(timestamps),
            )
            typer.echo(result.summary())
            if result.monthly_returns:
                typer.echo("")
                typer.echo(format_monthly_table(result.monthly_returns))
            if result.exit_reasons:
                typer.echo("")
                typer.echo("Exits by reason:")
                for reason, count in sorted(
                    result.exit_reasons.items(), key=lambda kv: kv[1], reverse=True
                ):
                    typer.echo(f"  {count:>5}  {reason}")
        finally:
            await repo.close()

    asyncio.run(_go())


@app.command("config")
def show_config(
    show_secrets: bool = typer.Option(False, help="Reveal whether credentials are present."),
) -> None:
    """Print the effective configuration (never prints secret values)."""
    try:
        settings = get_settings()
    except Exception as exc:
        _fail(f"invalid configuration: {exc}")
        return

    typer.secho("btcbot configuration", bold=True)
    typer.echo(f"  mode                 : {settings.mode.value}")
    typer.echo(f"  symbol               : {settings.strategy.symbol}")
    typer.echo(f"  timeframes           : {settings.strategy.htf_trend.value} trend / "
               f"{settings.strategy.mtf_trend.value} confirm / "
               f"{settings.strategy.entry_tf.value} entry")
    typer.echo(f"  database             : {settings.db_url.split('://')[0]}")
    typer.echo(f"  testnet              : {settings.binance.testnet}")
    typer.echo(f"  credentials present  : "
               f"{settings.binance.has_credentials if show_secrets else '(use --show-secrets)'}")
    typer.echo(f"  telegram             : "
               f"{'configured' if settings.telegram.is_configured else 'off'}")
    typer.echo("")
    typer.secho("  risk", bold=True)
    typer.echo(f"    risk per trade     : {settings.risk.risk_per_trade_pct:.2%}")
    typer.echo(f"    max daily loss     : {settings.risk.max_daily_loss_pct:.2%}")
    typer.echo(f"    max consec. losses : {settings.risk.max_consecutive_losses}")
    typer.echo(f"    max trades/day     : {settings.risk.max_trades_per_day}")
    typer.echo(f"    kill switch at DD  : {settings.risk.max_drawdown_pct:.2%}")
    typer.echo(f"    ATR stop           : {settings.risk.atr_stop_multiplier}x")
    typer.echo(f"    min reward:risk    : {settings.risk.min_reward_risk}")
    typer.echo(f"    TP ladder          : {settings.risk.take_profit_r_multiples} R at "
               f"{settings.risk.take_profit_fractions}")
    typer.echo("")
    typer.secho("  strategy", bold=True)
    typer.echo(f"    min conditions     : {settings.strategy.min_conditions}")
    typer.echo(f"    min ADX            : {settings.strategy.min_adx}")
    typer.echo(f"    ATR band           : {settings.strategy.min_atr_pct:.3%} - "
               f"{settings.strategy.max_atr_pct:.2%}")
    typer.echo(f"    shorts             : "
               f"{'enabled' if settings.strategy.allow_shorts else 'disabled (spot)'}")
    typer.echo(f"    quiet hours (UTC)  : {settings.strategy.low_liquidity_hours_utc}")


@app.command()
def version() -> None:
    """Print the version."""
    from btcbot import __version__

    typer.echo(f"btcbot {__version__} (python {sys.version.split()[0]})")


def main() -> None:
    """Console-script entry point."""
    app()


if __name__ == "__main__":
    main()
