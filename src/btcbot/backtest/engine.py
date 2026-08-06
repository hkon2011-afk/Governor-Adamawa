"""Event-driven backtester.

Design commitments, each of which costs reported performance and each of which
is the difference between a backtest that means something and one that does not:

* **Signals are generated on a bar close; entries fill at the next bar's open.**
  Filling at the close of the bar that produced the signal is the most common
  backtesting error and is worth a large amount of imaginary return.
* **Higher timeframes are aggregated from the entry-timeframe data**, so a 4H
  bar is only visible once its final constituent bar has closed.
* **Swing pivots are withheld until confirmed** (see
  :meth:`TimeframeIndicators._levels_at`), so no trade is taken against a level
  that had not yet formed.
* **Stops resolve before take-profits within a bar** (see
  :mod:`btcbot.risk.stops`), because OHLC data cannot say which came first.
* **Fees and slippage are charged on every fill**, with slippage applied to
  market entries and stop exits but not to resting limit take-profits.

What it still cannot model: order-book depth, partial fills, funding rates,
exchange outages, and the fact that a real fill moves the market. Treat results
as an upper bound on live performance, never as a forecast.
"""

from __future__ import annotations

import re
import time
from collections import defaultdict
from dataclasses import dataclass, field
from datetime import datetime

import numpy as np

from btcbot.analytics.metrics import PerformanceReport, compute_report
from btcbot.config import Settings
from btcbot.core.enums import ExitReason, Side, Timeframe, TradeStatus
from btcbot.core.exceptions import InsufficientData
from btcbot.core.models import Candle, Position, Signal, SymbolFilters, Trade
from btcbot.data.candles import CandleSeries
from btcbot.data.resample import aggregate, infer_interval_ms
from btcbot.logging_setup import get_logger
from btcbot.risk.manager import RiskDecision, RiskManager, build_account
from btcbot.risk.stops import BarOutcome, StopEngine, apply_exit, build_take_profit_legs
from btcbot.strategy.confluence import ConfluenceStrategy
from btcbot.strategy.context import MarketContext, TimeframeIndicators, Trend

log = get_logger("backtest.engine")


@dataclass(slots=True)
class BacktestResult:
    """Everything a backtest produced, ready for reporting or optimisation."""

    report: PerformanceReport
    trades: list[Trade] = field(default_factory=list)
    equity_curve: np.ndarray = field(default_factory=lambda: np.array([]))
    timestamps: list[datetime] = field(default_factory=list)
    rejections: dict[str, int] = field(default_factory=dict)
    signals_evaluated: int = 0
    signals_accepted: int = 0
    bars_processed: int = 0
    bars_in_market: int = 0
    runtime_seconds: float = 0.0
    params: dict = field(default_factory=dict)
    start: datetime | None = None
    end: datetime | None = None

    @property
    def objective(self) -> float:
        """Scalar used to rank parameter sets during optimisation.

        Deliberately *not* total return. This scores risk-adjusted return and
        penalises two failure modes that plain return happily rewards:
        tiny-sample overfitting, and deep drawdowns.
        """
        r = self.report
        if r.total_trades < 10:
            return -1.0  # too few trades to be evidence of anything
        dd_penalty = max(r.max_drawdown_pct, 0.01)
        return (r.cagr / dd_penalty) * min(1.0, r.total_trades / 30.0)

    def summary(self) -> str:
        lines = [
            f"Backtest {self.start:%Y-%m-%d} -> {self.end:%Y-%m-%d}"
            if self.start and self.end else "Backtest",
            f"Bars: {self.bars_processed:,} | evaluated {self.signals_evaluated:,} setups "
            f"| accepted {self.signals_accepted:,} | runtime {self.runtime_seconds:.1f}s",
            "",
            self.report.summary(),
        ]
        if self.rejections:
            top = sorted(self.rejections.items(), key=lambda kv: kv[1], reverse=True)[:8]
            lines.append("")
            lines.append("Top reasons setups were skipped:")
            lines.extend(f"  {count:>8,}  {reason}" for reason, count in top)
        return "\n".join(lines)


_NUMBERS = re.compile(r"[-+]?\d[\d,]*\.?\d*%?")


def _rejection_key(signal: Signal) -> str:
    """Bucket a rejection message into a stable, countable category.

    Raw messages embed prices and indicator readings, so counting them verbatim
    would produce thousands of singleton buckets. Numbers are replaced with a
    placeholder, which collapses "ATR 0.055% below floor" and "ATR 0.061% below
    floor" into the one category an operator actually wants to see.
    """
    reason = signal.rejected_by or "unknown"
    # Only the first clause matters; the rest is usually a duplicate cause.
    reason = reason.split(";")[0]
    return _NUMBERS.sub("#", reason).strip()[:70]


