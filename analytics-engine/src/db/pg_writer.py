"""
Writes aggregated hourly route statistics to PostgreSQL.

summarize_hour() turns the documents of one hour into rows, and PgWriter
upserts them. hourly_history.py decides which hours to write and when.
"""

from __future__ import annotations

from collections import Counter, defaultdict
from datetime import datetime

import psycopg2
from psycopg2.extensions import connection as PgConnection
from psycopg2.extras import execute_values

from db.pg_connection import connect_pg_with_retry
from db.pg_schema import (
    ADD_AGENCY_DDL,
    ADD_HEADWAY_DDL,
    ROUTE_HOURLY_STATS_DDL,
    ROUTE_HOURLY_STATS_INDEX_DDL,
    HourlyStats,
)
from metrics.headway import HeadwayCounts
from utils.logger import get_logger

logger = get_logger("analytics-engine.pg_writer")

ON_TIME_THRESHOLD_SECONDS = 180


def _compute_p95(sorted_values: list[float]) -> float:
    """Linear-interpolation percentile (same algorithm as routePerformance.ts).
    Input must be sorted ascending. Returns 0 for an empty list."""
    if not sorted_values:
        return 0.0
    if len(sorted_values) == 1:
        return sorted_values[0]

    float_index = 0.95 * (len(sorted_values) - 1)
    lower_index = max(0, int(float_index))
    upper_index = min(len(sorted_values) - 1, lower_index + 1)
    weight = float_index - lower_index

    return (
        sorted_values[lower_index] * (1 - weight) + sorted_values[upper_index] * weight
    )


def summarize_hour(
    agency_id: str,
    hour: datetime,
    deviations: list[dict],
    bunched_routes: list[str],
    headways: dict[str, HeadwayCounts] | None = None,
) -> list[HourlyStats]:
    """One row per route from everything stored for that hour.

    Args:
        deviations: documents with vehicle_id, deviation_seconds and,
            when the trip is known, route_id.
        bunched_routes: the route of every bunching event that began then.
        headways: the counts of each route, for the routes that have them.
    """
    by_route: dict[str, list[dict]] = defaultdict(list)
    for document in deviations:
        by_route[document.get("route_id") or "unknown"].append(document)
    bunching = Counter(bunched_routes)

    stats: list[HourlyStats] = []
    for route_id in sorted(by_route.keys() | bunching.keys()):
        documents = by_route.get(route_id, [])
        headway = (headways or {}).get(route_id)
        absolute = sorted(abs(d["deviation_seconds"]) for d in documents)
        total = len(absolute)
        on_time = sum(1 for value in absolute if value <= ON_TIME_THRESHOLD_SECONDS)
        stats.append(
            HourlyStats(
                agency_id=agency_id,
                route_id=route_id,
                hour=hour,
                avg_deviation=sum(absolute) / total if total > 0 else 0.0,
                p95_deviation=_compute_p95(absolute),
                vehicle_count=len({d["vehicle_id"] for d in documents}),
                on_time_pct=round(on_time / total * 100, 1) if total > 0 else 0.0,
                bunching_events=bunching[route_id],
                headway_passages=headway.passages if headway else None,
                headway_bunched=headway.bunched if headway else None,
                headway_gapped=headway.gapped if headway else None,
            )
        )
    return stats


