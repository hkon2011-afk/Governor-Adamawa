"""Walk-forward optimisation.

A single backtest over the whole history tells you what parameters *would have*
worked. That is not the question. The question is whether parameters chosen
using only past data go on to work on data that had not happened yet -- which
is the only situation the bot will ever actually be in.

Walk-forward answers it by repeatedly:

1. optimising on an in-sample window,
2. applying the winner, unchanged, to the out-of-sample window that follows,
3. rolling both windows forward and repeating.

The **out-of-sample** aggregate is the result. The in-sample numbers are
reported only so the gap between them is visible: a large gap is the signature
of overfitting, and this is the single most useful number in this module.

Rolling vs anchored: rolling (the default) keeps a fixed-length training window,
which adapts to regime change; anchored grows the window from a fixed start,
which uses more data but adapts more slowly. Crypto regimes shift hard enough
that rolling is usually the right default.
"""

from __future__ import annotations

import itertools
from collections.abc import Iterator, Sequence
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

import numpy as np

from btcbot.analytics.metrics import PerformanceReport, compute_report
from btcbot.backtest.engine import Backtester, BacktestResult
from btcbot.config import Settings
from btcbot.core.exceptions import InsufficientData
from btcbot.core.models import Candle, Trade
from btcbot.logging_setup import get_logger

log = get_logger("backtest.walkforward")


@dataclass(slots=True)
class WalkForwardWindow:
    """One in-sample/out-of-sample fold."""

    index: int
    train_start: datetime
    train_end: datetime
    test_start: datetime
    test_end: datetime
    best_params: dict[str, Any] = field(default_factory=dict)
    train_objective: float = 0.0
    train_report: PerformanceReport | None = None
    test_report: PerformanceReport | None = None
    test_trades: list[Trade] = field(default_factory=list)
    test_equity: np.ndarray = field(default_factory=lambda: np.array([]))
    test_timestamps: list[datetime] = field(default_factory=list)
    candidates_tested: int = 0

    @property
    def degradation(self) -> float:
        """In-sample CAGR minus out-of-sample CAGR.

        Large positive values mean the optimiser fitted noise. Near-zero (or
        negative) means the parameters generalised.
        """
        if not self.train_report or not self.test_report:
            return 0.0
        return self.train_report.cagr - self.test_report.cagr


@dataclass(slots=True)
class WalkForwardResult:
    """Aggregate of every out-of-sample window, stitched together."""

    windows: list[WalkForwardWindow] = field(default_factory=list)
    combined_report: PerformanceReport | None = None
    param_stability: dict[str, dict] = field(default_factory=dict)

    # Below this many qualifying windows the efficiency ratio is too noisy to
    # mean anything and is reported as unavailable rather than as a number.
    MIN_WINDOWS_FOR_EFFICIENCY = 3

    @property
    def efficiency_ratios(self) -> list[float]:
        """Per-window OOS/IS CAGR ratios, for windows with positive in-sample CAGR.

        Windows with a negative in-sample CAGR are excluded: the ratio of two
        negative numbers is positive, which would make a strategy that lost
        money in *both* periods look like it generalised perfectly.
        """
        return [
            w.test_report.cagr / w.train_report.cagr
            for w in self.windows
            if w.train_report and w.test_report and w.train_report.cagr > 0
        ]

    @property
    def efficiency(self) -> float:
        """Mean out-of-sample / in-sample CAGR ratio.

        A common rule of thumb: below ~0.5 the system is substantially
        overfitted; above ~0.7 the parameters are probably picking up something
        real. It is a diagnostic, not a guarantee -- and it is meaningless when
        computed from one or two windows, so it returns 0.0 in that case.
        Check :attr:`efficiency_is_meaningful` before quoting it.
        """
        ratios = self.efficiency_ratios
        if len(ratios) < self.MIN_WINDOWS_FOR_EFFICIENCY:
            return 0.0
        return float(np.mean(ratios))

    @property
    def efficiency_is_meaningful(self) -> bool:
        return len(self.efficiency_ratios) >= self.MIN_WINDOWS_FOR_EFFICIENCY

    def summary(self) -> str:
        lines = ["Walk-forward analysis", "=" * 78]
        header = (
            f"{'#':>2} {'train':<24} {'test':<24} {'IS CAGR':>9} {'OOS CAGR':>9} "
            f"{'OOS trades':>11}"
        )
        lines.append(header)
        lines.append("-" * len(header))
        for w in self.windows:
            is_cagr = w.train_report.cagr if w.train_report else 0.0
            oos_cagr = w.test_report.cagr if w.test_report else 0.0
            trades = w.test_report.total_trades if w.test_report else 0
            lines.append(
                f"{w.index:>2} "
                f"{w.train_start:%Y-%m-%d}..{w.train_end:%Y-%m-%d}  "
                f"{w.test_start:%Y-%m-%d}..{w.test_end:%Y-%m-%d}  "
                f"{is_cagr:>8.1%} {oos_cagr:>9.1%} {trades:>11}"
            )
        lines.append("")
        if self.efficiency_is_meaningful:
            lines.append(f"Walk-forward efficiency (OOS/IS CAGR): {self.efficiency:.2f}")
        else:
            qualifying = len(self.efficiency_ratios)
            lines.append(
                f"Walk-forward efficiency: n/a -- only {qualifying} window(s) had a "
                f"positive in-sample CAGR "
                f"(need {self.MIN_WINDOWS_FOR_EFFICIENCY}). When the strategy loses "
                "money in-sample too, the ratio is not informative."
            )
        if self.combined_report:
            lines.append("")
            lines.append("Combined OUT-OF-SAMPLE performance:")
            lines.append(self.combined_report.summary())
        if self.param_stability:
            lines.append("")
            lines.append("Parameter stability across windows:")
            for name, stats in self.param_stability.items():
                lines.append(
                    f"  {name:<26} chosen: {stats['values']} "
                    f"(most common: {stats['mode']})"
                )
        return "\n".join(lines)


