"""Command-line interface.

    meanrev fetch      download and cache historical candles
    meanrev backtest   run a backtest and print the full metric set
    meanrev diagnose   explain WHY the strategy is (not) trading
    meanrev walkforward  out-of-sample validation across folds
    meanrev montecarlo   resampled drawdown / ruin distribution
    meanrev optimize     parameter search with anti-overfitting selection
    meanrev gate         evaluate the deployment checklist
    meanrev paper        run paper trading (the default mode)
    meanrev live         run live trading (requires explicit confirmation)
    meanrev dashboard    serve the monitoring dashboard
    meanrev validate-config  check a config file without running anything

Every command that can lose money prints what mode it is in before doing
anything, and live trading requires two independent confirmations.
"""

from __future__ import annotations

import argparse
import json
import logging
import sys
from pathlib import Path
from typing import Any, Sequence

import pandas as pd

from meanrev.backtest.engine import BacktestEngine
from meanrev.backtest.metrics import (
    add_time_buckets,
    compute_metrics,
    monthly_returns_table,
    performance_by,
)
from meanrev.backtest.montecarlo import MonteCarloConfig, run_monte_carlo
from meanrev.backtest.validation import run_gate, stage_plan
from meanrev.backtest.walkforward import WalkForwardAnalysis
from meanrev.config.loader import load_config, load_credentials, save_config
from meanrev.config.schema import Config, ConfigError, Mode
from meanrev.data import ohlcv as ohlcv_mod
from meanrev.data.timeframes import bars_per_day, bars_per_year
from meanrev.monitoring.dashboard import render_console
from meanrev.monitoring.logging_setup import setup_logging
from meanrev.optimization.search import (
    DEFAULT_SEARCH_SPACE,
    GridOptimiser,
    overfitting_warnings,
    sensitivity_table,
)

logger = logging.getLogger("meanrev")

DISCLAIMER = (
    "This software is a research tool. Backtested or paper results do not predict "
    "future returns. Trading cryptocurrency risks total loss of capital."
)


# --------------------------------------------------------------------------
# helpers
# --------------------------------------------------------------------------


def _load(args: argparse.Namespace) -> Config:
    overrides: dict[str, Any] = {}
    for item in getattr(args, "set", None) or []:
        if "=" not in item:
            raise SystemExit(f"--set expects key=value, got {item!r}")
        key, value = item.split("=", 1)
        overrides[key] = _coerce(value)
    if getattr(args, "mode", None):
        overrides["mode"] = args.mode
    return load_config(args.config, overrides=overrides)


def _coerce(text: str) -> Any:
    for caster in (int, float):
        try:
            return caster(text)
        except ValueError:
            continue
    lowered = text.lower()
    if lowered in ("true", "false"):
        return lowered == "true"
    if "," in text:
        return [p.strip() for p in text.split(",")]
    return text


def _candles(args: argparse.Namespace, cfg: Config) -> dict[str, pd.DataFrame]:
    """Load candles for the requested symbols, or generate a synthetic series."""
    if getattr(args, "synthetic", None):
        from meanrev.data import synthetic

        generators = {
            "range": synthetic.mean_reverting_series,
            "trend": synthetic.trending_series,
            "switch": synthetic.regime_switching_series,
            "crash": synthetic.crash_series,
        }
        if args.synthetic not in generators:
            raise SystemExit(f"--synthetic must be one of {sorted(generators)}")
        print(
            "WARNING: running on SYNTHETIC data. These results validate the engine, "
            "not the strategy. Never quote them as performance.\n"
        )
        frame = generators[args.synthetic](
            n=args.bars, timeframe=cfg.timeframes.execution
        )
        return {"SYNTH/USDT": frame}

    symbols = args.symbols or list(cfg.universe.symbols)
    out: dict[str, pd.DataFrame] = {}
    for symbol in symbols:
        path = ohlcv_mod.data_path(
            cfg.backtest.data_dir, cfg.exchange.id, symbol, cfg.timeframes.execution
        )
        if not path.exists():
            raise SystemExit(
                f"no candles for {symbol} at {path}.\n"
                f"Download them first:  meanrev fetch --symbols {symbol} "
                f"--start 2021-01-01"
            )
        frame = ohlcv_mod.slice_period(
            ohlcv_mod.load(path), args.start or cfg.backtest.start,
            args.end or cfg.backtest.end
        )
        report = ohlcv_mod.validate(frame, symbol=symbol, timeframe=cfg.timeframes.execution)
        print(f"  {report.summary()}")
        if report.coverage < 0.98:
            print(
                f"  WARNING: {symbol} coverage is {report.coverage:.2%}; results on "
                f"gap-ridden data are not trustworthy."
            )
        out[symbol] = frame
    if not out:
        raise SystemExit("no candle data available")
    return out


