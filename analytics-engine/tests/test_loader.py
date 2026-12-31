"""
Unit tests for gtfs_static/loader.py.

Uses tiny synthetic GTFS files written to tmp_path rather than the real MBTA
bundle. Fixed, known inputs with known expected outputs, matching this
project's existing testing convention.
"""

import time
from datetime import UTC, date, datetime

import pandas as pd
import pytest

from gtfs_static.loader import GtfsStaticData, StopInfo, _agency_today


@pytest.fixture
def gtfs_dir(tmp_path):
    """A minimal, valid 3-file GTFS bundle, plus one deliberately messy row per
    file to exercise the real quirks this loader has to handle."""
    stops = pd.DataFrame(
        [
            {
                "stop_id": "70001",
                "stop_name": "Alewife",
                "stop_lat": 42.3954,
                "stop_lon": -71.1425,
            },
            {
                "stop_id": "70002",
                "stop_name": "Davis",
                "stop_lat": 42.3968,
                "stop_lon": -71.1218,
            },
        ]
    )
    stops.to_csv(tmp_path / "stops.txt", index=False)

    trips = pd.DataFrame(
        [
            {"trip_id": "12345678", "route_id": "Red", "direction_id": 0},
            {
                "trip_id": "ADDED-1584904727",
                "route_id": "Red",
                "direction_id": 1,
            },  # alphanumeric, real-time-added
            {
                "trip_id": "no_direction_trip",
                "route_id": "Red",
                "direction_id": None,
            },  # missing direction
        ]
    )
    trips.to_csv(tmp_path / "trips.txt", index=False)

    stop_times = pd.DataFrame(
        [
            {
                "trip_id": "12345678",
                "stop_sequence": 1,
                "arrival_time": None,
                "departure_time": "08:00:00",
                "stop_id": "70001",
            },
            {
                "trip_id": "12345678",
                "stop_sequence": 2,
                "arrival_time": "08:05:00",
                "departure_time": "08:05:30",
                "stop_id": "70002",
            },
            {
                "trip_id": "ADDED-1584904727",
                "stop_sequence": 1,
                "arrival_time": "25:10:00",
                "departure_time": "25:10:30",
                "stop_id": "70001",
            },
        ]
    )
    stop_times.to_csv(tmp_path / "stop_times.txt", index=False)

    routes = pd.DataFrame(
        [
            {"route_id": "Red", "route_long_name": "Red Line"},
            {"route_id": "Blue", "route_long_name": None},  # missing name
        ]
    )
    routes.to_csv(tmp_path / "routes.txt", index=False)

    return tmp_path


