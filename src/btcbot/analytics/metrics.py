"""Performance analytics.

The metrics that matter for judging a system are not the ones that look best in
marketing material. Total return is nearly meaningless without the drawdown that
produced it, and a win rate is nearly meaningless without the average win/loss
ratio behind it. Every headline number here is reported alongside the statistic
that qualifies it.

Deliberate choices worth stating:

* **Sharpe is computed from the equity curve**, sampled at a fixed interval, not
  from per-trade returns. Per-trade Sharpe flatters systems that trade rarely.
* **Max drawdown is peak-to-trough on mark-to-market equity**, so open losses
  count. A drawdown you did not realise was still a drawdown you lived through.
* **Profit factor is capped at a sentinel** when there are no losses, rather
  than reported as infinity, because an unbroken winning streak in a backtest
  is evidence of a bug far more often than of an edge.
"""

from __future__ import annotations

import math
from collections import defaultdict
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime

import numpy as np

from btcbot.core.enums import ExitReason
from btcbot.core.models import Trade

# Reported instead of infinity when a sample contains no losing trades.
NO_LOSS_PROFIT_FACTOR = 999.0

# Risk-free rate used for Sharpe. Zero is the honest default for a crypto
# strategy quoted in USDT; set it explicitly if you fund from an interest-
# bearing account and want an opportunity-cost-adjusted number.
DEFAULT_RISK_FREE = 0.0


@dataclass(slots=True)
class PerformanceReport:
    """A full performance summary for a set of trades and an equity curve."""

    # Headline
    starting_equity: float = 0.0
    ending_equity: float = 0.0
    total_return_pct: float = 0.0
    cagr: float = 0.0

    # Trade statistics
    total_trades: int = 0
    wins: int = 0
    losses: int = 0
    breakeven: int = 0
    win_rate: float = 0.0
    profit_factor: float = 0.0
    expectancy: float = 0.0
    expectancy_r: float = 0.0
    avg_win: float = 0.0
    avg_loss: float = 0.0
    largest_win: float = 0.0
    largest_loss: float = 0.0
    avg_win_loss_ratio: float = 0.0
    avg_r_multiple: float = 0.0
    avg_bars_held: float = 0.0
    avg_trade_hours: float = 0.0

    # Risk
    max_drawdown_pct: float = 0.0
    max_drawdown_abs: float = 0.0
    max_drawdown_duration_days: float = 0.0
    sharpe_ratio: float = 0.0
    sortino_ratio: float = 0.0
    calmar_ratio: float = 0.0
    volatility_annual: float = 0.0
    max_consecutive_wins: int = 0
    max_consecutive_losses: int = 0

    # Costs and behaviour
    total_fees: float = 0.0
    gross_profit: float = 0.0
    gross_loss: float = 0.0
    trades_per_month: float = 0.0
    exposure_pct: float = 0.0

    # Breakdowns
    monthly_returns: dict[str, float] = field(default_factory=dict)
    exit_reasons: dict[str, int] = field(default_factory=dict)
    condition_frequency: dict[str, int] = field(default_factory=dict)

    def to_dict(self) -> dict:
        return asdict(self)

    def summary(self) -> str:
        """Compact multi-line report for the console and Telegram."""
        pf = "n/a" if self.profit_factor >= NO_LOSS_PROFIT_FACTOR else f"{self.profit_factor:.2f}"
        return "\n".join([
            f"Equity        : {self.starting_equity:,.2f} -> {self.ending_equity:,.2f} "
            f"({self.total_return_pct:+.2%})",
            f"CAGR          : {self.cagr:+.2%}",
            f"Trades        : {self.total_trades} "
            f"({self.trades_per_month:.1f}/month, {self.exposure_pct:.1%} time in market)",
            f"Win rate      : {self.win_rate:.1%} ({self.wins}W / {self.losses}L / "
            f"{self.breakeven}BE)",
            f"Profit factor : {pf}",
            f"Expectancy    : {self.expectancy:+,.2f} per trade ({self.expectancy_r:+.2f}R)",
            f"Avg win/loss  : {self.avg_win:,.2f} / {self.avg_loss:,.2f} "
            f"(ratio {self.avg_win_loss_ratio:.2f})",
            f"Max drawdown  : {self.max_drawdown_pct:.2%} "
            f"({self.max_drawdown_abs:,.2f}, {self.max_drawdown_duration_days:.0f} days)",
            f"Sharpe        : {self.sharpe_ratio:.2f}   Sortino: {self.sortino_ratio:.2f}   "
            f"Calmar: {self.calmar_ratio:.2f}",
            f"Worst streak  : {self.max_consecutive_losses} losses in a row",
            f"Fees paid     : {self.total_fees:,.2f}",
        ])


def _consecutive(flags: list[bool]) -> int:
    """Longest run of ``True`` in a sequence."""
    best = run = 0
    for flag in flags:
        run = run + 1 if flag else 0
        best = max(best, run)
    return best