def _print_metrics(metrics, title: str = "Performance") -> None:
    data = metrics.to_dict()
    print(f"\n{title}\n" + "=" * 62)
    groups = {
        "Returns": ["total_return_pct", "cagr_pct", "annualised_return_pct", "final_equity"],
        "Risk": ["max_drawdown_pct", "max_drawdown_duration_bars", "volatility_annual_pct",
                 "downside_deviation_pct", "ulcer_index"],
        "Risk-adjusted": ["sharpe", "sortino", "calmar", "recovery_factor"],
        "Trades": ["trades", "win_rate_pct", "profit_factor", "expectancy", "expectancy_r",
                   "average_win", "average_loss", "payoff_ratio", "largest_win",
                   "largest_loss", "average_holding_hours", "max_consecutive_losses",
                   "max_consecutive_wins", "trades_per_week", "exposure_pct"],
        "Costs": ["total_fees", "total_slippage", "cost_drag_pct"],
        "Periods": ["best_month_pct", "worst_month_pct", "positive_months_pct",
                    "worst_period_pct"],
    }
    for group, keys in groups.items():
        print(f"\n{group}")
        for key in keys:
            value = data.get(key, 0.0)
            print(f"  {key:<32}{value:>16,.4f}" if isinstance(value, float)
                  else f"  {key:<32}{value:>16}")


# --------------------------------------------------------------------------
# commands
# --------------------------------------------------------------------------


def cmd_validate_config(args: argparse.Namespace) -> int:
    try:
        cfg = _load(args)
    except ConfigError as exc:
        print(f"INVALID CONFIGURATION\n{exc}")
        return 1
    print("configuration is valid")
    print(f"  mode              {cfg.mode.value}")
    print(f"  symbols           {', '.join(cfg.universe.symbols)}")
    print(f"  timeframes        {cfg.timeframes.execution} / "
          f"{cfg.timeframes.confirmation} / {cfg.timeframes.trend}")
    print(f"  warmup bars       {cfg.warmup_bars} "
          f"({cfg.warmup_bars / bars_per_day(cfg.timeframes.execution):.1f} days)")
    print(f"  risk per trade    {cfg.risk.risk_per_trade_pct}%")
    print(f"  daily loss limit  {cfg.risk.max_daily_loss_pct}%")
    print(f"  round-trip cost   {cfg.costs.round_trip_cost_bps:.1f} bps")
    if args.save:
        print(f"  effective config written to {save_config(cfg, args.save)}")
    return 0


def cmd_fetch(args: argparse.Namespace) -> int:
    cfg = _load(args)
    from meanrev.data.loaders import download_ohlcv
    from meanrev.exchange.ccxt_exchange import CcxtExchange

    exchange = CcxtExchange(cfg, credentials=load_credentials(cfg))
    symbols = args.symbols or list(cfg.universe.symbols)
    timeframes = args.timeframes or [cfg.timeframes.execution]

    for symbol in symbols:
        for timeframe in timeframes:
            print(f"downloading {symbol} {timeframe} from {args.start}...")
            frame = download_ohlcv(
                exchange, symbol, timeframe, start=args.start, end=args.end
            )
            if frame.empty:
                print(f"  no data returned for {symbol} {timeframe}")
                continue
            path = ohlcv_mod.data_path(
                cfg.backtest.data_dir, cfg.exchange.id, symbol, timeframe
            )
            existing = ohlcv_mod.load(path) if path.exists() else ohlcv_mod.empty_frame()
            merged = ohlcv_mod.merge(existing, frame)
            ohlcv_mod.save(merged, path)
            report = ohlcv_mod.validate(merged, symbol=symbol, timeframe=timeframe)
            print(f"  saved {path}")
            print(f"  {report.summary()}")
    return 0