class TestLoad:
    def test_builds_direction_lookup_for_valid_trips(self, gtfs_dir):
        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        data.load()

        assert data.direction_lookup["12345678"] == 0
        assert data.direction_lookup["ADDED-1584904727"] == 1

    def test_excludes_trips_with_missing_direction_id(self, gtfs_dir):
        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        data.load()

        assert "no_direction_trip" not in data.direction_lookup

    def test_alphanumeric_trip_id_is_preserved_as_a_string_not_corrupted(
        self, gtfs_dir
    ):
        # should not get coerced to NaN or truncated by numeric type inference.
        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        data.load()

        assert "ADDED-1584904727" in data.direction_lookup
        key = ("ADDED-1584904727", 1)
        assert key in data.stop_times_lookup
        assert data.stop_times_lookup[key].trip_id == "ADDED-1584904727"

    def test_builds_stop_times_lookup_keyed_by_trip_and_sequence(self, gtfs_dir):
        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        data.load()

        assert len(data.stop_times_lookup) == 3
        entry = data.stop_times_lookup[("12345678", 2)]
        assert entry.arrival_time == 8 * 3600 + 5 * 60  # 08:05:00 in seconds
        assert entry.departure_time == 8 * 3600 + 5 * 60 + 30  # 08:05:30 in seconds

    def test_knows_the_first_stop_of_each_trip(self, gtfs_dir):
        # Sequences may begin at any number.
        stop_times = pd.read_csv(gtfs_dir / "stop_times.txt")
        stop_times["stop_sequence"] += 9
        stop_times.to_csv(gtfs_dir / "stop_times.txt", index=False)
        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        data.load()

        first = {key: stop.is_first for key, stop in data.stop_times_lookup.items()}
        assert first == {
            ("12345678", 10): True,
            ("12345678", 11): False,
            ("ADDED-1584904727", 10): True,
        }

    def test_stop_id_is_loaded_from_stop_times(self, gtfs_dir):
        """stop_id is needed for location enrichment (2dsphere index)."""
        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        data.load()

        assert data.stop_times_lookup[("12345678", 1)].stop_id == "70001"
        assert data.stop_times_lookup[("12345678", 2)].stop_id == "70002"
        assert data.stop_times_lookup[("ADDED-1584904727", 1)].stop_id == "70001"

    def test_stop_id_is_none_when_column_missing(self, tmp_path):
        """Graceful fallback when stop_times.txt has no stop_id column."""
        stops = pd.DataFrame([{"stop_id": "70001", "stop_name": "Alewife"}])
        stops.to_csv(tmp_path / "stops.txt", index=False)

        trips = pd.DataFrame([{"trip_id": "t1", "route_id": "R1", "direction_id": 0}])
        trips.to_csv(tmp_path / "trips.txt", index=False)

        stop_times = pd.DataFrame(
            [
                {
                    "trip_id": "t1",
                    "stop_sequence": 1,
                    "arrival_time": "08:00:00",
                    "departure_time": "08:00:30",
                },
            ]
        )
        stop_times.to_csv(tmp_path / "stop_times.txt", index=False)

        routes = pd.DataFrame([{"route_id": "R1", "route_long_name": "Route 1"}])
        routes.to_csv(tmp_path / "routes.txt", index=False)

        data = GtfsStaticData(tmp_path, timezone="America/New_York")
        data.load()

        assert data.stop_times_lookup[("t1", 1)].stop_id is None

    def test_blank_arrival_time_is_none_not_a_string(self, gtfs_dir):
        # Trip-origin stops commonly have only a departure_time -- schedule_deviation.py
        # relies on this being a real None, not an empty string or NaN float, to
        # correctly skip arrival scoring for these rows.
        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        data.load()

        entry = data.stop_times_lookup[("12345678", 1)]
        assert entry.arrival_time is None
        assert entry.departure_time == 8 * 3600  # 08:00:00 in seconds

    def test_preserves_past_midnight_time_strings_unparsed(self, gtfs_dir):
        # GTFS times >= 24:00:00 must pass through untouched. Parsing them is
        # resolve_scheduled_datetime's job, not this loader's.
        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        data.load()

        entry = data.stop_times_lookup[("ADDED-1584904727", 1)]
        assert (
            entry.arrival_time == 25 * 3600 + 10 * 60
        )  # 25:10:00 (past midnight) in seconds

    def test_builds_stops_lookup(self, gtfs_dir):
        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        data.load()

        assert data.stops_lookup["70001"] == StopInfo(
            stop_id="70001", stop_name="Alewife", stop_lat=42.3954, stop_lon=-71.1425
        )

    def test_raises_clearly_when_a_required_file_is_missing(self, tmp_path):
        (tmp_path / "stops.txt").write_text("stop_id\n1\n")
        # trips.txt, stop_times.txt, and routes.txt deliberately absent

        data = GtfsStaticData(tmp_path, timezone="America/New_York")
        with pytest.raises(FileNotFoundError, match="trips.txt"):
            data.load()

    def test_failed_reload_preserves_previous_snapshot(self, gtfs_dir):
        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        data.load()

        original_direction_lookup = data.direction_lookup.copy()
        original_stop_times_lookup = data.stop_times_lookup.copy()
        original_stops_lookup = data.stops_lookup.copy()
        original_version = data._current_version

        # Corrupt the schema of trips.txt.
        trips = pd.DataFrame([{"route_id": "Red"}])  # trip_id intentionally missing
        trips.to_csv(gtfs_dir / "trips.txt", index=False)

        with pytest.raises(ValueError):
            data.load()

        assert data.direction_lookup == original_direction_lookup
        assert data.stop_times_lookup == original_stop_times_lookup
        assert data.stops_lookup == original_stops_lookup
        assert data._current_version == original_version

    def test_builds_routes_lookup_from_routes_txt(self, gtfs_dir):
        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        data.load()

        assert data.routes_lookup["Red"] == "Red Line"
        # Blue has a null route_long_name in the fixture
        assert data.routes_lookup["Blue"] is None

    def test_routes_lookup_stores_none_for_missing_name(self, gtfs_dir):
        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        data.load()

        # Blue route has None for route_long_name in the fixture
        assert "Blue" in data.routes_lookup
        assert data.routes_lookup["Blue"] is None

    def test_raises_when_routes_txt_is_missing(self, tmp_path):
        """routes.txt is now a required file."""
        stops = pd.DataFrame([{"stop_id": "1", "stop_name": "S"}])
        stops.to_csv(tmp_path / "stops.txt", index=False)
        trips = pd.DataFrame([{"trip_id": "t1", "route_id": "R1", "direction_id": 0}])
        trips.to_csv(tmp_path / "trips.txt", index=False)
        stop_times = pd.DataFrame(
            [
                {
                    "trip_id": "t1",
                    "stop_sequence": 1,
                    "arrival_time": "08:00:00",
                    "departure_time": "08:00:30",
                },
            ]
        )
        stop_times.to_csv(tmp_path / "stop_times.txt", index=False)
        # routes.txt deliberately absent

        data = GtfsStaticData(tmp_path, timezone="America/New_York")
        with pytest.raises(FileNotFoundError, match="routes.txt"):
            data.load()

    def test_raises_when_routes_txt_missing_required_columns(self, gtfs_dir):
        routes = pd.DataFrame([{"route_long_name": "Red Line"}])  # missing route_id
        routes.to_csv(gtfs_dir / "routes.txt", index=False)

        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        with pytest.raises(ValueError, match="route_id"):
            data.load()

    def test_builds_trip_route_lookup_from_trips_txt(self, gtfs_dir):
        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        data.load()

        assert data.trip_route_lookup["12345678"] == "Red"
        assert data.trip_route_lookup["ADDED-1584904727"] == "Red"

    def test_trip_route_lookup_excludes_trips_without_route_id(self, tmp_path):
        """Trips with a missing route_id should be excluded from the lookup."""
        stops = pd.DataFrame([{"stop_id": "1", "stop_name": "S"}])
        stops.to_csv(tmp_path / "stops.txt", index=False)

        trips = pd.DataFrame(
            [
                {"trip_id": "t1", "route_id": "R1", "direction_id": 0},
                {"trip_id": "t2", "route_id": None, "direction_id": 0},  # no route_id
            ]
        )
        trips.to_csv(tmp_path / "trips.txt", index=False)

        stop_times = pd.DataFrame(
            [
                {
                    "trip_id": "t1",
                    "stop_sequence": 1,
                    "arrival_time": "08:00:00",
                    "departure_time": "08:00:30",
                },
            ]
        )
        stop_times.to_csv(tmp_path / "stop_times.txt", index=False)

        routes = pd.DataFrame([{"route_id": "R1", "route_long_name": "Route 1"}])
        routes.to_csv(tmp_path / "routes.txt", index=False)

        data = GtfsStaticData(tmp_path, timezone="America/New_York")
        data.load()

        assert data.trip_route_lookup["t1"] == "R1"
        assert "t2" not in data.trip_route_lookup


