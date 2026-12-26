"""
The agency in the storage keys, against real databases: ids repeated in another
agency stay apart, and data written before the change is migrated once.
"""

from dataclasses import replace
from datetime import UTC, datetime

import pandas as pd
import psycopg2
import pytest
from testcontainers.mongodb import MongoDbContainer
from testcontainers.postgres import PostgresContainer

from db.pg_schema import HourlyStats
from db.pg_writer import PgWriter
from db.writer import MetricsWriter
from metrics.bunching import BunchingEvent
from metrics.schedule_deviation import DeviationResult

NOON = pd.Timestamp("2026-12-25T12:00:00Z")
MINUTE = pd.Timedelta(minutes=1)


@pytest.fixture(scope="module")
def mongo_uri():
    with MongoDbContainer("mongo:7.0") as container:
        yield container.get_connection_url()


@pytest.fixture(scope="module")
def pg_dsn():
    with PostgresContainer("postgres:16-alpine", driver=None) as container:
        yield container.get_connection_url()


def deviation(scheduled_at: pd.Timestamp = NOON) -> DeviationResult:
    return DeviationResult(
        vehicle_id="1001",
        trip_id="t1",
        stop_sequence=1,
        kind="arrival",
        scheduled_at=scheduled_at,
        actual_at=scheduled_at + MINUTE,
        deviation_seconds=60.0,
    )


def pair() -> BunchingEvent:
    return BunchingEvent(
        route_id="1",
        direction_id=0,
        vehicle_a="1001",
        vehicle_b="1002",
        start_time=NOON,
        end_time=NOON + MINUTE,
        observation_count=2,
        min_distance_meters=10.0,
    )


def hour_stats(agency_id: str, avg_deviation: float) -> HourlyStats:
    return HourlyStats(
        agency_id=agency_id,
        route_id="1",
        hour=datetime(2026, 12, 25, 12, tzinfo=UTC),
        avg_deviation=avg_deviation,
        p95_deviation=1.0,
        vehicle_count=1,
        on_time_pct=100.0,
        bunching_events=0,
    )


def test_two_agencies_with_the_same_ids_keep_their_own_documents(mongo_uri):
    for agency_id in ("mbta", "other"):
        writer = MetricsWriter(mongo_uri, agency_id=agency_id, db_name="two_agencies")
        for _ in range(2):  # the second write updates, never duplicates
            assert writer.write_deviation_results([deviation()]) == 1
            assert writer.write_bunching_actions([("new", pair())]) == 1

    for collection in (writer.deviation_collection, writer.bunching_collection):
        assert sorted(d["agency_id"] for d in collection.find()) == ["mbta", "other"]
    writer.close()


def test_the_same_trip_on_another_day_is_another_document(mongo_uri):
    writer = MetricsWriter(mongo_uri, agency_id="mbta", db_name="two_days")

    writer.write_deviation_results([deviation()])
    writer.write_deviation_results([deviation(NOON + pd.Timedelta(days=1))])

    assert writer.deviation_collection.count_documents({}) == 2
    writer.close()


def test_the_routes_of_an_agency_are_listed_from_the_index(mongo_uri):
    """The API asks for them often; reading every document takes seconds."""
    writer = MetricsWriter(mongo_uri, agency_id="mbta", db_name="routes")
    writer.write_deviation_results([deviation()])
    writer.write_bunching_actions([("new", pair())])

    for collection in (writer.deviation_collection, writer.bunching_collection):
        command = {
            "distinct": collection.name,
            "key": "route_id",
            "query": {"agency_id": "mbta"},
        }
        plan = str(writer.db.command("explain", command)["queryPlanner"])
        assert "DISTINCT_SCAN" in plan
    writer.close()


def test_old_mongodb_documents_are_migrated_on_start(mongo_uri):
    writer = MetricsWriter(mongo_uri, agency_id="mbta", db_name="legacy")
    deviations, bunching = writer.deviation_collection, writer.bunching_collection
    writer.write_deviation_results([deviation()])
    writer.write_bunching_actions([("new", pair())])
    for collection in (deviations, bunching):
        collection.update_many({}, {"$unset": {"agency_id": ""}})
    deviations.drop_index("deviation_agency_key")
    deviations.create_index(
        [("vehicle_id", 1), ("trip_id", 1), ("stop_sequence", 1), ("kind", 1)],
        unique=True,
        name="deviation_natural_key",
    )
    bunching.drop_index("bunching_agency_key")
    bunching.create_index("start_time", unique=True, name="bunching_natural_key")
    deviations.create_index("route_id", name="dev_route_time")

    migrated = MetricsWriter(mongo_uri, agency_id="mbta", db_name="legacy")
    migrated.write_deviation_results([deviation()])
    migrated.write_bunching_actions([("update", pair())])

    assert [d["agency_id"] for d in deviations.find()] == ["mbta"]
    assert [d["agency_id"] for d in bunching.find()] == ["mbta"]
    assert "deviation_natural_key" not in deviations.index_information()
    assert "dev_route_time" not in deviations.index_information()
    assert "bunching_natural_key" not in bunching.index_information()
    writer.close()
    migrated.close()


