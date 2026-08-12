"""Deployment gate.

Turns "does the backtest look good?" into a checklist with explicit, pre-agreed
thresholds. Every criterion is reported with its measured value, so a failure
says *what* failed and *by how much* rather than producing a verdict.

The gate is intentionally hard to pass. A strategy that fails it is not a
strategy to deploy with real money - it is a research result saying "not yet".
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np
import pandas as pd

from meanrev.backtest.metrics import PerformanceMetrics, performance_by
from meanrev.backtest.montecarlo import MonteCarloReport
from meanrev.backtest.walkforward import WalkForwardReport
from meanrev.config.schema import ValidationConfig


@dataclass(frozen=True)
class Criterion:
    """One pass/fail check with its measured value."""

    name: str
    passed: bool
    value: float
    threshold: float
    comparison: str
    note: str = ""

    def describe(self) -> str:
        mark = "PASS" if self.passed else "FAIL"
        extra = f" - {self.note}" if self.note else ""
        return (
            f"[{mark}] {self.name}: {self.value:.3f} {self.comparison} "
            f"{self.threshold:.3f}{extra}"
        )


@dataclass
class GateReport:
    """Aggregate deployment decision."""

    criteria: list[Criterion] = field(default_factory=list)
    stage: str = "unknown"

    @property
    def passed(self) -> bool:
        return bool(self.criteria) and all(c.passed for c in self.criteria)

    @property
    def failures(self) -> list[Criterion]:
        return [c for c in self.criteria if not c.passed]

    def verdict(self) -> str:
        if not self.criteria:
            return "NO DATA - the gate cannot be evaluated"
        if self.passed:
            return (
                "CANDIDATE for paper trading. Passing this gate is a licence to "
                "proceed to the next stage only - not evidence of future profit."
            )
        return (
            f"NOT READY - {len(self.failures)} of {len(self.criteria)} criteria failed. "
            "Do not deploy capital; re-specify the strategy or accept that this "
            "configuration has no demonstrated edge."
        )

    def report(self) -> str:
        lines = [f"Deployment gate ({self.stage})", "=" * 60]
        lines += [c.describe() for c in self.criteria]
        lines += ["-" * 60, self.verdict()]
        return "\n".join(lines)


def _check(name: str, value: float, threshold: float, comparison: str, note: str = "") -> Criterion:
    if not np.isfinite(value):
        return Criterion(name, False, float("nan"), threshold, comparison,
                         note or "value is not finite")
    passed = value >= threshold if comparison == ">=" else value <= threshold
    return Criterion(name, bool(passed), float(value), float(threshold), comparison, note)


def evaluate_backtest(
    metrics: PerformanceMetrics, cfg: ValidationConfig
) -> list[Criterion]:
    """Stage 1: does the in-sample backtest clear the minimum bar at all?"""
    profit_factor = metrics.profit_factor if np.isfinite(metrics.profit_factor) else 99.0
    return [
        _check("trade count", metrics.trades, cfg.min_trades, ">=",
               "too few trades is statistical noise, not an edge"),
        _check("profit factor", profit_factor, cfg.min_profit_factor, ">="),
        _check("expectancy (R)", metrics.expectancy_r, cfg.min_expectancy_r, ">="),
        _check("max drawdown %", metrics.max_drawdown_pct, cfg.max_drawdown_pct, "<="),
        _check("Sharpe", metrics.sharpe, cfg.min_sharpe, ">="),
    ]


def evaluate_walkforward(
    report: WalkForwardReport, cfg: ValidationConfig
) -> list[Criterion]:
    """Stage 2: does the edge survive out of sample?"""
    if not report.folds:
        return [Criterion("walk-forward folds", False, 0, 1, ">=", "no folds were run")]
    oos = report.oos_metrics
    profit_factor = oos.profit_factor if np.isfinite(oos.profit_factor) else 99.0
    return [
        _check("OOS trade count", oos.trades, max(30, cfg.min_trades // 2), ">="),
        _check("OOS profit factor", profit_factor, cfg.min_profit_factor, ">="),
        _check("OOS expectancy (R)", oos.expectancy_r, cfg.min_expectancy_r, ">="),
        _check("OOS max drawdown %", oos.max_drawdown_pct, cfg.max_drawdown_pct, "<="),
        _check("walk-forward efficiency", report.efficiency_ratio, cfg.min_oos_share_of_is,
               ">=", "OOS expectancy relative to in-sample; low means overfitting"),
        _check("fold consistency", report.consistency, 0.5, ">=",
               "fraction of folds with positive OOS expectancy"),
    ]


def evaluate_monte_carlo(
    report: MonteCarloReport, cfg: ValidationConfig
) -> list[Criterion]:
    """Stage 3: is the distribution of outcomes survivable, not just the mean?"""
    if report.simulations == 0:
        return [Criterion("monte carlo paths", False, 0, 1, ">=", "no simulations were run")]
    return [
        _check("probability of ruin", report.probability_of_ruin(),
               cfg.max_ruin_probability, "<=",
               f"paths losing >= {report.ruin_threshold_pct:.0f}% of equity"),
        _check(
            f"p{cfg.mc_drawdown_percentile:.0%} max drawdown",
            report.drawdown_percentile(cfg.mc_drawdown_percentile),
            cfg.mc_max_drawdown_pct,
            "<=",
        ),
        _check("probability of loss", report.probability_of_loss(), 0.45, "<=",
               "fraction of resampled paths ending below the starting equity"),
    ]


def evaluate_regimes(
    trades: pd.DataFrame, cfg: ValidationConfig, column: str = "regime_at_entry"
) -> list[Criterion]:
    """Stage 4: is the edge broad, or one lucky regime?"""
    breakdown = performance_by(trades, column)
    if breakdown.empty:
        return [Criterion("regime coverage", False, 0, 1, ">=", "no regime data available")]
    meaningful = breakdown[breakdown["trades"] >= 10]
    if meaningful.empty:
        return [
            Criterion("regime coverage", False, float(len(breakdown)), 1, ">=",
                      "no regime bucket has >= 10 trades")
        ]
    profitable = float((meaningful["expectancy"] > 0).mean())
    return [
        _check("profitable regimes", profitable, cfg.min_profitable_regimes, ">=",
               f"buckets with >=10 trades: {len(meaningful)}"),
    ]


def run_gate(
    *,
    backtest_metrics: PerformanceMetrics | None = None,
    walkforward: WalkForwardReport | None = None,
    monte_carlo: MonteCarloReport | None = None,
    trades: pd.DataFrame | None = None,
    config: ValidationConfig | None = None,
) -> GateReport:
    """Run every stage for which evidence has been supplied."""
    cfg = config or ValidationConfig()
    criteria: list[Criterion] = []
    stages: list[str] = []

    if backtest_metrics is not None:
        criteria += evaluate_backtest(backtest_metrics, cfg)
        stages.append("backtest")
    if walkforward is not None:
        criteria += evaluate_walkforward(walkforward, cfg)
        stages.append("walk-forward")
    if monte_carlo is not None:
        criteria += evaluate_monte_carlo(monte_carlo, cfg)
        stages.append("monte-carlo")
    if trades is not None and not trades.empty:
        criteria += evaluate_regimes(trades, cfg)
        stages.append("regime")

    return GateReport(criteria=criteria, stage=" + ".join(stages) or "unknown")


DEPLOYMENT_STAGES: tuple[tuple[str, str], ...] = (
    ("1. Backtest", "In-sample behaviour and cost sensitivity. Never a deployment decision."),
    ("2. Walk-forward", "Out-of-sample validation across consecutive folds."),
    ("3. Monte Carlo", "Distribution of drawdowns, ruin probability, losing streaks."),
    ("4. Paper trading", "Minimum 4-8 weeks live-data paper run; compare to backtest expectation."),
    ("5. Micro live", "Smallest viable size, <= 10% of intended capital, 4+ weeks."),
    ("6. Gradual scale", "Increase only while live metrics stay inside Monte Carlo bounds."),
)


def stage_plan() -> str:
    """Human-readable deployment ladder; printed by the CLI gate command."""
    lines = ["Deployment ladder (never skip a rung)", "=" * 60]
    for name, description in DEPLOYMENT_STAGES:
        lines.append(f"{name:<18} {description}")
    lines.append("-" * 60)
    lines.append(
        "Never deploy full capital at any stage. If live results fall outside "
        "the Monte Carlo 90% interval for two consecutive weeks, return to paper."
    )
    return "\n".join(lines)
