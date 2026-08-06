"""Risk manager -- position sizing and the circuit breakers that stop trading.

This module is the part of the system that decides *whether* and *how large*,
never *which direction*. Keeping it strictly separate from the strategy means
a bug in signal generation cannot quietly raise risk, and the limits can be
unit-tested without any market data at all.

The guards, in the order they bite:

1. ``max_drawdown_pct``  -- hard kill switch, requires human intervention
2. ``max_daily_loss_pct`` -- stop for the remainder of the UTC day
3. ``max_consecutive_losses`` -- cool-off pause after a losing streak
4. ``max_trades_per_day`` -- anti-overtrading cap
5. ``max_open_positions`` -- concurrency cap

Every one of these can only ever *prevent* a trade. There is no code path in
this system that increases size or removes a stop after a loss.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

from btcbot.config import RiskSettings
from btcbot.core.enums import BotState, Side
from btcbot.core.models import AccountState, Signal, SymbolFilters, Trade, utcnow
from btcbot.logging_setup import get_logger

log = get_logger("risk.manager")


@dataclass(slots=True)
class RiskDecision:
    """Result of a pre-trade risk check."""

    approved: bool
    quantity: float = 0.0
    risk_amount: float = 0.0
    reason: str = ""
    limit_name: str = ""

    def __str__(self) -> str:
        if self.approved:
            return f"APPROVED qty={self.quantity:.6f} risk={self.risk_amount:.2f}"
        return f"REJECTED [{self.limit_name}] {self.reason}"


@dataclass(slots=True)
class SizingResult:
    """Detail of a position-size calculation, kept for the trade journal."""

    quantity: float
    risk_amount: float
    notional: float
    capped_by: str = ""


class RiskManager:
    """Enforces every account-level risk limit."""

    def __init__(
        self,
        cfg: RiskSettings,
        account: AccountState,
        symbol_filters: SymbolFilters | None = None,
    ) -> None:
        self.cfg = cfg
        self.account = account
        self.filters = symbol_filters or SymbolFilters()
        self.state = BotState.SCANNING
        self.pause_until: datetime | None = None
        self.halt_reason: str = ""
        if not account.current_day:
            account.current_day = utcnow().strftime("%Y-%m-%d")

    # --- day / week rollover ----------------------------------------------

    def roll_period(self, now: datetime | None = None) -> bool:
        """Reset daily counters on a UTC day boundary.

        Returns ``True`` when a rollover happened, which the engine uses as its
        cue to send the daily performance summary. The daily-loss pause is
        cleared here -- that is the whole point of a *daily* limit.
        """
        now = (now or utcnow()).astimezone(UTC)
        today = now.strftime("%Y-%m-%d")
        if today == self.account.current_day:
            return False

        log.info(
            "day rollover %s -> %s | equity %.2f | day P&L %.2f",
            self.account.current_day, today, self.account.equity,
            self.account.realized_pnl_today,
        )
        # Monday resets the weekly window.
        if now.weekday() == 0:
            self.account.week_start_equity = self.account.equity
            self.account.realized_pnl_week = 0.0

        self.account.current_day = today
        self.account.day_start_equity = self.account.equity
        self.account.realized_pnl_today = 0.0
        self.account.trades_today = 0

        if self.state is BotState.PAUSED_DAILY_LOSS:
            log.info("daily loss pause lifted by day rollover")
            self.state = BotState.SCANNING
        return True

    # --- individual guards -------------------------------------------------

    def check_kill_switch(self) -> tuple[bool, str]:
        """Peak-to-trough drawdown kill switch.

        Deliberately *not* self-clearing: if the account is down this much, the
        assumption that the strategy is working no longer holds, and that is a
        judgement for a human to make.
        """
        dd = self.account.drawdown_pct
        if dd >= self.cfg.max_drawdown_pct:
            return False, (
                f"max drawdown breached: {dd:.2%} >= {self.cfg.max_drawdown_pct:.2%}"
            )
        return True, ""

    def check_daily_loss(self) -> tuple[bool, str]:
        """Stop trading once the day's loss reaches the configured fraction."""
        daily = self.account.daily_pnl_pct
        if daily <= -self.cfg.max_daily_loss_pct:
            return False, (
                f"daily loss limit hit: {daily:.2%} (limit -{self.cfg.max_daily_loss_pct:.2%})"
            )
        return True, ""

    def expire_cooldown(self, now: datetime | None = None) -> bool:
        """Clear the loss-streak pause once its cool-off window has elapsed.

        Resetting ``consecutive_losses`` here is essential, not cosmetic. The
        counter is only otherwise cleared by a *winning* trade -- so if the
        cooldown lifted without clearing it, the very next check would see the
        streak still at its limit and re-block forever. The bot would take three
        losses on its first day and then never trade again.
        """
        if not self.pause_until:
            return False
        now = now or utcnow()
        if now < self.pause_until:
            return False

        log.info(
            "loss-streak cooldown expired after %d losses; resuming with a clean slate",
            self.account.consecutive_losses,
        )
        self.pause_until = None
        self.account.consecutive_losses = 0
        if self.state is BotState.PAUSED_LOSS_STREAK:
            self.state = BotState.SCANNING
        return True

    def check_loss_streak(self, now: datetime | None = None) -> tuple[bool, str]:
        """Pause after N consecutive losses, for a fixed cool-off period.

        A losing streak usually means the regime has changed, not that the next
        trade is "due" to win. Stepping away is the cheapest possible response.
        """
        now = now or utcnow()
        self.expire_cooldown(now)
        if self.pause_until and now < self.pause_until:
            remaining = (self.pause_until - now).total_seconds() / 3600
            return False, f"loss-streak cooldown active for another {remaining:.1f}h"
        if self.account.consecutive_losses >= self.cfg.max_consecutive_losses:
            return False, (
                f"{self.account.consecutive_losses} consecutive losses "
                f"(limit {self.cfg.max_consecutive_losses})"
            )
        return True, ""

    def check_trade_count(self) -> tuple[bool, str]:
        if self.account.trades_today >= self.cfg.max_trades_per_day:
            return False, (
                f"daily trade cap reached: {self.account.trades_today}/"
                f"{self.cfg.max_trades_per_day}"
            )
        return True, ""

    def check_open_positions(self, open_count: int) -> tuple[bool, str]:
        if open_count >= self.cfg.max_open_positions:
            return False, f"already holding {open_count} position(s)"
        return True, ""

    # --- sizing -------------------------------------------------------------

    def position_size(
        self, entry_price: float, stop_price: float, equity: float | None = None
    ) -> SizingResult:
        """Size the position so that a stop-out costs exactly the risk budget.

        ``quantity = (equity * risk_pct) / |entry - stop|``

        Two caps apply afterwards, and whichever binds is recorded so the
        journal shows why a position was smaller than the risk model asked for:

        * **Notional cap** -- a very tight stop would otherwise imply an
          enormous position; a 0.75% risk budget with a 0.1% stop is a 7.5x
          leveraged bet on a single tick of noise.
        * **Exchange filters** -- lot size, min quantity, min notional.
        """
        equity = self.account.equity if equity is None else equity
        risk_per_unit = abs(entry_price - stop_price)
        if risk_per_unit <= 0 or entry_price <= 0 or equity <= 0:
            return SizingResult(0.0, 0.0, 0.0, capped_by="invalid inputs")

        risk_amount = equity * self.cfg.risk_per_trade_pct
        raw_qty = risk_amount / risk_per_unit
        capped_by = ""

        max_notional = equity * self.cfg.max_position_pct
        if raw_qty * entry_price > max_notional:
            raw_qty = max_notional / entry_price
            capped_by = "max_position_pct"

        qty = self.filters.round_qty(raw_qty)
        if qty <= 0 or not self.filters.is_valid_order(qty, entry_price):
            return SizingResult(
                0.0, 0.0, 0.0,
                capped_by=capped_by or "below exchange minimum (min_qty/min_notional)",
            )

        return SizingResult(
            quantity=qty,
            risk_amount=qty * risk_per_unit,
            notional=qty * entry_price,
            capped_by=capped_by,
        )

    # --- the gate ----------------------------------------------------------

    def evaluate_entry(
        self,
        signal: Signal,
        open_positions: int = 0,
        now: datetime | None = None,
        free_balance: float | None = None,
    ) -> RiskDecision:
        """Approve or reject a proposed entry, and size it if approved."""
        now = now or utcnow()
        self.roll_period(now)

        if self.state is BotState.HALTED_ERROR:
            return RiskDecision(False, reason=self.halt_reason or "engine halted",
                                limit_name="halted")
        if self.state is BotState.PAUSED_MANUAL:
            return RiskDecision(False, reason="manually paused", limit_name="manual_pause")

        guards: list[tuple[str, tuple[bool, str]]] = [
            ("max_drawdown", self.check_kill_switch()),
            ("daily_loss", self.check_daily_loss()),
            ("loss_streak", self.check_loss_streak(now)),
            ("trades_per_day", self.check_trade_count()),
            ("open_positions", self.check_open_positions(open_positions)),
        ]
        for name, (ok, reason) in guards:
            if not ok:
                if name == "max_drawdown":
                    self.state = BotState.HALTED_ERROR
                    self.halt_reason = reason
                elif name == "daily_loss":
                    self.state = BotState.PAUSED_DAILY_LOSS
                elif name == "loss_streak":
                    self.state = BotState.PAUSED_LOSS_STREAK
                log.warning("entry blocked by %s: %s", name, reason)
                return RiskDecision(False, reason=reason, limit_name=name)

        if not signal.is_actionable:
            return RiskDecision(False, reason=signal.rejected_by or "no signal",
                                limit_name="no_signal")

        # Re-verify R:R at the risk layer. The strategy already checks it, but a
        # protective limit is worth having on both sides of an interface.
        if signal.reward_risk < self.cfg.min_reward_risk:
            return RiskDecision(
                False,
                reason=f"reward:risk {signal.reward_risk:.2f} < {self.cfg.min_reward_risk:.2f}",
                limit_name="reward_risk",
            )

        sizing = self.position_size(signal.price, signal.stop_loss)
        if sizing.quantity <= 0:
            return RiskDecision(False, reason=f"position size is zero ({sizing.capped_by})",
                                limit_name="sizing")

        # Spot: cannot spend more quote currency than is actually free.
        if free_balance is not None and sizing.notional > free_balance:
            affordable = self.filters.round_qty(free_balance * 0.995 / signal.price)
            if affordable <= 0 or not self.filters.is_valid_order(affordable, signal.price):
                return RiskDecision(
                    False,
                    reason=f"insufficient balance: need {sizing.notional:.2f}, "
                           f"have {free_balance:.2f}",
                    limit_name="balance",
                )
            sizing = SizingResult(
                affordable,
                affordable * abs(signal.price - signal.stop_loss),
                affordable * signal.price,
                capped_by="free_balance",
            )

        if sizing.capped_by:
            log.info("position size capped by %s", sizing.capped_by)

        return RiskDecision(
            approved=True,
            quantity=sizing.quantity,
            risk_amount=sizing.risk_amount,
            reason=f"risking {sizing.risk_amount:.2f} "
                   f"({sizing.risk_amount / self.account.equity:.2%} of equity)",
        )

    # --- post-trade bookkeeping ---------------------------------------------

    def register_trade_opened(self) -> None:
        self.account.trades_today += 1
        self.state = BotState.IN_POSITION

    def register_trade_closed(self, trade: Trade, now: datetime | None = None) -> None:
        """Update equity, streaks and pause state after a trade closes."""
        now = now or utcnow()
        self.account.equity += trade.pnl
        self.account.realized_pnl_today += trade.pnl
        self.account.realized_pnl_week += trade.pnl
        self.account.peak_equity = max(self.account.peak_equity, self.account.equity)

        if trade.pnl < 0:
            self.account.consecutive_losses += 1
        elif trade.pnl > 0:
            self.account.consecutive_losses = 0
        # Exactly break-even (rare, but possible after a break-even stop) leaves
        # the streak untouched: it was neither a win nor a loss.

        log.info(
            "trade closed %s pnl=%.2f R=%.2f equity=%.2f streak=%d",
            trade.exit_reason.value if trade.exit_reason else "?",
            trade.pnl, trade.r_multiple, self.account.equity,
            self.account.consecutive_losses,
        )

        if self.account.consecutive_losses >= self.cfg.max_consecutive_losses:
            self.pause_until = now + timedelta(hours=self.cfg.loss_streak_cooldown_hours)
            self.state = BotState.PAUSED_LOSS_STREAK
            log.warning(
                "pausing until %s after %d consecutive losses",
                self.pause_until.isoformat(), self.account.consecutive_losses,
            )
            return

        ok, reason = self.check_daily_loss()
        if not ok:
            self.state = BotState.PAUSED_DAILY_LOSS
            log.warning("daily loss limit reached: %s", reason)
            return

        ok, reason = self.check_kill_switch()
        if not ok:
            self.state = BotState.HALTED_ERROR
            self.halt_reason = reason
            log.critical("KILL SWITCH: %s", reason)
            return

        self.state = BotState.SCANNING

    def mark_to_market(self, unrealized: float) -> None:
        """Track the equity peak including open P&L.

        Using mark-to-market equity for the drawdown calculation means a large
        open loss triggers the kill switch before it is realised, rather than
        after.
        """
        self.account.peak_equity = max(
            self.account.peak_equity, self.account.equity + max(0.0, unrealized)
        )

    def resume(self) -> None:
        """Clear a pause manually (operator action). Never clears a kill switch."""
        if self.state is BotState.HALTED_ERROR:
            log.error("refusing to auto-resume from HALTED_ERROR: %s", self.halt_reason)
            return
        self.pause_until = None
        self.account.consecutive_losses = 0
        self.state = BotState.SCANNING
        log.info("risk manager resumed by operator")

    def pause(self) -> None:
        self.state = BotState.PAUSED_MANUAL
        log.info("risk manager paused by operator")

    @property
    def can_trade(self) -> bool:
        ok_dd, _ = self.check_kill_switch()
        ok_daily, _ = self.check_daily_loss()
        ok_streak, _ = self.check_loss_streak()
        ok_count, _ = self.check_trade_count()
        return all((ok_dd, ok_daily, ok_streak, ok_count)) and not self.state.is_paused

    def status(self) -> dict:
        """Snapshot for the dashboard and daily summary."""
        return {
            "state": self.state.value,
            "equity": round(self.account.equity, 2),
            "daily_pnl": round(self.account.realized_pnl_today, 2),
            "daily_pnl_pct": round(self.account.daily_pnl_pct, 4),
            "weekly_pnl": round(self.account.realized_pnl_week, 2),
            "weekly_pnl_pct": round(self.account.weekly_pnl_pct, 4),
            "drawdown_pct": round(self.account.drawdown_pct, 4),
            "consecutive_losses": self.account.consecutive_losses,
            "trades_today": self.account.trades_today,
            "max_trades_per_day": self.cfg.max_trades_per_day,
            "can_trade": self.can_trade,
            "pause_until": self.pause_until.isoformat() if self.pause_until else None,
            "halt_reason": self.halt_reason,
        }


def build_account(starting_equity: float, now: datetime | None = None) -> AccountState:
    """Create a fresh :class:`AccountState` for a new run."""
    now = (now or utcnow()).astimezone(UTC)
    return AccountState(
        equity=starting_equity,
        starting_equity=starting_equity,
        day_start_equity=starting_equity,
        week_start_equity=starting_equity,
        peak_equity=starting_equity,
        current_day=now.strftime("%Y-%m-%d"),
    )


def side_from_signal(signal: Signal) -> Side:
    side = signal.side
    if side is None:
        raise ValueError("signal has no direction")
    return side
