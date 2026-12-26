"""
consumer.py

Live consumer which wires together raw.vehicle-positions telemetry, GTFS-static lookups
(gtfs_static/loader.py), and both metrics modules (schedule_deviation.py, bunching.py).

WINDOWING STRATEGY EXPLANATION: TIME-WINDOWED WITH OVERLAP
================================================
The notebooks operated on one fully-collected DataFrame, which was recolected in a limited
amount of time. A live consumer, like this is supposed to work, has to decide how to batch
streaming pings before either metrics module (both expect a DataFrame, not a single message),
and this choice directly affects correctness, beside implementation convenience.

Two alternatives were considered and rejected due their implications:

- Pure time-windowed with no overlap: accumulate pings for WINDOW_SECONDS, process,
  discard, repeat. This is a simple alternative, but it could actively break bunching's
  persistence check. A real bunching event that starts near the end of one window and
  continues into the next gets its observations split across two batches, and neither
  of them may contain enough consecutive observations on its own to cross the
  MIN_CONSECUTIVE_OBSERVATIONS. So, a genuine sustained event can be silently missed
  entirely at the boundary.

- Count-windowed: accumulate until N amount messages arrive. Adapts to fleet-size changes
  (rush hour vs. late night), but doesn't fix the boundary problem above at all,
  it's still a hard cut, just triggered by count instead of time. It could also produce
  delayed results depending on the time the information is recolected.

The strategy chosen is WINDOWED WITH OVERLAP, which actually fixes the missed-event problem:
each window's PROCESSING data is the last OVERLAP_SECONDS of the previous window's pings, plus
all of this window's new pings. A boundary-crossing event is now visible in full, in whichever
window has accumulated enough of it to cross the persistence threshold.

But the overlap alone created a brand new problem: since the overlapping pings get reprocessed,
an event that was already fully detected using the overlap-extended window can
easily still be sitting inside the CARRY-FORWARD buffer for the window after that
too, and this would cause a re-run detect_bunching_events over the same observations, which can cause
that the identical event is emitted a second time, as if it were new.

This was fixed with a small in-memory dedup/update layer (_BunchingEventTracker below), keyed
by (route_id, direction_id, vehicle_a, vehicle_b):

- Never seen before                     -> emit as a new event, cache it.

- Seen before, end_time unchanged       -> already fully emitted; skip.

- Seen before, end_time grew            -> the event is still ongoing across
                                            windows; emit as an UPDATE (same
                                            identity, extended end_time), not a
                                            duplicate new row.

Schedule deviation doesn't need the "growing update" half of this: first-arrival
collapsing is idempotent (recomputing over the same or a superset of pings always
yields the same first/last observation), so a plain dedup-by-key
(vehicle_id, trip_id, stop_sequence, kind) is enough there. Take a look at
_DeviationResultTracker.

Known limitation, not fixed here: this scheme assumes

    `OVERLAP_SECONDS >= MIN_CONSECUTIVE_OBSERVATIONS * POLL_INTERVAL_SECONDS`

For example, the overlap is at least as long as the minimum span a real bunching event needs
to qualify at all. If OVERLAP_SECONDS is configured smaller than that, a boundary
event could still be missed the same way the no-overlap case would. The default
below (OVERLAP_SECONDS=30) is exactly 2x bunching's own MIN_CONSECUTIVE_OBSERVATIONS
* POLL_INTERVAL_SECONDS (2 * 15 = 30), which is the minimum safe value, not one with
extra margin. This would be worth revisiting with real production data the same way every other
threshold in this project was (notebook 04's sensitivity sweep, notebook 01's
incident-fraction threshold), rather than just treated it as a final decision.
"""

from __future__ import annotations

import gc
import json
import random
import time
from collections.abc import Callable
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from pathlib import Path

import pandas as pd
from confluent_kafka import Consumer, KafkaError, KafkaException