class Backtester:
    """Replays historical candles through the live strategy and risk stack."""

    def __init__(self, settings: Settings, symbol_filters: SymbolFilters | None = None) -> None:
        self.settings = settings
        self.symbol_filters = symbol_filters or SymbolFilters(symbol=settings.strategy.symbol)

    # --- fill modelling ----------------------------------------------------

    def _slip(self, price: float, side: Side, is_buy: bool) -> float:
        """Apply slippage in the direction that costs money."""
        bps = self.settings.execution.slippage_bps / 10_000.0
        return price * (1 + bps) if is_buy else price * (1 - bps)

    def _entry_fill(self, price: float, side: Side) -> float:
        return self._slip(price, side, is_buy=side is Side.LONG)

    def _exit_fill(self, price: float, side: Side, slipped: bool) -> float:
        if not slipped:
            return price  # resting limit order: no slippage
        return self._slip(price, side, is_buy=side is Side.SHORT)

    # --- main loop ---------------------------------------------------------

    def run(
        self,
        candles: list[Candle],
        starting_equity: float | None = None,
        progress: bool = False,
    ) -> BacktestResult:
        """Run a backtest over entry-timeframe candles.

        Args:
            candles: Entry-timeframe OHLCV bars, ascending, no duplicates.
            starting_equity: Overrides ``paper_starting_balance``.
            progress: Log progress every 10% of the run.
        """
        started = time.perf_counter()
        cfg = self.settings.strategy
        risk_cfg = self.settings.risk
        exec_cfg = self.settings.execution

        candles = [c for c in candles if c.is_closed]
        if len(candles) < cfg.warmup_bars * 2:
            raise InsufficientData(
                f"need at least {cfg.warmup_bars * 2} candles, got {len(candles)}"
            )

        source_ms = infer_interval_ms(candles)
        log.info(
            "backtest %s: %d bars of %s data, %s -> %s",
            cfg.symbol, len(candles), cfg.entry_tf.value,
            candles[0].open_dt.date(), candles[-1].open_dt.date(),
        )

        # --- build the three timeframes -----------------------------------
        entry_series = CandleSeries.from_candles(candles, cfg.symbol, cfg.entry_tf.value)
        mtf_candles = aggregate(candles, cfg.mtf_trend, source_ms, strict=True)
        htf_candles = aggregate(candles, cfg.htf_trend, source_ms, strict=True)
        if not mtf_candles or not htf_candles:
            raise InsufficientData("could not aggregate higher timeframes from this data")

        entry_ind = TimeframeIndicators(entry_series, cfg, cfg.entry_tf.value)
        mtf_ind = TimeframeIndicators(
            CandleSeries.from_candles(mtf_candles, cfg.symbol, cfg.mtf_trend.value),
            cfg, cfg.mtf_trend.value,
        )
        htf_ind = TimeframeIndicators(
            CandleSeries.from_candles(htf_candles, cfg.symbol, cfg.htf_trend.value),
            cfg, cfg.htf_trend.value,
        )

        # Map each entry bar to the newest higher-timeframe bar that had already
        # CLOSED by then. searchsorted with side="right" minus one gives exactly
        # that, and guarantees no peeking at an unfinished higher-timeframe bar.
        entry_close = np.array([c.close_time for c in candles], dtype=np.int64)
        mtf_close = np.array([c.close_time for c in mtf_candles], dtype=np.int64)
        htf_close = np.array([c.close_time for c in htf_candles], dtype=np.int64)
        mtf_map = np.searchsorted(mtf_close, entry_close, side="right") - 1
        htf_map = np.searchsorted(htf_close, entry_close, side="right") - 1

        # --- engine components --------------------------------------------
        equity0 = starting_equity or self.settings.paper_starting_balance
        account = build_account(equity0, candles[0].open_dt)
        risk = RiskManager(risk_cfg, account, self.symbol_filters)
        strategy = ConfluenceStrategy(cfg, risk_cfg)
        stops = StopEngine(risk_cfg)

        trades: list[Trade] = []
        equity_curve: list[float] = []
        timestamps: list[datetime] = []
        rejections: dict[str, int] = defaultdict(int)

        position: Position | None = None
        entry_fee_paid = 0.0
        net_pnl = 0.0
        pending: tuple[Signal, RiskDecision] | None = None
        signals_evaluated = 0
        signals_accepted = 0
        bars_in_market = 0

        min_index = max(entry_ind.min_bars, cfg.warmup_bars)
        report_every = max(len(candles) // 10, 1)

        for i, candle in enumerate(candles):
            hi, mi = int(htf_map[i]), int(mtf_map[i])

            # 1. Execute an entry that was decided on the previous bar's close.
            if pending is not None and position is None:
                signal, decision = pending
                pending = None
                fill = self._entry_fill(candle.open, signal.side)
                qty = self.symbol_filters.round_qty(decision.quantity)
                if qty > 0 and self.symbol_filters.is_valid_order(qty, fill):
                    position = Position(
                        symbol=cfg.symbol,
                        side=signal.side,
                        entry_price=fill,
                        quantity=qty,
                        stop_loss=signal.stop_loss,
                        initial_stop_loss=signal.stop_loss,
                        opened_at=candle.open_dt,
                        entry_atr=signal.atr,
                        initial_quantity=qty,
                        signal_conditions=signal.passed_conditions,
                        meta=dict(signal.meta),
                    )
                    position.take_profits = build_take_profit_legs(signal, qty, risk_cfg)
                    entry_fee_paid = fill * qty * exec_cfg.taker_fee
                    position.fees_paid = entry_fee_paid
                    net_pnl = 0.0
                    risk.register_trade_opened()
                    signals_accepted += 1

            # 2. Manage the open position against this bar.
            if position is not None:
                bars_in_market += 1
                atr_now = float(entry_ind.atr[i]) if not np.isnan(entry_ind.atr[i]) else 0.0
                outcome: BarOutcome = stops.process_bar(position, candle, atr_now)

                for ev in outcome.exits:
                    slipped = ev.reason is not ExitReason.TAKE_PROFIT
                    fill = self._exit_fill(ev.price, position.side, slipped)
                    ev.price = fill
                    net_pnl += apply_exit(
                        position, ev,
                        exec_cfg.maker_fee if not slipped else exec_cfg.taker_fee,
                    )

                # Higher-timeframe invalidation: only checked when the position
                # is still open and a fresh 4H bar has closed.
                if position.quantity > 0 and outcome.closed is False and hi >= htf_ind.min_bars:
                    htf_trend = htf_ind.trend_at(hi)
                    flipped = (
                        (position.side is Side.LONG and htf_trend is Trend.BEAR)
                        or (position.side is Side.SHORT and htf_trend is Trend.BULL)
                    )
                    if flipped:
                        ev = stops.force_exit(
                            position,
                            self._exit_fill(candle.close, position.side, True),
                            ExitReason.TREND_INVALIDATION,
                        )
                        net_pnl += apply_exit(position, ev, exec_cfg.taker_fee)
                        outcome.exits.append(ev)
                        outcome.closed = True

                if position.quantity <= 1e-12 or outcome.closed:
                    last_exit = outcome.exits[-1] if outcome.exits else None
                    trade = self._close_trade(
                        position, candle, last_exit, net_pnl - entry_fee_paid, cfg.entry_tf
                    )
                    trades.append(trade)
                    risk.register_trade_closed(trade, candle.close_dt)
                    position = None
                    entry_fee_paid = 0.0
                    net_pnl = 0.0

            # 3. Look for a new setup on this bar's close.
            ready = (
                position is None
                and pending is None
                and i >= min_index
                and hi >= htf_ind.min_bars
                and mi >= mtf_ind.min_bars
            )
            if ready:
                # Cheap pre-gate: skip the expensive full-context build on bars
                # where the timeframes cannot possibly agree. The filter chain
                # re-checks all of this, so it is purely a speed optimisation
                # and cannot change any result.
                htf_trend = htf_ind.trend_at(hi)
                tradeable = htf_trend is not Trend.NEUTRAL and (
                    htf_trend is Trend.BULL or cfg.allow_shorts
                )
                if tradeable and htf_trend is mtf_ind.trend_at(mi):
                    signals_evaluated += 1
                    ctx = MarketContext(
                        symbol=cfg.symbol,
                        htf=htf_ind.view_at(hi),
                        mtf=mtf_ind.view_at(mi),
                        entry=entry_ind.view_at(i),
                    )
                    signal = strategy.evaluate(ctx, candle.close_dt)
                    if not signal.is_actionable:
                        rejections[_rejection_key(signal)] += 1
                    else:
                        decision = risk.evaluate_entry(
                            signal, open_positions=0, now=candle.close_dt,
                            free_balance=account.equity,
                        )
                        if decision.approved:
                            pending = (signal, decision)
                        else:
                            rejections[f"risk: {decision.limit_name}"] += 1

            # 4. Mark to market.
            mark = account.equity
            if position is not None:
                mark += position.total_pnl(candle.close)
            risk.mark_to_market(mark - account.equity)
            equity_curve.append(mark)
            timestamps.append(candle.close_dt)

            if progress and i % report_every == 0 and i:
                log.info(
                    "  %3d%% | %s | equity %.2f | trades %d",
                    round(100 * i / len(candles)), candle.open_dt.date(), mark, len(trades),
                )

        # Close anything still open at the end of the data.
        if position is not None:
            final = candles[-1]
            ev = stops.force_exit(
                position, self._exit_fill(final.close, position.side, True), ExitReason.SHUTDOWN
            )
            net_pnl += apply_exit(position, ev, exec_cfg.taker_fee)
            trade = self._close_trade(
                position, final, ev, net_pnl - entry_fee_paid, cfg.entry_tf
            )
            trades.append(trade)
            risk.register_trade_closed(trade, final.close_dt)
            equity_curve[-1] = account.equity

        report = compute_report(
            trades=trades,
            equity_curve=equity_curve,
            timestamps=timestamps,
            starting_equity=equity0,
            bar_seconds=source_ms / 1000.0,
            bars_in_market=bars_in_market,
            total_bars=len(candles),
        )

        return BacktestResult(
            report=report,
            trades=trades,
            equity_curve=np.asarray(equity_curve, dtype=np.float64),
            timestamps=timestamps,
            rejections=dict(rejections),
            signals_evaluated=signals_evaluated,
            signals_accepted=signals_accepted,
            bars_processed=len(candles),
            bars_in_market=bars_in_market,
            runtime_seconds=time.perf_counter() - started,
            params=self._param_snapshot(),
            start=candles[0].open_dt,
            end=candles[-1].close_dt,
        )

    # --- helpers ------------------------------------------------------------

    def _close_trade(
        self, position: Position, candle: Candle, last_exit, net_pnl: float, tf: Timeframe
    ) -> Trade:
        """Build the journal record for a fully-closed position."""
        exit_price = last_exit.price if last_exit else candle.close
        exit_reason = last_exit.reason if last_exit else ExitReason.MANUAL
        risk_amount = position.risk_per_unit * position.initial_quantity
        entry_notional = position.entry_price * position.initial_quantity

        return Trade(
            symbol=position.symbol,
            side=position.side,
            entry_time=position.opened_at,
            entry_price=position.entry_price,
            quantity=position.initial_quantity,
            stop_loss=position.initial_stop_loss,
            take_profit=position.take_profits[-1].price if position.take_profits else 0.0,
            status=TradeStatus.CLOSED,
            exit_time=candle.close_dt,
            exit_price=exit_price,
            exit_reason=exit_reason,
            pnl=net_pnl,
            pnl_pct=net_pnl / entry_notional if entry_notional > 0 else 0.0,
            r_multiple=net_pnl / risk_amount if risk_amount > 0 else 0.0,
            fees=position.fees_paid,
            mfe_r=position.mfe_r,
            mae_r=position.mae_r,
            bars_held=position.bars_held,
            entry_atr=position.entry_atr,
            conditions=position.signal_conditions,
            entry_timeframe=tf,
            mode="backtest",
        )

    def _param_snapshot(self) -> dict:
        """Record the parameters that produced a result, for reproducibility."""
        cfg, risk = self.settings.strategy, self.settings.risk
        return {
            "ema_fast": cfg.ema_fast,
            "ema_slow": cfg.ema_slow,
            "rsi_period": cfg.rsi_period,
            "atr_period": cfg.atr_period,
            "min_conditions": cfg.min_conditions,
            "min_adx": cfg.min_adx,
            "volume_surge_ratio": cfg.volume_surge_ratio,
            "pullback_atr_max": cfg.pullback_atr_max,
            "atr_stop_multiplier": risk.atr_stop_multiplier,
            "min_reward_risk": risk.min_reward_risk,
            "risk_per_trade_pct": risk.risk_per_trade_pct,
            "trailing_atr_multiplier": risk.trailing_atr_multiplier,
            "take_profit_r_multiples": list(risk.take_profit_r_multiples),
            "entry_tf": cfg.entry_tf.value,
            "htf": cfg.htf_trend.value,
            "mtf": cfg.mtf_trend.value,
        }