def max_drawdown(equity: np.ndarray) -> tuple[float, float, int, int]:
    """Peak-to-trough drawdown.

    Returns ``(pct, absolute, peak_index, trough_index)``.
    """
    if equity.size == 0:
        return 0.0, 0.0, 0, 0
    running_peak = np.maximum.accumulate(equity)
    with np.errstate(divide="ignore", invalid="ignore"):
        dd = np.divide(
            running_peak - equity, running_peak,
            out=np.zeros_like(equity, dtype=np.float64), where=running_peak > 0,
        )
    trough = int(np.argmax(dd))
    peak = int(np.argmax(equity[: trough + 1])) if trough > 0 else 0
    return float(dd[trough]), float(running_peak[trough] - equity[trough]), peak, trough


def drawdown_duration_days(
    equity: np.ndarray, timestamps: list[datetime]
) -> float:
    """Longest stretch spent below a previous equity peak, in days.

    Often more informative than the drawdown depth: a 12% drawdown that
    recovers in a week is very different from one that lasts eight months, and
    it is the second that makes people abandon a working system.
    """
    if equity.size == 0 or len(timestamps) != equity.size:
        return 0.0
    peak = equity[0]
    peak_time = timestamps[0]
    longest = 0.0
    for value, ts in zip(equity, timestamps, strict=False):
        if value >= peak:
            peak = value
            peak_time = ts
        else:
            longest = max(longest, (ts - peak_time).total_seconds() / 86400.0)
    return longest


def _is_negligible(dispersion: float, mean: float) -> bool:
    """Whether a standard deviation is numerically indistinguishable from zero.

    A strict ``<= 0`` test is not enough: ``np.std`` of a constant array returns
    something like 1e-19 rather than exactly 0, and dividing a real mean by that
    yields a Sharpe of ~1e16. That is not a theoretical concern -- an equity
    curve that is flat because the bot rarely trades would otherwise be reported
    as having a spectacular risk-adjusted return.
    """
    scale = max(abs(mean), 1e-12)
    return dispersion < scale * 1e-8


def sharpe_ratio(
    returns: np.ndarray, periods_per_year: float, risk_free: float = DEFAULT_RISK_FREE
) -> float:
    """Annualised Sharpe ratio from periodic returns."""
    if returns.size < 2:
        return 0.0
    excess = returns - risk_free / periods_per_year
    mean = float(np.mean(excess))
    std = float(np.std(excess, ddof=1))
    if std <= 0 or _is_negligible(std, mean):
        return 0.0
    return float(mean / std * math.sqrt(periods_per_year))


def sortino_ratio(
    returns: np.ndarray, periods_per_year: float, risk_free: float = DEFAULT_RISK_FREE
) -> float:
    """Annualised Sortino ratio -- Sharpe, but only downside deviation is penalised."""
    if returns.size < 2:
        return 0.0
    excess = returns - risk_free / periods_per_year
    mean = float(np.mean(excess))
    downside = excess[excess < 0]
    if downside.size == 0:
        return NO_LOSS_PROFIT_FACTOR
    dd = float(np.sqrt(np.mean(downside**2)))
    if dd <= 0 or _is_negligible(dd, mean):
        return 0.0
    return float(mean / dd * math.sqrt(periods_per_year))


def monthly_returns(
    equity: np.ndarray, timestamps: list[datetime]
) -> dict[str, float]:
    """Compounded return for each calendar month, keyed ``YYYY-MM``."""
    if equity.size == 0 or len(timestamps) != equity.size:
        return {}
    by_month: dict[str, list[float]] = defaultdict(list)
    for value, ts in zip(equity, timestamps, strict=False):
        by_month[ts.astimezone(UTC).strftime("%Y-%m")].append(float(value))

    out: dict[str, float] = {}
    previous_close: float | None = None
    for month in sorted(by_month):
        values = by_month[month]
        start = previous_close if previous_close is not None else values[0]
        end = values[-1]
        out[month] = (end - start) / start if start > 0 else 0.0
        previous_close = end
    return out