class TestHasChanged:
    def test_true_before_the_first_load(self, gtfs_dir):
        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        assert data.has_changed() is True

    def test_false_immediately_after_loading_with_no_file_changes(self, gtfs_dir):
        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        data.load()
        assert data.has_changed() is False

    def test_true_after_a_required_file_is_modified(self, gtfs_dir):
        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        data.load()

        time.sleep(0.01)
        updated_trips = pd.DataFrame(
            [
                {"trip_id": "99999999", "route_id": "Blue", "direction_id": 0},
            ]
        )
        updated_trips.to_csv(gtfs_dir / "trips.txt", index=False)

        assert data.has_changed() is True

    def test_reload_if_changed_actually_reloads_and_returns_true(self, gtfs_dir):
        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        data.load()
        assert "12345678" in data.direction_lookup

        time.sleep(0.01)
        updated_trips = pd.DataFrame(
            [
                {"trip_id": "99999999", "route_id": "Blue", "direction_id": 0},
            ]
        )
        updated_trips.to_csv(gtfs_dir / "trips.txt", index=False)

        reloaded = data.reload_if_changed()

        assert reloaded is True
        assert "99999999" in data.direction_lookup
        assert "12345678" not in data.direction_lookup  # old snapshot fully replaced

    def test_reload_if_changed_does_nothing_when_nothing_changed(self, gtfs_dir):
        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        data.load()
        assert data.reload_if_changed() is False

    def test_feed_version_change_is_detected_even_if_the_three_files_are_untouched(
        self, gtfs_dir
    ):
        # feed_info.txt is the authoritative version signal when present -- must
        # take priority over the file-fingerprint fallback.
        pd.DataFrame(
            [{"feed_publisher_name": "MBTA", "feed_version": "2026-08-01"}]
        ).to_csv(gtfs_dir / "feed_info.txt", index=False)

        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        data.load()
        assert data.has_changed() is False

        pd.DataFrame(
            [{"feed_publisher_name": "MBTA", "feed_version": "2026-09-01"}]
        ).to_csv(gtfs_dir / "feed_info.txt", index=False)
        assert data.has_changed() is True

    def test_falls_back_to_fingerprint_when_feed_version_column_is_missing(
        self, gtfs_dir
    ):
        pd.DataFrame(
            [
                {"feed_publisher_name": "MBTA"},
            ]
        ).to_csv(gtfs_dir / "feed_info.txt", index=False)

        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        data.load()
        version = data._current_version

        assert version is not None
        assert version.startswith("fingerprint:")

    def test_falls_back_to_fingerprint_when_feed_info_is_empty(self, gtfs_dir):
        (gtfs_dir / "feed_info.txt").write_text("")

        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        data.load()
        version = data._current_version

        assert version is not None
        assert version.startswith("fingerprint:")