def cmd_backtest(args: argparse.Namespace) -> int:
    cfg = _load(args).replace(mode=Mode.BACKTEST.value)
    print(f"BACKTEST | {DISCLAIMER}\n")
    candles = _candles(args, cfg)

    result = BacktestEngine(cfg).run(candles)
    metrics = compute_metrics(
        result.equity_curve, result.trades,
        bars_per_year=bars_per_year(result.timeframe),
        initial_equity=result.initial_equity,
    )
    print(f"\n{result.summary()}")
    _print_metrics(metrics)

    if not result.trades.empty:
        print("\nExit reasons")
        for reason, count in result.trades["exit_reason"].value_counts().items():
            print(f"  {reason:<28}{count:>6}")
        print("\nPerformance by regime at entry")
        print(performance_by(result.trades, "regime_at_entry").to_string())
        buckets = add_time_buckets(result.trades)
        if "session" in buckets:
            print("\nPerformance by session")
            print(performance_by(buckets, "session").to_string())
        table = monthly_returns_table(result.equity_curve)
        if not table.empty:
            print("\nMonthly returns (%)")
            print(table.round(2).to_string())

    if not result.rejections.empty and args.show_rejections:
        print("\nTop rejection reasons")
        print(result.rejections["code"].value_counts().head(15).to_string())

    gate = run_gate(backtest_metrics=metrics, trades=result.trades,
                    config=cfg.validation)
    print("\n" + gate.report())

    if args.output:
        out = Path(args.output)
        out.mkdir(parents=True, exist_ok=True)
        result.equity_curve.to_csv(out / "equity.csv")
        result.trades.to_csv(out / "trades.csv", index=False)
        result.rejections.to_csv(out / "rejections.csv", index=False)
        (out / "metrics.json").write_text(json.dumps(metrics.to_dict(), indent=2))
        save_config(cfg, out / "config.json")
        print(f"\nartifacts written to {out}")

    if args.db:
        from meanrev.database.store import Database

        db = Database(cfg.database.url)
        run_id = f"backtest-{pd.Timestamp.now(tz='UTC').strftime('%Y%m%d%H%M%S')}"
        db.start_run(run_id, "backtest", cfg.to_dict(), exchange=cfg.exchange.id,
                     symbols=result.symbols)
        db.record_trades_frame(run_id, result.trades, timeframe=result.timeframe)
        db.record_rejections_frame(run_id, result.rejections)
        db.finish_run(run_id)
        print(f"stored as run {run_id} in {cfg.database.url}")
    return 0 if gate.passed else 2


