"""Parameter search with anti-overfitting controls.

The default optimiser deliberately does **not** return the highest-scoring
parameter set. It returns the centre of the best-performing stable *region*,
because:

* the highest point of a noisy surface is usually noise;
* a parameter set surrounded by good neighbours keeps working when the market
  shifts slightly, which is the only realistic hope for live performance;
* isolated peaks are the signature of a fitted artefact.

Selection therefore scores each candidate by the mean objective of its
neighbourhood and penalises high dispersion within that neighbourhood.
"""

from __future__ import annotations

import itertools
from dataclasses import dataclass, field
from typing import Callable, Mapping, Sequence

import numpy as np
import pandas as pd

from meanrev.backtest.engine import BacktestEngine
from meanrev.backtest.metrics import PerformanceMetrics, compute_metrics
from meanrev.backtest.walkforward import ObjectiveFn, default_objective
from meanrev.config.schema import Config
from meanrev.data.timeframes import bars_per_year

# Sensible search ranges. Widened arbitrarily, these become a licence to overfit;
# every range here is bounded by what is defensible as a market hypothesis.
DEFAULT_SEARCH_SPACE: dict[str, Sequence[float]] = {
    "indicators.bb_period": (14, 20, 30, 40),
    "indicators.bb_std": (1.8, 2.0, 2.5),
    "entry.rsi_oversold": (25.0, 30.0, 35.0),
    "entry.zscore_long": (-2.5, -2.0, -1.5),
    "regime.adx_range_max": (18.0, 20.0, 25.0),
    "exit.stop_atr_mult": (1.0, 1.5, 2.0, 2.5),
    "exit.tp_atr_mult": (1.0, 1.5, 2.0),
    "exit.time_stop_bars": (24, 48, 96),
    "entry.cooldown_bars_after_exit": (0, 4, 12),
}

# Parameters that must move together to stay coherent.
MIRRORED: dict[str, Callable[[float], tuple[str, float]]] = {
    "entry.rsi_oversold": lambda v: ("entry.rsi_overbought", 100.0 - v),
    "entry.zscore_long": lambda v: ("entry.zscore_short", -v),
}


@dataclass
class Trial:
    """One evaluated parameter set."""

    parameters: dict[str, float]
    metrics: PerformanceMetrics
    score: float
    # -inf until the trial is actually scored: a trial rejected for too few
    # trades must never sort above a genuinely evaluated one.
    plateau_score: float = float("-inf")
    neighbourhood_std: float = float("nan")
    scored: bool = False
    error: str | None = None

    @property
    def ok(self) -> bool:
        return self.error is None


@dataclass
class OptimisationReport:
    """All trials plus the chosen (stability-weighted) parameter set."""

    trials: list[Trial] = field(default_factory=list)
    best: Trial | None = None
    peak: Trial | None = None
    space: dict[str, Sequence[float]] = field(default_factory=dict)

    def frame(self, *, scored_only: bool = False) -> pd.DataFrame:
        """Tabulate the trials. ``scored_only`` drops trials that never met the
        minimum trade count, which is usually what a human wants to read."""
        if not self.trials:
            return pd.DataFrame()
        rows = []
        for trial in self.trials:
            row = dict(trial.parameters)
            row.update(
                {
                    "score": trial.score,
                    "plateau_score": trial.plateau_score,
                    "neighbourhood_std": trial.neighbourhood_std,
                    "scored": trial.scored,
                    "trades": trial.metrics.trades,
                    "expectancy_r": trial.metrics.expectancy_r,
                    "profit_factor": trial.metrics.profit_factor,
                    "max_drawdown_pct": trial.metrics.max_drawdown_pct,
                    "sharpe": trial.metrics.sharpe,
                    "error": trial.error,
                }
            )
            rows.append(row)
        out = pd.DataFrame(rows).sort_values("plateau_score", ascending=False)
        return out[out["scored"]] if scored_only else out

    def summary(self) -> str:
        if self.best is None:
            return "no valid trials"
        lines = [
            f"{len(self.trials)} trials evaluated",
            f"selected (stability-weighted): {self.best.parameters}",
            f"  {self.best.metrics.summary()}",
        ]
        if self.peak is not None and self.peak is not self.best:
            lines += [
                f"peak in-sample score (NOT selected): {self.peak.parameters}",
                f"  {self.peak.metrics.summary()}",
                "  rejected because its neighbourhood does not support it - an "
                "isolated peak is the signature of overfitting.",
            ]
        return "\n".join(lines)


def expand_grid(space: Mapping[str, Sequence[float]]) -> list[dict[str, float]]:
    """Full cartesian product of the search space, with mirrored parameters applied."""
    keys = list(space)
    combos = []
    for values in itertools.product(*(space[k] for k in keys)):
        params = dict(zip(keys, values))
        for key, mirror in MIRRORED.items():
            if key in params:
                mirrored_key, mirrored_value = mirror(params[key])
                params.setdefault(mirrored_key, mirrored_value)
        combos.append(params)
    return combos


