"""
Persists computed Phase 3 metrics (bunching events, schedule deviations) to MongoDB.

Collection naming: `bunching_events` and `schedule_deviations`, not the original
README's `vehicle_telemetry`/`route_analytics` names, since those were named before
Phase 2 moved raw telemetry storage out of scope entirely (ingestion publishes to
Kafka now, not Mongo), and before the concrete BunchingEvent/DeviationResult shapes
existed. Naming collections after what they actually hold.

Write strategy: upsert-in-place, not an append-only audit log. This decistion was taken
considering the main objetive: to built a /live endpoint, not a /history one. For example,
if two vehicles have a bunching event at 10:00 and are still bunched at 10:05, there won't
be 5 records on the database, but only one that have been updated.

Every key starts with agency_id: route and vehicle ids repeat across agencies.

- Bunching events: natural key (agency_id, route_id, direction_id, vehicle_a, vehicle_b,
  start_time). We explicitly include `start_time` in the database key—unlike the
  in-memory tracker—so that if the same two vehicles bunch, separate, and
  coincidentally bunch again hours later, the new incident creates a separate
  document rather than silently overwriting the earlier one. `start_time` is
  stable across "update" actions specifically because _BunchingEventTracker
  (consumer.py) preserves first_seen_start_time rather than letting it drift
  per window. This fix is the prerequisite that makes this a safe natural key
  to upsert on at all. An "update" action overwrites the existing document's
  end_time/observation_count/min_distance_meters in place, rather than creating
  a new document per update. Chosen for MVP simplicity, matching the goal of
  serving CURRENT bunching status (README Phase 4: GET /v1/delays/live). A
  full audit history of every intermediate update is real future work, not
  required for that goal.

- Schedule deviations: natural key (agency_id, vehicle_id, trip_id, stop_sequence,
  kind, scheduled_at). scheduled_at separates the same trip on different days.
  First-arrival/last-departure collapsing is idempotent by construction, so this
  isn't an "update" case the way bunching is: the first arrival stays. The upsert is a second,
  PERSISTENT layer of duplicate protection, since _DeviationResultTracker's dedup
  is in-memory only and resets on every consumer restart (same defense-in-depth
  pattern as the ingestion side: Kafka's idempotent producer + Mongo's own unique
  index in Phases 1/2, not relying on a single layer).

Design gap resolved: the README's Phase 3 plan called for a 2dsphere
geospatial index on computed metrics. Deviation documents are now enriched
with a GeoJSON location field sourced from GTFS-static stop coordinates
(via stops_lookup, plumbed through consumer.py's _enrich_with_location),
and a 2dsphere index is created on schedule_deviations.location. Bunching
documents are NOT enriched -- a vehicle pair has no single natural location,
and no planned endpoint requires it. This can be revisited if bottleneck
clustering (Future Work) needs it.
"""

from __future__ import annotations

import time
from dataclasses import asdict
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, TypedDict

from pymongo import ASCENDING, DESCENDING, MongoClient, UpdateOne
from pymongo.collection import Collection
from pymongo.errors import PyMongoError

from metrics.bunching import BunchingEvent
from metrics.schedule_deviation import DeviationResult, MatchingStats
from utils.logger import get_logger

if TYPE_CHECKING:
    from consumer import WindowResult

logger = get_logger("analytics-engine.writer")

BUNCHING_COLLECTION = "bunching_events"
DEVIATION_COLLECTION = "schedule_deviations"
# single-document heartbeat of the analytics pipeline itself,
# read by the API's GET /v1/pipeline/status. Upserted in place
# per window -- it reports CURRENT state, so history would only add TTL churn.
PIPELINE_STATUS_COLLECTION = "pipeline_status"
# One document per agency, whose _id is the agency id.

# The only agency there was before documents carried agency_id.
LEGACY_AGENCY_ID = "mbta"


def _connect_with_retry(
    mongo_uri: str, attempts: int = 5, delay_seconds: float = 3.0
) -> MongoClient:
    """Same retry shape as producer.ts's connectWithRetry / setupKafka on the TS
    side: fail loud after exhausting attempts, don't retry forever silently."""

    last_error: Exception | None = None
    for attempt in range(1, attempts + 1):
        try:
            client = MongoClient(mongo_uri, serverSelectionTimeoutMS=5000)
            client.admin.command("ping")  # forces an actual connection
            return client

        except PyMongoError as err:
            last_error = err

            if attempt == attempts:
                break

            logger.warning(
                "Mongo connect failed (attempt %d/%d), retrying...", attempt, attempts
            )
            time.sleep(delay_seconds)

    raise ConnectionError(
        f"Could not connect to MongoDB after {attempts} attempts"
    ) from last_error