def cmd_diagnose(args: argparse.Namespace) -> int:
    """Explain why the strategy is or is not trading - the most useful command."""
    cfg = _load(args)
    candles = _candles(args, cfg)
    symbol, frame = next(iter(candles.items()))

    from meanrev.indicators.features import build_feature_set
    from meanrev.strategy.regime import regime_series

    features = build_feature_set(
        {cfg.timeframes.execution: frame}, cfg.indicators, cfg.timeframes
    ).iloc[cfg.warmup_bars:]
    if features.empty:
        print(f"not enough data: {len(frame)} bars < {cfg.warmup_bars} warmup bars")
        return 1

    print(f"\nDiagnostics for {symbol} ({len(features)} usable bars)\n" + "=" * 62)
    regimes = regime_series(features, cfg.regime)
    print("\nRegime distribution")
    for name, share in (regimes.value_counts(normalize=True) * 100).items():
        print(f"  {name:<20}{share:>8.2f}%")

    print("\nIndicator distribution (percentiles)")
    for column in ("rsi", "zscore", "adx", "atr_pct", "bb_width_pct", "atr_ratio"):
        if column not in features:
            continue
        q = features[column].quantile([0.01, 0.05, 0.5, 0.95, 0.99])
        print(f"  {column:<14} p1 {q.iloc[0]:>8.2f}  p5 {q.iloc[1]:>8.2f}  "
              f"p50 {q.iloc[2]:>8.2f}  p95 {q.iloc[3]:>8.2f}  p99 {q.iloc[4]:>8.2f}")

    print("\nIndividual condition pass rates (long side)")
    conditions = {
        "regime == RANGE": (regimes == "RANGE"),
        f"RSI <= {cfg.entry.rsi_oversold}": features["rsi"] <= cfg.entry.rsi_oversold,
        f"z <= {cfg.entry.zscore_long}": features["zscore"] <= cfg.entry.zscore_long,
        "low <= lower band": features["low"] <= features["bb_lower"],
        "close < mean": features["close"] < features["mean"],
        f"ADX < {cfg.regime.adx_trend_min}": features["adx"] < cfg.regime.adx_trend_min,
    }
    for name, mask in conditions.items():
        print(f"  {name:<28}{100.0 * mask.mean():>8.2f}%")

    combined = None
    for mask in conditions.values():
        combined = mask if combined is None else (combined & mask)
    print(f"  {'ALL SIMULTANEOUSLY':<28}{100.0 * combined.mean():>8.2f}% "
          f"({int(combined.sum())} bars)")

    breakeven = cfg.costs.round_trip_cost_bps
    typical_move = (
        10_000.0 * (features["bb_mid"] - features["bb_lower"]) / features["close"]
    ).median()
    print(f"\nCost analysis")
    print(f"  round-trip cost                {breakeven:>8.1f} bps")
    print(f"  median lower-band -> mean move {typical_move:>8.1f} bps")
    print(f"  edge after costs               {typical_move - breakeven:>8.1f} bps")
    if typical_move <= breakeven * 1.5:
        print("  WARNING: the typical reversion barely exceeds trading costs on this "
              "symbol/timeframe. The strategy is structurally fragile here.")

    result = BacktestEngine(cfg.replace(mode=Mode.BACKTEST.value)).run(
        {symbol: frame}
    )
    print(f"\nBacktest over the same data: {result.summary()}")
    if not result.rejections.empty:
        print("\nMost common rejection reasons")
        print(result.rejections["code"].value_counts().head(12).to_string())
        binding = result.rejections["code"].value_counts().index[0]
        print(f"\nBinding constraint: '{binding}'. Loosen this first if the trade "
              f"count is too low - but re-validate out of sample afterwards.")
    return 0


def cmd_walkforward(args: argparse.Namespace) -> int:
    cfg = _load(args).replace(mode=Mode.BACKTEST.value)
    candles = _candles(args, cfg)
    symbol, frame = next(iter(candles.items()))

    from meanrev.optimization.search import sample_grid

    space = dict(DEFAULT_SEARCH_SPACE)
    grid = sample_grid(space, args.trials, seed=cfg.backtest.seed)
    analysis = WalkForwardAnalysis(cfg, frame, symbol=symbol)
    report = analysis.run(
        grid,
        train_bars=args.train,
        validate_bars=args.validate,
        test_bars=args.test,
        anchored=not args.rolling,
        max_folds=args.max_folds,
    )
    print(f"\nWalk-forward: {report.summary()}\n")
    for fold in report.folds:
        print(fold.fold.describe(frame.index))
        print(f"   parameters: {fold.parameters}")
        print(f"   train  {fold.train_metrics.summary()}")
        print(f"   test   {fold.test_metrics.summary()}")
    print("\nParameter stability across folds")
    print(report.parameter_stability().to_string())
    _print_metrics(report.oos_metrics, "Out-of-sample (stitched)")

    gate = run_gate(walkforward=report, config=cfg.validation)
    print("\n" + gate.report())
    return 0 if gate.passed else 2


