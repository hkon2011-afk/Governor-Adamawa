#!/usr/bin/env python3
"""Reproduce the sample backtest documented in docs/backtesting.md.

Prefers real Binance data. Falls back to the synthetic generator only when the
archive is unreachable, and says so loudly -- synthetic results validate the
*code*, never the *strategy*.

    python scripts/run_sample_backtest.py                # real data if available
    python scripts/run_sample_backtest.py --synthetic    # force synthetic
    python scripts/run_sample_backtest.py --years 5

Writes JSON reports into ``artifacts/``.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from btcbot.analytics.metrics import format_monthly_table  # noqa: E402
from btcbot.backtest.engine import Backtester  # noqa: E402
from btcbot.config import Settings  # noqa: E402
from btcbot.core.enums import Timeframe  # noqa: E402
from btcbot.logging_setup import setup_logging  # noqa: E402

BANNER = "=" * 78


async def load_candles(settings: Settings, years: float, force_synthetic: bool):
    """Return ``(candles, source_label, is_real)``."""
    tf = settings.strategy.entry_tf

    if not force_synthetic:
        from btcbot.data.loader import ensure_dataset

        try:
            candles = await ensure_dataset(
                settings.data_dir, settings.strategy.symbol, tf, years
            )
            if candles:
                return candles, f"Binance {settings.strategy.symbol} {tf.value}", True
        except Exception as exc:
            print(f"\n!! Could not download real market data: {exc}")
            print("!! Falling back to the synthetic generator.\n")

    from btcbot.data.synthetic import generate_ohlcv

    bars = int(years * 365.25 * 24 * 60 / (tf.milliseconds / 60_000))
    return generate_ohlcv(bars, tf, seed=1), "SYNTHETIC (not market data)", False


async def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--years", type=float, default=3.0)
    parser.add_argument("--equity", type=float, default=10_000.0)
    parser.add_argument("--synthetic", action="store_true",
                        help="Skip the download and use generated data.")
    parser.add_argument("--timeframe", default="15m")
    parser.add_argument("--outdir", type=Path, default=ROOT / "artifacts")
    args = parser.parse_args()

    setup_logging("WARNING", ROOT / "logs")
    settings = Settings(_env_file=None)
    settings.strategy.entry_tf = Timeframe(args.timeframe)
    settings.ensure_directories()
    args.outdir.mkdir(parents=True, exist_ok=True)

    candles, source, is_real = await load_candles(settings, args.years, args.synthetic)

    print(BANNER)
    print(f"btcbot sample backtest  |  source: {source}")
    print(BANNER)
    if not is_real:
        print()
        print("  *** SYNTHETIC DATA WARNING ***")
        print("  These numbers demonstrate that the engine RUNS end to end.")
        print("  They say NOTHING about whether the strategy has an edge.")
        print("  The generator is a regime-switching random walk; a trend-following")
        print("  system has no edge on a random walk by construction, so the expected")
        print("  result is roughly a loss of the trading costs.")
        print("  Run `btcbot data download --years 3` for a real evaluation.")
        print()

    result = Backtester(settings).run(candles, starting_equity=args.equity, progress=True)

    print()
    print(result.summary())
    print()
    print(format_monthly_table(result.report.monthly_returns))

    payload = {
        "source": source,
        "is_real_market_data": is_real,
        "params": result.params,
        "start": result.start.isoformat() if result.start else None,
        "end": result.end.isoformat() if result.end else None,
        "bars": result.bars_processed,
        "signals_evaluated": result.signals_evaluated,
        "signals_accepted": result.signals_accepted,
        "report": result.report.to_dict(),
        "rejections": result.rejections,
        "trades": [
            {
                "entry_time": t.entry_time.isoformat(),
                "exit_time": t.exit_time.isoformat() if t.exit_time else None,
                "side": t.side.value, "entry": round(t.entry_price, 2),
                "exit": round(t.exit_price, 2) if t.exit_price else None,
                "pnl": round(t.pnl, 2), "r": round(t.r_multiple, 3),
                "reason": t.exit_reason.value if t.exit_reason else None,
                "mfe_r": round(t.mfe_r, 2), "mae_r": round(t.mae_r, 2),
                "conditions": t.conditions,
            } for t in result.trades
        ],
    }
    out = args.outdir / ("sample_backtest.json" if is_real else "sample_backtest_synthetic.json")
    out.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    print(f"\nreport written to {out.relative_to(ROOT)}")

    print()
    print(BANNER)
    print("Past performance does not predict future results. See docs/risk_disclaimer.md.")
    print(BANNER)
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
