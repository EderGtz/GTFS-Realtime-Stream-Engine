"""Tests for metrics/headway.py, with a route every ten minutes."""

from dataclasses import replace
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pandas as pd
import pytest

from gtfs_static.loader import StopInfo
from metrics.headway import HeadwayCounts, count_headways, scheduled_headways
from metrics.schedule_deviation import ScheduledStopTime

NOON = datetime(2026, 12, 25, 12, tzinfo=UTC)
HOUR = timedelta(hours=1)
STOPS = 5  # sequences 1 to 5, two minutes apart; 1 and 5 are the terminals
HEADWAY = 600


def at(minutes: float) -> datetime:
    return NOON + timedelta(minutes=minutes)


@pytest.fixture
def timetable():
    trips = [f"T{index}" for index in range(8)]
    terminals = tuple(StopInfo(f"S{n}", None, None, None) for n in (1, STOPS))
    return SimpleNamespace(
        direction_lookup=dict.fromkeys(trips, 0),
        trip_route_lookup=dict.fromkeys(trips, "1"),
        trip_terminal_lookup=dict.fromkeys(trips, terminals),
        stop_times_lookup={
            (trip, n): ScheduledStopTime(
                trip,
                n,
                43200 + index * HEADWAY + n * 120,
                None,
                f"S{n}",
                HEADWAY if index else None,
            )
            for index, trip in enumerate(trips)
            for n in range(1, STOPS + 1)
        },
    )


def arrival(trip: int, minutes: float, stop: int = 3, vehicle: str | None = None):
    return {
        "vehicle_id": vehicle or f"V{trip}",
        "trip_id": f"T{trip}",
        "stop_sequence": stop,
        "actual_at": at(minutes),
    }


# The rest of the fleet: without it, a quiet route would look like an outage.
OTHERS = [arrival(99, minute) for minute in range(-90, 150, 3)]


def count(timetable, *arrivals, others=OTHERS):
    counts = count_headways([*arrivals, *others], timetable, NOON, NOON + HOUR)
    return counts.get("1")


@pytest.mark.parametrize(
    ("minutes", "bunched", "gapped"),
    [(2.4, 1, 0), (2.5, 0, 0), (10, 0, 0), (17.5, 0, 0), (17.6, 0, 1)],
)
def test_the_limits_are_shares_of_the_scheduled_headway(
    timetable, minutes, bunched, gapped
):
    counts = count(timetable, arrival(1, 5), arrival(2, 5 + minutes))
    assert counts == HeadwayCounts(1, bunched, gapped)


def test_the_previous_vehicle_may_belong_to_the_hour_before(timetable):
    assert count(timetable, arrival(1, -1), arrival(2, 1)) == HeadwayCounts(1, 1, 0)


def test_only_the_vehicles_of_the_hour_count(timetable):
    arrivals = [arrival(1, -20), arrival(2, -10), arrival(3, 60), arrival(4, 61)]
    assert count(timetable, *arrivals) is None


def test_a_vehicle_that_did_not_stop_does_not_leave_a_gap(timetable):
    skipped = [arrival(2, 13, stop=2), arrival(2, 17, stop=4)]
    counts = count(timetable, arrival(1, 5), *skipped, arrival(3, 25))
    # Without the estimate, T3 would come 20 minutes after T1.
    assert counts == HeadwayCounts(2, 0, 0)


def test_the_time_of_a_skipped_stop_follows_the_timetable(timetable):
    # T2 passes stop 3 half way between 13 and 17, one minute after T1.
    skipped = [arrival(2, 13, stop=2), arrival(2, 17, stop=4)]
    assert count(timetable, arrival(1, 14), *skipped) == HeadwayCounts(1, 1, 0)


def test_stops_far_apart_in_time_are_not_guessed(timetable):
    slow = [arrival(2, 10, stop=2), arrival(2, 30, stop=4)]
    assert count(timetable, arrival(1, 19), *slow) is None