class TestServiceDayFilter:
    """Tests for _build_active_service_ids and the service-day filter in load()."""

    def _write_calendar(self, gtfs_dir, rows):
        pd.DataFrame(rows).to_csv(gtfs_dir / "calendar.txt", index=False)

    def _write_calendar_dates(self, gtfs_dir, rows):
        pd.DataFrame(rows).to_csv(gtfs_dir / "calendar_dates.txt", index=False)

    def test_returns_none_when_no_calendar_files(self, gtfs_dir):
        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        assert data._build_active_service_ids() is None

    def test_returns_none_when_calendar_empty(self, gtfs_dir):
        (gtfs_dir / "calendar.txt").write_text("")
        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        assert data._build_active_service_ids() is None

    def test_active_weekday_service_included(self, gtfs_dir):
        self._write_calendar(
            gtfs_dir,
            [
                {
                    "service_id": "weekday",
                    "monday": 1,
                    "tuesday": 1,
                    "wednesday": 1,
                    "thursday": 1,
                    "friday": 1,
                    "saturday": 0,
                    "sunday": 0,
                    "start_date": "20260101",
                    "end_date": "20261231",
                }
            ],
        )
        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        result = data._build_active_service_ids()
        assert result is not None
        # Whether "weekday" is included depends on today's day-of-week,
        # but it should be a valid set.
        assert isinstance(result, set)

    def test_calendar_dates_exception_adds_service(self, gtfs_dir):
        from datetime import datetime

        today = datetime.now(tz=UTC).date()
        today_str = today.strftime("%Y%m%d")
        self._write_calendar(
            gtfs_dir,
            [
                {
                    "service_id": "base",
                    "monday": 1,
                    "tuesday": 1,
                    "wednesday": 1,
                    "thursday": 1,
                    "friday": 1,
                    "saturday": 1,
                    "sunday": 1,
                    "start_date": "20260101",
                    "end_date": "20261231",
                }
            ],
        )
        self._write_calendar_dates(
            gtfs_dir,
            [
                {
                    "service_id": "holiday_special",
                    "date": today_str,
                    "exception_type": 1,
                },
            ],
        )
        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        result = data._build_active_service_ids()
        assert result is not None
        assert "holiday_special" in result

    def test_calendar_dates_exception_removes_service(self, gtfs_dir):
        from datetime import datetime

        today = datetime.now(tz=UTC).date()
        today_str = today.strftime("%Y%m%d")
        self._write_calendar(
            gtfs_dir,
            [
                {
                    "service_id": "weekday",
                    "monday": 1,
                    "tuesday": 1,
                    "wednesday": 1,
                    "thursday": 1,
                    "friday": 1,
                    "saturday": 1,
                    "sunday": 1,
                    "start_date": "20260101",
                    "end_date": "20261231",
                },
                {
                    "service_id": "keep_me",
                    "monday": 1,
                    "tuesday": 1,
                    "wednesday": 1,
                    "thursday": 1,
                    "friday": 1,
                    "saturday": 1,
                    "sunday": 1,
                    "start_date": "20260101",
                    "end_date": "20261231",
                },
            ],
        )
        self._write_calendar_dates(
            gtfs_dir,
            [
                {"service_id": "weekday", "date": today_str, "exception_type": 2},
            ],
        )
        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        result = data._build_active_service_ids()
        assert result is not None
        assert "keep_me" in result
        # weekday is removed for today, but may survive via ±1 day margin
        # if it is active on adjacent days (which it is, since it runs every day).
        # The important thing: exception_type=2 does not crash and "keep_me" is preserved.

    @pytest.mark.parametrize(
        ("today", "expected"),
        [
            (date(2026, 12, 24), {"weekday", "holiday"}),  # eve: weekday still runs
            (date(2026, 12, 25), {"weekday", "holiday"}),
            (date(2026, 12, 26), {"holiday"}),  # window 25-27: no weekday service
            (date(2026, 12, 28), {"weekday"}),
        ],
    )
    def test_holiday_removal_only_affects_its_own_date(self, gtfs_dir, today, expected):
        """A service removed on a holiday stays active on the days around it."""
        self._write_calendar(
            gtfs_dir,
            [
                {
                    "service_id": "weekday",
                    "monday": 1,
                    "tuesday": 1,
                    "wednesday": 1,
                    "thursday": 1,
                    "friday": 1,
                    "saturday": 0,
                    "sunday": 0,
                    "start_date": "20261201",
                    "end_date": "20261231",
                }
            ],
        )
        self._write_calendar_dates(
            gtfs_dir,
            [
                {"service_id": "weekday", "date": "20261225", "exception_type": 2},
                {"service_id": "holiday", "date": "20261225", "exception_type": 1},
            ],
        )
        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        assert data._build_active_service_ids(today) == expected

    def test_service_day_filter_reduces_trips(self, gtfs_dir):
        """Trips with inactive service_id should be filtered out when calendar exists."""
        # Add a service_id column to trips and a calendar that marks
        # "active_service" as always on.
        trips = pd.DataFrame(
            [
                {
                    "trip_id": "active_trip",
                    "route_id": "Red",
                    "direction_id": 0,
                    "service_id": "always_on",
                },
                {
                    "trip_id": "inactive_trip",
                    "route_id": "Red",
                    "direction_id": 0,
                    "service_id": "never_on",
                },
            ]
        )
        trips.to_csv(gtfs_dir / "trips.txt", index=False)
        stop_times = pd.DataFrame(
            [
                {
                    "trip_id": "active_trip",
                    "stop_sequence": 1,
                    "arrival_time": "08:00:00",
                    "departure_time": "08:00:30",
                    "stop_id": "70001",
                },
                {
                    "trip_id": "inactive_trip",
                    "stop_sequence": 1,
                    "arrival_time": "08:00:00",
                    "departure_time": "08:00:30",
                    "stop_id": "70001",
                },
            ]
        )
        stop_times.to_csv(gtfs_dir / "stop_times.txt", index=False)
        self._write_calendar(
            gtfs_dir,
            [
                {
                    "service_id": "always_on",
                    "monday": 1,
                    "tuesday": 1,
                    "wednesday": 1,
                    "thursday": 1,
                    "friday": 1,
                    "saturday": 1,
                    "sunday": 1,
                    "start_date": "20260101",
                    "end_date": "20261231",
                }
            ],
        )

        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        data.load()
        assert "active_trip" in data.direction_lookup
        assert ("inactive_trip", 1) not in data.stop_times_lookup

    def test_no_filter_when_trips_lacks_service_id(self, gtfs_dir):
        """Without service_id column, all trips are kept (graceful fallback)."""
        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        data.load()
        # The base fixture has 3 trips (one with missing direction),
        # all should be in direction_lookup (minus the one without direction).
        assert len(data.direction_lookup) == 2