def expand_grid(grid: dict[str, Sequence[Any]]) -> list[dict[str, Any]]:
    """Cartesian product of a parameter grid.

    Kept deliberately simple. A grid is easy to reason about and easy to keep
    small; the real defence against overfitting is few parameters and honest
    out-of-sample measurement, not a cleverer search.
    """
    if not grid:
        return [{}]
    keys = list(grid)
    return [dict(zip(keys, combo, strict=True)) for combo in itertools.product(*(grid[k] for k in keys))]


def apply_params(settings: Settings, params: dict[str, Any]) -> Settings:
    """Return a copy of ``settings`` with ``params`` applied.

    Keys are routed to the strategy or risk section by name. Unknown keys raise
    rather than being ignored -- a typo in a grid would otherwise produce a
    "successful" optimisation that silently varied nothing.
    """
    updated = settings.model_copy(deep=True)
    for key, value in params.items():
        if hasattr(updated.strategy, key):
            setattr(updated.strategy, key, value)
        elif hasattr(updated.risk, key):
            setattr(updated.risk, key, value)
        elif hasattr(updated.execution, key):
            setattr(updated.execution, key, value)
        else:
            raise KeyError(f"unknown parameter {key!r} -- not on strategy, risk or execution")
    # Re-validate: a grid can easily produce an invalid combination
    # (e.g. ema_fast >= ema_slow), which must fail loudly.
    return Settings.model_validate(updated.model_dump())


def slice_candles(candles: list[Candle], start_idx: int, end_idx: int) -> list[Candle]:
    return candles[max(0, start_idx): min(len(candles), end_idx)]


def _window_bounds(
    total: int, train_bars: int, test_bars: int, step_bars: int, anchored: bool
) -> Iterator[tuple[int, int, int, int]]:
    """Yield ``(train_start, train_end, test_start, test_end)`` index tuples."""
    train_start = 0
    train_end = train_bars
    while train_end + test_bars <= total:
        yield (0 if anchored else train_start, train_end, train_end, train_end + test_bars)
        train_start += step_bars
        train_end += step_bars