def test_waiting_at_the_terminals_is_not_bunching(timetable):
    for stop in (1, STOPS):
        assert count(timetable, arrival(1, 5, stop), arrival(2, 6, stop)) is None


def test_a_vehicle_is_not_compared_with_itself(timetable):
    twice = [arrival(1, 5, vehicle="A"), arrival(2, 6, vehicle="A")]
    assert count(timetable, *twice) is None


def test_missing_data_is_not_a_gap(timetable):
    working = [other for other in OTHERS if not at(6) < other["actual_at"] < at(20)]
    counts = count(timetable, arrival(1, 5), arrival(2, 25), others=working)
    assert counts is None


def with_headway(timetable, minutes):
    for key, stop in timetable.stop_times_lookup.items():
        timetable.stop_times_lookup[key] = replace(stop, scheduled_headway=minutes * 60)
    return timetable


@pytest.mark.parametrize(("wait", "gapped"), [(95, 0), (106, 1), (170, 1)])
def test_an_hourly_service_has_gaps_too(timetable, wait, gapped):
    hourly = with_headway(timetable, 60)
    others = [arrival(99, minute) for minute in range(-180, 150, 3)]
    counts = count(hourly, arrival(1, 10 - wait), arrival(2, 10), others=others)
    assert counts == HeadwayCounts(1, 0, gapped)


def test_a_break_in_the_service_is_not_a_gap(timetable):
    morning_only = with_headway(timetable, 240)
    assert count(morning_only, arrival(1, -80), arrival(2, 15)) is None


def test_trips_without_timetable_are_ignored(timetable):
    added = {**arrival(1, 5), "trip_id": "ADDED-1"}
    assert count(timetable, added, arrival(2, 6)) is None


def headways(trips: list[tuple[str, str, int, str]], services: list[set[str]]):
    """trips: (trip_id, service_id, direction_id, arrival_time)."""
    result = scheduled_headways(
        pd.DataFrame(
            [
                {"trip_id": t, "stop_id": "S", "arrival_time": time}
                for t, _, _, time in trips
            ]
        ),
        pd.DataFrame(
            [
                {"trip_id": t, "route_id": "1", "service_id": s, "direction_id": d}
                for t, s, d, _ in trips
            ]
        ),
        services,
    )
    return [None if pd.isna(value) else value for value in result]


def test_scheduled_headway_is_the_time_since_the_previous_trip():
    trips = [("B", "wk", 0, "24:10:00"), ("A", "wk", 0, "23:55:00")]
    assert headways(trips, [{"wk"}]) == [900, None]


def test_each_direction_has_its_own_headway():
    trips = [("A", "wk", 0, "08:00:00"), ("B", "wk", 1, "08:05:00")]
    assert headways(trips, [{"wk"}]) == [None, None]


def test_trips_of_another_day_do_not_count():
    trips = [
        ("A", "today", 0, "08:00:00"),
        ("B", "tomorrow", 0, "08:05:00"),
        ("C", "today", 0, "08:10:00"),
        ("D", "tomorrow", 0, "08:25:00"),
    ]
    assert headways(trips, [{"today"}, {"tomorrow"}]) == [None, None, 600, 1200]


def test_a_feed_without_directions_has_no_headways():
    stop_times = pd.DataFrame(
        [{"trip_id": "A", "stop_id": "S", "arrival_time": "08:00:00"}]
    )
    trips = pd.DataFrame([{"trip_id": "A", "route_id": "1", "service_id": "wk"}])
    assert scheduled_headways(stop_times, trips, [{"wk"}]).isna().all()


@pytest.mark.parametrize("times", [[], [None, None]])
def test_a_timetable_without_times_does_not_break_the_load(times):
    stop_times = pd.DataFrame(
        {"trip_id": ["A"] * len(times), "stop_id": ["S"] * len(times)}
    ).assign(arrival_time=times)
    trips = pd.DataFrame(
        [{"trip_id": "A", "route_id": "1", "service_id": "wk", "direction_id": 0}]
    )
    assert scheduled_headways(stop_times, trips, [{"wk"}]).isna().all()