def cmd_montecarlo(args: argparse.Namespace) -> int:
    cfg = _load(args).replace(mode=Mode.BACKTEST.value)
    if args.trades:
        trades = pd.read_csv(args.trades)
    else:
        candles = _candles(args, cfg)
        trades = BacktestEngine(cfg).run(candles).trades
    if trades.empty:
        print("no trades to resample - run a backtest that produces trades first")
        return 1

    mc_cfg = MonteCarloConfig(
        simulations=args.simulations,
        method=args.method,
        cost_multiplier_range=(1.0, args.cost_stress),
        ruin_threshold_pct=args.ruin_threshold,
        seed=cfg.backtest.seed,
    )
    report = run_monte_carlo(trades, cfg.backtest.initial_equity, mc_cfg)
    print(f"\nMonte Carlo\n{'=' * 62}\n{report.summary()}\n")
    for key, value in report.to_dict().items():
        print(f"  {key:<34}{value:>14,.4f}")
    gate = run_gate(monte_carlo=report, config=cfg.validation)
    print("\n" + gate.report())
    return 0 if gate.passed else 2


def cmd_optimize(args: argparse.Namespace) -> int:
    cfg = _load(args).replace(mode=Mode.BACKTEST.value)
    candles = _candles(args, cfg)
    symbol, frame = next(iter(candles.items()))

    print(
        "\nNOTE: optimisation results are in-sample by construction. Anything "
        "selected here MUST be re-validated with `meanrev walkforward` before it "
        "is trusted.\n"
    )
    optimiser = GridOptimiser(cfg, frame, symbol=symbol)
    report = optimiser.run(max_trials=args.trials, neighbours=args.neighbours)
    print(report.summary())

    frame_out = report.frame(scored_only=True)
    if not frame_out.empty:
        print(f"\nTop 10 of {len(frame_out)} scored trials (by plateau score)")
        print(frame_out.head(10).to_string(index=False))
    else:
        print("\nNo trial produced enough trades to be scored - widen the search "
              "space, lengthen the data window, or loosen the entry filter.")
    for parameter in args.sensitivity or []:
        table = sensitivity_table(report, parameter)
        if not table.empty:
            print(f"\nSensitivity: {parameter}")
            print(table.round(4).to_string())

    print("\nOverfitting warnings")
    for warning in overfitting_warnings(report):
        print(f"  - {warning}")

    if args.output and report.best is not None:
        path = Path(args.output)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(report.best.parameters, indent=2))
        print(f"\nselected parameters written to {path}")
    return 0


def cmd_gate(args: argparse.Namespace) -> int:
    print(stage_plan())
    cfg = _load(args).replace(mode=Mode.BACKTEST.value)
    candles = _candles(args, cfg)
    result = BacktestEngine(cfg).run(candles)
    metrics = compute_metrics(
        result.equity_curve, result.trades,
        bars_per_year=bars_per_year(result.timeframe),
        initial_equity=result.initial_equity,
    )
    mc = (
        run_monte_carlo(result.trades, cfg.backtest.initial_equity,
                        MonteCarloConfig(simulations=args.simulations,
                                         seed=cfg.backtest.seed))
        if not result.trades.empty else None
    )
    gate = run_gate(backtest_metrics=metrics, monte_carlo=mc, trades=result.trades,
                    config=cfg.validation)
    print("\n" + gate.report())
    return 0 if gate.passed else 2


def _build_trader(cfg: Config, args: argparse.Namespace):
    from meanrev.database.store import Database
    from meanrev.live.trader import Trader
    from meanrev.news.manager import NewsFilter
    from meanrev.news.providers import build_provider

    news_filter = None
    if cfg.news.enabled:
        provider = build_provider(cfg.news.providers[0], calendar_path=cfg.news.calendar_path)
        news_filter = NewsFilter(cfg.news, provider)

    database = Database(cfg.database.url) if not args.no_db else None

    if cfg.mode is Mode.LIVE:
        from meanrev.exchange.ccxt_exchange import CcxtExchange

        exchange = CcxtExchange(cfg, credentials=load_credentials(cfg))
    else:
        from meanrev.exchange.paper import PaperExchange

        exchange = PaperExchange(
            initial_balance=cfg.backtest.initial_equity, costs=cfg.costs
        )
        if args.feed == "exchange":
            from meanrev.exchange.ccxt_exchange import CcxtExchange

            live_feed = CcxtExchange(cfg, credentials={})
            exchange = _PaperWithLiveFeed(exchange, live_feed)

    return Trader(cfg, exchange, database=database, news_filter=news_filter)