from connector import Connector
from db.writer import PersistWindowResult
from gtfs_static.loader import GtfsStaticData
from gtfs_static.refresh import download_and_extract_gtfs
from metrics.bunching import (
    MIN_CONSECUTIVE_OBSERVATIONS,
    POLL_INTERVAL_SECONDS,
    BunchingEvent,
    detect_bunching_events,
    find_close_pairs,
)
from metrics.schedule_deviation import (
    DeviationResult,
    MatchingStats,
    compute_arrival_deviations,
    compute_matching_stats,
    to_agency_time,
)
from utils.logger import get_logger

logger = get_logger("analytics-engine.consumer")

WINDOW_SECONDS = 60
OVERLAP_SECONDS = MIN_CONSECUTIVE_OBSERVATIONS * POLL_INTERVAL_SECONDS  # at 15 s

# How long a dedup/tracker entry is kept before being purged, bounding memory growth
# for a long-running process. Generous relative to OVERLAP_SECONDS since an event
# that's still actively growing across many windows should keep being recognized as
# an update, not start looking "new" again once its cache entry ages out too early.
TRACKER_RETENTION_SECONDS = WINDOW_SECONDS * 10

GTFS_REFRESH_INTERVAL_SECONDS = 24 * 60 * 60  # matches the "recurring interval" spec

# A failed reload is likely to fail again, and each try parses the whole bundle.
RELOAD_RETRY_SECONDS = 10 * 60

# Reject deviations beyond this threshold — they indicate ghost shifts,
# schedule-matching bugs at day boundaries, or vehicles running on a
# completely different trip than what GTFS reports.  30 minutes was chosen
# by inspecting the real deviation distribution: 99.6% of legitimate
# deviations fall within ±15 min; the outliers (30-43 min) were all traced
# to single vehicles on misaligned schedules.
MAX_DEVIATION_SECONDS = 30 * 60  # 30 minutes

# Close a window early when it holds this many pings, several times a normal one.
# After an outage, hours of backlog would otherwise land in a single window and
# run out of memory, again after every restart.
MAX_WINDOW_PINGS = 20_000

# A clock this far ahead is wrong. The newest ping is the clock of the window, so
# one of them would make every other vehicle look old.
MAX_FUTURE_SECONDS = 5 * 60

HEARTBEAT_SECONDS = 30

# Upper bound on computed-but-not-yet-persisted windows kept in memory while
# MongoDB is unavailable (see AnalyticsConsumer._pending_results). 360 windows
# of 60 s = 6 hours of outage. Past that the oldest window is dropped with an
# error log; offsets are still uncommitted at that point, so a restart replays
# it from Kafka (72 h retention).
MAX_PENDING_WINDOWS = 360


class PingWindowBuffer:
    """
    Accumulates incoming pings and produces the (carry-forward + new data) batch
    each window should be processed against. Take a look at the the windowing
    strategy in this module's docstring for why the carry-forward exists.
    """

    def __init__(self, timezone: str, overlap_seconds: int = OVERLAP_SECONDS):
        self.timezone = timezone
        self.overlap_seconds = overlap_seconds
        self._rows: list[dict] = []
        self.new_pings = 0

    def add(self, ping: dict) -> None:
        self._rows.append(ping)
        self.new_pings += 1

    def flush(self) -> pd.DataFrame:
        """
        Return the full batch for this window (carry-forward + everything added
        since the last flush), and reset internal state to carry forward only the
        last `overlap_seconds` of it for the next window.
        """
        if self.new_pings == 0:
            # Only the overlap is left: it was already processed.
            return pd.DataFrame()
        self.new_pings = 0

        df = pd.DataFrame(self._rows)
        # The ingestion service publishes `timestamp` in UTC.  The metrics
        # modules need a column in the agency's timezone, so we create it here.
        df["timestamp_local"] = df["timestamp"].apply(
            to_agency_time, timezone=self.timezone
        )

        cutoff = df["timestamp_local"].max() - pd.Timedelta(
            seconds=self.overlap_seconds
        )
        carry_forward = df[df["timestamp_local"] >= cutoff]
        self._rows = carry_forward.to_dict("records")

        return df


