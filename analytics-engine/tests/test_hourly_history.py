"""Unit tests for db/hourly_history.py, with fakes for both databases."""

from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pandas as pd
import pytest

from db.hourly_history import MAX_HOURS_PER_WINDOW, HourlyHistory
from metrics.headway import MAX_HEADWAY, HeadwayCounts

NOON = datetime(2026, 12, 25, 12, tzinfo=UTC)
HOUR = timedelta(hours=1)


class FakeSource:
    agency_id = "mbta"

    def __init__(self):
        self.documents: dict[datetime, list[dict]] = {}
        self.fails = False

    def store(self, moment: datetime, vehicle_id: str, seconds: float = 60.0) -> None:
        hour = moment.replace(minute=0)
        self.documents.setdefault(hour, []).append(
            {"route_id": "1", "vehicle_id": vehicle_id, "deviation_seconds": seconds}
        )

    def hour_documents(self, start):
        if self.fails:
            raise ConnectionError("mongo is down")
        return self.documents.get(start, []), []

    def arrivals_between(self, start, end):
        self.asked = (start, end)
        return []


class FakeSink:
    def __init__(self, latest=None):
        self.rows = {}
        self.latest = latest
        self.failures = 0
        self.reconnections = 0

    def latest_hour(self, agency_id):
        return self.latest

    def upsert_hourly_stats(self, stats):
        if self.failures > 0:
            self.failures -= 1
            return 0
        self.rows |= {(row.hour, row.route_id): row for row in stats}
        return len(stats)

    def reconnect(self):
        self.reconnections += 1


def window(last_message_at: datetime, *arrivals: datetime):
    return SimpleNamespace(
        new_deviations=[SimpleNamespace(actual_at=pd.Timestamp(a)) for a in arrivals],
        bunching_actions=[],
        pipeline=SimpleNamespace(last_message_at=last_message_at),
    )


@pytest.fixture
def clock(monkeypatch):
    now = {"seconds": 1000.0}
    monkeypatch.setattr("db.hourly_history.time.monotonic", lambda: now["seconds"])
    return now


def see(history, source, *arrivals: datetime, at: datetime) -> None:
    for index, arrival in enumerate(arrivals):
        source.store(arrival, f"V{index}-{arrival}")
    history.observe(window(at, *arrivals))
    history.write_closed_hours()


def test_an_hour_is_saved_once_the_data_leaves_it_behind(clock):
    source, sink = FakeSource(), FakeSink()
    history = HourlyHistory(source, sink)

    see(history, source, NOON, at=NOON + timedelta(minutes=59))
    see(history, source, at=NOON + timedelta(minutes=61))
    assert sink.rows == {}

    see(history, source, at=NOON + timedelta(minutes=64))
    assert sink.rows[(NOON, "1")].vehicle_count == 1


def test_a_restart_keeps_what_came_before_it(clock):
    """It used to replace the row with only what came after the restart."""
    source, sink = FakeSource(), FakeSink()
    first = HourlyHistory(source, sink)
    see(first, source, NOON, NOON + timedelta(minutes=5), at=NOON)

    second = HourlyHistory(source, sink)
    second.resume(NOON + timedelta(minutes=30))
    see(second, source, NOON + timedelta(minutes=40), at=NOON + timedelta(minutes=70))
    # The hours before noon, checked on every start, go first.
    second.write_closed_hours()

    assert sink.rows[(NOON, "1")].vehicle_count == 3


def test_a_start_repairs_the_hours_after_the_last_row(clock):
    source, sink = FakeSource(), FakeSink(latest=NOON - 8 * HOUR)
    source.store(NOON - 8 * HOUR, "A")
    source.store(NOON - 7 * HOUR, "B")
    history = HourlyHistory(source, sink)

    history.resume(NOON)
    for _ in range(4):
        see(history, source, at=NOON + timedelta(minutes=5))

    assert {hour for hour, _ in sink.rows} == {NOON - 8 * HOUR, NOON - 7 * HOUR}


def test_a_backlog_goes_to_its_own_hours_a_few_at_a_time(clock):
    source, sink = FakeSource(), FakeSink()
    history = HourlyHistory(source, sink)
    hours = [NOON + index * HOUR for index in range(MAX_HOURS_PER_WINDOW + 2)]

    see(history, source, *hours, at=NOON + 24 * HOUR)
    assert len(sink.rows) == MAX_HOURS_PER_WINDOW

    see(history, source, at=NOON + 24 * HOUR)
    assert {hour for hour, _ in sink.rows} == set(hours)


def test_late_data_updates_an_hour_that_was_already_saved(clock):
    source, sink = FakeSource(), FakeSink()
    history = HourlyHistory(source, sink)
    see(history, source, NOON, at=NOON + 2 * HOUR)

    see(history, source, NOON + timedelta(minutes=50), at=NOON + 2 * HOUR)

    assert sink.rows[(NOON, "1")].vehicle_count == 2


def test_reconnects_when_postgres_refuses_the_rows(clock):
    source, sink = FakeSource(), FakeSink()
    sink.failures = 1

    see(HourlyHistory(source, sink), source, NOON, at=NOON + 2 * HOUR)

    assert sink.reconnections == 1
    assert len(sink.rows) == 1


def test_a_failure_keeps_the_hour_and_waits_before_trying_again(clock):
    source, sink = FakeSource(), FakeSink()
    history = HourlyHistory(source, sink)
    source.fails = True
    see(history, source, NOON, at=NOON + 2 * HOUR)

    source.fails = False
    history.write_closed_hours()
    assert sink.rows == {}

    clock["seconds"] += 61
    history.write_closed_hours()
    assert len(sink.rows) == 1


@pytest.mark.parametrize("known", [True, False])
def test_headways_need_the_timetable_of_that_day(clock, monkeypatch, known):
    counts = {"1": HeadwayCounts(passages=4, bunched=1, gapped=2)}
    monkeypatch.setattr("db.hourly_history.count_headways", lambda *_: counts)
    source, sink = FakeSource(), FakeSink()
    timetable = SimpleNamespace(covers=lambda hour: known)

    history = HourlyHistory(source, sink, timetable)
    see(history, source, NOON, at=NOON + 2 * HOUR)

    row = sink.rows[(NOON, "1")]
    expected = (4, 1, 2) if known else (None, None, None)
    assert (row.headway_passages, row.headway_bunched, row.headway_gapped) == expected
    if known:
        assert source.asked[0] == NOON - MAX_HEADWAY
        assert source.asked[1] > NOON + HOUR