def compute_report(
    trades: list[Trade],
    equity_curve: np.ndarray | list[float],
    timestamps: list[datetime],
    starting_equity: float,
    bar_seconds: float = 900.0,
    bars_in_market: int = 0,
    total_bars: int = 0,
) -> PerformanceReport:
    """Build a :class:`PerformanceReport` from trades and an equity curve.

    Args:
        trades: Closed trades, in chronological order.
        equity_curve: Mark-to-market equity, one point per bar.
        timestamps: Timestamps aligned with ``equity_curve``.
        starting_equity: Equity at the start of the run.
        bar_seconds: Seconds per equity sample, used to annualise Sharpe.
        bars_in_market: Bars spent holding a position (for exposure).
        total_bars: Total bars in the run.
    """
    equity = np.asarray(equity_curve, dtype=np.float64)
    report = PerformanceReport(starting_equity=starting_equity)

    if equity.size == 0:
        equity = np.array([starting_equity], dtype=np.float64)
        timestamps = timestamps or [datetime.now(UTC)]

    report.ending_equity = float(equity[-1])
    report.total_return_pct = (
        (report.ending_equity - starting_equity) / starting_equity if starting_equity > 0 else 0.0
    )

    # --- time span -------------------------------------------------------
    years = 0.0
    if len(timestamps) >= 2:
        span_seconds = (timestamps[-1] - timestamps[0]).total_seconds()
        years = span_seconds / (365.25 * 86400)
    if years > 0 and starting_equity > 0 and report.ending_equity > 0:
        report.cagr = (report.ending_equity / starting_equity) ** (1 / years) - 1

    # --- drawdown ---------------------------------------------------------
    dd_pct, dd_abs, _, _ = max_drawdown(equity)
    report.max_drawdown_pct = dd_pct
    report.max_drawdown_abs = dd_abs
    report.max_drawdown_duration_days = drawdown_duration_days(equity, timestamps)

    # --- risk-adjusted ratios --------------------------------------------
    with np.errstate(divide="ignore", invalid="ignore"):
        periodic = np.diff(equity) / np.where(equity[:-1] > 0, equity[:-1], np.nan)
    periodic = periodic[np.isfinite(periodic)]
    periods_per_year = (365.25 * 86400) / bar_seconds if bar_seconds > 0 else 252.0
    report.sharpe_ratio = sharpe_ratio(periodic, periods_per_year)
    report.sortino_ratio = sortino_ratio(periodic, periods_per_year)
    report.volatility_annual = (
        float(np.std(periodic, ddof=1) * math.sqrt(periods_per_year)) if periodic.size > 1 else 0.0
    )
    report.calmar_ratio = report.cagr / dd_pct if dd_pct > 0 else 0.0
    report.monthly_returns = monthly_returns(equity, timestamps)

    # --- trade statistics -------------------------------------------------
    report.total_trades = len(trades)
    if not trades:
        return report

    pnls = np.array([t.pnl for t in trades], dtype=np.float64)
    wins = pnls[pnls > 0]
    losses = pnls[pnls < 0]

    report.wins = int(wins.size)
    report.losses = int(losses.size)
    report.breakeven = int(report.total_trades - wins.size - losses.size)
    report.win_rate = wins.size / len(trades)
    report.gross_profit = float(wins.sum())
    report.gross_loss = float(abs(losses.sum()))
    report.profit_factor = (
        report.gross_profit / report.gross_loss
        if report.gross_loss > 0
        else (NO_LOSS_PROFIT_FACTOR if report.gross_profit > 0 else 0.0)
    )
    report.avg_win = float(wins.mean()) if wins.size else 0.0
    report.avg_loss = float(losses.mean()) if losses.size else 0.0
    report.largest_win = float(wins.max()) if wins.size else 0.0
    report.largest_loss = float(losses.min()) if losses.size else 0.0
    report.avg_win_loss_ratio = (
        abs(report.avg_win / report.avg_loss) if report.avg_loss != 0 else 0.0
    )
    report.expectancy = float(pnls.mean())
    report.avg_r_multiple = float(np.mean([t.r_multiple for t in trades]))
    report.expectancy_r = report.avg_r_multiple
    report.avg_bars_held = float(np.mean([t.bars_held for t in trades]))
    report.avg_trade_hours = float(np.mean([t.duration_hours for t in trades]))
    report.total_fees = float(sum(t.fees for t in trades))

    report.max_consecutive_wins = _consecutive([t.pnl > 0 for t in trades])
    report.max_consecutive_losses = _consecutive([t.pnl < 0 for t in trades])

    months = max(years * 12, 1e-9)
    report.trades_per_month = len(trades) / months if years > 0 else float(len(trades))
    report.exposure_pct = bars_in_market / total_bars if total_bars > 0 else 0.0

    exit_counts: dict[str, int] = defaultdict(int)
    for trade in trades:
        reason = trade.exit_reason.value if trade.exit_reason else ExitReason.MANUAL.value
        exit_counts[reason] += 1
    report.exit_reasons = dict(exit_counts)

    condition_counts: dict[str, int] = defaultdict(int)
    for trade in trades:
        for name in trade.conditions:
            condition_counts[name] += 1
    report.condition_frequency = dict(
        sorted(condition_counts.items(), key=lambda kv: kv[1], reverse=True)
    )
    return report


def format_monthly_table(monthly: dict[str, float]) -> str:
    """Render monthly returns as a year x month grid."""
    if not monthly:
        return "(no monthly data)"

    by_year: dict[str, dict[int, float]] = defaultdict(dict)
    for key, value in monthly.items():
        year, month = key.split("-")
        by_year[year][int(month)] = value

    header = "Year  " + " ".join(f"{m:>7}" for m in
                                 ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
                                  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]) + "     Total"
    lines = [header, "-" * len(header)]
    for year in sorted(by_year):
        cells = []
        compounded = 1.0
        for month in range(1, 13):
            value = by_year[year].get(month)
            if value is None:
                cells.append(f"{'':>7}")
            else:
                cells.append(f"{value * 100:>6.1f}%")
                compounded *= 1 + value
        lines.append(f"{year}  " + " ".join(cells) + f"   {(compounded - 1) * 100:>7.1f}%")
    return "\n".join(lines)