class _BunchingEventTracker:
    """
    Dedup/update layer for bunching events. See module docstring for why
    overlap alone isn't sufficient without this.
    """

    def __init__(
        self,
        retention_seconds: int = TRACKER_RETENTION_SECONDS,
        poll_seconds: int = POLL_INTERVAL_SECONDS,
    ):
        self.retention_seconds = retention_seconds
        self.poll_seconds = poll_seconds
        self._last_seen: dict[tuple, BunchingEvent] = {}

    def _key(self, event: BunchingEvent) -> tuple:
        return (
            event.route_id,
            event.direction_id,
            event.vehicle_a,
            event.vehicle_b,
        )

    def reconcile(
        self,
        events: list[BunchingEvent],
        reference_time: pd.Timestamp,
    ) -> list[tuple[str, BunchingEvent]]:
        """
        Returns [(action, event), ...] where action is "new" or "update".
        The event key identifies the vehicle pair; temporal continuity determines
        whether a new detection is a continuation of a previously tracked event.
        """
        actions: list[tuple[str, BunchingEvent]] = []

        for event in events:
            key = self._key(event)
            previous = self._last_seen.get(key)

            if previous is None:
                actions.append(("new", event))
                self._last_seen[key] = event
                continue

            is_continuation = event.start_time <= previous.end_time + pd.Timedelta(
                seconds=self.poll_seconds
            )

            if is_continuation and event.end_time > previous.end_time:
                updated_event = BunchingEvent(
                    route_id=event.route_id,
                    direction_id=event.direction_id,
                    vehicle_a=event.vehicle_a,
                    vehicle_b=event.vehicle_b,
                    start_time=min(previous.start_time, event.start_time),
                    end_time=event.end_time,
                    observation_count=event.observation_count,
                    min_distance_meters=min(
                        previous.min_distance_meters, event.min_distance_meters
                    ),
                )

                actions.append(("update", updated_event))
                self._last_seen[key] = updated_event

            elif not is_continuation:
                actions.append(("new", event))
                self._last_seen[key] = event

        self._purge_stale(reference_time)
        return actions

    def _purge_stale(self, reference_time: pd.Timestamp) -> None:
        cutoff = reference_time - pd.Timedelta(seconds=self.retention_seconds)

        self._last_seen = {
            key: event
            for key, event in self._last_seen.items()
            if event.end_time >= cutoff
        }


class _DeviationResultTracker:
    """
    Dedup layer for schedule deviation results. Simpler than the bunching tracker:
    first-arrival/last-departure collapsing is idempotent, so a plain seen-before
    check on (vehicle_id, trip_id, stop_sequence, kind) is enough, and no "growing
    update" case exists here the way it does for bunching's persistence runs.
    """

    def __init__(self, retention_seconds: int = TRACKER_RETENTION_SECONDS):
        self.retention_seconds = retention_seconds
        self._seen: dict[tuple, pd.Timestamp] = {}

    def _key(self, result: DeviationResult) -> tuple:
        return (result.vehicle_id, result.trip_id, result.stop_sequence, result.kind)

    def filter_new(
        self,
        results: list[DeviationResult],
        reference_time: pd.Timestamp,
    ) -> list[DeviationResult]:
        fresh = []
        for result in results:
            key = self._key(result)
            last_seen = self._seen.get(key)
            if last_seen is None:
                fresh.append(result)
            # A vehicle that stays at the stop keeps its entry alive. Otherwise
            # its arrival would count again, later, once the entry expires.
            if last_seen is None or result.actual_at > last_seen:
                self._seen[key] = result.actual_at

        cutoff = reference_time - pd.Timedelta(seconds=self.retention_seconds)
        self._seen = {
            key: timestamp
            for key, timestamp in self._seen.items()
            if timestamp >= cutoff
        }

        return fresh