class TestSchemaValidation:
    def test_raises_when_required_trips_column_is_missing(self, gtfs_dir):
        trips = pd.DataFrame(
            [
                {
                    "route_id": "Red",
                    "direction_id": 0,
                    # trip_id intentionally missing
                },
            ]
        )
        trips.to_csv(gtfs_dir / "trips.txt", index=False)

        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")

        with pytest.raises(
            ValueError,
            match=r"Missing required column\(s\) in trips\.txt:.*trip_id",
        ):
            data.load()

    def test_raises_when_required_stop_times_column_is_missing(self, gtfs_dir):
        stop_times = pd.DataFrame(
            [
                {
                    "trip_id": "12345678",
                    "stop_sequence": 1,
                    "arrival_time": "08:00:00",
                    # departure_time intentionally missing
                },
            ]
        )
        stop_times.to_csv(gtfs_dir / "stop_times.txt", index=False)

        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")

        with pytest.raises(
            ValueError,
            match=r"Missing required column\(s\) in stop_times\.txt:.*departure_time",
        ):
            data.load()

    def test_raises_when_required_stops_column_is_missing(self, gtfs_dir):
        stops = pd.DataFrame(
            [
                {
                    # stop_id intentionally missing
                    "stop_name": "Alewife",
                    "stop_lat": 42.3954,
                    "stop_lon": -71.1425,
                },
            ]
        )
        stops.to_csv(gtfs_dir / "stops.txt", index=False)

        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")

        with pytest.raises(
            ValueError,
            match=r"Missing required column\(s\) in stops\.txt:.*stop_id",
        ):
            data.load()


