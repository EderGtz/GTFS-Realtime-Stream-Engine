"""
Unit tests for db/pg_writer.py — summarize_hour and PgWriter.

summarize_hour is tested with plain documents (no I/O), matching the project's convention of testing logic without live connections.
PgWriter is tested with mocked psycopg2 to verify SQL shape
and error handling without requiring a live PostgreSQL.
"""

from __future__ import annotations

from datetime import UTC, datetime
from unittest.mock import MagicMock, patch

import pytest

from db.pg_schema import HourlyStats
from db.pg_writer import (
    PgWriter,
    _compute_p95,
    summarize_hour,
)


def _utc(y, m, d, h, mi=0, s=0):
    return datetime(y, m, d, h, mi, s, tzinfo=UTC)


# ── _compute_p95 ─────────────────────────────────────────────────────


class TestComputeP95:
    def test_empty_list_returns_zero(self):
        assert _compute_p95([]) == 0.0

    def test_single_value_returns_itself(self):
        assert _compute_p95([42.0]) == 42.0

    def test_simple_known_percentile(self):
        values = [float(i) for i in range(1, 101)]
        result = _compute_p95(values)
        assert 95.0 <= result <= 96.0

    def test_all_same_values(self):
        assert _compute_p95([10.0, 10.0, 10.0]) == 10.0

    def test_sorted_input_interpolation(self):
        # p95 of [1..5]: index = 0.95 * 4 = 3.8, interpolate between 4 and 5.
        values = [1.0, 2.0, 3.0, 4.0, 5.0]
        result = _compute_p95(values)
        assert result == pytest.approx(4.8)


# ── summarize_hour ───────────────────────────────────────────────────


HOUR = _utc(2026, 10, 5, 10)


def _deviation(vehicle_id: str, seconds: float, route_id: str | None = "28") -> dict:
    document = {"vehicle_id": vehicle_id, "deviation_seconds": seconds}
    return document if route_id is None else {**document, "route_id": route_id}


class TestSummarizeHour:
    def _by_route(self, deviations, bunched_routes=()):
        rows = summarize_hour("mbta", HOUR, deviations, list(bunched_routes))
        assert all(row.agency_id == "mbta" and row.hour == HOUR for row in rows)
        return {row.route_id: row for row in rows}

    def test_an_hour_without_data_has_no_rows(self):
        assert self._by_route([]) == {}

    def test_groups_deviation_by_route(self):
        routes = self._by_route(
            [_deviation("V1", 120), _deviation("V2", 60), _deviation("V3", 300, "Red")]
        )
        assert routes["28"].vehicle_count == 2
        assert routes["Red"].vehicle_count == 1

    def test_vehicle_count_is_deduplicated(self):
        row = self._by_route(
            [_deviation("V1", 120), _deviation("V1", 200), _deviation("V1", 50)]
        )["28"]
        assert row.vehicle_count == 1
        assert row.avg_deviation == pytest.approx(123.3, abs=0.1)

    def test_early_counts_the_same_as_late(self):
        row = self._by_route([_deviation("V1", 100), _deviation("V2", -300)])["28"]
        assert row.avg_deviation == 200
        assert row.p95_deviation == pytest.approx(290)

    def test_counts_bunching_even_without_deviations(self):
        routes = self._by_route([_deviation("V1", 60)], ["28", "28", "Red"])
        assert routes["28"].bunching_events == 2
        assert routes["Red"].bunching_events == 1
        assert routes["Red"].vehicle_count == 0

    def test_on_time_pct_calculation(self):
        row = self._by_route(
            [
                _deviation("V1", 120),
                _deviation("V2", -60),
                _deviation("V3", 300),
                _deviation("V4", 450),
            ]
        )["28"]
        assert row.on_time_pct == pytest.approx(50.0, abs=0.1)

    def test_deviations_of_an_unknown_route_are_kept_apart(self):
        assert "unknown" in self._by_route([_deviation("V1", 60, None)])


# ── PgWriter (mocked connection) ─────────────────────────────────────


def _make_writer():
    """Create a PgWriter with mocked connection and execute_values."""
    with patch("db.pg_writer.connect_pg_with_retry") as mock_connect:
        mock_conn = MagicMock()
        mock_connect.return_value = mock_conn
        writer = PgWriter(dsn="postgresql://fake")
    return writer, mock_conn


class TestPgWriter:
    @patch("db.pg_writer.execute_values")
    def test_ensure_table_executes_ddl(self, _mock_ev):
        _, mock_conn = _make_writer()
        cursor = mock_conn.cursor.return_value.__enter__.return_value
        executed_sql = [str(c) for c in cursor.execute.call_args_list]
        assert any("route_hourly_stats" in sql for sql in executed_sql)
        assert any("CREATE INDEX" in sql for sql in executed_sql)

    @patch("db.pg_writer.execute_values")
    def test_upsert_hourly_stats_commits(self, mock_ev):
        writer, mock_conn = _make_writer()
        stats = [
            HourlyStats(
                agency_id="mbta",
                route_id="28",
                hour=_utc(2026, 10, 5, 10),
                avg_deviation=100.0,
                p95_deviation=200.0,
                vehicle_count=5,
                on_time_pct=80.0,
                bunching_events=1,
            )
        ]
        result = writer.upsert_hourly_stats(stats)
        assert result == 1
        mock_conn.commit.assert_called_once()
        mock_ev.assert_called_once()

    @patch("db.pg_writer.execute_values")
    def test_upsert_empty_list_returns_zero(self, _mock_ev):
        writer, _mock_conn = _make_writer()
        assert writer.upsert_hourly_stats([]) == 0

    @patch("db.pg_writer.execute_values")
    def test_upsert_failure_rolls_back(self, mock_ev):
        import psycopg2

        mock_ev.side_effect = psycopg2.Error("boom")
        writer, mock_conn = _make_writer()
        stats = [
            HourlyStats(
                agency_id="mbta",
                route_id="28",
                hour=_utc(2026, 10, 5, 10),
                avg_deviation=100.0,
                p95_deviation=200.0,
                vehicle_count=5,
                on_time_pct=80.0,
                bunching_events=1,
            )
        ]
        result = writer.upsert_hourly_stats(stats)
        assert result == 0
        mock_conn.rollback.assert_called_once()

    @patch("db.pg_writer.execute_values")
    def test_upsert_failure_with_dead_connection_does_not_raise(self, mock_ev):
        import psycopg2

        mock_ev.side_effect = psycopg2.OperationalError("server closed the connection")
        writer, mock_conn = _make_writer()
        mock_conn.rollback.side_effect = psycopg2.InterfaceError(
            "connection already closed"
        )
        stats = [
            HourlyStats(
                agency_id="mbta",
                route_id="28",
                hour=_utc(2026, 10, 5, 10),
                avg_deviation=100.0,
                p95_deviation=200.0,
                vehicle_count=5,
                on_time_pct=80.0,
                bunching_events=1,
            )
        ]
        assert writer.upsert_hourly_stats(stats) == 0

    @patch("db.pg_writer.connect_pg_with_retry")
    def test_reconnect_replaces_dead_connection(self, mock_connect):
        writer, old_conn = _make_writer()
        new_conn = MagicMock()
        mock_connect.return_value = new_conn

        writer.reconnect()

        old_conn.close.assert_called_once()
        assert writer._conn is new_conn
        mock_connect.assert_called_once_with("postgresql://fake", attempts=1)

    @patch("db.pg_writer.execute_values")
    def test_close_closes_connection(self, _mock_ev):
        writer, mock_conn = _make_writer()
        writer.close()
        mock_conn.close.assert_called_once()