def _has_usable_time(ping: dict) -> bool:
    """One bad time would break the whole window it falls in."""
    try:
        moment = datetime.fromisoformat(ping["timestamp"])
    except (KeyError, TypeError, ValueError):
        return False
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=UTC)
    # The first centuries exist for datetime, but not for pandas.
    if moment.year < 2000:
        return False
    return moment.timestamp() <= time.time() + MAX_FUTURE_SECONDS


def _window_last_message_at(pings: pd.DataFrame) -> datetime | None:
    """
    UTC timestamp of the newest ping in the window. None when the frame carries
    no parseable timestamps -- honest "unknown", never a fake now().
    """
    if "timestamp" not in pings.columns:
        return None
    parsed = pd.to_datetime(pings["timestamp"], errors="coerce", utc=True)
    newest = parsed.max()
    if pd.isna(newest):
        return None
    return newest.to_pydatetime()


@dataclass(frozen=True)
class PipelineStats:
    """
    Point-in-time snapshot of the consumer's own pipeline health, attached to
    every WindowResult. Downstream consumers (the
    Mongo pipeline_status doc behind GET /v1/pipeline/status) read this instead
    of reaching back into the running consumer, keeping the callback-based
    architecture intact.
    """

    last_message_at: datetime | None  # newest ping timestamp in the window (UTC)
    consumer_lag_messages: int | None  # position -> topic tail, None = unknown
    last_static_reload_at: datetime | None  # GTFS-static lookups last rebuilt
    static_bundle_version: str | None


@dataclass
class WindowResult:
    bunching_actions: list[tuple[str, BunchingEvent]]
    new_deviations: list[DeviationResult]
    total_records: int
    # per-window ping-matching counter; None when a caller builds
    # a WindowResult without it (older tests, synthetic results).
    matching: MatchingStats | None = None
    pipeline: PipelineStats | None = None
    # True when this exact result was already handed to on_window_result once
    # and the persist failed. The sink must then repeat only the idempotent
    # write, not side effects that already ran on the first attempt (hourly
    # accumulation, alert evaluation) -- see main.py's on_window_result.
    is_retry: bool = False