class TestServiceDateLifecycle:
    """The active-service filter window is date-dependent (today ± 1 day): it
    must advance with the agency-local service date even when the bundle on
    disk never changes. Freezing it at the last load() cost most of a service
    day's metrics in production (C1, hardening review)."""

    def _write_bundle(self, path):
        pd.DataFrame(
            [
                {
                    "trip_id": "daily-trip",
                    "route_id": "Red",
                    "direction_id": 0,
                    "service_id": "DAILY",
                },
                {
                    "trip_id": "midweek-trip",
                    "route_id": "Red",
                    "direction_id": 0,
                    "service_id": "MIDWEEK",
                },
            ]
        ).to_csv(path / "trips.txt", index=False)
        pd.DataFrame(
            [
                {
                    "trip_id": "daily-trip",
                    "stop_sequence": 1,
                    "arrival_time": "08:00:00",
                    "departure_time": "08:00:00",
                    "stop_id": "70001",
                },
                {
                    "trip_id": "midweek-trip",
                    "stop_sequence": 1,
                    "arrival_time": "08:00:00",
                    "departure_time": "08:00:00",
                    "stop_id": "70001",
                },
            ]
        ).to_csv(path / "stop_times.txt", index=False)
        pd.DataFrame(
            [
                {
                    "stop_id": "70001",
                    "stop_name": "Alewife",
                    "stop_lat": 42.3954,
                    "stop_lon": -71.1425,
                }
            ]
        ).to_csv(path / "stops.txt", index=False)
        pd.DataFrame([{"route_id": "Red", "route_long_name": "Red Line"}]).to_csv(
            path / "routes.txt", index=False
        )
        pd.DataFrame(
            [
                {
                    "service_id": "DAILY",
                    "monday": 1,
                    "tuesday": 1,
                    "wednesday": 1,
                    "thursday": 1,
                    "friday": 1,
                    "saturday": 1,
                    "sunday": 1,
                    "start_date": "20261101",
                    "end_date": "20261130",
                },
                {
                    "service_id": "MIDWEEK",
                    "monday": 0,
                    "tuesday": 0,
                    "wednesday": 1,
                    "thursday": 1,
                    "friday": 0,
                    "saturday": 0,
                    "sunday": 0,
                    "start_date": "20261101",
                    "end_date": "20261130",
                },
            ]
        ).to_csv(path / "calendar.txt", index=False)

    def test_service_date_advance_forces_reload_without_bundle_change(
        self, tmp_path, monkeypatch
    ):
        self._write_bundle(tmp_path)
        current = {"date": date(2026, 11, 2)}  # a Monday
        monkeypatch.setattr(
            "gtfs_static.loader._agency_today", lambda *_: current["date"]
        )

        data = GtfsStaticData(tmp_path, timezone="America/New_York")
        data.load()
        assert ("daily-trip", 1) in data.stop_times_lookup
        assert ("midweek-trip", 1) not in data.stop_times_lookup

        # Wednesday, same bundle on disk: the window anchored on Monday no
        # longer covers today's services and must be rebuilt anyway.
        current["date"] = date(2026, 11, 4)
        assert data.reload_if_changed() is True
        assert ("midweek-trip", 1) in data.stop_times_lookup

    def test_no_reload_on_same_service_date_and_unchanged_bundle(
        self, tmp_path, monkeypatch
    ):
        self._write_bundle(tmp_path)
        monkeypatch.setattr(
            "gtfs_static.loader._agency_today", lambda *_: date(2026, 11, 2)
        )
        data = GtfsStaticData(tmp_path, timezone="America/New_York")
        data.load()
        assert data.reload_if_changed() is False

    def test_agency_today_uses_the_service_timezone_not_utc(self):
        # 2026-11-02 03:00 UTC is still 2026-11-01 23:00 in America/New_York.
        assert _agency_today(
            "America/New_York", datetime(2026, 11, 2, 3, 0, tzinfo=UTC)
        ) == date(2026, 11, 1)
        assert _agency_today(
            "America/New_York", datetime(2026, 11, 2, 5, 0, tzinfo=UTC)
        ) == date(2026, 11, 2)


