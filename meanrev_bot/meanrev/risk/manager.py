"""Risk manager: the authority on whether a new position may be opened.

Holds all path-dependent risk state - daily and weekly P&L, drawdown from
equity peak, consecutive losses, trade counts and cooldowns - and answers a
single question: *may we open this trade, and at what risk fraction?*

Design rules:

* Limits **stop** trading; they never loosen it. The only lever the manager has
  over size is a multiplier in ``[0, 1]``.
* Breaches latch. A daily-loss breach persists until the UTC day rolls over; a
  max-drawdown breach latches until a human resets it (``reset_drawdown_halt``).
* The state is serialisable so a restart resumes with the same limits rather
  than a fresh, dangerously permissive slate.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import pandas as pd

from meanrev.config.schema import RiskConfig
from meanrev.risk.portfolio import ClosedTrade, Portfolio


class RiskState:
    """Traffic-light states used by the dashboard and the live loop."""

    GREEN = "GREEN"    # trading enabled
    YELLOW = "YELLOW"  # reduced risk / temporary cooldown
    RED = "RED"        # trading disabled


@dataclass(frozen=True)
class RiskDecision:
    """Answer to "may we open a position?"."""

    allowed: bool
    reason: str = ""
    risk_multiplier: float = 1.0
    state: str = RiskState.GREEN

    @property
    def rejected(self) -> bool:
        return not self.allowed


@dataclass
class RiskSnapshot:
    """Serialisable view of risk state (persisted and shown on the dashboard)."""

    equity: float
    day_start_equity: float
    week_start_equity: float
    peak_equity: float
    daily_pnl_pct: float
    weekly_pnl_pct: float
    drawdown_pct: float
    trades_today: int
    consecutive_losses: int
    daily_halt: bool
    weekly_halt: bool
    drawdown_halt: bool
    cooldown_until: str | None
    state: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "equity": self.equity,
            "day_start_equity": self.day_start_equity,
            "week_start_equity": self.week_start_equity,
            "peak_equity": self.peak_equity,
            "daily_pnl_pct": self.daily_pnl_pct,
            "weekly_pnl_pct": self.weekly_pnl_pct,
            "drawdown_pct": self.drawdown_pct,
            "trades_today": self.trades_today,
            "consecutive_losses": self.consecutive_losses,
            "daily_halt": self.daily_halt,
            "weekly_halt": self.weekly_halt,
            "drawdown_halt": self.drawdown_halt,
            "cooldown_until": self.cooldown_until,
            "state": self.state,
        }


class RiskManager:
    """Enforces the capital-preservation rules in :class:`RiskConfig`."""

    def __init__(self, config: RiskConfig, initial_equity: float) -> None:
        if initial_equity <= 0:
            raise ValueError("initial_equity must be positive")
        self.config = config
        self.initial_equity = float(initial_equity)
        self.equity = float(initial_equity)
        self.peak_equity = float(initial_equity)
        self.day_start_equity = float(initial_equity)
        self.week_start_equity = float(initial_equity)
        self._day: pd.Timestamp | None = None
        self._week: tuple[int, int] | None = None
        self.trades_today = 0
        self.entries_today: dict[str, int] = {}
        self.consecutive_losses = 0
        self.daily_halt = False
        self.weekly_halt = False
        self.drawdown_halt = False
        self.cooldown_until: pd.Timestamp | None = None
        self.halt_reasons: list[str] = []
        self.last_timestamp: pd.Timestamp | None = None
        self.history: list[dict[str, Any]] = []

    # -- clock / equity updates -------------------------------------------
    def on_bar(self, timestamp: pd.Timestamp, equity: float) -> None:
        """Advance the clock and mark equity. Must be called once per bar/tick."""
        ts = pd.Timestamp(timestamp)
        if ts.tzinfo is None:
            ts = ts.tz_localize("UTC")
        self.last_timestamp = ts
        self.equity = float(equity)
        self.peak_equity = max(self.peak_equity, self.equity)

        day = ts.normalize()
        if self._day is None or day > self._day:
            self._day = day
            self.day_start_equity = self.equity
            self.trades_today = 0
            self.entries_today = {}
            if self.daily_halt:
                self.halt_reasons = [r for r in self.halt_reasons if "daily" not in r]
            self.daily_halt = False

        iso = ts.isocalendar()
        week = (int(iso[0]), int(iso[1]))
        if self._week is None or week != self._week:
            self._week = week
            self.week_start_equity = self.equity
            if self.weekly_halt:
                self.halt_reasons = [r for r in self.halt_reasons if "weekly" not in r]
            self.weekly_halt = False

        self._evaluate_limits()

    def _evaluate_limits(self) -> None:
        cfg = self.config
        if self.daily_pnl_pct <= -cfg.max_daily_loss_pct and not self.daily_halt:
            self.daily_halt = True
            self.halt_reasons.append(
                f"daily loss limit hit ({self.daily_pnl_pct:.2f}% <= "
                f"-{cfg.max_daily_loss_pct:.2f}%)"
            )
        if self.weekly_pnl_pct <= -cfg.max_weekly_loss_pct and not self.weekly_halt:
            self.weekly_halt = True
            self.halt_reasons.append(
                f"weekly loss limit hit ({self.weekly_pnl_pct:.2f}% <= "
                f"-{cfg.max_weekly_loss_pct:.2f}%)"
            )
        if self.drawdown_pct >= cfg.max_drawdown_pct and not self.drawdown_halt:
            self.drawdown_halt = True
            self.halt_reasons.append(
                f"max drawdown breached ({self.drawdown_pct:.2f}% >= "
                f"{cfg.max_drawdown_pct:.2f}%) - manual reset required"
            )
        if cfg.min_equity_stop and self.equity <= cfg.min_equity_stop:
            self.drawdown_halt = True
            self.halt_reasons.append(
                f"equity floor breached ({self.equity:.2f} <= {cfg.min_equity_stop:.2f})"
            )

    # -- derived state ------------------------------------------------------
    @property
    def daily_pnl(self) -> float:
        return self.equity - self.day_start_equity

    @property
    def daily_pnl_pct(self) -> float:
        return 100.0 * self.daily_pnl / self.day_start_equity if self.day_start_equity else 0.0

    @property
    def weekly_pnl_pct(self) -> float:
        base = self.week_start_equity
        return 100.0 * (self.equity - base) / base if base else 0.0

    @property
    def drawdown_pct(self) -> float:
        if self.peak_equity <= 0:
            return 0.0
        return max(0.0, 100.0 * (self.peak_equity - self.equity) / self.peak_equity)

    @property
    def in_cooldown(self) -> bool:
        return (
            self.cooldown_until is not None
            and self.last_timestamp is not None
            and self.last_timestamp < self.cooldown_until
        )

    @property
    def halted(self) -> bool:
        return self.daily_halt or self.weekly_halt or self.drawdown_halt

    @property
    def state(self) -> str:
        if self.halted:
            return RiskState.RED
        if self.in_cooldown or self.risk_multiplier < 1.0:
            return RiskState.YELLOW
        return RiskState.GREEN

    @property
    def risk_multiplier(self) -> float:
        """Size throttle in [0, 1]. Reduces risk only - never amplifies it."""
        cfg = self.config
        multiplier = 1.0
        if self.drawdown_pct >= cfg.reduce_risk_at_drawdown_pct:
            multiplier = min(multiplier, cfg.reduced_risk_multiplier)
        if self.consecutive_losses >= max(1, cfg.max_consecutive_losses - 1):
            multiplier = min(multiplier, cfg.reduced_risk_multiplier)
        return multiplier

    # -- authorisation -------------------------------------------------------
    def can_open(
        self,
        *,
        symbol: str,
        timestamp: pd.Timestamp,
        portfolio: Portfolio,
        prices: dict[str, float] | None = None,
        max_entries_per_symbol_per_day: int | None = None,
    ) -> RiskDecision:
        """Decide whether a new position in ``symbol`` is permitted right now."""
        cfg = self.config
        ts = pd.Timestamp(timestamp)
        if ts.tzinfo is None:
            ts = ts.tz_localize("UTC")
        prices = prices or {}

        if self.drawdown_halt:
            return RiskDecision(False, "max drawdown halt (manual reset required)",
                                state=RiskState.RED)
        if self.daily_halt:
            return RiskDecision(False, f"daily loss limit reached "
                                       f"({self.daily_pnl_pct:.2f}%)", state=RiskState.RED)
        if self.weekly_halt:
            return RiskDecision(False, f"weekly loss limit reached "
                                       f"({self.weekly_pnl_pct:.2f}%)", state=RiskState.RED)
        if self.cooldown_until is not None and ts < self.cooldown_until:
            return RiskDecision(False, f"cooldown active until {self.cooldown_until:%Y-%m-%d %H:%M}",
                                state=RiskState.YELLOW)
        if self.consecutive_losses >= cfg.max_consecutive_losses:
            return RiskDecision(False, f"{self.consecutive_losses} consecutive losses "
                                       f">= limit {cfg.max_consecutive_losses}",
                                state=RiskState.RED)
        if self.trades_today >= cfg.max_trades_per_day:
            return RiskDecision(False, f"max trades per day reached ({self.trades_today})",
                                state=RiskState.YELLOW)
        if portfolio.has_position(symbol):
            return RiskDecision(False, f"position already open in {symbol}",
                                state=RiskState.YELLOW)
        if portfolio.open_count >= cfg.max_concurrent_positions:
            return RiskDecision(False, f"max concurrent positions "
                                       f"({portfolio.open_count}) reached",
                                state=RiskState.YELLOW)
        if max_entries_per_symbol_per_day is not None:
            used = self.entries_today.get(symbol, 0)
            if used >= max_entries_per_symbol_per_day:
                return RiskDecision(False, f"{symbol}: {used} entries today >= per-symbol limit",
                                    state=RiskState.YELLOW)

        exposure = portfolio.gross_exposure(prices)
        equity = self.equity
        if equity > 0 and exposure >= equity * cfg.max_portfolio_exposure_pct / 100.0:
            return RiskDecision(
                False,
                f"portfolio exposure {100 * exposure / equity:.2f}% at cap "
                f"{cfg.max_portfolio_exposure_pct:.2f}%",
                state=RiskState.YELLOW,
            )

        multiplier = self.risk_multiplier
        state = RiskState.YELLOW if multiplier < 1.0 else RiskState.GREEN
        reason = "" if multiplier >= 1.0 else (
            f"risk reduced to {multiplier:.0%} (drawdown {self.drawdown_pct:.2f}%, "
            f"{self.consecutive_losses} consecutive losses)"
        )
        return RiskDecision(True, reason, risk_multiplier=multiplier, state=state)

    # -- lifecycle events -----------------------------------------------------
    def register_entry(self, symbol: str, timestamp: pd.Timestamp) -> None:
        self.trades_today += 1
        self.entries_today[symbol] = self.entries_today.get(symbol, 0) + 1

    def register_exit(self, trade: ClosedTrade) -> None:
        """Update streaks and cooldowns after a closed trade."""
        cfg = self.config
        if trade.net_pnl < 0:
            self.consecutive_losses += 1
            if cfg.cooldown_minutes_after_loss:
                self._extend_cooldown(trade.exit_time, cfg.cooldown_minutes_after_loss)
            if self.consecutive_losses >= cfg.max_consecutive_losses:
                self._extend_cooldown(trade.exit_time, cfg.cooldown_minutes_after_streak)
                self.halt_reasons.append(
                    f"{self.consecutive_losses} consecutive losses - cooling down"
                )
        else:
            self.consecutive_losses = 0
        self.history.append(
            {
                "timestamp": trade.exit_time,
                "symbol": trade.symbol,
                "net_pnl": trade.net_pnl,
                "r_multiple": trade.r_multiple,
                "consecutive_losses": self.consecutive_losses,
            }
        )

    def _extend_cooldown(self, start: pd.Timestamp, minutes: int) -> None:
        until = pd.Timestamp(start) + pd.Timedelta(minutes=minutes)
        if until.tzinfo is None:
            until = until.tz_localize("UTC")
        self.cooldown_until = max(self.cooldown_until or until, until)

    def reset_streak(self) -> None:
        """Clear the consecutive-loss counter (used after a manual review)."""
        self.consecutive_losses = 0

    def reset_drawdown_halt(self, *, acknowledged_by: str) -> None:
        """Deliberately explicit: a human must own the decision to resume."""
        if not acknowledged_by:
            raise ValueError("resetting a drawdown halt requires an acknowledging identity")
        self.drawdown_halt = False
        self.peak_equity = self.equity
        self.halt_reasons.append(f"drawdown halt reset by {acknowledged_by}")

    # -- persistence -----------------------------------------------------------
    def snapshot(self) -> RiskSnapshot:
        return RiskSnapshot(
            equity=self.equity,
            day_start_equity=self.day_start_equity,
            week_start_equity=self.week_start_equity,
            peak_equity=self.peak_equity,
            daily_pnl_pct=self.daily_pnl_pct,
            weekly_pnl_pct=self.weekly_pnl_pct,
            drawdown_pct=self.drawdown_pct,
            trades_today=self.trades_today,
            consecutive_losses=self.consecutive_losses,
            daily_halt=self.daily_halt,
            weekly_halt=self.weekly_halt,
            drawdown_halt=self.drawdown_halt,
            cooldown_until=self.cooldown_until.isoformat() if self.cooldown_until else None,
            state=self.state,
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "initial_equity": self.initial_equity,
            "equity": self.equity,
            "peak_equity": self.peak_equity,
            "day_start_equity": self.day_start_equity,
            "week_start_equity": self.week_start_equity,
            "day": self._day.isoformat() if self._day is not None else None,
            "week": list(self._week) if self._week else None,
            "trades_today": self.trades_today,
            "entries_today": dict(self.entries_today),
            "consecutive_losses": self.consecutive_losses,
            "daily_halt": self.daily_halt,
            "weekly_halt": self.weekly_halt,
            "drawdown_halt": self.drawdown_halt,
            "cooldown_until": self.cooldown_until.isoformat() if self.cooldown_until else None,
        }

    @classmethod
    def from_dict(cls, config: RiskConfig, data: dict[str, Any]) -> "RiskManager":
        manager = cls(config, float(data.get("initial_equity", 0.0) or 1.0))
        manager.equity = float(data.get("equity", manager.initial_equity))
        manager.peak_equity = float(data.get("peak_equity", manager.equity))
        manager.day_start_equity = float(data.get("day_start_equity", manager.equity))
        manager.week_start_equity = float(data.get("week_start_equity", manager.equity))
        day = data.get("day")
        manager._day = pd.Timestamp(day) if day else None
        week = data.get("week")
        manager._week = tuple(week) if week else None
        manager.trades_today = int(data.get("trades_today", 0))
        manager.entries_today = dict(data.get("entries_today", {}))
        manager.consecutive_losses = int(data.get("consecutive_losses", 0))
        manager.daily_halt = bool(data.get("daily_halt", False))
        manager.weekly_halt = bool(data.get("weekly_halt", False))
        manager.drawdown_halt = bool(data.get("drawdown_halt", False))
        cooldown = data.get("cooldown_until")
        manager.cooldown_until = pd.Timestamp(cooldown) if cooldown else None
        return manager