class _PaperWithLiveFeed:
    """Paper execution driven by a real market-data feed.

    Delegates market data to the live venue and everything else to the paper
    exchange, which is exactly what "paper trading on real prices" means.
    """

    def __init__(self, paper, feed) -> None:
        self._paper = paper
        self._feed = feed
        self.name = f"paper({feed.name})"

    def fetch_ohlcv(self, symbol: str, timeframe: str, **kwargs):
        frame = self._feed.fetch_ohlcv(symbol, timeframe, **kwargs)
        if not frame.empty:
            self._paper.load(symbol, frame)
            self._paper.advance(symbol, frame.iloc[-1], frame.index[-1])
        return frame

    def fetch_ticker(self, symbol: str):
        return self._feed.fetch_ticker(symbol)

    def fetch_order_book(self, symbol: str, limit: int = 20):
        return self._feed.fetch_order_book(symbol, limit)

    def symbol_limits(self, symbol: str):
        return self._feed.symbol_limits(symbol)

    def server_time(self):
        return self._feed.server_time()

    def clock_skew_ms(self) -> float:
        return self._feed.clock_skew_ms()

    def __getattr__(self, item):  # account + trading go to the simulator
        return getattr(self._paper, item)

    @property
    def is_live(self) -> bool:
        return False


def cmd_paper(args: argparse.Namespace) -> int:
    cfg = _load(args).replace(mode=Mode.PAPER.value)
    setup_logging(cfg.logging.level, cfg.logging.directory, json_lines=cfg.logging.json_lines)
    print(f"PAPER TRADING - no real orders will be submitted.\n{DISCLAIMER}\n")
    trader = _build_trader(cfg, args)
    _run_trader(trader, args)
    return 0


def cmd_live(args: argparse.Namespace) -> int:
    cfg = _load(args)
    if cfg.mode is not Mode.LIVE or not cfg.live.confirm_live:
        print(
            "REFUSED: live trading requires mode=live AND live.confirm_live=true in "
            "the configuration file. This double confirmation is deliberate."
        )
        return 1
    if not args.yes:
        print(
            "\nYou are about to trade REAL MONEY.\n"
            f"  exchange   {cfg.exchange.id} (testnet={cfg.exchange.testnet})\n"
            f"  symbols    {', '.join(cfg.universe.symbols)}\n"
            f"  risk/trade {cfg.risk.risk_per_trade_pct}%\n"
            f"  daily stop {cfg.risk.max_daily_loss_pct}%\n"
        )
        answer = input("Type 'I ACCEPT THE RISK' to continue: ").strip()
        if answer != "I ACCEPT THE RISK":
            print("aborted")
            return 1

    setup_logging(cfg.logging.level, cfg.logging.directory, json_lines=cfg.logging.json_lines)
    logger.warning("LIVE TRADING STARTING - real orders will be submitted")
    trader = _build_trader(cfg, args)
    _run_trader(trader, args)
    return 0


def _run_trader(trader, args: argparse.Namespace) -> None:
    if args.dashboard:
        import threading

        from meanrev.monitoring.dashboard import create_app

        try:
            import uvicorn  # type: ignore
        except ImportError:
            print("uvicorn is not installed; running without the web dashboard")
        else:
            app = create_app(lambda: trader.last_status,
                             trader.config.dashboard.refresh_seconds)
            thread = threading.Thread(
                target=uvicorn.run,
                args=(app,),
                kwargs={
                    "host": trader.config.dashboard.host,
                    "port": trader.config.dashboard.port,
                    "log_level": "warning",
                },
                daemon=True,
            )
            thread.start()
            print(f"dashboard: http://{trader.config.dashboard.host}:"
                  f"{trader.config.dashboard.port}")

    try:
        if args.cycles:
            for _ in range(args.cycles):
                status = trader.run_cycle()
                print(render_console(status))
        else:
            trader.run_forever()
    except KeyboardInterrupt:
        print("\nstopping (open positions are left protected by their stops)")
        trader.stop()