def build_bunching_operations(
    actions: list[tuple[str, BunchingEvent]], agency_id: str
) -> list[UpdateOne]:
    """
    Pure function: turns (action, event) pairs into upsert operations, with no
    I/O. Kept separate from MetricsWriter.write_bunching_actions() specifically so
    the key/document shape can be unit-tested without a live MongoDB connection.
    same separation-of-concerns pattern as poller.ts's fetchFeedBuffer/decodeFeed
    split, or bunching.py's pure functions vs. consumer.py's I/O wrapper.
    Bunching detection evaluates whether two vehicles on the same route are too close together.

    Both "new" and "update" actions produce the identical upsert, and the
    distinction only matters for logging, not for how the write itself behaves,
    since upsert already means "insert if absent, else replace."
    """
    operations = []
    for action, event in actions:
        key = {
            "agency_id": agency_id,
            "route_id": event.route_id,
            "direction_id": event.direction_id,
            "vehicle_a": event.vehicle_a,
            "vehicle_b": event.vehicle_b,
            "start_time": event.start_time.to_pydatetime(),
        }

        document = {
            **key,
            "end_time": event.end_time.to_pydatetime(),
            "observation_count": event.observation_count,
            "min_distance_meters": event.min_distance_meters,
            "last_action": action,
        }
        operations.append(UpdateOne(key, {"$set": document}, upsert=True))

    return operations


def build_deviation_operations(
    results: list[DeviationResult], agency_id: str
) -> list[UpdateOne]:
    """
    Pure function, same reasoning as build_bunching_operations() above.

    Schedule deviation determines whether a vehicle is running late or
    early, and by how much.  This metric is computed by comparing a
    vehicle's actual position and timestamp against its scheduled
    stop time.
    """
    operations = []

    for result in results:
        key = {
            "agency_id": agency_id,
            "vehicle_id": result.vehicle_id,
            "trip_id": result.trip_id,
            "stop_sequence": result.stop_sequence,
            "kind": result.kind,
            "scheduled_at": result.scheduled_at.to_pydatetime(),
        }

        document = {
            **key,
            "actual_at": result.actual_at.to_pydatetime(),
            "deviation_seconds": result.deviation_seconds,
        }

        # Location is optional -- only present when stop coordinates
        # were available from the GTFS-static stops_lookup. Stored as
        # GeoJSON so the 2dsphere index can serve future geospatial
        # queries (e.g. "show all delays near this stop").
        if result.location is not None:
            document["location"] = result.location

        # Route enrichment fields, only present when the consumer
        # resolved the trip_id to a route via GTFS-static lookups.
        if result.route_id is not None:
            document["route_id"] = result.route_id
        if result.route_long_name is not None:
            document["route_long_name"] = result.route_long_name

        # The first arrival stays. A vehicle still at the stop after a restart
        # would look like a new arrival, minutes late.
        operations.append(UpdateOne(key, {"$setOnInsert": document}, upsert=True))

    return operations


def _matching_document(stats: MatchingStats) -> dict:
    return {**asdict(stats), "matched_ratio": stats.matched_ratio}


def build_pipeline_status_document(
    result: WindowResult,
    agency_id: str,
    cumulative_matching: MatchingStats,
    active_alerts: list[str],
    now: datetime,
) -> dict:
    """
    hape the single pipeline_status document from one window's WindowResult plus
    the alerter's running totals. The API's GET /v1/pipeline/status projects this document;
    `reported_at` is what lets a reader tell "stale doc" (analytics engine
    stopped) from "fresh doc reporting bad numbers".
    """
    doc: dict = {
        "_id": agency_id,
        "reported_at": now,
        "window_total_records": result.total_records,
        "alerts": active_alerts,
    }
    if result.pipeline is not None:
        doc["last_message_at"] = result.pipeline.last_message_at
        doc["consumer_lag_messages"] = result.pipeline.consumer_lag_messages
        doc["last_static_reload_at"] = result.pipeline.last_static_reload_at
        doc["static_bundle_version"] = result.pipeline.static_bundle_version
    if result.matching is not None:
        doc["matching"] = {
            "last_window": _matching_document(result.matching),
            "cumulative": _matching_document(cumulative_matching),
        }
    return doc


class PersistWindowResult(TypedDict):
    bunching_written: int
    deviations_written: int
    success: bool


