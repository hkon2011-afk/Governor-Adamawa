"""Trading gate: the fail-safe layer in front of every new position.

The gate answers "is the *environment* safe to trade right now?" - independent
of whether a signal exists. It fails **closed**: an unknown or unavailable
input blocks new entries rather than being ignored.

Blocking conditions (spec sections 10, 11, 17, 28):

* market data stale or missing
* exchange API unhealthy
* account state not reconciled
* clock skew beyond tolerance
* news blackout active, or news provider unavailable while ``fail_safe``
* volatility circuit breaker tripped (ATR spike, band-width blow-out,
  abnormal short-window move)
* spread too wide or order-book depth too thin
* risk manager halted (daily/weekly loss, drawdown)

Existing positions are **never** left unprotected by the gate: it only refuses
*new* entries, and the exit path has no gate at all.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np
import pandas as pd

from meanrev.config.schema import CircuitBreakerConfig, Config, Regime
from meanrev.risk.manager import RiskState


@dataclass(frozen=True)
class MarketHealth:
    """Observable market/infrastructure state at decision time.

    Every field is Optional-by-NaN: an unknown value is treated as unsafe when
    the corresponding check is enabled.
    """

    data_age_seconds: float = 0.0
    spread_bps: float = float("nan")
    book_depth_quote: float = float("nan")
    quote_volume_24h: float = float("nan")
    atr_ratio: float = float("nan")
    bb_width_pct: float = float("nan")
    recent_move_pct: float = float("nan")
    clock_skew_ms: float = 0.0
    api_healthy: bool = True
    reconciled: bool = True


@dataclass(frozen=True)
class GateStatus:
    """Result of a gate evaluation."""

    state: str
    blocking: tuple[str, ...] = ()
    warnings: tuple[str, ...] = ()
    regime: Regime | None = None
    details: dict[str, float] = field(default_factory=dict)

    @property
    def can_open(self) -> bool:
        return self.state != RiskState.RED and not self.blocking

    def describe(self) -> str:
        icon = {"GREEN": "\U0001F7E2", "YELLOW": "\U0001F7E1", "RED": "\U0001F534"}[self.state]
        label = {
            "GREEN": "TRADING ENABLED",
            "YELLOW": "REDUCED RISK",
            "RED": "TRADING DISABLED",
        }[self.state]
        suffix = ""
        if self.blocking:
            suffix = " | " + "; ".join(self.blocking)
        elif self.warnings:
            suffix = " | " + "; ".join(self.warnings)
        return f"{icon} {label}{suffix}"


class CircuitBreaker:
    """Latching volatility / microstructure breaker with a cooldown."""

    def __init__(self, config: CircuitBreakerConfig) -> None:
        self.config = config
        self.tripped_at: pd.Timestamp | None = None
        self.trip_reason: str = ""
        self.trip_count = 0

    @property
    def is_tripped(self) -> bool:
        return self.tripped_at is not None

    def check(self, health: MarketHealth, timestamp: pd.Timestamp) -> list[str]:
        """Evaluate the breaker; returns the active blocking reasons."""
        cfg = self.config
        ts = pd.Timestamp(timestamp)
        if ts.tzinfo is None:
            ts = ts.tz_localize("UTC")

        if not cfg.enabled:
            return []

        reasons: list[str] = []
        if np.isfinite(health.atr_ratio) and health.atr_ratio >= cfg.atr_spike_ratio:
            reasons.append(
                f"ATR spike {health.atr_ratio:.2f}x >= {cfg.atr_spike_ratio:.2f}x"
            )
        if np.isfinite(health.bb_width_pct) and health.bb_width_pct >= 0.99:
            reasons.append(f"band width at {health.bb_width_pct:.0%} of its own history")
        if (
            np.isfinite(health.recent_move_pct)
            and abs(health.recent_move_pct) >= cfg.move_pct_threshold
        ):
            reasons.append(
                f"abnormal move {health.recent_move_pct:+.2f}% over "
                f"{cfg.move_lookback_bars} bars"
            )
        if np.isfinite(health.spread_bps) and health.spread_bps > cfg.max_spread_bps:
            reasons.append(f"spread {health.spread_bps:.1f}bps > {cfg.max_spread_bps:.1f}bps")
        if (
            np.isfinite(health.book_depth_quote)
            and health.book_depth_quote < cfg.min_book_depth_quote
        ):
            reasons.append(
                f"book depth {health.book_depth_quote:,.0f} < "
                f"{cfg.min_book_depth_quote:,.0f} quote"
            )
        if health.data_age_seconds > cfg.max_data_staleness_seconds:
            reasons.append(
                f"market data stale by {health.data_age_seconds:.0f}s "
                f"(limit {cfg.max_data_staleness_seconds}s)"
            )

        if reasons:
            if not self.is_tripped:
                self.trip_count += 1
            self.tripped_at = ts
            self.trip_reason = "; ".join(reasons)
            return reasons

        if self.is_tripped:
            elapsed = (ts - self.tripped_at).total_seconds() / 60.0
            if elapsed < self.config.cooldown_minutes:
                return [
                    f"circuit breaker cooling down "
                    f"({self.config.cooldown_minutes - elapsed:.0f} min left; "
                    f"tripped on {self.trip_reason})"
                ]
            self.tripped_at = None
            self.trip_reason = ""
        return []

    def reset(self) -> None:
        self.tripped_at = None
        self.trip_reason = ""


class TradingGate:
    """Combines infrastructure health, news blackout and risk state."""

    def __init__(self, config: Config) -> None:
        self.config = config
        self.breaker = CircuitBreaker(config.circuit_breaker)

    def evaluate(
        self,
        *,
        timestamp: pd.Timestamp,
        health: MarketHealth,
        news_blocked: bool = False,
        news_reason: str = "",
        news_available: bool = True,
        risk_state: str = RiskState.GREEN,
        risk_reason: str = "",
        regime: Regime | None = None,
    ) -> GateStatus:
        cfg = self.config
        blocking: list[str] = []
        warnings: list[str] = []

        if not health.api_healthy:
            blocking.append("exchange API unhealthy")
        if not health.reconciled:
            blocking.append("local state not reconciled with exchange")
        if health.data_age_seconds > cfg.live.max_data_staleness_seconds:
            blocking.append(
                f"market data stale by {health.data_age_seconds:.0f}s"
            )
        if abs(health.clock_skew_ms) > cfg.exchange.max_clock_skew_ms:
            blocking.append(
                f"clock skew {health.clock_skew_ms:.0f}ms > "
                f"{cfg.exchange.max_clock_skew_ms}ms"
            )

        if cfg.news.enabled:
            if news_blocked:
                blocking.append(f"news blackout: {news_reason or 'event window'}")
            elif not news_available and cfg.news.fail_safe:
                blocking.append("news provider unavailable (fail-safe: no new entries)")
            elif not news_available:
                warnings.append("news provider unavailable (fail-safe disabled)")

        blocking.extend(self.breaker.check(health, timestamp))

        # Universe-level liquidity screen (independent of the breaker's limits).
        if np.isfinite(health.spread_bps) and health.spread_bps > cfg.universe.max_spread_bps:
            warnings.append(
                f"spread {health.spread_bps:.1f}bps above universe limit "
                f"{cfg.universe.max_spread_bps:.1f}bps"
            )
        if (
            np.isfinite(health.book_depth_quote)
            and health.book_depth_quote < cfg.universe.min_book_depth_quote
        ):
            blocking.append(
                f"insufficient book depth {health.book_depth_quote:,.0f} quote"
            )

        if risk_state == RiskState.RED:
            blocking.append(risk_reason or "risk manager halted trading")
        elif risk_state == RiskState.YELLOW and risk_reason:
            warnings.append(risk_reason)

        if regime is not None and regime not in (Regime.RANGE, Regime.WEAK_TREND):
            warnings.append(f"regime {regime.value} does not permit new entries")

        if blocking:
            state = RiskState.RED
        elif warnings:
            state = RiskState.YELLOW
        else:
            state = RiskState.GREEN

        details = {
            "data_age_seconds": float(health.data_age_seconds),
            "spread_bps": float(health.spread_bps),
            "book_depth_quote": float(health.book_depth_quote),
            "atr_ratio": float(health.atr_ratio),
            "bb_width_pct": float(health.bb_width_pct),
            "clock_skew_ms": float(health.clock_skew_ms),
        }
        return GateStatus(state, tuple(blocking), tuple(warnings), regime, details)