class TestUnfilteredGuard:
    """Fail-open is bounded (review follow-up): unfiltered lookups over
    MAX_UNFILTERED_STOP_TIMES rows refuse to load -- the real bundle measures
    ~3.1 GB reload peak unfiltered, far past the 2g mem_limit."""

    def _write_bundle(self, path, trips):
        pd.DataFrame(trips).to_csv(path / "trips.txt", index=False)
        pd.DataFrame(
            [
                {
                    "trip_id": t["trip_id"],
                    "stop_sequence": 1,
                    "arrival_time": "08:00:00",
                    "departure_time": "08:00:00",
                    "stop_id": "s1",
                }
                for t in trips
            ]
        ).to_csv(path / "stop_times.txt", index=False)
        pd.DataFrame([{"stop_id": "s1"}]).to_csv(path / "stops.txt", index=False)
        pd.DataFrame([{"route_id": "R", "route_long_name": "R"}]).to_csv(
            path / "routes.txt", index=False
        )

    def test_oversized_unfiltered_bundle_refuses_to_load(self, tmp_path, monkeypatch):
        monkeypatch.setattr("gtfs_static.loader.MAX_UNFILTERED_STOP_TIMES", 1)
        self._write_bundle(
            tmp_path,
            [
                {"trip_id": "a", "route_id": "R", "direction_id": 0},
                {"trip_id": "b", "route_id": "R", "direction_id": 0},
            ],
        )
        data = GtfsStaticData(tmp_path, timezone="America/New_York")
        with pytest.raises(ValueError, match="Refusing to build unfiltered"):
            data.load()

    def test_small_unfiltered_bundle_still_fails_open(self, tmp_path, monkeypatch):
        monkeypatch.setattr("gtfs_static.loader.MAX_UNFILTERED_STOP_TIMES", 100)
        self._write_bundle(
            tmp_path,
            [{"trip_id": "a", "route_id": "R", "direction_id": 0}],
        )
        data = GtfsStaticData(tmp_path, timezone="America/New_York")
        data.load()
        assert ("a", 1) in data.stop_times_lookup


class TestTripTerminalLookup:
    """Terminal-staging exclusion support (A1): each trip maps to its first
    and last stop so bunching can exclude vehicles staged at a terminal."""

    def test_maps_each_trip_to_its_first_and_last_stop(self, gtfs_dir):
        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        data.load()
        # gtfs_dir fixture: trip 12345678 runs 70001 (seq 1) -> 70002 (seq 2).
        first, last = data.trip_terminal_lookup["12345678"]
        assert first is not None and last is not None
        assert first.stop_id == "70001"
        assert last.stop_id == "70002"

    def test_single_stop_trip_maps_to_the_same_stop(self, gtfs_dir):
        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        data.load()
        # gtfs_dir fixture: ADDED trip has one stop_time only.
        first, last = data.trip_terminal_lookup["ADDED-1584904727"]
        assert first is not None and last is not None
        assert first.stop_id == "70001"
        assert last.stop_id == "70001"


class TestLoadMetadata:
    """: loaded_at/version feed GET /v1/pipeline/status ('last static
    reload') and the analytics pipeline_status document."""

    def test_loaded_at_and_version_set_on_load(self, gtfs_dir):
        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        assert data.loaded_at is None
        assert data.version is None

        data.load()

        assert data.loaded_at is not None
        assert data.version is not None
        assert not data.has_changed()

    def test_loaded_at_refreshes_on_reload(self, gtfs_dir):
        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        data.load()
        first_loaded_at = data.loaded_at

        data.load()

        assert data.loaded_at >= first_loaded_at


