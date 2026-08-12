"""Performance and risk metrics.

Computed from two inputs only - the per-bar equity curve and the closed-trade
table - so the same functions serve the backtest, the walk-forward harness and
live performance review.

Conventions:

* Returns are **simple** bar-over-bar returns of equity.
* Annualisation uses the crypto calendar (24/7, 365 days).
* Sharpe/Sortino default to a zero risk-free rate; pass ``risk_free_annual`` to
  change that.
* Drawdown is measured on the equity curve, not on closed-trade P&L, so that
  open-position pain is counted.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass
from typing import Any, Mapping

import numpy as np
import pandas as pd

TRADING_DAYS_PER_YEAR = 365.0


@dataclass(frozen=True)
class PerformanceMetrics:
    """The full metric set required by the specification."""

    # Returns
    total_return_pct: float = 0.0
    annualised_return_pct: float = 0.0
    cagr_pct: float = 0.0
    final_equity: float = 0.0
    # Risk
    max_drawdown_pct: float = 0.0
    max_drawdown_duration_bars: int = 0
    volatility_annual_pct: float = 0.0
    downside_deviation_pct: float = 0.0
    ulcer_index: float = 0.0
    # Risk-adjusted
    sharpe: float = 0.0
    sortino: float = 0.0
    calmar: float = 0.0
    recovery_factor: float = 0.0
    # Trade statistics
    trades: int = 0
    win_rate_pct: float = 0.0
    profit_factor: float = 0.0
    expectancy: float = 0.0
    expectancy_r: float = 0.0
    average_win: float = 0.0
    average_loss: float = 0.0
    payoff_ratio: float = 0.0
    largest_win: float = 0.0
    largest_loss: float = 0.0
    average_holding_hours: float = 0.0
    max_consecutive_losses: int = 0
    max_consecutive_wins: int = 0
    trades_per_week: float = 0.0
    total_fees: float = 0.0
    total_slippage: float = 0.0
    cost_drag_pct: float = 0.0
    # Period analysis
    best_month_pct: float = 0.0
    worst_month_pct: float = 0.0
    positive_months_pct: float = 0.0
    worst_period_pct: float = 0.0
    exposure_pct: float = 0.0

    def to_dict(self) -> dict[str, float]:
        return asdict(self)

    def summary(self) -> str:
        return (
            f"return {self.total_return_pct:+.2f}% | CAGR {self.cagr_pct:+.2f}% | "
            f"maxDD {self.max_drawdown_pct:.2f}% | Sharpe {self.sharpe:.2f} | "
            f"Sortino {self.sortino:.2f} | PF {self.profit_factor:.2f} | "
            f"win {self.win_rate_pct:.1f}% | trades {self.trades} | "
            f"expectancy {self.expectancy_r:+.3f}R"
        )


def drawdown_series(equity: pd.Series) -> pd.Series:
    """Percentage drawdown from the running peak, as a positive number."""
    if equity.empty:
        return equity
    peak = equity.cummax()
    return 100.0 * (peak - equity) / peak.replace(0.0, np.nan)


def max_drawdown(equity: pd.Series) -> tuple[float, int]:
    """Maximum drawdown percentage and its longest underwater duration in bars."""
    if equity.empty:
        return 0.0, 0
    dd = drawdown_series(equity).fillna(0.0)
    max_dd = float(dd.max())

    underwater = dd > 1e-12
    longest = current = 0
    for flag in underwater:
        current = current + 1 if flag else 0
        longest = max(longest, current)
    return max_dd, int(longest)


def ulcer_index(equity: pd.Series) -> float:
    """RMS of the drawdown series - penalises depth *and* duration."""
    if equity.empty:
        return 0.0
    dd = drawdown_series(equity).fillna(0.0)
    return float(np.sqrt((dd**2).mean()))


def consecutive_extremes(flags: pd.Series) -> int:
    """Longest run of True values."""
    longest = current = 0
    for flag in flags:
        current = current + 1 if flag else 0
        longest = max(longest, current)
    return int(longest)


def compute_metrics(
    equity: pd.Series,
    trades: pd.DataFrame | None = None,
    *,
    bars_per_year: float = 35_040.0,  # 15m bars
    risk_free_annual: float = 0.0,
    initial_equity: float | None = None,
) -> PerformanceMetrics:
    """Compute the full metric set. Safe on empty inputs (returns zeros)."""
    if equity is None or len(equity) == 0:
        return PerformanceMetrics()

    equity = equity.astype("float64").dropna()
    if equity.empty:
        return PerformanceMetrics()

    start_equity = float(initial_equity if initial_equity is not None else equity.iloc[0])
    final_equity = float(equity.iloc[-1])
    total_return = 100.0 * (final_equity / start_equity - 1.0) if start_equity else 0.0

    returns = equity.pct_change().dropna()
    bars = len(equity)
    years = bars / bars_per_year if bars_per_year > 0 else 0.0

    if years > 0 and start_equity > 0 and final_equity > 0:
        # Annualising a very short sample explodes numerically (a few bars
        # extrapolated to a year), so the exponent is clamped. The clamp is a
        # reporting guard, not a smoothing trick: any curve that reaches it is
        # far too short to annualise meaningfully in the first place.
        growth = float(np.log(final_equity / start_equity) / years)
        cagr = 100.0 * float(np.expm1(np.clip(growth, -50.0, 50.0)))
    else:
        cagr = 0.0
    annualised = 100.0 * float(returns.mean()) * bars_per_year if len(returns) else 0.0

    vol = float(returns.std(ddof=1)) if len(returns) > 1 else 0.0
    vol_annual = 100.0 * vol * np.sqrt(bars_per_year)
    rf_per_bar = risk_free_annual / 100.0 / bars_per_year if bars_per_year else 0.0
    excess = returns - rf_per_bar
    sharpe = (
        float(excess.mean() / excess.std(ddof=1) * np.sqrt(bars_per_year))
        if len(excess) > 1 and excess.std(ddof=1) > 0
        else 0.0
    )
    downside = excess[excess < 0]
    downside_dev = float(downside.std(ddof=1)) if len(downside) > 1 else 0.0
    sortino = (
        float(excess.mean() / downside_dev * np.sqrt(bars_per_year))
        if downside_dev > 0
        else 0.0
    )

    max_dd, dd_duration = max_drawdown(equity)
    calmar = cagr / max_dd if max_dd > 0 else 0.0
    net_profit = final_equity - start_equity
    recovery = net_profit / (max_dd / 100.0 * start_equity) if max_dd > 0 else 0.0

    # -- monthly aggregation ------------------------------------------------
    best_month = worst_month = positive_months = 0.0
    if isinstance(equity.index, pd.DatetimeIndex) and len(equity) > 1:
        monthly = equity.resample("ME").last().dropna()
        if len(monthly) > 1:
            monthly_returns = monthly.pct_change().dropna() * 100.0
            if len(monthly_returns):
                best_month = float(monthly_returns.max())
                worst_month = float(monthly_returns.min())
                positive_months = float(100.0 * (monthly_returns > 0).mean())

    metrics: dict[str, Any] = {
        "total_return_pct": total_return,
        "annualised_return_pct": annualised,
        "cagr_pct": cagr,
        "final_equity": final_equity,
        "max_drawdown_pct": max_dd,
        "max_drawdown_duration_bars": dd_duration,
        "volatility_annual_pct": vol_annual,
        "downside_deviation_pct": 100.0 * downside_dev * np.sqrt(bars_per_year),
        "ulcer_index": ulcer_index(equity),
        "sharpe": sharpe,
        "sortino": sortino,
        "calmar": calmar,
        "recovery_factor": recovery,
        "best_month_pct": best_month,
        "worst_month_pct": worst_month,
        "positive_months_pct": positive_months,
        "worst_period_pct": float(returns.min() * 100.0) if len(returns) else 0.0,
    }

    metrics.update(_trade_metrics(trades, equity, start_equity, bars_per_year))
    return PerformanceMetrics(**metrics)


def _trade_metrics(
    trades: pd.DataFrame | None,
    equity: pd.Series,
    start_equity: float,
    bars_per_year: float,
) -> dict[str, float]:
    empty = {
        "trades": 0, "win_rate_pct": 0.0, "profit_factor": 0.0, "expectancy": 0.0,
        "expectancy_r": 0.0, "average_win": 0.0, "average_loss": 0.0,
        "payoff_ratio": 0.0, "largest_win": 0.0, "largest_loss": 0.0,
        "average_holding_hours": 0.0, "max_consecutive_losses": 0,
        "max_consecutive_wins": 0, "trades_per_week": 0.0, "total_fees": 0.0,
        "total_slippage": 0.0, "cost_drag_pct": 0.0, "exposure_pct": 0.0,
    }
    if trades is None or trades.empty:
        return empty

    net = trades["net_pnl"].astype("float64")
    wins = net[net > 0]
    losses = net[net <= 0]
    gross_profit = float(wins.sum())
    gross_loss = float(-losses.sum())

    profit_factor = gross_profit / gross_loss if gross_loss > 0 else (
        float("inf") if gross_profit > 0 else 0.0
    )
    win_rate = 100.0 * len(wins) / len(net)
    avg_win = float(wins.mean()) if len(wins) else 0.0
    avg_loss = float(losses.mean()) if len(losses) else 0.0
    expectancy = float(net.mean())
    expectancy_r = (
        float(trades["r_multiple"].astype("float64").mean())
        if "r_multiple" in trades else 0.0
    )

    duration_years = len(equity) / bars_per_year if bars_per_year > 0 else 0.0
    weeks = duration_years * 52.0
    holding = (
        float(trades["holding_hours"].astype("float64").mean())
        if "holding_hours" in trades else 0.0
    )
    fees = float(trades["fees"].sum()) if "fees" in trades else 0.0
    slippage = float(trades["slippage_cost"].sum()) if "slippage_cost" in trades else 0.0

    exposure = 0.0
    if "bars_held" in trades and len(equity):
        exposure = 100.0 * float(trades["bars_held"].sum()) / len(equity)

    return {
        "trades": int(len(net)),
        "win_rate_pct": win_rate,
        "profit_factor": profit_factor,
        "expectancy": expectancy,
        "expectancy_r": expectancy_r,
        "average_win": avg_win,
        "average_loss": avg_loss,
        "payoff_ratio": abs(avg_win / avg_loss) if avg_loss else 0.0,
        "largest_win": float(net.max()),
        "largest_loss": float(net.min()),
        "average_holding_hours": holding,
        "max_consecutive_losses": consecutive_extremes(net <= 0),
        "max_consecutive_wins": consecutive_extremes(net > 0),
        "trades_per_week": float(len(net) / weeks) if weeks > 0 else 0.0,
        "total_fees": fees,
        "total_slippage": slippage,
        "cost_drag_pct": 100.0 * (fees + slippage) / start_equity if start_equity else 0.0,
        "exposure_pct": exposure,
    }


def monthly_returns_table(equity: pd.Series) -> pd.DataFrame:
    """Year x month percentage returns - the standard fund-style report."""
    if equity.empty or not isinstance(equity.index, pd.DatetimeIndex):
        return pd.DataFrame()
    monthly = equity.resample("ME").last().dropna()
    if len(monthly) < 2:
        return pd.DataFrame()
    returns = monthly.pct_change().dropna() * 100.0
    table = pd.DataFrame(
        {"year": returns.index.year, "month": returns.index.month, "return_pct": returns.values}
    )
    return table.pivot(index="year", columns="month", values="return_pct")


def performance_by(trades: pd.DataFrame, column: str) -> pd.DataFrame:
    """Break performance down by any trade attribute (regime, symbol, session...).

    This is the input to the regime-adaptation logic: a component that
    deteriorates in one bucket should have its exposure reduced.
    """
    if trades is None or trades.empty or column not in trades:
        return pd.DataFrame()
    grouped = trades.groupby(column)["net_pnl"]
    out = pd.DataFrame(
        {
            "trades": grouped.count(),
            "net_pnl": grouped.sum(),
            "expectancy": grouped.mean(),
            "win_rate_pct": trades.groupby(column)["net_pnl"].apply(
                lambda s: 100.0 * (s > 0).mean()
            ),
        }
    )
    if "r_multiple" in trades:
        out["expectancy_r"] = trades.groupby(column)["r_multiple"].mean()
    profits = trades[trades["net_pnl"] > 0].groupby(column)["net_pnl"].sum()
    lossess = -trades[trades["net_pnl"] <= 0].groupby(column)["net_pnl"].sum()
    out["profit_factor"] = (profits / lossess.replace(0.0, np.nan)).reindex(out.index)
    return out.sort_values("net_pnl", ascending=False)


def add_time_buckets(trades: pd.DataFrame) -> pd.DataFrame:
    """Annotate trades with day-of-week and trading-session buckets."""
    if trades is None or trades.empty or "entry_time" not in trades:
        return trades
    out = trades.copy()
    entry = pd.to_datetime(out["entry_time"], utc=True)
    out["day_of_week"] = entry.dt.day_name()
    hour = entry.dt.hour
    out["session"] = pd.cut(
        hour,
        bins=[-1, 6, 12, 18, 23],
        labels=["asia", "europe", "us_morning", "us_afternoon"],
    ).astype(str)
    return out


def equity_from_trades(trades: pd.DataFrame, initial_equity: float) -> pd.Series:
    """Reconstruct a trade-close equity curve (used by Monte Carlo)."""
    if trades is None or trades.empty:
        return pd.Series([initial_equity])
    ordered = trades.sort_values("exit_time")
    curve = initial_equity + ordered["net_pnl"].astype("float64").cumsum()
    curve.index = pd.DatetimeIndex(ordered["exit_time"])
    return pd.concat([pd.Series([initial_equity], index=[curve.index[0]]), curve])


def merge_metric_dicts(items: Mapping[str, PerformanceMetrics]) -> pd.DataFrame:
    """Tabulate several metric sets side by side (walk-forward reporting)."""
    return pd.DataFrame({name: m.to_dict() for name, m in items.items()}).T
