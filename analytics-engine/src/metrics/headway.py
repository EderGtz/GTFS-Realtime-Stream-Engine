"""
Bunching and gaps measured in time, at each stop.

A vehicle is bunched when it reaches a stop less than 25% of the scheduled
headway after the previous one, and there is a gap when it takes more than 175%
(05_bunching_by_headway.ipynb). The limit comes from the timetable of each stop,
so it adapts to the route and the hour. The 100 m rule of bunching.py stays for
the live map, where two vehicles are seen together between stops too.

It works on stored arrivals, once per hour. A vehicle that passes a stop without
stopping leaves no arrival, and ignoring it would create a gap that riders did
not see: its time is estimated from the stops before and after.

Known limitation: trips that are not in the timetable (ADDED-*) are not seen, so
a route that runs many of them shows more gaps than it has.
"""

from __future__ import annotations

import itertools
from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import TYPE_CHECKING, NamedTuple, Protocol

import pandas as pd

if TYPE_CHECKING:
    from gtfs_static.loader import StopInfo
    from metrics.schedule_deviation import ScheduledStopTime

BUNCHED_BELOW = 0.25  # notebook 05, Section F
GAPPED_ABOVE = 1.75
MIN_SCHEDULED_HEADWAY_SECONDS = 60
# Rarer trips are left out: that much time is a break in the service.
MAX_SCHEDULED_HEADWAY_SECONDS = 100 * 60
# How far back the previous vehicle is searched. It must fit a gap in the rarest
# service, which begins at 175% of it.
MAX_HEADWAY = timedelta(hours=3)
# Between two arrivals further apart than this, the stops skipped are a guess.
MAX_SKIP = timedelta(minutes=15)
# No arrival in the whole fleet for this long means that the data stopped.
OUTAGE = timedelta(minutes=5)


class Timetable(Protocol):
    direction_lookup: dict[str, int]
    trip_route_lookup: dict[str, str]
    stop_times_lookup: dict[tuple[str, int], ScheduledStopTime]
    trip_terminal_lookup: dict[str, tuple[StopInfo | None, StopInfo | None]]


@dataclass(frozen=True)
class HeadwayCounts:
    """Vehicles that reached a stop after another one, and how many of them came
    too soon or too late. Counts, so that hours can be added together."""

    passages: int = 0
    bunched: int = 0
    gapped: int = 0


class _Passage(NamedTuple):
    at: datetime
    vehicle_id: str
    scheduled_headway: int | None


def scheduled_headways(
    stop_times: pd.DataFrame, trips: pd.DataFrame, services_by_day: list[set[str]]
) -> pd.Series:
    """Seconds since the previous trip at the same stop, route and direction, for
    each row of `stop_times`.

    Each day is computed on its own: a trip must not be compared with one that
    runs on another day. For a trip that runs on several, the first day wins.
    """
    result = pd.Series(float("nan"), index=stop_times.index)
    has_columns = "direction_id" in trips and "stop_id" in stop_times
    if not has_columns or stop_times["arrival_time"].notna().sum() == 0:
        return result

    trip = trips.drop_duplicates("trip_id").set_index("trip_id")
    table = pd.DataFrame(
        {
            "route": stop_times["trip_id"].map(trip["route_id"]),
            "direction": stop_times["trip_id"].map(trip["direction_id"]),
            "service": stop_times["trip_id"].map(trip["service_id"]),
            "stop": stop_times["stop_id"],
            "seconds": _seconds(stop_times["arrival_time"]),
        }
    ).dropna()
    table = table.sort_values("seconds", kind="stable")
    for services in services_by_day:
        day = table[table["service"].isin(services)]
        headway = day.groupby(["route", "direction", "stop"])["seconds"].diff()
        result = result.fillna(headway)
    return result


def _seconds(times: pd.Series) -> pd.Series:
    parts = times.astype("string").str.split(":", expand=True).astype(float)
    return parts[0] * 3600 + parts[1] * 60 + parts[2]