def test_old_postgres_rows_are_migrated_once_and_agencies_stay_apart(pg_dsn):
    with psycopg2.connect(pg_dsn) as conn, conn.cursor() as cur:
        cur.execute("""
            CREATE TABLE route_hourly_stats (
                route_id TEXT NOT NULL, hour TIMESTAMPTZ NOT NULL,
                avg_deviation DOUBLE PRECISION, p95_deviation DOUBLE PRECISION,
                vehicle_count INTEGER, on_time_pct DOUBLE PRECISION,
                bunching_events INTEGER, PRIMARY KEY (route_id, hour)
            );
            INSERT INTO route_hourly_stats
            VALUES ('1', '2026-12-25 12:00+00', 5, 5, 5, 5, 5);
        """)

    for _ in range(2):
        writer = PgWriter(pg_dsn)
        assert writer.upsert_hourly_stats([hour_stats("other", 9.0)]) == 1
        writer.close()

    with psycopg2.connect(pg_dsn) as conn, conn.cursor() as cur:
        cur.execute(
            "SELECT agency_id, avg_deviation FROM route_hourly_stats ORDER BY 1"
        )
        assert cur.fetchall() == [("mbta", 5.0), ("other", 9.0)]


def test_an_hour_is_read_back_from_mongodb(mongo_uri):
    writer = MetricsWriter(mongo_uri, agency_id="mbta", db_name="hours")
    other = MetricsWriter(mongo_uri, agency_id="other", db_name="hours")
    next_hour = NOON + pd.Timedelta(hours=1)
    writer.write_deviation_results([deviation(), deviation(next_hour)])
    writer.write_bunching_actions([("new", pair())])
    other.write_deviation_results([deviation()])

    deviations, bunched_routes = writer.hour_documents(NOON.to_pydatetime())

    assert [d["deviation_seconds"] for d in deviations] == [60.0]
    assert bunched_routes == ["1"]
    writer.close()
    other.close()


def test_the_first_arrival_stays(mongo_uri):
    """After a restart, a vehicle still at the stop looks like a new arrival."""
    writer = MetricsWriter(mongo_uri, agency_id="mbta", db_name="first_arrival")
    late = replace(deviation(), actual_at=NOON + 20 * MINUTE, deviation_seconds=1200.0)

    writer.write_deviation_results([deviation()])
    writer.write_deviation_results([late])

    assert [d["deviation_seconds"] for d in writer.deviation_collection.find()] == [60]
    writer.close()


def test_the_latest_saved_hour_is_per_agency(pg_dsn):
    writer = PgWriter(pg_dsn)
    writer.upsert_hourly_stats([hour_stats("latest", 1.0)])
    assert writer.latest_hour("latest") == datetime(2026, 12, 25, 12, tzinfo=UTC)
    assert writer.latest_hour("nobody") is None
    writer.close()


def test_arrivals_are_read_back_in_utc_and_per_agency(mongo_uri):
    writer = MetricsWriter(mongo_uri, agency_id="mbta", db_name="arrivals")
    other = MetricsWriter(mongo_uri, agency_id="other", db_name="arrivals")
    writer.write_deviation_results([deviation(), deviation(NOON + 60 * MINUTE)])
    other.write_deviation_results([deviation()])

    start = NOON.to_pydatetime()
    arrivals = writer.arrivals_between(start, start + 30 * MINUTE)

    assert len(arrivals) == 1
    assert arrivals[0]["actual_at"] == deviation().actual_at
    writer.close()
    other.close()


def test_unknown_headways_do_not_erase_the_saved_ones(pg_dsn):
    """Also with rows from before the columns existed."""
    row = hour_stats("headways", 1.0)
    measured = replace(row, headway_passages=9, headway_bunched=2, headway_gapped=1)
    writer = PgWriter(pg_dsn)
    writer.upsert_hourly_stats([row])
    writer.upsert_hourly_stats([measured])
    writer.upsert_hourly_stats([replace(row, avg_deviation=2.0)])
    writer.close()

    with psycopg2.connect(pg_dsn) as conn, conn.cursor() as cur:
        cur.execute(
            "SELECT avg_deviation, headway_passages, headway_bunched, headway_gapped"
            " FROM route_hourly_stats WHERE agency_id = 'headways'"
        )
        assert cur.fetchall() == [(2.0, 9, 2, 1)]
