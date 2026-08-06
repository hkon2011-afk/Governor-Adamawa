"""Market filters -- hard gates evaluated *before* any entry logic runs.

These are deliberately separate from the confluence score. A score is a vote;
a filter is a veto. No amount of indicator agreement should let the bot trade
a dead, illiquid tape or enter thirty seconds before a CPI print, so those
checks cannot be outvoted.

Order matters only for reporting: the cheapest, most decisive checks run first
so the rejection reason surfaced to the log is the most informative one.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta

from btcbot.config import StrategySettings
from btcbot.logging_setup import get_logger
from btcbot.strategy.context import MarketContext, Trend

log = get_logger("strategy.filters")


@dataclass(slots=True)
class FilterResult:
    """Outcome of the full filter chain."""

    passed: bool
    reasons: list[str] = field(default_factory=list)
    checks: dict[str, bool] = field(default_factory=dict)

    @property
    def rejection(self) -> str | None:
        return "; ".join(self.reasons) if self.reasons else None

    def __str__(self) -> str:
        return "PASS" if self.passed else f"BLOCKED ({self.rejection})"


def parse_news_times(raw: list[str]) -> list[datetime]:
    """Parse configured news timestamps, tolerating a trailing ``Z``.

    A malformed entry is skipped with a warning rather than crashing the bot --
    a bad calendar entry should not take the system offline mid-session.
    """
    out: list[datetime] = []
    for item in raw:
        text = item.strip()
        if not text:
            continue
        try:
            dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError:
            log.warning("ignoring unparseable news timestamp: %r", item)
            continue
        out.append(dt if dt.tzinfo else dt.replace(tzinfo=UTC))
    return out


class MarketFilter:
    """Applies every pre-trade market condition gate."""

    def __init__(self, cfg: StrategySettings) -> None:
        self.cfg = cfg
        self._news_times = parse_news_times(cfg.news_times_utc)

    # --- individual checks ------------------------------------------------

    def check_trend_strength(self, ctx: MarketContext) -> tuple[bool, str]:
        """ADX floor on the confirmation timeframe.

        Below the threshold the market is ranging, and a trend-following
        entry there is simply a coin flip with fees attached.
        """
        adx = ctx.mtf.adx
        ok = adx >= self.cfg.min_adx
        return ok, f"ADX {adx:.1f} < {self.cfg.min_adx:.1f} (ranging market)" if not ok else ""

    def check_not_sideways(self, ctx: MarketContext) -> tuple[bool, str]:
        """4H and 1H must agree on direction."""
        trend = ctx.aligned_trend
        ok = trend is not Trend.NEUTRAL
        detail = ""
        if not ok:
            detail = (
                f"timeframes disagree (4H={ctx.htf.trend.value}, 1H={ctx.mtf.trend.value})"
            )
        return ok, detail

    def check_volume(self, ctx: MarketContext) -> tuple[bool, str]:
        """Reject a dead tape: thin volume means slippage and false breaks."""
        ratio = ctx.entry.volume_ratio
        ok = ratio >= self.cfg.min_volume_ratio
        return ok, f"volume {ratio:.2f}x average < {self.cfg.min_volume_ratio:.2f}x" if not ok else ""

    def check_volatility_band(self, ctx: MarketContext) -> tuple[bool, str]:
        """ATR% must sit inside a workable band.

        Too low and the stop lives inside the noise; too high and position
        sizing collapses to nothing while gap risk explodes.
        """
        atr_pct = ctx.entry.atr_pct
        if atr_pct < self.cfg.min_atr_pct:
            return False, f"ATR {atr_pct:.3%} below floor {self.cfg.min_atr_pct:.3%} (no movement)"
        if atr_pct > self.cfg.max_atr_pct:
            return False, f"ATR {atr_pct:.3%} above ceiling {self.cfg.max_atr_pct:.3%} (too wild)"
        return True, ""

    def check_volatility_spike(self, ctx: MarketContext) -> tuple[bool, str]:
        """Stand aside during shock moves (liquidation cascades, ETF headlines).

        Prices during a spike are not the prices you get filled at.
        """
        avg = ctx.entry.atr_avg
        if avg <= 0:
            return True, ""
        ratio = ctx.entry.atr / avg
        ok = ratio < self.cfg.atr_spike_ratio
        return ok, f"ATR spike {ratio:.2f}x its average (abnormal volatility)" if not ok else ""

    def check_spread(self, ctx: MarketContext) -> tuple[bool, str]:
        """Top-of-book spread gate. Zero means "unknown", which is not a block."""
        if ctx.spread_pct <= 0:
            return True, ""
        ok = ctx.spread_pct <= self.cfg.max_spread_pct
        return ok, f"spread {ctx.spread_pct:.4%} > {self.cfg.max_spread_pct:.4%}" if not ok else ""

    def check_session(self, now: datetime) -> tuple[bool, str]:
        """Avoid the thin overnight hours where books are shallow."""
        if not self.cfg.avoid_low_liquidity_hours:
            return True, ""
        hour = now.astimezone(UTC).hour
        ok = hour not in set(self.cfg.low_liquidity_hours_utc)
        return ok, f"{hour:02d}:00 UTC is a configured low-liquidity hour" if not ok else ""

    def check_news_blackout(self, now: datetime) -> tuple[bool, str]:
        """Refuse to enter around scheduled high-impact macro releases.

        The bot has no edge in the seconds around CPI or an FOMC statement, and
        stops routinely slip through the resulting gap. Sitting out is free.
        """
        if not self._news_times:
            return True, ""
        now = now.astimezone(UTC)
        before = timedelta(minutes=self.cfg.news_blackout_minutes_before)
        after = timedelta(minutes=self.cfg.news_blackout_minutes_after)
        for event in self._news_times:
            if event - before <= now <= event + after:
                return False, f"news blackout around {event:%Y-%m-%d %H:%M} UTC"
        return True, ""

    # --- chain ------------------------------------------------------------

    def evaluate(self, ctx: MarketContext, now: datetime | None = None) -> FilterResult:
        """Run every gate. Collects *all* failures for a complete audit trail."""
        now = now or ctx.timestamp
        checks: list[tuple[str, tuple[bool, str]]] = [
            ("trend_strength", self.check_trend_strength(ctx)),
            ("trend_alignment", self.check_not_sideways(ctx)),
            ("volume", self.check_volume(ctx)),
            ("volatility_band", self.check_volatility_band(ctx)),
            ("volatility_spike", self.check_volatility_spike(ctx)),
            ("spread", self.check_spread(ctx)),
            ("session", self.check_session(now)),
            ("news", self.check_news_blackout(now)),
        ]

        result = FilterResult(passed=True)
        for name, (ok, detail) in checks:
            result.checks[name] = ok
            if not ok:
                result.passed = False
                result.reasons.append(detail or name)
        return result
