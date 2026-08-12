"""News blackout policy.

One rule, applied identically in backtest, paper and live:

    New positions are blocked from ``blackout_before_minutes`` before a
    qualifying event until ``blackout_after_minutes`` after it. If the calendar
    cannot be retrieved and ``fail_safe`` is on, **everything is blocked**.

Existing positions are not force-closed by default (their stops remain the
protection); ``close_positions_before_event`` opts into flattening instead.
"""

from __future__ import annotations

from dataclasses import dataclass

import pandas as pd

from meanrev.config.schema import NewsConfig
from meanrev.news.base import IMPACT_ORDER, NewsEvent, NewsProvider, NewsProviderError


@dataclass(frozen=True)
class NewsStatus:
    """Whether new entries are permitted, and why."""

    blocked: bool
    reason: str = ""
    available: bool = True
    next_event: NewsEvent | None = None
    minutes_to_next: float | None = None

    @property
    def in_blackout(self) -> bool:
        return self.blocked and self.available


class NewsFilter:
    """Caches calendar lookups and answers blackout questions per timestamp."""

    def __init__(
        self,
        config: NewsConfig,
        provider: NewsProvider | None = None,
        *,
        lookahead_days: int = 7,
    ) -> None:
        self.config = config
        self.provider = provider
        self.lookahead_days = lookahead_days
        self._events: list[NewsEvent] = []
        self._fetched_at: pd.Timestamp | None = None
        self._last_error: str = "no calendar has been loaded yet"
        # Availability means "we have successfully retrieved a calendar", not
        # "a provider object exists". Starting optimistic would let a filter
        # that never fetched anything report an all-clear.
        self._available = False

    # -- data ------------------------------------------------------------
    def _needs_refresh(self, now: pd.Timestamp) -> bool:
        if self._fetched_at is None:
            return True
        age_minutes = (now - self._fetched_at).total_seconds() / 60.0
        return age_minutes >= max(1, self.config.max_staleness_minutes // 2)

    def refresh(self, now: pd.Timestamp, *, force: bool = False) -> bool:
        """Fetch the calendar window around ``now``. Returns availability."""
        if self.provider is None:
            self._available = False
            self._last_error = "no news provider configured"
            return False
        if not force and not self._needs_refresh(now):
            return self._available

        start = now - pd.Timedelta(days=1)
        end = now + pd.Timedelta(days=self.lookahead_days)
        try:
            self._events = sorted(self.provider.fetch(start, end), key=lambda e: e.timestamp)
            self._fetched_at = now
            self._available = True
            self._last_error = ""
        except NewsProviderError as exc:
            self._available = False
            self._last_error = str(exc)
        return self._available

    def load_events(self, events: list[NewsEvent], *, at: pd.Timestamp | None = None) -> None:
        """Inject events directly (used by the backtest and by tests)."""
        self._events = sorted(events, key=lambda e: e.timestamp)
        self._fetched_at = pd.Timestamp(at) if at is not None else pd.Timestamp.now(tz="UTC")
        self._available = True
        self._last_error = ""

    # -- policy -----------------------------------------------------------
    def _qualifies(self, event: NewsEvent) -> bool:
        return IMPACT_ORDER[event.impact] >= IMPACT_ORDER[self.config.min_impact]

    def status(self, now: pd.Timestamp, *, refresh: bool = False) -> NewsStatus:
        """Evaluate the blackout state at ``now``."""
        ts = pd.Timestamp(now)
        if ts.tzinfo is None:
            ts = ts.tz_localize("UTC")

        if not self.config.enabled:
            return NewsStatus(blocked=False, reason="news filter disabled", available=True)

        if refresh or self._needs_refresh(ts):
            self.refresh(ts)

        if not self._available:
            if self.config.fail_safe:
                return NewsStatus(
                    blocked=True,
                    reason=f"news data unavailable ({self._last_error}); fail-safe engaged",
                    available=False,
                )
            return NewsStatus(
                blocked=False,
                reason=f"news data unavailable ({self._last_error}); fail-safe disabled",
                available=False,
            )

        if self._fetched_at is not None:
            age = (ts - self._fetched_at).total_seconds() / 60.0
            if age > self.config.max_staleness_minutes:
                self.refresh(ts, force=True)
                if not self._available and self.config.fail_safe:
                    return NewsStatus(
                        blocked=True,
                        reason=f"news data stale by {age:.0f} min and refresh failed",
                        available=False,
                    )

        before = self.config.blackout_before_minutes
        after = self.config.blackout_after_minutes
        upcoming: NewsEvent | None = None
        for event in self._events:
            if not self._qualifies(event):
                continue
            start, end = event.blackout_window(before, after)
            if start <= ts <= end:
                delta = (event.timestamp - ts).total_seconds() / 60.0
                position = "in" if delta > 0 else "since"
                return NewsStatus(
                    blocked=True,
                    reason=(
                        f"{event.title} ({event.impact}) {position} {abs(delta):.0f} min "
                        f"[{start:%H:%M}-{end:%H:%M} UTC]"
                    ),
                    available=True,
                    next_event=event,
                    minutes_to_next=delta,
                )
            if event.timestamp > ts and upcoming is None:
                upcoming = event

        minutes = (
            (upcoming.timestamp - ts).total_seconds() / 60.0 if upcoming is not None else None
        )
        return NewsStatus(
            blocked=False,
            reason="clear",
            available=True,
            next_event=upcoming,
            minutes_to_next=minutes,
        )

    def blocked_index(self, index: pd.DatetimeIndex) -> pd.Series:
        """Vectorised blackout mask for an entire backtest index.

        Applies the same fail-safe rule as :meth:`status`: if no calendar could
        be retrieved, every bar is blocked rather than silently cleared.
        """
        mask = pd.Series(False, index=index)
        if not self.config.enabled or len(index) == 0:
            return mask
        if self._fetched_at is None:
            self.refresh(pd.Timestamp(index[0]), force=True)
        if not self._available:
            return pd.Series(bool(self.config.fail_safe), index=index)
        if not self._events:
            return mask
        before = self.config.blackout_before_minutes
        after = self.config.blackout_after_minutes
        for event in self._events:
            if not self._qualifies(event):
                continue
            start, end = event.blackout_window(before, after)
            mask |= (index >= start) & (index <= end)
        return mask
