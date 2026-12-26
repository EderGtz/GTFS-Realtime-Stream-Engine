"""
Keeps the hourly history in PostgreSQL equal to what MongoDB has.

Each hour is recomputed from the stored documents instead of being added up in
memory. Before, a restart replaced the row of the current hour with only what
came after it, and a backlog was saved under the hour in which it was processed.
Recomputing gives the same row however many times it runs.
"""

from __future__ import annotations

import time
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Protocol

from db.pg_schema import HourlyStats
from db.pg_writer import summarize_hour
from metrics.headway import MAX_HEADWAY, HeadwayCounts, count_headways
from utils.logger import get_logger

if TYPE_CHECKING:
    from consumer import WindowResult
    from gtfs_static.loader import GtfsStaticData

logger = get_logger("analytics-engine.hourly_history")

HOUR = timedelta(hours=1)
# A stop is written when its window closes, a little after it happens.
CLOSING_GRACE = timedelta(minutes=3)
# Hours checked again on every start, in case the last run left them short.
STARTUP_LOOKBACK = timedelta(hours=6)
# Under the 14 days MongoDB keeps, so an hour is never rebuilt from its remains.
MAX_LOOKBACK = timedelta(days=13)
# Catching up must not hold the live windows for long.
MAX_HOURS_PER_WINDOW = 4
RETRY_SECONDS = 60


class HourSource(Protocol):
    agency_id: str

    def hour_documents(self, start: datetime) -> tuple[list[dict], list[str]]: ...
    def arrivals_between(self, start: datetime, end: datetime) -> list[dict]: ...


class HourSink(Protocol):
    def latest_hour(self, agency_id: str) -> datetime | None: ...
    def upsert_hourly_stats(self, stats: list[HourlyStats]) -> int: ...
    def reconnect(self) -> None: ...


def _hour_of(moment: datetime) -> datetime:
    return moment.replace(minute=0, second=0, microsecond=0)


class HourlyHistory:
    def __init__(
        self,
        source: HourSource,
        sink: HourSink,
        timetable: GtfsStaticData | None = None,
    ):
        self._source = source
        self._sink = sink
        self._timetable = timetable
        self._pending: set[datetime] = set()
        self._newest_message: datetime | None = None
        self._retry_at = 0.0

    def resume(self, now: datetime) -> None:
        """Queue the hours that the last run may have left incomplete."""
        latest = self._sink.latest_hour(self._source.agency_id)
        hour = _hour_of(now - STARTUP_LOOKBACK)
        if latest is not None:
            hour = min(hour, _hour_of(latest))
        hour = max(hour, _hour_of(now - MAX_LOOKBACK))
        while hour <= now:
            self._pending.add(hour)
            hour += HOUR

    def observe(self, result: WindowResult) -> None:
        """Note which hours a stored window touched, however old they are."""
        moments = [d.actual_at.to_pydatetime() for d in result.new_deviations]
        moments += [
            event.start_time.to_pydatetime() for _, event in result.bunching_actions
        ]
        self._pending.update(_hour_of(m.astimezone(UTC)) for m in moments)
        newest = result.pipeline.last_message_at if result.pipeline else None
        if newest and (not self._newest_message or newest > self._newest_message):
            self._newest_message = newest

    def write_closed_hours(self) -> None:
        """Save the hours that the data has already left behind.

        The clock is the newest message, not this machine: with a backlog, an
        hour that ended long ago may still be arriving. A failure here must not
        stop the live path, so it only waits for a later window.
        """
        if self._newest_message is None or time.monotonic() < self._retry_at:
            return
        limit = self._newest_message - CLOSING_GRACE - HOUR
        closed = sorted(hour for hour in self._pending if hour <= limit)
        try:
            for hour in closed[:MAX_HOURS_PER_WINDOW]:
                self._write(hour)
                self._pending.discard(hour)
        except Exception:
            self._retry_at = time.monotonic() + RETRY_SECONDS
            logger.exception(
                "Hourly history failed; %d hour(s) waiting, retrying in %ds.",
                len(closed),
                RETRY_SECONDS,
            )

    def _write(self, hour: datetime) -> None:
        deviations, bunched_routes = self._source.hour_documents(hour)
        rows = summarize_hour(
            self._source.agency_id,
            hour,
            deviations,
            bunched_routes,
            self._headways(hour),
        )
        if not rows:
            return
        if self._sink.upsert_hourly_stats(rows) == len(rows):
            return
        # The connection may be dead (PostgreSQL restarted).
        self._sink.reconnect()
        if self._sink.upsert_hourly_stats(rows) != len(rows):
            raise RuntimeError(f"Could not save the hour {hour.isoformat()}")

    def _headways(self, hour: datetime) -> dict[str, HeadwayCounts]:
        # An old hour cannot be compared with the timetable of today.
        if self._timetable is None or not self._timetable.covers(hour):
            return {}
        end = hour + HOUR
        # A little past the end too: a stop that was skipped is only known at the
        # next arrival.
        arrivals = self._source.arrivals_between(
            hour - MAX_HEADWAY, end + CLOSING_GRACE
        )
        return count_headways(arrivals, self._timetable, hour, end)
