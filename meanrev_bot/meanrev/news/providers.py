"""Concrete news providers.

Shipped implementations:

* :class:`StaticCalendarProvider` - reads a local JSON calendar. This is the
  default because it has no external dependency and no failure mode that can
  silently degrade: if the file is missing or stale, it raises and the
  fail-safe blocks new entries.
* :class:`HttpCalendarProvider` - skeleton for a real vendor feed; the response
  parser is injected so swapping vendors never touches blackout logic.
* :class:`CompositeProvider` - merges several providers, treating *any*
  provider failure as a failure when ``require_all`` is set.

Adding a vendor means implementing ``fetch`` and registering it in
:data:`PROVIDER_REGISTRY` - nothing else in the system changes.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Iterable, Sequence

import pandas as pd

from meanrev.news.base import NewsEvent, NewsProvider, NewsProviderError


class StaticCalendarProvider(NewsProvider):
    """Local JSON calendar: ``[{"timestamp": "...", "title": "...", "impact": "high"}]``."""

    name = "static_calendar"

    def __init__(self, path: str | Path, *, max_staleness_days: float | None = None) -> None:
        self.path = Path(path)
        self.max_staleness_days = max_staleness_days

    def fetch(self, start: pd.Timestamp, end: pd.Timestamp) -> list[NewsEvent]:
        if not self.path.exists():
            raise NewsProviderError(f"calendar file not found: {self.path}")
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            raise NewsProviderError(f"calendar file is not valid JSON: {exc}") from exc

        events_raw = raw.get("events", raw) if isinstance(raw, dict) else raw
        if not isinstance(events_raw, list):
            raise NewsProviderError("calendar must be a list of events")

        events: list[NewsEvent] = []
        for item in events_raw:
            try:
                event = NewsEvent(
                    timestamp=pd.Timestamp(item["timestamp"]),
                    title=str(item.get("title", "unnamed event")),
                    impact=str(item.get("impact", "high")),
                    country=str(item.get("country", "US")),
                    source=self.name,
                )
            except (KeyError, ValueError) as exc:
                raise NewsProviderError(f"malformed calendar entry {item!r}: {exc}") from exc
            events.append(event)

        if self.max_staleness_days is not None and events:
            newest = max(e.timestamp for e in events)
            if newest < end - pd.Timedelta(days=self.max_staleness_days):
                raise NewsProviderError(
                    f"calendar looks stale: newest event {newest.isoformat()} is more "
                    f"than {self.max_staleness_days} days before the query window"
                )
        return [e for e in events if start <= e.timestamp <= end]

    def health(self) -> bool:
        return self.path.exists()


@dataclass
class HttpCalendarProvider(NewsProvider):
    """Vendor-agnostic HTTP provider.

    ``fetcher`` performs the request and returns raw JSON; ``parser`` maps that
    JSON to :class:`NewsEvent` objects. Both are injected so the network layer
    can be replaced or stubbed in tests without touching blackout policy.
    """

    url: str
    fetcher: Callable[[str, pd.Timestamp, pd.Timestamp], object]
    parser: Callable[[object], Iterable[NewsEvent]]
    name: str = "http_calendar"
    timeout_s: float = 10.0

    def fetch(self, start: pd.Timestamp, end: pd.Timestamp) -> list[NewsEvent]:
        try:
            payload = self.fetcher(self.url, start, end)
        except Exception as exc:  # network, auth, rate limit - all fail closed
            raise NewsProviderError(f"{self.name}: request failed: {exc}") from exc
        try:
            events = list(self.parser(payload))
        except Exception as exc:
            raise NewsProviderError(f"{self.name}: response parse failed: {exc}") from exc
        return [e for e in events if start <= e.timestamp <= end]


class CompositeProvider(NewsProvider):
    """Fan out to several providers and merge their events.

    With ``require_all=True`` (the default) a single provider failure fails the
    whole lookup - the safe reading of "do not blindly trust one API".
    """

    name = "composite"

    def __init__(self, providers: Sequence[NewsProvider], *, require_all: bool = True) -> None:
        if not providers:
            raise ValueError("CompositeProvider needs at least one provider")
        self.providers = list(providers)
        self.require_all = require_all

    def fetch(self, start: pd.Timestamp, end: pd.Timestamp) -> list[NewsEvent]:
        merged: dict[tuple[pd.Timestamp, str], NewsEvent] = {}
        failures: list[str] = []
        for provider in self.providers:
            try:
                for event in provider.fetch(start, end):
                    merged[(event.timestamp, event.title.lower())] = event
            except NewsProviderError as exc:
                failures.append(f"{provider.name}: {exc}")
        if failures and (self.require_all or len(failures) == len(self.providers)):
            raise NewsProviderError("; ".join(failures))
        return sorted(merged.values(), key=lambda e: e.timestamp)

    def health(self) -> bool:
        healths = [p.health() for p in self.providers]
        return all(healths) if self.require_all else any(healths)


class NullProvider(NewsProvider):
    """Explicitly asserts "no events". Only for tests and offline backtests."""

    name = "null"

    def fetch(self, start: pd.Timestamp, end: pd.Timestamp) -> list[NewsEvent]:
        return []


PROVIDER_REGISTRY: dict[str, Callable[..., NewsProvider]] = {
    StaticCalendarProvider.name: StaticCalendarProvider,
    NullProvider.name: NullProvider,
}


def build_provider(name: str, **kwargs) -> NewsProvider:
    """Instantiate a registered provider by name."""
    if name not in PROVIDER_REGISTRY:
        raise KeyError(
            f"unknown news provider {name!r}; registered: {sorted(PROVIDER_REGISTRY)}"
        )
    factory = PROVIDER_REGISTRY[name]
    if factory is StaticCalendarProvider:
        return factory(kwargs.get("calendar_path", "config/economic_calendar.json"))
    return factory()