def sample_grid(
    space: Mapping[str, Sequence[float]], n: int, seed: int = 5
) -> list[dict[str, float]]:
    """Random search - better than grid search per unit of compute in high dimensions."""
    rng = np.random.default_rng(seed)
    keys = list(space)
    out: list[dict[str, float]] = []
    seen: set[tuple] = set()
    attempts = 0
    while len(out) < n and attempts < n * 50:
        attempts += 1
        params = {k: float(rng.choice(np.asarray(space[k], dtype="float64"))) for k in keys}
        # Preserve integer-valued parameters.
        for key in keys:
            if all(float(v).is_integer() for v in space[key]):
                params[key] = int(params[key])
        signature = tuple(sorted(params.items()))
        if signature in seen:
            continue
        seen.add(signature)
        for key, mirror in MIRRORED.items():
            if key in params:
                mirrored_key, mirrored_value = mirror(params[key])
                params.setdefault(mirrored_key, mirrored_value)
        out.append(params)
    return out


class GridOptimiser:
    """Evaluates a parameter space on one dataset with stability-aware selection."""

    def __init__(
        self,
        base_config: Config,
        candles: pd.DataFrame,
        *,
        symbol: str = "SYMBOL",
        objective: ObjectiveFn = default_objective,
        min_trades: int = 20,
    ) -> None:
        self.base_config = base_config
        self.candles = candles
        self.symbol = symbol
        self.objective = objective
        self.min_trades = min_trades

    def _evaluate(self, params: Mapping[str, float]) -> Trial:
        try:
            config = self.base_config.replace(**dict(params))
            result = BacktestEngine(config).run(self.candles, symbol=self.symbol)
            metrics = compute_metrics(
                result.equity_curve,
                result.trades,
                bars_per_year=bars_per_year(result.timeframe),
                initial_equity=result.initial_equity,
            )
            return Trial(dict(params), metrics, float(self.objective(metrics)))
        except Exception as exc:  # a bad combination must not kill the sweep
            return Trial(dict(params), PerformanceMetrics(), -np.inf, error=str(exc))

    def run(
        self,
        space: Mapping[str, Sequence[float]] | None = None,
        *,
        max_trials: int | None = None,
        neighbours: int = 3,
        stability_weight: float = 0.5,
        seed: int = 5,
    ) -> OptimisationReport:
        """Evaluate the space and select the most *stable* good region.

        ``stability_weight`` scales the penalty applied to a neighbourhood's
        score dispersion: 0 selects the best mean, 1 heavily favours flat
        regions over sharp ones.
        """
        space = dict(space or DEFAULT_SEARCH_SPACE)
        combos = expand_grid(space)
        if max_trials is not None and len(combos) > max_trials:
            combos = sample_grid(space, max_trials, seed=seed)

        trials = [self._evaluate(params) for params in combos]
        valid = [t for t in trials if t.ok and t.metrics.trades >= self.min_trades]
        report = OptimisationReport(trials=trials, space=space)
        if not valid:
            return report

        matrix, scores = _parameter_matrix(valid)
        for i, trial in enumerate(valid):
            distances = np.linalg.norm(matrix - matrix[i], axis=1)
            order = np.argsort(distances)[: neighbours + 1]
            neighbourhood = scores[order]
            trial.plateau_score = float(
                neighbourhood.mean() - stability_weight * neighbourhood.std()
            )
            trial.neighbourhood_std = float(neighbourhood.std())
            trial.scored = True

        report.best = max(valid, key=lambda t: t.plateau_score)
        report.peak = max(valid, key=lambda t: t.score)
        return report


def _parameter_matrix(trials: Sequence[Trial]) -> tuple[np.ndarray, np.ndarray]:
    keys = sorted({k for t in trials for k in t.parameters})
    matrix = np.array(
        [[float(t.parameters.get(k, 0.0)) for k in keys] for t in trials], dtype="float64"
    )
    spread = matrix.std(axis=0)
    spread[spread == 0] = 1.0
    return matrix / spread, np.array([t.score for t in trials], dtype="float64")


def sensitivity_table(report: OptimisationReport, parameter: str) -> pd.DataFrame:
    """How the objective varies along one parameter, holding nothing else fixed.

    A healthy parameter shows a broad hump. A spike at one value, with poor
    scores on both sides, means the result is an artefact.
    """
    frame = report.frame()
    if frame.empty or parameter not in frame:
        return pd.DataFrame()
    grouped = frame.groupby(parameter).agg(
        mean_score=("score", "mean"),
        median_score=("score", "median"),
        std_score=("score", "std"),
        mean_expectancy_r=("expectancy_r", "mean"),
        mean_drawdown=("max_drawdown_pct", "mean"),
        trials=("score", "count"),
    )
    return grouped.sort_index()


def overfitting_warnings(report: OptimisationReport) -> list[str]:
    """Heuristic red flags to print alongside any optimisation result."""
    warnings: list[str] = []
    frame = report.frame()
    if frame.empty:
        return ["no trials to analyse"]

    valid = frame[frame["error"].isna()]
    if valid.empty:
        return ["every trial failed"]

    positive = float((valid["expectancy_r"] > 0).mean())
    if positive < 0.25:
        warnings.append(
            f"only {positive:.0%} of parameter sets have positive expectancy - the "
            "edge depends on a narrow parameter choice rather than on the hypothesis"
        )
    if report.best is not None and report.peak is not None:
        gap = report.peak.score - report.best.score
        if report.peak.score > 0 and gap / max(abs(report.peak.score), 1e-9) > 0.5:
            warnings.append(
                "the in-sample peak is far above its neighbourhood - treat it as noise"
            )
    if report.best is not None and report.best.metrics.trades < 50:
        warnings.append(
            f"selected configuration produced only {report.best.metrics.trades} trades; "
            "statistical significance is very weak"
        )
    if len(valid) < 10:
        warnings.append("fewer than 10 valid trials - the search space is too narrow to judge")
    return warnings