class AnalyticsConsumer:
    """
    Consumes raw.vehicle-positions, batches via PingWindowBuffer, and computes both
    metrics per window using GtfsStaticData's lookups. Refreshed periodically per
    the README's Phase 3 spec, not on every window (that would mean re-parsing
    MBTA's full static bundle, hundreds of thousands of rows, every 60 seconds).

    Output is handed to `on_window_result`, a pluggable callback since db/writer.py
    doesn't exist yet, so this stays a callback rather than a hardcoded Mongo write.
    """

    def __init__(
        self,
        kafka_config: dict,
        topic: str,
        feed: Connector,
        gtfs_dir: Path | str | None = None,
        on_window_result: Callable[[WindowResult], PersistWindowResult] | None = None,
        window_seconds: int = WINDOW_SECONDS,
        gtfs_refresh_interval_seconds: int = GTFS_REFRESH_INTERVAL_SECONDS,
        retry_base_seconds: float = 1.0,
        retry_max_seconds: float = 60.0,
        retry_jitter_seconds: float = 1.0,
        on_alive: Callable[[], None] | None = None,
    ):
        self.consumer = Consumer(kafka_config)
        self.topic = topic
        self.feed = feed
        self._on_alive = on_alive
        self._next_alive_at = 0.0
        self._ignored_agencies: set[str] = set()
        self.window_seconds = window_seconds
        self.on_window_result = on_window_result or self._default_sink

        self.static_data = (
            GtfsStaticData(gtfs_dir, timezone=feed.timezone)
            if gtfs_dir
            else GtfsStaticData(timezone=feed.timezone)
        )
        self._gtfs_dir = gtfs_dir  # stored for refresh.download_and_extract_gtfs
        self.static_data.load()
        self._gtfs_refresh_interval = gtfs_refresh_interval_seconds
        self._last_gtfs_refresh_check = time.time()
        self._next_date_reload_at = 0.0

        self.buffer = PingWindowBuffer(
            feed.timezone,
            overlap_seconds=MIN_CONSECUTIVE_OBSERVATIONS * feed.poll_seconds,
        )
        self.bunching_tracker = _BunchingEventTracker(poll_seconds=feed.poll_seconds)
        self.deviation_tracker = _DeviationResultTracker()

        # Exponential backoff state for MongoDB persist failures.
        # When persist fails, the consumer enters a backoff period during
        # which it continues polling Kafka (maintaining the consumer group)
        # but skips the persist attempt. The delay increases exponentially
        # up to retry_max_seconds, with jitter to avoid thundering herd.
        #
        # Windows that failed to persist, or that were computed while in
        # backoff, wait in _pending_results (oldest first) and are written
        # before anything newer once the backoff expires. Offsets are only
        # committed when this list is empty: commit() commits the consumer's
        # current position, so committing with results still pending would
        # skip them for good.
        self._pending_results: list[WindowResult] = []
        self._retry_base_seconds = retry_base_seconds
        self._retry_max_seconds = retry_max_seconds
        self._retry_jitter_seconds = retry_jitter_seconds
        self._consecutive_failures = 0
        self._backoff_until = 0.0

    def _default_sink(self, result: WindowResult) -> dict[str, bool]:
        logger.info(
            "Window produced %d bunching action(s), %d new deviation result(s)",
            len(result.bunching_actions),
            len(result.new_deviations),
        )
        return {"success": True}

    def _in_backoff(self) -> bool:
        return time.time() < self._backoff_until

    def _enter_backoff(self) -> None:
        delay = min(
            self._retry_max_seconds,
            # Bounded: a float overflows after a thousand failures.
            self._retry_base_seconds * (2 ** min(self._consecutive_failures, 30)),
        )
        delay += random.uniform(0, self._retry_jitter_seconds)
        self._backoff_until = time.time() + delay
        self._consecutive_failures += 1
        logger.warning(
            "MongoDB persist failed (attempt %d). Backing off for %.1fs before retry.",
            self._consecutive_failures,
            delay,
        )

    def _reset_backoff(self) -> None:
        if self._consecutive_failures > 0:
            logger.info(
                "MongoDB persist recovered after %d failure(s). Resetting backoff.",
                self._consecutive_failures,
            )
        self._consecutive_failures = 0
        self._backoff_until = 0.0

    def _queue_pending(self, result: WindowResult) -> None:
        """Keep a computed window for a later persist attempt (bounded)."""
        if len(self._pending_results) >= MAX_PENDING_WINDOWS:
            dropped = self._pending_results.pop(0)
            logger.error(
                "Pending-window queue is full (%d). Dropping the oldest window "
                "(%d record(s)); a restart replays it from the last committed "
                "offset.",
                MAX_PENDING_WINDOWS,
                dropped.total_records,
            )
        self._pending_results.append(result)

    def _drain_pending(self) -> bool:
        """Persist queued windows oldest first. Returns True when none remain.

        Stops at the first failure so order is preserved; the failed entry is
        marked is_retry because the sink has now seen it.
        """
        while self._pending_results:
            pending = self._pending_results[0]
            persist_result = self.on_window_result(pending)
            if not (persist_result and persist_result.get("success")):
                self._pending_results[0] = replace(pending, is_retry=True)
                return False
            self._pending_results.pop(0)
        return True

    def kafka_lag_messages(self) -> int | None:
        """
        Best-effort count of messages between the consumer's position and the
        topic tail, summed over assigned partitions ( , GET
        /v1/pipeline/status). Uses cached watermarks -- maintained by polling --
        so this stats field never blocks the consume loop on a broker round
        trip. Returns None when there is no assignment yet
        or the offsets can't be read; observability must never fail a window.
        """
        try:
            assignment = self.consumer.assignment()
            if not assignment:
                return None
            total = 0
            for tp in assignment:
                _low, high = self.consumer.get_watermark_offsets(tp, cached=True)
                positions = self.consumer.position([tp])
                if not positions:
                    return None
                offset = positions[0].offset
                if high is None or offset is None or offset < 0:
                    return None
                total += max(0, high - offset)
            return total
        except Exception:  # noqa: BLE001 — observability must never fail a window
            return None

    def _maybe_refresh_gtfs_static(self) -> None:
        now = time.time()
        if self.static_data.service_date_stale() and now >= self._next_date_reload_at:
            try:
                self.static_data.load()
                logger.info(
                    "Service date advanced; reloaded lookups with a fresh "
                    "active-service window."
                )
            except (FileNotFoundError, ValueError) as err:
                self._next_date_reload_at = now + RELOAD_RETRY_SECONDS
                logger.error(
                    "GTFS-static date reload failed, continuing with previous "
                    "snapshot: %s",
                    err,
                )

        # Network check (HEAD / ETag / download) stays on the daily interval.
        if now - self._last_gtfs_refresh_check < self._gtfs_refresh_interval:
            return
        self._last_gtfs_refresh_check = now

        try:
            # Step 1: fetch the latest ZIP of the feed if the remote changed.
            download_kwargs: dict = {"url": self.feed.static_url}
            if self._gtfs_dir is not None:
                download_kwargs["target_dir"] = self._gtfs_dir
            download_and_extract_gtfs(**download_kwargs)

            # Step 2: reload lookups if the on-disk files actually changed
            # (either from the download above, or a manual replacement).
            reloaded = self.static_data.reload_if_changed()
            if reloaded:
                logger.info("GTFS-static bundle changed, reloaded lookups.")
        except (FileNotFoundError, ValueError) as err:
            # Atomic-replace design in loader.py means the previous, valid
            # snapshot is untouched. Logged and keep serving it rather than
            # crashing the whole consumer over one bad refresh attempt.
            logger.error(
                "GTFS-static refresh failed, continuing with previous snapshot: %s", err
            )

    def _enrich_with_location(
        self, deviations: list[DeviationResult]
    ) -> list[DeviationResult]:
        """Attach GeoJSON location to deviation results using stop coordinates
        from the GTFS-static data. The stop_id comes from stop_times_lookup,
        and the actual lat/lon from stops_lookup. Silently skips enrichment
        when either lookup fails (e.g. stop not in stops.txt), so the
        deviation is still emitted -- just without a location field."""
        enriched: list[DeviationResult] = []
        for dev in deviations:
            scheduled = self.static_data.stop_times_lookup.get(
                (dev.trip_id, dev.stop_sequence)
            )
            if scheduled is None or scheduled.stop_id is None:
                enriched.append(dev)
                continue

            stop_info = self.static_data.stops_lookup.get(scheduled.stop_id)
            if (
                stop_info is None
                or stop_info.stop_lat is None
                or stop_info.stop_lon is None
            ):
                enriched.append(dev)
                continue

            location = {
                "type": "Point",
                "coordinates": [stop_info.stop_lon, stop_info.stop_lat],
            }
            enriched.append(replace(dev, location=location))

        return enriched

    def _enrich_with_route_name(
        self, deviations: list[DeviationResult]
    ) -> list[DeviationResult]:
        """Attach route_id and route_long_name to deviation results.

        route_id comes from trips.txt via the GTFS-static trip_route_lookup.
        route_long_name comes from the GTFS-static routes_lookup.
        """
        enriched = []
        for dev in deviations:
            route_id = self.static_data.trip_route_lookup.get(dev.trip_id)
            route_name = None
            if route_id:
                route_name = self.static_data.routes_lookup.get(route_id)
            enriched.append(replace(dev, route_id=route_id, route_long_name=route_name))
        return enriched

    def _process_window(
        self, pings: pd.DataFrame
    ) -> PersistWindowResult | dict[str, bool] | None:
        """Compute one window and hand it to the sink. Returns the sink's
        persist result, or None for an empty window (sink never called)."""
        result = self._compute_window(pings)
        if result is None:
            return None
        return self.on_window_result(result)

    def _compute_window(self, pings: pd.DataFrame) -> WindowResult | None:
        """Compute both metrics for one window. No persistence happens here,
        so run() can keep the result and retry the write later."""

        if pings.empty:
            return None
        total_records = len(pings)
        reference_time = pings["timestamp_local"].max()

        # count how the raw pings matched the schedule BEFORE any
        # scoping/collapsing -- see compute_matching_stats for why. Defensive by
        # construction: the counter must never be the thing that breaks a window.
        matching = compute_matching_stats(pings, self.static_data.stop_times_lookup)
        last_message_at = _window_last_message_at(pings)

        # Extract flat lat/lon from the GeoJSON `location` field the ingestion
        # service publishes.  GeoJSON coordinates are [longitude, latitude].
        if "location" in pings.columns:
            pings = pings.copy()
            pings["lat"] = pings["location"].apply(
                lambda loc: (
                    loc["coordinates"][1]
                    if isinstance(loc, dict) and "coordinates" in loc
                    else None
                )
            )
            pings["lon"] = pings["location"].apply(
                lambda loc: (
                    loc["coordinates"][0]
                    if isinstance(loc, dict) and "coordinates" in loc
                    else None
                )
            )

        scoped = pings[pings["stop_id"].notna()].copy()  # notebook 02, Section C
        close_pairs = pd.DataFrame()

        try:
            close_pairs, separated_pairs = find_close_pairs(
                pings,
                self.static_data.direction_lookup,
                trip_terminals=self.static_data.trip_terminal_lookup,
                return_separated=True,
                poll_seconds=self.feed.poll_seconds,
            )
            bunching_events = detect_bunching_events(
                close_pairs,
                separated_pairs=separated_pairs,
                poll_seconds=self.feed.poll_seconds,
            )

            bunching_actions = self.bunching_tracker.reconcile(
                bunching_events,
                reference_time,
            )

        except Exception:
            logger.exception(
                "Bunching computation failed for this window, skipping it."
            )
            bunching_actions = []

        try:
            arrival_results = compute_arrival_deviations(
                scoped, self.static_data.stop_times_lookup
            )

            # Departure deviations disabled — compute_departure_deviations() uses
            # "last STOPPED_AT ping before transitioning away" as a proxy for the
            # actual departure moment, but this technique was never validated
            # against real data in the exploration notebooks (unlike arrival
            # collapsing, which was).  Re-enabling requires:
            #   1. Validate the last-STOPPED_AT heuristic against ground truth
            #      (same empirical check notebook 03, Section E did for arrivals).
            #   2. Add a MAX_DEVIATION filter to reject ghost-shift outliers
            #      at day boundaries (|deviation_seconds| > 30 min).
            #   3. Re-add departure_results to the list below.
            # This also halves the document count per stop (one doc instead of
            # two), which was the user-facing trigger for this change.
            #
            # departure_results = compute_departure_deviations(scoped, self.static_data.stop_times_lookup)

            # Filter out ghost-shift outliers — deviations beyond ±30 min
            # indicate schedule-matching bugs, not real lateness.
            before_filter = len(arrival_results)
            arrival_results = [
                r
                for r in arrival_results
                if abs(r.deviation_seconds) <= MAX_DEVIATION_SECONDS
            ]
            dropped = before_filter - len(arrival_results)
            if dropped:
                logger.info(
                    "Dropped %d deviation(s) exceeding ±%d min threshold.",
                    dropped,
                    MAX_DEVIATION_SECONDS // 60,
                )
            # the gate's silent drops become a visible counter
            matching = replace(matching, gate_dropped_events=dropped)

            new_deviations = self.deviation_tracker.filter_new(
                arrival_results,
                reference_time,
            )
            new_deviations = self._enrich_with_location(new_deviations)
            new_deviations = self._enrich_with_route_name(new_deviations)
        except Exception:
            logger.exception(
                "Schedule-deviation computation failed for this window, skipping it."
            )
            new_deviations = []

        result = WindowResult(
            bunching_actions=bunching_actions,
            new_deviations=new_deviations,
            total_records=total_records,
            matching=matching,
            pipeline=PipelineStats(
                last_message_at=last_message_at,
                consumer_lag_messages=self.kafka_lag_messages(),
                last_static_reload_at=self.static_data.loaded_at,
                static_bundle_version=self.static_data.version,
            ),
        )

        # Explicit DataFrame cleanup. CPython's refcount GC handles most
        # of this, but pandas internals can create reference cycles that
        # delay collection.
        del pings, scoped, close_pairs
        gc.collect()

        return result

    def _buffer_message(self, value: bytes) -> None:
        """Keep a ping only if it belongs to this engine's agency.

        The topic carries every agency and their ids overlap: two agencies can
        both have a vehicle "1001" or a route "1".
        """
        try:
            ping = json.loads(value.decode("utf-8"))
        except (json.JSONDecodeError, UnicodeDecodeError):
            logger.warning("Skipping malformed message.")
            return
        if not isinstance(ping, dict):
            logger.warning("Skipping malformed message.")
            return

        agency_id = ping.get("agency_id")
        if agency_id == self.feed.id:
            if _has_usable_time(ping):
                self.buffer.add(ping)
            else:
                logger.warning("Skipping a ping without a usable time.")
            return
        label = str(agency_id)
        if label not in self._ignored_agencies:
            self._ignored_agencies.add(label)
            logger.info("Ignoring pings of agency '%s'.", label)

    def _commit(self) -> None:
        try:
            self.consumer.commit(asynchronous=False)
        except KafkaException as err:
            # Nothing new was read since the last commit. That is a quiet feed,
            # not a problem, and must not end the process.
            if err.args[0].code() != KafkaError._NO_OFFSET:
                raise

    def _report_alive(self) -> None:
        if self._on_alive is None or time.monotonic() < self._next_alive_at:
            return
        self._next_alive_at = time.monotonic() + HEARTBEAT_SECONDS
        self._on_alive()

    def _is_window_over(self, last_flush: float) -> bool:
        return (
            time.time() - last_flush >= self.window_seconds
            or self.buffer.new_pings >= MAX_WINDOW_PINGS
        )

    def run(self) -> None:
        self.consumer.subscribe([self.topic])
        logger.info(
            "Consumer started on topic '%s', window=%ds, overlap=%ds",
            self.topic,
            self.window_seconds,
            self.buffer.overlap_seconds,
        )

        last_window_flush = time.time()

        try:
            while True:
                msg = self.consumer.poll(timeout=1.0)
                self._report_alive()

                if msg is not None:
                    if msg.error():
                        raise KafkaException(msg.error())

                    value = msg.value()

                    if value is None:
                        logger.warning("Skipping Kafka message with no value")
                        continue

                    self._buffer_message(value)

                self._maybe_refresh_gtfs_static()

                if self._is_window_over(last_window_flush):
                    window_pings = self.buffer.flush()
                    result = self._compute_window(window_pings)
                    del window_pings
                    last_window_flush = time.time()

                    if self._in_backoff():
                        # No persist attempt, but the window is kept: dropping
                        # it here and committing later would lose it for good.
                        logger.debug("In backoff, queueing window for later.")
                        if result is not None:
                            self._queue_pending(result)
                        continue

                    # Older windows first, so writes land in order.
                    had_pending = bool(self._pending_results)
                    if not self._drain_pending():
                        if result is not None:
                            self._queue_pending(result)
                        self._enter_backoff()
                        continue

                    if result is None:
                        if had_pending:
                            self._commit()
                            self._reset_backoff()
                        continue

                    persist_result = self.on_window_result(result)

                    if persist_result is not None:
                        if persist_result.get("success"):
                            # Nothing pending and this window is durable:
                            # everything up to the current position is safe.
                            self._commit()
                            self._reset_backoff()
                        else:
                            self._queue_pending(replace(result, is_retry=True))
                            self._enter_backoff()

        finally:
            self.consumer.close()
