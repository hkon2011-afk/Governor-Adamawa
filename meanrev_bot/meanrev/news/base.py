"""News/event provider interface.

Providers are deliberately dumb: they return events, they do not decide policy.
The blackout decision lives in :class:`meanrev.news.manager.NewsFilter` so that
every provider is subject to the same fail-safe rules.
"""

from __future__ import annotations

import abc
from dataclasses import dataclass
from datetime import timedelta

import pandas as pd

IMPACT_ORDER = {"low": 0, "medium": 1, "high": 2}

# Event titles that matter for crypto via the macro/liquidity channel.
HIGH_IMPACT_KEYWORDS: tuple[str, ...] = (
    "fomc", "federal reserve", "interest rate", "rate decision", "cpi",
    "inflation", "ppi", "nonfarm", "non-farm", "nfp", "unemployment",
    "employment", "gdp", "powell", "ecb", "boe", "boj", "central bank",
    "treasury", "jobless claims", "pce",
)

CRYPTO_KEYWORDS: tuple[str, ...] = (
    "sec ", "etf", "regulation", "regulatory", "mica", "exchange hack",
    "stablecoin", "cftc",
)


@dataclass(frozen=True)
class NewsEvent:
    """A scheduled economic or regulatory event."""

    timestamp: pd.Timestamp
    title: str
    impact: str = "high"
    country: str = "US"
    source: str = "unknown"

    def __post_init__(self) -> None:
        ts = pd.Timestamp(self.timestamp)
        if ts.tzinfo is None:
            ts = ts.tz_localize("UTC")
        object.__setattr__(self, "timestamp", ts)
        object.__setattr__(self, "impact", str(self.impact).lower())
        if self.impact not in IMPACT_ORDER:
            raise ValueError(f"unknown impact {self.impact!r}")

    def blackout_window(self, before_minutes: int, after_minutes: int) -> tuple[pd.Timestamp, pd.Timestamp]:
        return (
            self.timestamp - timedelta(minutes=before_minutes),
            self.timestamp + timedelta(minutes=after_minutes),
        )

    def is_high_impact(self) -> bool:
        title = self.title.lower()
        return self.impact == "high" or any(k in title for k in HIGH_IMPACT_KEYWORDS)


class NewsProviderError(RuntimeError):
    """Raised when a provider cannot supply data. Triggers the fail-safe path."""


class NewsProvider(abc.ABC):
    """Base class for calendar providers.

    Implementations must be side-effect free and must raise
    :class:`NewsProviderError` (never return an empty list) when they fail, so
    that "no events" and "cannot tell" stay distinguishable. Conflating the two
    is exactly how a bot ends up trading straight into an FOMC print.
    """

    name: str = "provider"

    @abc.abstractmethod
    def fetch(self, start: pd.Timestamp, end: pd.Timestamp) -> list[NewsEvent]:
        """Return events in ``[start, end]``. Raise NewsProviderError on failure."""

    def health(self) -> bool:
        """Cheap liveness probe; defaults to optimistic."""
        return True
