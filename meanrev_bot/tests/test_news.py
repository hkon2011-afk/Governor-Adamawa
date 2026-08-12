"""News-filter tests.

The single most important property: "no events scheduled" and "I could not
find out" must never be treated the same way.
"""

from __future__ import annotations

import json

import pandas as pd
import pytest

from meanrev.config.schema import NewsConfig
from meanrev.news.base import NewsEvent, NewsProvider, NewsProviderError
from meanrev.news.manager import NewsFilter
from meanrev.news.providers import (
    CompositeProvider,
    NullProvider,
    StaticCalendarProvider,
    build_provider,
)

NOW = pd.Timestamp("2024-03-20 12:00", tz="UTC")


class FailingProvider(NewsProvider):
    name = "failing"

    def fetch(self, start, end):
        raise NewsProviderError("upstream is down")

    def health(self) -> bool:
        return False


class FixedProvider(NewsProvider):
    name = "fixed"

    def __init__(self, events):
        self.events = events
        self.calls = 0

    def fetch(self, start, end):
        self.calls += 1
        return [e for e in self.events if start <= e.timestamp <= end]


def write_calendar(path, events):
    path.write_text(json.dumps({"events": events}), encoding="utf-8")
    return path


# -- events ------------------------------------------------------------------


def test_event_normalises_timezone_and_impact():
    event = NewsEvent(timestamp=pd.Timestamp("2024-03-20 18:00"), title="FOMC",
                      impact="HIGH")
    assert event.timestamp.tzinfo is not None
    assert event.impact == "high"
    with pytest.raises(ValueError):
        NewsEvent(timestamp=NOW, title="x", impact="catastrophic")


def test_blackout_window_is_symmetric_around_the_event():
    event = NewsEvent(timestamp=NOW, title="US CPI")
    start, end = event.blackout_window(30, 45)
    assert start == NOW - pd.Timedelta(minutes=30)
    assert end == NOW + pd.Timedelta(minutes=45)


def test_high_impact_detection_by_title():
    assert NewsEvent(timestamp=NOW, title="FOMC statement", impact="low").is_high_impact()
    assert NewsEvent(timestamp=NOW, title="US CPI y/y", impact="low").is_high_impact()
    assert not NewsEvent(timestamp=NOW, title="tulip auction", impact="low").is_high_impact()


# -- providers ---------------------------------------------------------------


def test_static_provider_reads_and_filters(tmp_path):
    path = write_calendar(
        tmp_path / "cal.json",
        [
            {"timestamp": "2024-03-20T18:00:00Z", "title": "FOMC", "impact": "high"},
            {"timestamp": "2024-04-20T18:00:00Z", "title": "Later", "impact": "high"},
        ],
    )
    provider = StaticCalendarProvider(path)
    events = provider.fetch(NOW, NOW + pd.Timedelta(days=7))
    assert len(events) == 1 and events[0].title == "FOMC"


def test_static_provider_raises_rather_than_returning_nothing(tmp_path):
    missing = StaticCalendarProvider(tmp_path / "absent.json")
    with pytest.raises(NewsProviderError):
        missing.fetch(NOW, NOW + pd.Timedelta(days=1))

    broken = tmp_path / "broken.json"
    broken.write_text("{not json", encoding="utf-8")
    with pytest.raises(NewsProviderError):
        StaticCalendarProvider(broken).fetch(NOW, NOW + pd.Timedelta(days=1))

    malformed = write_calendar(tmp_path / "bad.json", [{"title": "no timestamp"}])
    with pytest.raises(NewsProviderError):
        StaticCalendarProvider(malformed).fetch(NOW, NOW + pd.Timedelta(days=1))


def test_stale_calendar_is_treated_as_a_failure(tmp_path):
    path = write_calendar(
        tmp_path / "old.json",
        [{"timestamp": "2020-01-01T00:00:00Z", "title": "ancient", "impact": "high"}],
    )
    provider = StaticCalendarProvider(path, max_staleness_days=30)
    with pytest.raises(NewsProviderError) as exc:
        provider.fetch(NOW - pd.Timedelta(days=3650), NOW)
    assert "stale" in str(exc.value)


def test_composite_requires_all_providers_by_default():
    good = FixedProvider([NewsEvent(timestamp=NOW, title="CPI")])
    composite = CompositeProvider([good, FailingProvider()])
    with pytest.raises(NewsProviderError):
        composite.fetch(NOW - pd.Timedelta(days=1), NOW + pd.Timedelta(days=1))

    tolerant = CompositeProvider([good, FailingProvider()], require_all=False)
    assert len(tolerant.fetch(NOW - pd.Timedelta(days=1), NOW + pd.Timedelta(days=1))) == 1