def run_walk_forward(
    settings: Settings,
    candles: list[Candle],
    grid: dict[str, Sequence[Any]],
    train_days: int = 270,
    test_days: int = 90,
    step_days: int | None = None,
    anchored: bool = False,
    bar_minutes: int = 15,
    min_train_trades: int = 8,
) -> WalkForwardResult:
    """Run a walk-forward optimisation.

    Args:
        settings: Baseline configuration; grid values override parts of it.
        candles: Full entry-timeframe history.
        grid: Parameter name -> values to try.
        train_days: In-sample window length.
        test_days: Out-of-sample window length.
        step_days: Roll size. Defaults to ``test_days`` (non-overlapping tests).
        anchored: Grow the training window instead of rolling it.
        bar_minutes: Minutes per bar, used to convert days to bar counts.
        min_train_trades: Reject in-sample candidates with fewer trades than
            this -- a parameter set that traded twice tells you nothing.

    Returns:
        A :class:`WalkForwardResult` whose combined report covers only
        out-of-sample data.
    """
    bars_per_day = (24 * 60) // bar_minutes
    train_bars = train_days * bars_per_day
    test_bars = test_days * bars_per_day
    step_bars = (step_days or test_days) * bars_per_day

    if len(candles) < train_bars + test_bars:
        raise InsufficientData(
            f"walk-forward needs at least {train_bars + test_bars:,} bars "
            f"({train_days + test_days} days), got {len(candles):,}"
        )

    combos = expand_grid(grid)
    log.info(
        "walk-forward: %d parameter combination(s), train %dd / test %dd, %s windows",
        len(combos), train_days, test_days, "anchored" if anchored else "rolling",
    )

    result = WalkForwardResult()
    all_test_trades: list[Trade] = []
    stitched_equity: list[float] = []
    stitched_times: list[datetime] = []
    stitched_bars_in_market = 0
    stitched_total_bars = 0
    equity = settings.paper_starting_balance

    bounds = list(_window_bounds(len(candles), train_bars, test_bars, step_bars, anchored))
    for index, (tr_s, tr_e, te_s, te_e) in enumerate(bounds, start=1):
        train = slice_candles(candles, tr_s, tr_e)
        test = slice_candles(candles, te_s, te_e)

        window = WalkForwardWindow(
            index=index,
            train_start=train[0].open_dt, train_end=train[-1].close_dt,
            test_start=test[0].open_dt, test_end=test[-1].close_dt,
            candidates_tested=len(combos),
        )

        # --- in-sample search -------------------------------------------
        best_score = float("-inf")
        best_params: dict[str, Any] = {}
        best_result: BacktestResult | None = None

        for params in combos:
            try:
                candidate_settings = apply_params(settings, params)
                outcome = Backtester(candidate_settings).run(train, starting_equity=equity)
            except (InsufficientData, ValueError) as exc:
                log.debug("candidate %s rejected: %s", params, exc)
                continue
            if outcome.report.total_trades < min_train_trades:
                continue
            if outcome.objective > best_score:
                best_score, best_params, best_result = outcome.objective, params, outcome

        if best_result is None:
            log.warning(
                "window %d: no candidate produced >= %d trades in-sample; skipping",
                index, min_train_trades,
            )
            continue

        window.best_params = best_params
        window.train_objective = best_score
        window.train_report = best_result.report

        # --- out-of-sample application -----------------------------------
        # The winning parameters are applied to unseen data with NO further
        # adjustment. This is the number that means something.
        oos = Backtester(apply_params(settings, best_params)).run(test, starting_equity=equity)
        window.test_report = oos.report
        window.test_trades = oos.trades
        window.test_equity = oos.equity_curve
        window.test_timestamps = oos.timestamps

        all_test_trades.extend(oos.trades)
        stitched_equity.extend(oos.equity_curve.tolist())
        stitched_times.extend(oos.timestamps)
        # Carried through so the combined report can show a real exposure figure
        # rather than a misleading 0%.
        stitched_bars_in_market += oos.bars_in_market
        stitched_total_bars += oos.bars_processed
        equity = oos.report.ending_equity  # compound into the next window

        log.info(
            "window %d: IS CAGR %.1f%% -> OOS CAGR %.1f%% | params %s",
            index, window.train_report.cagr * 100, oos.report.cagr * 100, best_params,
        )
        result.windows.append(window)

    if stitched_equity:
        result.combined_report = compute_report(
            trades=all_test_trades,
            equity_curve=stitched_equity,
            timestamps=stitched_times,
            starting_equity=settings.paper_starting_balance,
            bar_seconds=bar_minutes * 60,
            bars_in_market=stitched_bars_in_market,
            total_bars=stitched_total_bars,
        )

    result.param_stability = _stability(result.windows)
    return result


def _stability(windows: list[WalkForwardWindow]) -> dict[str, dict]:
    """Summarise how consistently the optimiser picked each parameter value.

    A parameter that jumps around between windows is being fitted to noise; one
    that keeps landing on the same value is more likely to reflect something
    structural about the market.
    """
    stability: dict[str, dict] = {}
    for window in windows:
        for name, value in window.best_params.items():
            stability.setdefault(name, {"values": []})["values"].append(value)
    for stats in stability.values():
        values = stats["values"]
        hashable = [v if not isinstance(v, list) else tuple(v) for v in values]
        stats["mode"] = max(set(hashable), key=hashable.count)
        stats["unique"] = len(set(hashable))
    return stability


# A deliberately small default grid. Every extra dimension multiplies the search
# and, more importantly, multiplies the chance of finding a combination that
# looks good purely by luck.
DEFAULT_GRID: dict[str, Sequence[Any]] = {
    "min_conditions": (5, 6, 7),
    "atr_stop_multiplier": (1.5, 1.8, 2.2),
    "min_adx": (18.0, 22.0, 26.0),
}