class PgWriter:
    """
    Persists HourlyStats rows to PostgreSQL.

    Usage:
        pg_writer = PgWriter(dsn)
        pg_writer.upsert_hourly_stats(hourly_stats_list)
        pg_writer.close()
    """

    def __init__(self, dsn: str):
        self._dsn = dsn
        self._conn: PgConnection = self._connect()
        self._ensure_table()

    def _connect(self) -> PgConnection:
        """Connect using function from pg_connection.py."""
        return connect_pg_with_retry(self._dsn)

    def _ensure_table(self) -> None:
        """Create the route_hourly_stats table and index if they don't exist.
        Uses autocommit for DDL"""
        old_autocommit = self._conn.autocommit
        self._conn.autocommit = True
        try:
            with self._conn.cursor() as cur:
                cur.execute(ROUTE_HOURLY_STATS_DDL)
                cur.execute(ADD_AGENCY_DDL)
                cur.execute(ADD_HEADWAY_DDL)
                cur.execute(ROUTE_HOURLY_STATS_INDEX_DDL)
            logger.info("Ensured route_hourly_stats table and index exist.")
        finally:
            self._conn.autocommit = old_autocommit

    def upsert_hourly_stats(self, stats: list[HourlyStats]) -> int:
        """Upsert a batch of HourlyStats rows.

        Uses INSERT ... ON CONFLICT (agency_id, route_id, hour) DO UPDATE so that
        re-running the same hour (e.g. after a restart) replaces the
        previous row rather than creating a duplicate. The headway counts stay
        when the new ones are unknown: the timetable of that day may be gone.

        Returns the number of rows written (0 on failure).
        """
        if not stats:
            return 0

        sql = """
            INSERT INTO route_hourly_stats
                (agency_id, route_id, hour, avg_deviation, p95_deviation,
                 vehicle_count, on_time_pct, bunching_events,
                 headway_passages, headway_bunched, headway_gapped)
            VALUES %s
            ON CONFLICT (agency_id, route_id, hour) DO UPDATE SET
                avg_deviation = EXCLUDED.avg_deviation,
                p95_deviation = EXCLUDED.p95_deviation,
                vehicle_count = EXCLUDED.vehicle_count,
                on_time_pct = EXCLUDED.on_time_pct,
                bunching_events = EXCLUDED.bunching_events,
                headway_passages = COALESCE(EXCLUDED.headway_passages,
                                            route_hourly_stats.headway_passages),
                headway_bunched = COALESCE(EXCLUDED.headway_bunched,
                                           route_hourly_stats.headway_bunched),
                headway_gapped = COALESCE(EXCLUDED.headway_gapped,
                                          route_hourly_stats.headway_gapped)
        """

        rows = [
            (
                s.agency_id,
                s.route_id,
                s.hour,
                s.avg_deviation,
                s.p95_deviation,
                s.vehicle_count,
                s.on_time_pct,
                s.bunching_events,
                s.headway_passages,
                s.headway_bunched,
                s.headway_gapped,
            )
            for s in stats
        ]

        try:
            with self._conn.cursor() as cur:
                execute_values(cur, sql, rows)
            self._conn.commit()
            logger.info("Upserted %d hourly stat(s) to PostgreSQL.", len(rows))
            return len(rows)
        except psycopg2.Error:
            logger.exception("Failed to upsert %d hourly stat(s).", len(rows))
            try:
                self._conn.rollback()
            except psycopg2.Error:
                # A failed rollback usually means the connection itself died
                # (e.g. Postgres restarted). reconnect() rebuilds it.
                logger.warning(
                    "Rollback failed; PostgreSQL connection is likely dead.",
                    exc_info=True,
                )
            return 0

    def latest_hour(self, agency_id: str) -> datetime | None:
        """The newest hour with a row, which may still be incomplete."""
        with self._conn.cursor() as cur:
            cur.execute(
                "SELECT max(hour) FROM route_hourly_stats WHERE agency_id = %s",
                (agency_id,),
            )
            row = cur.fetchone()
        self._conn.commit()
        return row[0] if row else None

    def reconnect(self) -> None:
        """Replace a dead connection after a PostgreSQL restart.

        Uses a single connection attempt (not connect_pg_with_retry's default
        five): the caller retries on a timer, so blocking the consumer for
        multiple backoff sleeps here would only delay the next attempt.
        """
        try:
            self._conn.close()
        except Exception:
            logger.warning("Error closing old PostgreSQL connection.", exc_info=True)
        self._conn = connect_pg_with_retry(self._dsn, attempts=1)
        self._ensure_table()
        logger.info("Reconnected to PostgreSQL.")

    def close(self) -> None:
        """Close the PostgreSQL connection. Called on shutdown."""
        try:
            self._conn.close()
            logger.info("PostgreSQL connection closed.")
        except Exception:
            logger.warning("Error closing PostgreSQL connection.", exc_info=True)
