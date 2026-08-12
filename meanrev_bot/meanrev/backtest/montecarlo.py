"""Monte Carlo stress testing.

A single historical equity curve is one sample from a distribution of possible
outcomes. The realised ordering of wins and losses is arbitrary; a different
ordering with the same trades can produce a drawdown several times deeper.

Three resampling schemes:

* ``shuffle``   - permute the realised trade sequence (same trades, new order)
* ``bootstrap`` - sample trades with replacement (new mixes of trades)
* ``block``     - block bootstrap that preserves short-run autocorrelation
  (streaks are real: losses cluster in the regimes the filter did not catch)

Each path can additionally perturb execution costs, so "what if slippage is
twice what I assumed" is answered numerically rather than by intuition.

Outputs are distributions - drawdown percentiles, risk of ruin, expected worst
losing streak, confidence intervals on return - never a single number.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np
import pandas as pd


@dataclass(frozen=True)
class MonteCarloConfig:
    simulations: int = 2_000
    method: str = "bootstrap"      # shuffle | bootstrap | block
    block_size: int = 5
    cost_multiplier_range: tuple[float, float] = (1.0, 2.0)
    slippage_shock_bps: float = 0.0
    ruin_threshold_pct: float = 30.0   # equity loss that counts as ruin
    drawdown_percentiles: tuple[float, ...] = (0.5, 0.75, 0.9, 0.95, 0.99)
    seed: int = 17

    def problems(self) -> list[str]:
        out = []
        if self.simulations < 100:
            out.append("montecarlo.simulations should be >= 100 to be meaningful")
        if self.method not in ("shuffle", "bootstrap", "block"):
            out.append("montecarlo.method must be shuffle|bootstrap|block")
        if self.block_size < 1:
            out.append("montecarlo.block_size must be >= 1")
        lo, hi = self.cost_multiplier_range
        if lo <= 0 or hi < lo:
            out.append("montecarlo.cost_multiplier_range must be 0 < lo <= hi")
        return out


@dataclass
class MonteCarloReport:
    """Distributional results of the stress test."""

    simulations: int
    method: str
    trades_per_path: int
    final_equity: np.ndarray = field(default_factory=lambda: np.array([]))
    max_drawdowns: np.ndarray = field(default_factory=lambda: np.array([]))
    total_returns_pct: np.ndarray = field(default_factory=lambda: np.array([]))
    losing_streaks: np.ndarray = field(default_factory=lambda: np.array([]))
    worst_path: pd.Series = field(default_factory=lambda: pd.Series(dtype="float64"))
    initial_equity: float = 0.0
    ruin_threshold_pct: float = 30.0

    # -- summary statistics ------------------------------------------------
    def probability_of_loss(self) -> float:
        if self.total_returns_pct.size == 0:
            return 0.0
        return float((self.total_returns_pct < 0).mean())

    def probability_of_ruin(self) -> float:
        """Fraction of paths whose drawdown exceeds the ruin threshold."""
        if self.max_drawdowns.size == 0:
            return 0.0
        return float((self.max_drawdowns >= self.ruin_threshold_pct).mean())

    def drawdown_percentile(self, q: float) -> float:
        if self.max_drawdowns.size == 0:
            return 0.0
        return float(np.percentile(self.max_drawdowns, 100.0 * q))

    def return_interval(self, confidence: float = 0.9) -> tuple[float, float]:
        if self.total_returns_pct.size == 0:
            return 0.0, 0.0
        tail = (1.0 - confidence) / 2.0
        return (
            float(np.percentile(self.total_returns_pct, 100.0 * tail)),
            float(np.percentile(self.total_returns_pct, 100.0 * (1.0 - tail))),
        )

    def expected_losing_streak(self, q: float = 0.95) -> float:
        if self.losing_streaks.size == 0:
            return 0.0
        return float(np.percentile(self.losing_streaks, 100.0 * q))

    def to_dict(self) -> dict[str, float]:
        lo, hi = self.return_interval(0.9)
        return {
            "simulations": float(self.simulations),
            "median_return_pct": float(np.median(self.total_returns_pct))
            if self.total_returns_pct.size else 0.0,
            "return_p05_pct": lo,
            "return_p95_pct": hi,
            "probability_of_loss": self.probability_of_loss(),
            "probability_of_ruin": self.probability_of_ruin(),
            "median_max_drawdown_pct": self.drawdown_percentile(0.5),
            "p95_max_drawdown_pct": self.drawdown_percentile(0.95),
            "p99_max_drawdown_pct": self.drawdown_percentile(0.99),
            "expected_worst_losing_streak": self.expected_losing_streak(0.95),
        }

    def summary(self) -> str:
        lo, hi = self.return_interval(0.9)
        return (
            f"{self.simulations} paths ({self.method}) | "
            f"median return {np.median(self.total_returns_pct):+.2f}% "
            f"[90% CI {lo:+.2f}%..{hi:+.2f}%] | "
            f"median maxDD {self.drawdown_percentile(0.5):.2f}% | "
            f"p95 maxDD {self.drawdown_percentile(0.95):.2f}% | "
            f"P(loss) {self.probability_of_loss():.1%} | "
            f"P(ruin>{self.ruin_threshold_pct:.0f}%) {self.probability_of_ruin():.2%} | "
            f"p95 losing streak {self.expected_losing_streak():.0f}"
        )


def _resample_indices(
    n: int, method: str, block_size: int, rng: np.random.Generator
) -> np.ndarray:
    if method == "shuffle":
        return rng.permutation(n)
    if method == "bootstrap":
        return rng.integers(0, n, size=n)
    # block bootstrap
    blocks = int(np.ceil(n / block_size))
    starts = rng.integers(0, max(n - block_size, 1), size=blocks)
    idx = np.concatenate([np.arange(s, min(s + block_size, n)) for s in starts])
    return idx[:n]


def _max_drawdown_pct(equity: np.ndarray) -> float:
    peak = np.maximum.accumulate(equity)
    dd = (peak - equity) / np.where(peak == 0, np.nan, peak)
    return float(np.nanmax(dd) * 100.0) if dd.size else 0.0


def _longest_losing_streak(pnl: np.ndarray) -> int:
    longest = current = 0
    for value in pnl:
        current = current + 1 if value <= 0 else 0
        longest = max(longest, current)
    return longest


def run_monte_carlo(
    trades: pd.DataFrame,
    initial_equity: float,
    config: MonteCarloConfig | None = None,
) -> MonteCarloReport:
    """Resample the trade sequence and report the outcome distribution.

    P&L is scaled by equity so that compounding - and therefore the real shape
    of a drawdown - is preserved: a 2% risk loss early in a path is a different
    absolute amount from the same loss late in it.
    """
    cfg = config or MonteCarloConfig()
    problems = cfg.problems()
    if problems:
        raise ValueError("; ".join(problems))

    if trades is None or trades.empty:
        return MonteCarloReport(0, cfg.method, 0, initial_equity=initial_equity,
                                ruin_threshold_pct=cfg.ruin_threshold_pct)

    # Work in return-on-equity space so paths compound realistically.
    base_equity = trades["equity_before"].replace(0.0, np.nan)
    if base_equity.isna().all():
        base_equity = pd.Series(initial_equity, index=trades.index)
    returns = (trades["net_pnl"].astype("float64") / base_equity.fillna(initial_equity)).to_numpy()
    costs = (
        (trades.get("fees", pd.Series(0.0, index=trades.index)).astype("float64")
         + trades.get("slippage_cost", pd.Series(0.0, index=trades.index)).astype("float64"))
        / base_equity.fillna(initial_equity)
    ).to_numpy()

    rng = np.random.default_rng(cfg.seed)
    n = len(returns)
    finals = np.empty(cfg.simulations)
    drawdowns = np.empty(cfg.simulations)
    streaks = np.empty(cfg.simulations)
    worst_path: np.ndarray | None = None
    worst_dd = -np.inf

    lo_mult, hi_mult = cfg.cost_multiplier_range
    for sim in range(cfg.simulations):
        idx = _resample_indices(n, cfg.method, cfg.block_size, rng)
        path_returns = returns[idx].copy()
        # Extra cost stress: charge (multiplier - 1) x the original cost again.
        multiplier = rng.uniform(lo_mult, hi_mult)
        path_returns -= costs[idx] * (multiplier - 1.0)
        if cfg.slippage_shock_bps:
            path_returns -= cfg.slippage_shock_bps * 1e-4

        equity = initial_equity * np.cumprod(1.0 + path_returns)
        equity = np.concatenate(([initial_equity], equity))
        finals[sim] = equity[-1]
        drawdowns[sim] = _max_drawdown_pct(equity)
        streaks[sim] = _longest_losing_streak(path_returns)
        if drawdowns[sim] > worst_dd:
            worst_dd = drawdowns[sim]
            worst_path = equity

    total_returns = 100.0 * (finals / initial_equity - 1.0)
    return MonteCarloReport(
        simulations=cfg.simulations,
        method=cfg.method,
        trades_per_path=n,
        final_equity=finals,
        max_drawdowns=drawdowns,
        total_returns_pct=total_returns,
        losing_streaks=streaks,
        worst_path=pd.Series(worst_path if worst_path is not None else []),
        initial_equity=initial_equity,
        ruin_threshold_pct=cfg.ruin_threshold_pct,
    )


def risk_of_ruin_analytic(
    win_rate: float, payoff_ratio: float, risk_fraction: float, ruin_fraction: float = 0.3
) -> float:
    """Closed-form risk-of-ruin approximation for fixed-fractional betting.

    Useful as a sanity check against the simulated figure; assumes independent
    trades with a constant edge, which real markets do not provide.
    """
    if not 0 < win_rate < 1 or payoff_ratio <= 0 or risk_fraction <= 0:
        return 1.0
    edge = win_rate * payoff_ratio - (1.0 - win_rate)
    if edge <= 0:
        return 1.0
    # Solve the classic gambler's-ruin ratio numerically.
    lo, hi = 1e-9, 1.0 - 1e-9
    for _ in range(200):
        mid = (lo + hi) / 2.0
        value = win_rate * mid**payoff_ratio + (1.0 - win_rate) / mid - 1.0
        if value > 0:
            lo = mid
        else:
            hi = mid
    z = (lo + hi) / 2.0
    units = ruin_fraction / risk_fraction
    return float(min(1.0, z**units))