class MetricsWriter:
    """
    Persists WindowResult output (bunching actions + new deviation results) to
    MongoDB. One instance per running consumer; safe to call repeatedly, once per
    window, from AnalyticsConsumer's on_window_result callback:

        writer = MetricsWriter(mongo_uri, agency_id="mbta")

        def on_window_result(result: WindowResult) -> None:
            persist_window_result = writer.persist_window(result)

        consumer = AnalyticsConsumer(..., on_window_result=on_window_result)
    """

    def __init__(self, mongo_uri: str, agency_id: str, db_name: str = "gtfs_realtime"):
        self.agency_id = agency_id
        self.client = _connect_with_retry(mongo_uri)
        self.db = self.client[db_name]

        self.bunching_collection: Collection = self.db[BUNCHING_COLLECTION]
        self.deviation_collection: Collection = self.db[DEVIATION_COLLECTION]
        self.pipeline_status_collection: Collection = self.db[
            PIPELINE_STATUS_COLLECTION
        ]
        self._add_agency_to_legacy_documents()
        self._ensure_indexes()
        self._drop_legacy_indexes()

    def _legacy_keys(self) -> list[tuple[Collection, str]]:
        """Unique indexes from before the keys had an agency."""
        return [
            (collection, name)
            for collection, name in (
                (self.bunching_collection, "bunching_natural_key"),
                (self.deviation_collection, "deviation_natural_key"),
            )
            if name in collection.index_information()
        ]

    def _add_agency_to_legacy_documents(self) -> None:
        # The old index marks a pending migration, so a normal start does not
        # scan the collections.
        for collection, _ in self._legacy_keys():
            logger.info("Adding agency_id to the documents of %s...", collection.name)
            result = collection.update_many(
                {"agency_id": {"$exists": False}},
                {"$set": {"agency_id": LEGACY_AGENCY_ID}},
            )
            logger.info("Updated %d document(s).", result.modified_count)

    def _drop_legacy_indexes(self) -> None:
        # Last, so an interrupted migration runs again on the next start. The
        # old keys must go: they reject a second agency with the same ids.
        replaced = [
            (self.deviation_collection, "dev_route_time"),
            (self.bunching_collection, "bunch_route_time"),
        ]
        for collection, name in replaced + self._legacy_keys():
            if name in collection.index_information():
                collection.drop_index(name)
                logger.info("Dropped the old index %s.", name)

    def _ensure_indexes(self) -> None:
        # Natural-key uniqueness enforced at the database level, not relied on
        # via the in-memory trackers alone, which reset on every consumer restart.
        self.bunching_collection.create_index(
            [
                ("agency_id", ASCENDING),
                ("route_id", ASCENDING),
                ("direction_id", ASCENDING),
                ("vehicle_a", ASCENDING),
                ("vehicle_b", ASCENDING),
                ("start_time", ASCENDING),
            ],
            unique=True,
            name="bunching_agency_key",
        )
        self.deviation_collection.create_index(
            [
                ("agency_id", ASCENDING),
                ("vehicle_id", ASCENDING),
                ("trip_id", ASCENDING),
                ("stop_sequence", ASCENDING),
                ("kind", ASCENDING),
                ("scheduled_at", ASCENDING),
            ],
            unique=True,
            name="deviation_agency_key",
        )
        # Geospatial index on deviation documents that carry a location
        # (enriched from GTFS-static stop coordinates in consumer.py).
        # Enables future queries like "show all delays near this stop"
        # or "find the closest bunching event to this lat/lon".
        self.deviation_collection.create_index(
            [("location", "2dsphere")],
            name="deviation_location_2dsphere",
        )

        # Read-pattern indexes for the API endpoints. Without these, every
        # GET /v1/routes/:id/performance and GET /v1/status/live does a
        # COLLSCAN over 2.7M+ documents (measured: 3-7s per request).
        # With them, the same queries examine ~9 documents (IXSCAN).
        #
        # dev_agency_route_time → /v1/routes/:id/performance (route + 3-min window)
        #                   and the route catalog, which lists an agency's routes
        # dev_time        → /v1/status/live (time window only)
        # bunch_agency_route_time → /v1/routes/:id/performance bunching query
        # bunch_time       → /v1/status/live bunching query
        self.deviation_collection.create_index(
            [
                ("agency_id", ASCENDING),
                ("route_id", ASCENDING),
                ("actual_at", DESCENDING),
            ],
            name="dev_agency_route_time",
        )
        self.deviation_collection.create_index(
            [("actual_at", DESCENDING)],
            name="dev_time",
        )
        self.bunching_collection.create_index(
            [
                ("agency_id", ASCENDING),
                ("route_id", ASCENDING),
                ("end_time", DESCENDING),
            ],
            name="bunch_agency_route_time",
        )
        self.bunching_collection.create_index(
            [("end_time", DESCENDING)],
            name="bunch_time",
        )

        # TTL on the live tier. The API only reads ~3-minute windows (status,
        # route performance) and history lives in Postgres + the Parquet
        # archive, yet these collections grew unbounded — 9.2M docs / 1.4 GB
        # by 2026-11-01, and the index bulk was why Mongo's RAM crept past its
        # baseline. 14 days keeps re-derivation headroom while capping growth
        # for good. FUTURE FIX: make retention per-agency config once
        # multi-agency lands.
        self.deviation_collection.create_index(
            [("actual_at", ASCENDING)],
            name="dev_ttl",
            expireAfterSeconds=14 * 24 * 3600,
        )
        self.bunching_collection.create_index(
            [("end_time", ASCENDING)],
            name="bunch_ttl",
            expireAfterSeconds=14 * 24 * 3600,
        )

    def write_bunching_actions(self, actions: list[tuple[str, BunchingEvent]]) -> int:

        if not actions:
            return 0

        operations = build_bunching_operations(actions, self.agency_id)

        try:
            self.bunching_collection.bulk_write(operations, ordered=False)
            # bulk_write throws PyMongoError on genuine failures.
            # A matched-but-not-modified upsert (overlap window reprocessing
            # the same event) is still a success — not a partial write.
            return len(operations)

        except PyMongoError:
            logger.exception(
                "Failed to write %d bunching action(s) to MongoDB.", len(actions)
            )
            return 0

    def write_deviation_results(self, results: list[DeviationResult]) -> int:
        if not results:
            return 0
        operations = build_deviation_operations(results, self.agency_id)
        try:
            self.deviation_collection.bulk_write(operations, ordered=False)
            return len(operations)
        except PyMongoError:
            logger.exception(
                "Failed to write %d deviation result(s) to MongoDB.", len(results)
            )
            return 0

    def persist_window(self, result: WindowResult) -> PersistWindowResult:
        bunching_total = len(result.bunching_actions)
        deviation_total = len(result.new_deviations)

        bunching_written = self.write_bunching_actions(result.bunching_actions)
        deviation_written = self.write_deviation_results(result.new_deviations)

        return {
            "bunching_written": bunching_written,
            "deviations_written": deviation_written,
            "success": (bunching_written == bunching_total)
            and (deviation_written == deviation_total),
        }

    def write_pipeline_status(self, doc: dict) -> bool:
        """Upsert this agency's pipeline_status document. Failures are
        logged and reported as False -- a stale status doc is itself a signal
        (GET /v1/pipeline/status exposes its age) and must not disturb the
        metrics write path."""
        try:
            self.pipeline_status_collection.replace_one(
                {"_id": self.agency_id}, doc, upsert=True
            )
            return True
        except PyMongoError:
            logger.exception("Failed to write the pipeline_status document.")
            return False

    def count_deviations_between(self, start: datetime, end: datetime) -> int:
        """Count deviation documents with actual_at in [start, end) -- backs the
        weekly deviation-volume alert: the just-completed hour
        vs the same hour seven days earlier. Served by the dev_time index.

        Raises on database errors instead of returning 0: a fake 0 would make
        the volume alert fire on an outage that has nothing to do with the
        data."""
        return self.deviation_collection.count_documents(
            {
                "agency_id": self.agency_id,
                "actual_at": {"$gte": start, "$lt": end},
            }
        )

    def hour_documents(self, start: datetime) -> tuple[list[dict], list[str]]:
        """Everything stored for the hour that begins at `start`: the
        deviations, and the route of each bunching event that began in it."""
        hour = {"$gte": start, "$lt": start + timedelta(hours=1)}
        deviations = self.deviation_collection.find(
            {"agency_id": self.agency_id, "actual_at": hour},
            {"_id": 0, "route_id": 1, "vehicle_id": 1, "deviation_seconds": 1},
        )
        # end_time is indexed and start_time is not; an event ends after it starts.
        bunching = self.bunching_collection.find(
            {
                "agency_id": self.agency_id,
                "end_time": {"$gte": start},
                "start_time": hour,
            },
            {"_id": 0, "route_id": 1},
        )
        return list(deviations), [event["route_id"] for event in bunching]

    def arrivals_between(self, start: datetime, end: datetime) -> list[dict]:
        """The arrivals in [start, end), as metrics/headway.py reads them."""
        arrivals = self.deviation_collection.find(
            {
                "agency_id": self.agency_id,
                "actual_at": {"$gte": start, "$lt": end},
                "kind": "arrival",
            },
            {
                "_id": 0,
                "vehicle_id": 1,
                "trip_id": 1,
                "stop_sequence": 1,
                "actual_at": 1,
            },
        )
        # MongoDB returns UTC without saying so.
        return [
            {**arrival, "actual_at": arrival["actual_at"].replace(tzinfo=UTC)}
            for arrival in arrivals
        ]

    def close(self) -> None:
        self.client.close()