def test_composite_deduplicates_identical_events():
    event = NewsEvent(timestamp=NOW, title="US CPI")
    composite = CompositeProvider([FixedProvider([event]), FixedProvider([event])])
    assert len(composite.fetch(NOW - pd.Timedelta(hours=1), NOW + pd.Timedelta(hours=1))) == 1


def test_provider_registry():
    assert isinstance(build_provider("null"), NullProvider)
    with pytest.raises(KeyError):
        build_provider("no_such_provider")


# -- filter policy --------------------------------------------------------------


def test_blackout_starts_before_and_ends_after_the_event():
    cfg = NewsConfig(blackout_before_minutes=30, blackout_after_minutes=30)
    event_time = NOW + pd.Timedelta(hours=1)
    news = NewsFilter(cfg, FixedProvider([NewsEvent(timestamp=event_time, title="FOMC")]))
    news.refresh(NOW, force=True)

    assert not news.status(NOW).blocked                              # 60 min before
    assert news.status(event_time - pd.Timedelta(minutes=20)).blocked
    assert news.status(event_time).blocked
    assert news.status(event_time + pd.Timedelta(minutes=20)).blocked
    assert not news.status(event_time + pd.Timedelta(minutes=40)).blocked


def test_unavailable_provider_fails_safe_by_default():
    cfg = NewsConfig(fail_safe=True)
    news = NewsFilter(cfg, FailingProvider())
    status = news.status(NOW)
    assert status.blocked
    assert not status.available
    assert "fail-safe" in status.reason


def test_fail_safe_can_be_disabled_explicitly():
    news = NewsFilter(NewsConfig(fail_safe=False), FailingProvider())
    status = news.status(NOW)
    assert not status.blocked
    assert not status.available


def test_no_provider_is_treated_as_unavailable():
    status = NewsFilter(NewsConfig(), provider=None).status(NOW)
    assert status.blocked and not status.available


def test_disabled_filter_never_blocks():
    news = NewsFilter(NewsConfig(enabled=False), FailingProvider())
    assert not news.status(NOW).blocked


def test_impact_threshold_is_respected():
    events = [NewsEvent(timestamp=NOW, title="minor data", impact="low")]
    high_only = NewsFilter(NewsConfig(min_impact="high"), FixedProvider(events))
    high_only.refresh(NOW, force=True)
    assert not high_only.status(NOW).blocked

    any_impact = NewsFilter(NewsConfig(min_impact="low"), FixedProvider(events))
    any_impact.refresh(NOW, force=True)
    assert any_impact.status(NOW).blocked


def test_next_event_countdown_is_reported():
    event_time = NOW + pd.Timedelta(hours=3)
    news = NewsFilter(NewsConfig(), FixedProvider([NewsEvent(timestamp=event_time,
                                                             title="NFP")]))
    news.refresh(NOW, force=True)
    status = news.status(NOW)
    assert not status.blocked
    assert status.next_event.title == "NFP"
    assert status.minutes_to_next == pytest.approx(180.0, abs=1.0)


def test_blocked_index_marks_every_bar_in_the_window():
    event_time = pd.Timestamp("2024-03-20 18:00", tz="UTC")
    news = NewsFilter(NewsConfig(blackout_before_minutes=30, blackout_after_minutes=30))
    news.load_events([NewsEvent(timestamp=event_time, title="FOMC")], at=NOW)
    index = pd.date_range("2024-03-20 16:00", "2024-03-20 20:00", freq="15min", tz="UTC")
    mask = news.blocked_index(index)
    assert mask.sum() == 5  # 17:30, 17:45, 18:00, 18:15, 18:30
    assert not mask.loc[pd.Timestamp("2024-03-20 16:00", tz="UTC")]
    assert mask.loc[event_time]


def test_blocked_index_fails_safe_without_data():
    news = NewsFilter(NewsConfig(fail_safe=True), FailingProvider())
    index = pd.date_range("2024-03-20", periods=4, freq="15min", tz="UTC")
    assert news.blocked_index(index).all()


def test_events_are_cached_between_calls():
    provider = FixedProvider([NewsEvent(timestamp=NOW + pd.Timedelta(days=1),
                                        title="CPI")])
    news = NewsFilter(NewsConfig(max_staleness_minutes=180), provider)
    news.status(NOW)
    news.status(NOW + pd.Timedelta(minutes=5))
    news.status(NOW + pd.Timedelta(minutes=10))
    assert provider.calls == 1  # not refetched on every bar