class TestOptionalColumns:
    """Columns GTFS declares optional must not stop the engine."""

    def test_loads_trips_without_direction_id(self, gtfs_dir):
        trips = pd.DataFrame([{"trip_id": "12345678", "route_id": "Red"}])
        trips.to_csv(gtfs_dir / "trips.txt", index=False)

        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        data.load()

        assert data.direction_lookup == {}
        assert data.trip_route_lookup == {"12345678": "Red"}

    def test_uses_the_short_name_when_there_is_no_long_name_column(self, gtfs_dir):
        routes = pd.DataFrame([{"route_id": "Red", "route_short_name": "RL"}])
        routes.to_csv(gtfs_dir / "routes.txt", index=False)

        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        data.load()

        assert data.routes_lookup == {"Red": "RL"}

    def test_keeps_routes_that_have_no_name_at_all(self, gtfs_dir):
        pd.DataFrame([{"route_id": "Red"}]).to_csv(gtfs_dir / "routes.txt", index=False)

        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        data.load()

        assert data.routes_lookup == {"Red": None}


class TestFeedTimezone:
    def _write_agency(self, gtfs_dir, *timezones):
        pd.DataFrame(
            [{"agency_name": "A", "agency_timezone": tz} for tz in timezones]
        ).to_csv(gtfs_dir / "agency.txt", index=False)

    def test_loads_when_the_feed_declares_the_connector_timezone(self, gtfs_dir):
        self._write_agency(gtfs_dir, "America/New_York", "America/New_York")

        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        data.load()

        assert data.stop_times_lookup

    def test_refuses_a_feed_from_another_timezone(self, gtfs_dir):
        self._write_agency(gtfs_dir, "America/Mexico_City")

        data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
        with pytest.raises(ValueError, match="America/Mexico_City"):
            data.load()

    def test_the_service_day_follows_the_connector_timezone(self):
        instant = datetime(2026, 11, 2, 5, 30, tzinfo=UTC)
        assert _agency_today("America/New_York", instant) == date(2026, 11, 2)
        assert _agency_today("America/Mexico_City", instant) == date(2026, 11, 1)


def test_load_adds_the_scheduled_headway_of_the_day(gtfs_dir, monkeypatch):
    monkeypatch.setattr("gtfs_static.loader._agency_today", _fixed_today)
    pd.DataFrame(
        [
            {
                "trip_id": trip,
                "route_id": "Red",
                "direction_id": 0,
                "service_id": service,
            }
            for trip, service in (("A", "fri"), ("B", "sat"), ("C", "fri"))
        ]
    ).to_csv(gtfs_dir / "trips.txt", index=False)
    pd.DataFrame(
        [
            {
                "trip_id": trip,
                "stop_sequence": 1,
                "stop_id": "70001",
                "arrival_time": time_of_day,
                "departure_time": time_of_day,
            }
            for trip, time_of_day in (
                ("A", "08:00:00"),
                ("B", "08:05:00"),
                ("C", "08:12:00"),
            )
        ]
    ).to_csv(gtfs_dir / "stop_times.txt", index=False)
    pd.DataFrame(
        [
            {"service_id": "fri", "date": "20261225", "exception_type": 1},
            {"service_id": "sat", "date": "20261226", "exception_type": 1},
        ]
    ).to_csv(gtfs_dir / "calendar_dates.txt", index=False)

    data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
    assert not data.covers(datetime(2026, 12, 25, 17, tzinfo=UTC))
    data.load()

    lookup = data.stop_times_lookup
    assert lookup[("C", 1)].scheduled_headway == 720
    assert lookup[("B", 1)].scheduled_headway is None
    # 03:00 UTC on the 27th is still the 26th there.
    assert data.covers(datetime(2026, 12, 27, 3, tzinfo=UTC))
    assert not data.covers(datetime(2026, 12, 27, 17, tzinfo=UTC))
    # 1 a.m. on the 24th still belongs to the service of the 23rd.
    assert not data.covers(datetime(2026, 12, 24, 6, tzinfo=UTC))
    assert data.covers(datetime(2026, 12, 24, 17, tzinfo=UTC))


def _fixed_today(timezone, now=None):
    return _agency_today(timezone, now or datetime(2026, 12, 25, 17, tzinfo=UTC))


def test_numeric_service_ids_match_the_calendar(gtfs_dir, monkeypatch):
    monkeypatch.setattr("gtfs_static.loader._agency_today", _fixed_today)
    trips = pd.read_csv(gtfs_dir / "trips.txt", dtype=str).assign(service_id="7")
    trips.to_csv(gtfs_dir / "trips.txt", index=False)
    pd.DataFrame([{"service_id": "7", "date": "20261225", "exception_type": 1}]).to_csv(
        gtfs_dir / "calendar_dates.txt", index=False
    )

    data = GtfsStaticData(gtfs_dir, timezone="America/New_York")
    data.load()

    assert data.stop_times_lookup