def cmd_dashboard(args: argparse.Namespace) -> int:
    """Serve the dashboard against the most recent run stored in the database."""
    cfg = _load(args)
    from meanrev.database.store import Database
    from meanrev.monitoring.dashboard import create_app

    db = Database(cfg.database.url)
    state = db.load_state(f"risk_state:{cfg.mode.value}")
    if state is None:
        print("no stored bot state found - start `meanrev paper` first")
        return 1

    def provider():
        stored = db.load_state(f"risk_state:{cfg.mode.value}") or {}
        return {
            "mode": cfg.mode.value,
            "state": "RED" if stored.get("drawdown_halt") else "GREEN",
            "equity": stored.get("equity", 0.0),
            "cash": stored.get("equity", 0.0),
            "unrealised_pnl": 0.0,
            "daily_pnl_pct": 0.0,
            "weekly_pnl_pct": 0.0,
            "drawdown_pct": 0.0,
            "open_positions": 0,
            "trades_today": stored.get("trades_today", 0),
            "consecutive_losses": stored.get("consecutive_losses", 0),
            "gate_reasons": [],
            "gate_warnings": ["read-only view of stored state"],
            "news_status": "n/a",
            "regimes": {},
            "symbols": list(cfg.universe.symbols),
            "last_update": pd.Timestamp.now(tz="UTC").isoformat(),
            "positions": [],
            "indicators": {},
        }

    try:
        import uvicorn  # type: ignore
    except ImportError:
        print("uvicorn is required: pip install 'fastapi[standard]' uvicorn")
        return 1
    uvicorn.run(create_app(provider, cfg.dashboard.refresh_seconds),
                host=cfg.dashboard.host, port=cfg.dashboard.port, log_level="warning")
    return 0


# --------------------------------------------------------------------------
# argument parsing
# --------------------------------------------------------------------------