def count_headways(
    arrivals: list[dict], timetable: Timetable, start: datetime, end: datetime
) -> dict[str, HeadwayCounts]:
    """Counts per route for the vehicles that reached a stop in [start, end).

    `arrivals` must begin MAX_HEADWAY before `start`, to know the previous
    vehicle, and have vehicle_id, trip_id, stop_sequence and actual_at.
    """
    by_place: dict[tuple, list[_Passage]] = defaultdict(list)
    for place, passage in _passages(arrivals, timetable):
        by_place[place].append(passage)
    outages = _outages([a["actual_at"] for a in arrivals])

    totals: dict[str, list[int]] = defaultdict(lambda: [0, 0, 0])
    for (route_id, _, _), passages in by_place.items():
        passages.sort(key=lambda passage: passage.at)
        for previous, current in itertools.pairwise(passages):
            if not start <= current.at < end:
                continue
            ratio = _headway_ratio(previous, current, outages)
            if ratio is None:
                continue
            total = totals[route_id]
            total[0] += 1
            total[1] += ratio < BUNCHED_BELOW
            total[2] += ratio > GAPPED_ABOVE
    return {route_id: HeadwayCounts(*total) for route_id, total in totals.items()}


def _headway_ratio(
    previous: _Passage, current: _Passage, outages: list[tuple[datetime, datetime]]
) -> float | None:
    """Real headway over the scheduled one, or None when it means nothing."""
    scheduled = current.scheduled_headway
    headway = current.at - previous.at
    if (
        scheduled is None
        or not MIN_SCHEDULED_HEADWAY_SECONDS
        <= scheduled
        <= MAX_SCHEDULED_HEADWAY_SECONDS
        or headway > MAX_HEADWAY
        or previous.vehicle_id == current.vehicle_id
        or any(previous.at < e and s < current.at for s, e in outages)
    ):
        return None
    return headway.total_seconds() / scheduled


def _outages(moments: list[datetime]) -> list[tuple[datetime, datetime]]:
    moments = sorted(moments)
    return [(a, b) for a, b in itertools.pairwise(moments) if b - a > OUTAGE]


def _passages(arrivals: list[dict], timetable: Timetable):
    """Every (place, passage): the arrivals and the stops skipped between them.

    The first and last stop of a trip are left out, vehicles wait there.
    """
    rides: dict[tuple, list[tuple[int, datetime]]] = defaultdict(list)
    for arrival in arrivals:
        ride = rides[(arrival["vehicle_id"], arrival["trip_id"])]
        ride.append((arrival["stop_sequence"], arrival["actual_at"]))

    for (vehicle_id, trip_id), stops in rides.items():
        route_id = timetable.trip_route_lookup.get(trip_id)
        direction_id = timetable.direction_lookup.get(trip_id)
        if route_id is None or direction_id is None:
            continue
        terminals = {
            stop.stop_id
            for stop in timetable.trip_terminal_lookup.get(trip_id, ())
            if stop is not None
        }
        for stop_sequence, at in _with_skipped_stops(trip_id, sorted(stops), timetable):
            stop = timetable.stop_times_lookup.get((trip_id, stop_sequence))
            if stop is None or stop.stop_id is None or stop.stop_id in terminals:
                continue
            yield (
                (route_id, direction_id, stop.stop_id),
                _Passage(at, vehicle_id, stop.scheduled_headway),
            )


def _with_skipped_stops(
    trip_id: str, stops: list[tuple[int, datetime]], timetable: Timetable
) -> list[tuple[int, datetime]]:
    result = stops[:1]
    for (before, left_at), (after, reached_at) in itertools.pairwise(stops):
        if timedelta(0) <= reached_at - left_at <= MAX_SKIP:
            result += _skipped(trip_id, before, left_at, after, reached_at, timetable)
        result.append((after, reached_at))
    return result


def _skipped(
    trip_id: str,
    before: int,
    left_at: datetime,
    after: int,
    reached_at: datetime,
    timetable: Timetable,
) -> list[tuple[int, datetime]]:
    """Times at the stops between two arrivals, in proportion to the timetable."""

    def scheduled(stop_sequence: int) -> int | None:
        stop = timetable.stop_times_lookup.get((trip_id, stop_sequence))
        return stop.arrival_time if stop else None

    first, last = scheduled(before), scheduled(after)
    if first is None or last is None or last <= first:
        return []
    result = []
    for stop_sequence in range(before + 1, after):
        moment = scheduled(stop_sequence)
        if moment is not None:
            share = (moment - first) / (last - first)
            result.append((stop_sequence, left_at + share * (reached_at - left_at)))
    return result