def _add_global_flags(parser: argparse.ArgumentParser, *, suppress: bool = False) -> None:
    """Register the flags accepted both before and after the subcommand.

    Subparser copies use ``SUPPRESS`` defaults so that omitting them does not
    overwrite a value given before the subcommand - ``meanrev --set x=1 backtest``
    and ``meanrev backtest --set x=1`` both work.
    """
    default = argparse.SUPPRESS if suppress else None
    parser.add_argument("--config", "-c", default=default,
                        help="path to a JSON/YAML config")
    parser.add_argument("--set", action="append", metavar="KEY=VALUE",
                        default=argparse.SUPPRESS if suppress else None,
                        help="override a config value, e.g. --set risk.risk_per_trade_pct=0.5")
    parser.add_argument("--log-level", default=argparse.SUPPRESS if suppress else "INFO")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="meanrev",
        description="Institutional-style crypto mean-reversion bot",
        epilog=DISCLAIMER,
    )
    _add_global_flags(parser)
    _sub = parser.add_subparsers(dest="command", required=True)

    class _Sub:
        """Adds the global flags to every subcommand as it is created."""

        @staticmethod
        def add_parser(name: str, **kwargs) -> argparse.ArgumentParser:
            created = _sub.add_parser(name, **kwargs)
            _add_global_flags(created, suppress=True)
            return created

    sub = _Sub()

    def add_data_args(p: argparse.ArgumentParser) -> None:
        p.add_argument("--symbols", nargs="*", help="symbols to use (default: config universe)")
        p.add_argument("--start", help="ISO start date (UTC)")
        p.add_argument("--end", help="ISO end date (UTC)")
        p.add_argument("--synthetic", choices=["range", "trend", "switch", "crash"],
                       help="run on generated data (engine validation only)")
        p.add_argument("--bars", type=int, default=20_000,
                       help="bars to generate with --synthetic")

    p = sub.add_parser("validate-config", help="validate a configuration file")
    p.add_argument("--save", help="write the effective config to this path")
    p.add_argument("--mode", choices=[m.value for m in Mode])
    p.set_defaults(func=cmd_validate_config)

    p = sub.add_parser("fetch", help="download historical candles")
    p.add_argument("--symbols", nargs="*")
    p.add_argument("--timeframes", nargs="*")
    p.add_argument("--start", default="2021-01-01")
    p.add_argument("--end")
    p.set_defaults(func=cmd_fetch)

    p = sub.add_parser("backtest", help="run a backtest")
    add_data_args(p)
    p.add_argument("--output", "-o", help="directory for equity/trades/metrics artifacts")
    p.add_argument("--db", action="store_true", help="persist results to the database")
    p.add_argument("--show-rejections", action="store_true")
    p.set_defaults(func=cmd_backtest)

    p = sub.add_parser("diagnose", help="explain why the strategy does or does not trade")
    add_data_args(p)
    p.set_defaults(func=cmd_diagnose)

    p = sub.add_parser("walkforward", help="out-of-sample walk-forward validation")
    add_data_args(p)
    p.add_argument("--train", type=int, default=20_000)
    p.add_argument("--validate", type=int, default=5_000)
    p.add_argument("--test", type=int, default=5_000)
    p.add_argument("--trials", type=int, default=24)
    p.add_argument("--max-folds", type=int, default=None)
    p.add_argument("--rolling", action="store_true", help="rolling instead of anchored windows")
    p.set_defaults(func=cmd_walkforward)

    p = sub.add_parser("montecarlo", help="Monte Carlo stress test")
    add_data_args(p)
    p.add_argument("--trades", help="CSV of trades (default: run a backtest first)")
    p.add_argument("--simulations", type=int, default=2_000)
    p.add_argument("--method", choices=["shuffle", "bootstrap", "block"], default="bootstrap")
    p.add_argument("--cost-stress", type=float, default=2.0,
                   help="upper bound of the cost multiplier")
    p.add_argument("--ruin-threshold", type=float, default=30.0)
    p.set_defaults(func=cmd_montecarlo)

    p = sub.add_parser("optimize", help="parameter search with stability selection")
    add_data_args(p)
    p.add_argument("--trials", type=int, default=60)
    p.add_argument("--neighbours", type=int, default=3)
    p.add_argument("--sensitivity", nargs="*")
    p.add_argument("--output", "-o")
    p.set_defaults(func=cmd_optimize)

    p = sub.add_parser("gate", help="evaluate the deployment checklist")
    add_data_args(p)
    p.add_argument("--simulations", type=int, default=2_000)
    p.set_defaults(func=cmd_gate)

    p = sub.add_parser("paper", help="run paper trading")
    p.add_argument("--cycles", type=int, help="run N cycles then exit")
    p.add_argument("--dashboard", action="store_true")
    p.add_argument("--no-db", action="store_true")
    p.add_argument("--feed", choices=["paper", "exchange"], default="exchange",
                   help="market-data source for paper trading")
    p.set_defaults(func=cmd_paper)

    p = sub.add_parser("live", help="run live trading (real money)")
    p.add_argument("--cycles", type=int)
    p.add_argument("--dashboard", action="store_true")
    p.add_argument("--no-db", action="store_true")
    p.add_argument("--feed", choices=["paper", "exchange"], default="exchange")
    p.add_argument("--yes", action="store_true", help="skip the interactive confirmation")
    p.set_defaults(func=cmd_live)

    p = sub.add_parser("dashboard", help="serve the monitoring dashboard")
    p.set_defaults(func=cmd_dashboard)
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    for name, fallback in (("config", None), ("set", None), ("log_level", "INFO")):
        if not hasattr(args, name):
            setattr(args, name, fallback)
    logging.basicConfig(
        level=getattr(logging, args.log_level.upper(), logging.INFO),
        format="%(asctime)s %(levelname)-8s %(name)s | %(message)s",
    )
    try:
        return int(args.func(args))
    except ConfigError as exc:
        print(f"configuration error:\n{exc}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("\ninterrupted", file=sys.stderr)
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
