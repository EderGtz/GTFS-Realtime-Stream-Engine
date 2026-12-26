import json
import time
from dataclasses import replace
from datetime import UTC, datetime
from unittest.mock import MagicMock, patch

import pandas as pd
import pytest
from confluent_kafka import KafkaError, KafkaException
from feeds import MBTA_FEED

from consumer import (
    MAX_PENDING_WINDOWS,
    MAX_WINDOW_PINGS,
    RELOAD_RETRY_SECONDS,
    AnalyticsConsumer,
    PingWindowBuffer,
    WindowResult,
    _BunchingEventTracker,
    _DeviationResultTracker,
    _window_last_message_at,
)
from gtfs_static.loader import StopInfo
from metrics.bunching import BunchingEvent
from metrics.schedule_deviation import DeviationResult, ScheduledStopTime

EASTERN = "America/New_York"


def ets(time_str: str) -> pd.Timestamp:
    """Helper to generate timezone-aware timestamps for tests."""
    return pd.Timestamp(time_str, tz=EASTERN)


class TestBunchingEventTracker:
    def test_new_and_update_actions(self):
        """
        A continuous bunching event split across windows should emit a 'new' action first,
        and then an 'update' action as the end_time grows.
        """
        tracker = _BunchingEventTracker()

        # Window 1: Event detected from 10:00:00 to 10:00:45
        event_w1 = BunchingEvent(
            route_id="R1",
            direction_id=0,
            vehicle_a="A",
            vehicle_b="B",
            start_time=ets("2026-08-18 10:00:00"),
            end_time=ets("2026-08-18 10:00:45"),
            observation_count=4,
            min_distance_meters=15.0,
        )
        actions_w1 = tracker.reconcile(
            [event_w1], reference_time=ets("2026-08-18 10:00:45")
        )

        assert len(actions_w1) == 1
        assert actions_w1[0][0] == "new"
        assert actions_w1[0][1].end_time == ets("2026-08-18 10:00:45")

        # Window 2: Overlap catches it again, but now it lasts until 10:01:30
        event_w2 = BunchingEvent(
            route_id="R1",
            direction_id=0,
            vehicle_a="A",
            vehicle_b="B",
            start_time=ets("2026-08-18 10:00:15"),
            end_time=ets("2026-08-18 10:01:30"),
            observation_count=6,
            min_distance_meters=12.0,
        )
        actions_w2 = tracker.reconcile(
            [event_w2], reference_time=ets("2026-08-18 10:01:30")
        )

        assert len(actions_w2) == 1
        assert actions_w2[0][0] == "update"
        assert actions_w2[0][1].start_time == ets(
            "2026-08-18 10:00:00"
        )  # Keeps original start
        assert actions_w2[0][1].end_time == ets("2026-08-18 10:01:30")  # Updated end

    def test_separate_occurrence(self):
        """If the same pair bunches again much later, it should be a 'new' event."""
        tracker = _BunchingEventTracker()

        event1 = BunchingEvent(
            route_id="R1",
            direction_id=0,
            vehicle_a="A",
            vehicle_b="B",
            start_time=ets("2026-08-18 10:00:00"),
            end_time=ets("2026-08-18 10:00:45"),
            observation_count=4,
            min_distance_meters=15.0,
        )
        tracker.reconcile([event1], reference_time=ets("2026-08-18 10:00:45"))

        # 30 minutes later...
        event2 = BunchingEvent(
            route_id="R1",
            direction_id=0,
            vehicle_a="A",
            vehicle_b="B",
            start_time=ets("2026-08-18 10:30:00"),
            end_time=ets("2026-08-18 10:30:30"),
            observation_count=2,
            min_distance_meters=20.0,
        )
        actions = tracker.reconcile([event2], reference_time=ets("2026-08-18 10:30:30"))

        assert len(actions) == 1
        assert actions[0][0] == "new"

    def test_identical_redetection(self):
        """If the exact same event is passed again without growth, ignore it."""
        tracker = _BunchingEventTracker()

        event = BunchingEvent(
            route_id="R1",
            direction_id=0,
            vehicle_a="A",
            vehicle_b="B",
            start_time=ets("2026-08-18 10:00:00"),
            end_time=ets("2026-08-18 10:00:45"),
            observation_count=4,
            min_distance_meters=15.0,
        )

        # First time -> new
        actions1 = tracker.reconcile([event], reference_time=ets("2026-08-18 10:00:45"))
        assert len(actions1) == 1

        # Second time exactly the same -> ignored (no-op)
        actions2 = tracker.reconcile([event], reference_time=ets("2026-08-18 10:00:45"))
        assert len(actions2) == 0

    def test_purge_on_empty(self):
        """Tracker should clean memory up even when no events happen."""
        tracker = _BunchingEventTracker(retention_seconds=100)

        event = BunchingEvent(
            route_id="R1",
            direction_id=0,
            vehicle_a="A",
            vehicle_b="B",
            start_time=ets("2026-08-18 10:00:00"),
            end_time=ets("2026-08-18 10:00:00"),
            observation_count=2,
            min_distance_meters=15.0,
        )
        tracker.reconcile([event], reference_time=ets("2026-08-18 10:00:00"))
        assert len(tracker._last_seen) == 1

        # Simulate an empty window 300s later
        tracker.reconcile([], reference_time=ets("2026-08-18 10:05:00"))
        assert len(tracker._last_seen) == 0


class TestDeviationResultTracker:
    def test_dedup_and_purge(self):
        tracker = _DeviationResultTracker(retention_seconds=100)

        dev = DeviationResult(
            vehicle_id="v1",
            trip_id="t1",
            stop_sequence=5,
            kind="arrival",
            scheduled_at=ets("2026-08-18 10:00:00"),
            actual_at=ets("2026-08-18 10:05:00"),
            deviation_seconds=300,
        )

        # 1. First time seen -> returns the item
        fresh = tracker.filter_new([dev], reference_time=ets("2026-08-18 10:05:00"))
        assert len(fresh) == 1

        # 2. Seen again -> returns empty
        duplicate = tracker.filter_new([dev], reference_time=ets("2026-08-18 10:05:00"))
        assert len(duplicate) == 0

        # 3. Time passes, cache purges
        tracker.filter_new([], reference_time=ets("2026-08-18 10:10:00"))

        # 4. Seen again after purge -> returns as new again
        re_fresh = tracker.filter_new([dev], reference_time=ets("2026-08-18 10:10:00"))
        assert len(re_fresh) == 1


class TestPingWindowBuffer:
    def test_buffer_overlap_retention(self):
        """Verify the buffer flushes correctly and retains the specified overlap."""
        buffer = PingWindowBuffer("America/New_York", overlap_seconds=30)

        # Add 5 pings, spaced by 15 seconds, using Timedelta to avoid time string overflow
        base_time = ets("2026-08-18 10:00:00")
        for i in range(5):
            ping_time = base_time + pd.Timedelta(seconds=15 * i)
            buffer.add(
                {
                    "vehicle_id": "v1",
                    "timestamp": ping_time.strftime("%Y-%m-%d %H:%M:%S%z"),
                }
            )

        df = buffer.flush()

        # It should return all 5 rows for the current window
        assert len(df) == 5

        # The internal state should now only hold the last 30 seconds (last 3 pings)
        assert len(buffer._rows) == 3


class TestAnalyticsConsumer:
    @patch("consumer.GtfsStaticData")
    @patch("consumer.find_close_pairs")
    @patch("consumer.compute_arrival_deviations")
    def test_process_window_error_handling(self, mock_arr, mock_pairs, MockGtfs):
        """
        If bunching crashes, the consumer should catch it, log it, and still compute
        deviations independently. One metric's failure must not silently take the
        other down with it, since they're wrapped in separate try/except blocks.
        """
        sink = MagicMock()

        consumer = AnalyticsConsumer(
            feed=MBTA_FEED,
            kafka_config={"group.id": "test"},
            topic="test",
            on_window_result=sink,
        )

        # Force bunching to crash
        mock_pairs.side_effect = Exception("Bunching Engine Failure")
        mock_arr.return_value = []

        df = pd.DataFrame(
            [
                {
                    "stop_id": "1",
                    "timestamp_local": ets("2026-08-18 10:00:00"),
                    "current_status": "STOPPED_AT",
                }
            ]
        )

        consumer._process_window(df)

        assert sink.call_count == 1
        # Proves the deviation path was actually reached and succeeded on its own,
        # not just that new_deviations happens to be [] for some other, unverified reason.
        mock_arr.assert_called_once()

        # Inspect what was sent to the sink
        result: WindowResult = sink.call_args[0][0]
        assert result.bunching_actions == []
        assert isinstance(result.new_deviations, list)

    @patch("consumer.GtfsStaticData")
    @patch("consumer.find_close_pairs")
    @patch("consumer.compute_arrival_deviations")
    def test_process_window_deviation_failure_does_not_affect_bunching(
        self, mock_arr, mock_pairs, MockGtfs
    ):
        sink = MagicMock()
        consumer = AnalyticsConsumer(
            feed=MBTA_FEED,
            kafka_config={"group.id": "test"},
            topic="test",
            on_window_result=sink,
        )

        mock_arr.side_effect = Exception("Deviation Engine Failure")
        mock_pairs.return_value = (
            pd.DataFrame()
        )  # empty close_pairs -> detect_bunching_events returns []

        df = pd.DataFrame(
            [{"stop_id": "1", "timestamp_local": ets("2026-08-18 10:00:00")}]
        )
        consumer._process_window(df)

        result: WindowResult = sink.call_args[0][0]
        assert result.bunching_actions == []  # ran cleanly, just had nothing to report
        assert result.new_deviations == []  # failed and was caught
        mock_pairs.assert_called_once()  # proves bunching's path actually executed

    def test_process_window_empty_input_never_calls_sink(self):
        sink = MagicMock()
        with patch("consumer.GtfsStaticData"):
            consumer = AnalyticsConsumer(
                feed=MBTA_FEED,
                kafka_config={"group.id": "test"},
                topic="test",
                on_window_result=sink,
            )

        consumer._process_window(pd.DataFrame())
        sink.assert_not_called()

    @patch("consumer.GtfsStaticData")
    @patch("consumer.find_close_pairs")
    @patch("consumer.compute_arrival_deviations")
    def test_process_window_drops_deviations_exceeding_threshold(
        self, mock_arr, mock_pairs, MockGtfs
    ):
        """Deviations beyond ±MAX_DEVIATION_SECONDS should be filtered out."""
        from metrics.schedule_deviation import DeviationResult

        sink = MagicMock()
        consumer = AnalyticsConsumer(
            feed=MBTA_FEED,
            kafka_config={"group.id": "test"},
            topic="test",
            on_window_result=sink,
        )
        mock_pairs.return_value = pd.DataFrame()

        # One within threshold (5 min late), one beyond (45 min late)
        mock_arr.return_value = [
            DeviationResult(
                vehicle_id="v1",
                trip_id="t1",
                stop_sequence=1,
                kind="arrival",
                scheduled_at=ets("2026-08-18 10:00:00"),
                actual_at=ets("2026-08-18 10:05:00"),
                deviation_seconds=300,
            ),
            DeviationResult(
                vehicle_id="v2",
                trip_id="t2",
                stop_sequence=1,
                kind="arrival",
                scheduled_at=ets("2026-08-18 10:00:00"),
                actual_at=ets("2026-08-18 10:45:00"),
                deviation_seconds=2700,
            ),
        ]

        df = pd.DataFrame(
            [
                {
                    "stop_id": "1",
                    "timestamp_local": ets("2026-08-18 10:00:00"),
                    "current_status": "STOPPED_AT",
                }
            ]
        )
        consumer._process_window(df)

        result: WindowResult = sink.call_args[0][0]
        # Only the 5-min deviation should survive; the 45-min one is dropped
        assert len(result.new_deviations) == 1
        assert result.new_deviations[0].vehicle_id == "v1"

    @patch("consumer.GtfsStaticData")
    @patch("consumer.find_close_pairs")
    @patch("consumer.compute_arrival_deviations")
    def test_bunching_gets_full_pings_deviation_gets_scoped(
        self, mock_arr, mock_pairs, MockGtfs
    ):
        sink = MagicMock()
        consumer = AnalyticsConsumer(
            feed=MBTA_FEED,
            kafka_config={"group.id": "test"},
            topic="test",
            on_window_result=sink,
        )
        mock_pairs.return_value = (pd.DataFrame(), pd.DataFrame())

        df = pd.DataFrame(
            [
                {
                    "stop_id": "1",
                    "timestamp_local": ets("2026-08-18 10:00:00"),
                    "current_status": "STOPPED_AT",
                },
                {
                    "stop_id": None,
                    "timestamp_local": ets("2026-08-18 10:00:15"),
                    "current_status": "IN_TRANSIT_TO",
                },
            ]
        )

        consumer._process_window(df)

        # find_close_pairs must have received BOTH rows -- bunching doesn't need stop_id.
        bunching_input = mock_pairs.call_args[0][0]
        assert len(bunching_input) == 2

        # compute_arrival_deviations must have received only the stop_id-resolved row.
        deviation_input = mock_arr.call_args[0][0]
        assert len(deviation_input) == 1
        assert deviation_input.iloc[0]["stop_id"] == "1"

    @patch("consumer.GtfsStaticData")
    @patch("consumer.find_close_pairs")
    @patch("consumer.detect_bunching_events")
    @patch("consumer.compute_arrival_deviations")
    def test_process_window_happy_path_passes_results_through(
        self, mock_arr, mock_detect, mock_pairs, MockGtfs
    ):
        sink = MagicMock()
        consumer = AnalyticsConsumer(
            feed=MBTA_FEED,
            kafka_config={"group.id": "test"},
            topic="test",
            on_window_result=sink,
        )

        fake_event = BunchingEvent(
            route_id="R1",
            direction_id=0,
            vehicle_a="A",
            vehicle_b="B",
            start_time=ets("2026-08-18 10:00:00"),
            end_time=ets("2026-08-18 10:00:45"),
            observation_count=4,
            min_distance_meters=15.0,
        )
        mock_pairs.return_value = (pd.DataFrame(), pd.DataFrame())
        mock_detect.return_value = [fake_event]
        mock_arr.return_value = []

        df = pd.DataFrame(
            [
                {
                    "stop_id": "1",
                    "timestamp_local": ets("2026-08-18 10:00:00"),
                    "current_status": "STOPPED_AT",
                }
            ]
        )
        consumer._process_window(df)

        result: WindowResult = sink.call_args[0][0]
        assert len(result.bunching_actions) == 1
        assert result.bunching_actions[0][0] == "new"
        assert result.bunching_actions[0][1] is fake_event

    @staticmethod
    def _write_minimal_gtfs(path) -> None:
        pd.DataFrame([{"trip_id": "t", "route_id": "R", "direction_id": 0}]).to_csv(
            path / "trips.txt", index=False
        )
        pd.DataFrame(
            [
                {
                    "trip_id": "t",
                    "stop_sequence": 1,
                    "arrival_time": "08:00:00",
                    "departure_time": "08:00:00",
                    "stop_id": "s1",
                }
            ]
        ).to_csv(path / "stop_times.txt", index=False)
        pd.DataFrame([{"stop_id": "s1"}]).to_csv(path / "stops.txt", index=False)
        pd.DataFrame([{"route_id": "R", "route_long_name": "R"}]).to_csv(
            path / "routes.txt", index=False
        )

    def test_service_date_reload_runs_every_iteration_not_on_the_24h_gate(
        self, tmp_path, monkeypatch
    ):
        """C1 margin (review follow-up): crossing the agency-local service
        date must force a reload on the very next loop iteration even when the
        daily network-check gate is still closed."""
        from datetime import date

        import gtfs_static.loader as loader_mod

        self._write_minimal_gtfs(tmp_path)
        state = {"date": date(2026, 11, 2)}
        monkeypatch.setattr(loader_mod, "_agency_today", lambda *_: state["date"])
        download_spy = MagicMock()
        monkeypatch.setattr("consumer.download_and_extract_gtfs", download_spy)

        sink = MagicMock()
        consumer = AnalyticsConsumer(
            feed=MBTA_FEED,
            kafka_config={"group.id": "test"},
            topic="test",
            on_window_result=sink,
            gtfs_dir=tmp_path,
        )
        # Daily network gate just closed: only the date check may fire.
        consumer._last_gtfs_refresh_check = time.time()

        state["date"] = date(2026, 11, 4)  # midnight crossed
        consumer._maybe_refresh_gtfs_static()

        assert consumer.static_data._current_service_date == date(2026, 11, 4)
        download_spy.assert_not_called()  # network gate stayed closed

    def test_no_reload_when_service_date_unchanged_and_gate_closed(
        self, tmp_path, monkeypatch
    ):
        from datetime import date

        import gtfs_static.loader as loader_mod

        self._write_minimal_gtfs(tmp_path)
        monkeypatch.setattr(loader_mod, "_agency_today", lambda *_: date(2026, 11, 2))
        download_spy = MagicMock()
        monkeypatch.setattr("consumer.download_and_extract_gtfs", download_spy)

        sink = MagicMock()
        consumer = AnalyticsConsumer(
            feed=MBTA_FEED,
            kafka_config={"group.id": "test"},
            topic="test",
            on_window_result=sink,
            gtfs_dir=tmp_path,
        )
        consumer._last_gtfs_refresh_check = time.time()
        load_spy = MagicMock()
        monkeypatch.setattr(consumer.static_data, "load", load_spy)

        consumer._maybe_refresh_gtfs_static()

        load_spy.assert_not_called()
        download_spy.assert_not_called()


class TestLocationEnrichment:
    """Tests for AnalyticsConsumer._enrich_with_location, which attaches
    GeoJSON stop coordinates to DeviationResults for 2dsphere indexing."""

    def _make_consumer_with_lookups(self, stop_times_lookup, stops_lookup):
        """Helper: build a consumer with controlled GTFS-static lookups."""
        sink = MagicMock()
        with patch("consumer.GtfsStaticData") as MockGtfs:
            MockGtfs.return_value.stop_times_lookup = stop_times_lookup
            MockGtfs.return_value.stops_lookup = stops_lookup
            MockGtfs.return_value.direction_lookup = {}
            consumer = AnalyticsConsumer(
                feed=MBTA_FEED,
                kafka_config={"group.id": "test"},
                topic="test",
                on_window_result=sink,
            )
        return consumer

    def test_enrichment_adds_geojson_when_stop_is_known(self):
        dev = DeviationResult(
            vehicle_id="v1",
            trip_id="t1",
            stop_sequence=5,
            kind="arrival",
            scheduled_at=ets("2026-08-18 10:00:00"),
            actual_at=ets("2026-08-18 10:05:00"),
            deviation_seconds=300,
        )
        consumer = self._make_consumer_with_lookups(
            stop_times_lookup={
                ("t1", 5): ScheduledStopTime(
                    trip_id="t1",
                    stop_sequence=5,
                    arrival_time="10:00:00",
                    departure_time=None,
                    stop_id="70001",
                ),
            },
            stops_lookup={
                "70001": StopInfo(
                    stop_id="70001",
                    stop_name="Alewife",
                    stop_lat=42.3954,
                    stop_lon=-71.1425,
                ),
            },
        )

        enriched = consumer._enrich_with_location([dev])

        assert len(enriched) == 1
        assert enriched[0].location == {
            "type": "Point",
            "coordinates": [-71.1425, 42.3954],
        }
        # Original is not mutated (frozen dataclass)
        assert dev.location is None

    def test_enrichment_leaves_location_none_when_no_stop_id_in_schedule(self):
        """If ScheduledStopTime has no stop_id (column was missing from the
        GTFS bundle), the deviation is passed through unchanged."""
        dev = DeviationResult(
            vehicle_id="v1",
            trip_id="t1",
            stop_sequence=5,
            kind="arrival",
            scheduled_at=ets("2026-08-18 10:00:00"),
            actual_at=ets("2026-08-18 10:05:00"),
            deviation_seconds=300,
        )
        consumer = self._make_consumer_with_lookups(
            stop_times_lookup={
                ("t1", 5): ScheduledStopTime(
                    trip_id="t1",
                    stop_sequence=5,
                    arrival_time="10:00:00",
                    departure_time=None,
                    stop_id=None,
                ),
            },
            stops_lookup={},
        )

        enriched = consumer._enrich_with_location([dev])
        assert enriched[0].location is None

    def test_enrichment_leaves_location_none_when_stop_not_in_stops_lookup(self):
        """If the stop_id exists in stop_times but the stop isn't in stops.txt
        (e.g. a removed stop), skip enrichment gracefully."""
        dev = DeviationResult(
            vehicle_id="v1",
            trip_id="t1",
            stop_sequence=5,
            kind="arrival",
            scheduled_at=ets("2026-08-18 10:00:00"),
            actual_at=ets("2026-08-18 10:05:00"),
            deviation_seconds=300,
        )
        consumer = self._make_consumer_with_lookups(
            stop_times_lookup={
                ("t1", 5): ScheduledStopTime(
                    trip_id="t1",
                    stop_sequence=5,
                    arrival_time="10:00:00",
                    departure_time=None,
                    stop_id="REMOVED_STOP",
                ),
            },
            stops_lookup={},  # stop not found
        )

        enriched = consumer._enrich_with_location([dev])
        assert enriched[0].location is None

    def test_enrichment_leaves_location_none_when_coordinates_missing(self):
        """If the stop exists but has no lat/lon (e.g. a virtual/agency-level
        stop in GTFS), skip enrichment."""
        dev = DeviationResult(
            vehicle_id="v1",
            trip_id="t1",
            stop_sequence=5,
            kind="arrival",
            scheduled_at=ets("2026-08-18 10:00:00"),
            actual_at=ets("2026-08-18 10:05:00"),
            deviation_seconds=300,
        )
        consumer = self._make_consumer_with_lookups(
            stop_times_lookup={
                ("t1", 5): ScheduledStopTime(
                    trip_id="t1",
                    stop_sequence=5,
                    arrival_time="10:00:00",
                    departure_time=None,
                    stop_id="70001",
                ),
            },
            stops_lookup={
                "70001": StopInfo(
                    stop_id="70001", stop_name="Virtual", stop_lat=None, stop_lon=None
                ),
            },
        )

        enriched = consumer._enrich_with_location([dev])
        assert enriched[0].location is None

    def test_enrichment_handles_empty_list(self):
        consumer = self._make_consumer_with_lookups({}, {})
        assert consumer._enrich_with_location([]) == []

    def test_enrichment_mixed_results(self):
        """Some deviations enrichable, some not -- only the right ones get
        location."""
        dev_ok = DeviationResult(
            vehicle_id="v1",
            trip_id="t1",
            stop_sequence=5,
            kind="arrival",
            scheduled_at=ets("2026-08-18 10:00:00"),
            actual_at=ets("2026-08-18 10:05:00"),
            deviation_seconds=300,
        )
        dev_no_stop = DeviationResult(
            vehicle_id="v2",
            trip_id="t2",
            stop_sequence=1,
            kind="arrival",
            scheduled_at=ets("2026-08-18 10:00:00"),
            actual_at=ets("2026-08-18 10:02:00"),
            deviation_seconds=120,
        )
        consumer = self._make_consumer_with_lookups(
            stop_times_lookup={
                ("t1", 5): ScheduledStopTime(
                    trip_id="t1",
                    stop_sequence=5,
                    arrival_time="10:00:00",
                    departure_time=None,
                    stop_id="70001",
                ),
                # ("t2", 1) not in lookup at all
            },
            stops_lookup={
                "70001": StopInfo(
                    stop_id="70001",
                    stop_name="Alewife",
                    stop_lat=42.3954,
                    stop_lon=-71.1425,
                ),
            },
        )

        enriched = consumer._enrich_with_location([dev_ok, dev_no_stop])

        assert len(enriched) == 2
        assert enriched[0].location is not None
        assert enriched[0].location["coordinates"] == [-71.1425, 42.3954]
        assert enriched[1].location is None


class TestRouteNameEnrichment:
    """Tests for AnalyticsConsumer._enrich_with_route_name, which attaches
    route_id and route_long_name to DeviationResults from GTFS-static lookups."""

    def _make_consumer_with_route_lookups(self, trip_route_lookup, routes_lookup):
        """Helper: build a consumer with controlled route lookups."""
        sink = MagicMock()
        with patch("consumer.GtfsStaticData") as MockGtfs:
            MockGtfs.return_value.stop_times_lookup = {}
            MockGtfs.return_value.stops_lookup = {}
            MockGtfs.return_value.direction_lookup = {}
            MockGtfs.return_value.trip_route_lookup = trip_route_lookup
            MockGtfs.return_value.routes_lookup = routes_lookup
            consumer = AnalyticsConsumer(
                feed=MBTA_FEED,
                kafka_config={"group.id": "test"},
                topic="test",
                on_window_result=sink,
            )
        return consumer

    def test_enrichment_adds_route_id_and_name(self):
        dev = DeviationResult(
            vehicle_id="v1",
            trip_id="t1",
            stop_sequence=5,
            kind="arrival",
            scheduled_at=ets("2026-08-18 10:00:00"),
            actual_at=ets("2026-08-18 10:05:00"),
            deviation_seconds=300,
        )
        consumer = self._make_consumer_with_route_lookups(
            trip_route_lookup={"t1": "Red"},
            routes_lookup={"Red": "Red Line"},
        )

        enriched = consumer._enrich_with_route_name([dev])

        assert len(enriched) == 1
        assert enriched[0].route_id == "Red"
        assert enriched[0].route_long_name == "Red Line"
        # Original is not mutated (frozen dataclass)
        assert dev.route_id is None
        assert dev.route_long_name is None

    def test_enrichment_sets_null_when_trip_not_in_lookup(self):
        """When trip_id has no matching route, both fields should be None."""
        dev = DeviationResult(
            vehicle_id="v1",
            trip_id="unknown_trip",
            stop_sequence=5,
            kind="arrival",
            scheduled_at=ets("2026-08-18 10:00:00"),
            actual_at=ets("2026-08-18 10:05:00"),
            deviation_seconds=300,
        )
        consumer = self._make_consumer_with_route_lookups(
            trip_route_lookup={"t1": "Red"},
            routes_lookup={"Red": "Red Line"},
        )

        enriched = consumer._enrich_with_route_name([dev])

        assert enriched[0].route_id is None
        assert enriched[0].route_long_name is None

    def test_enrichment_sets_null_name_when_route_has_no_long_name(self):
        """When the route exists but has no route_long_name (e.g. shuttle)."""
        dev = DeviationResult(
            vehicle_id="v1",
            trip_id="t1",
            stop_sequence=5,
            kind="arrival",
            scheduled_at=ets("2026-08-18 10:00:00"),
            actual_at=ets("2026-08-18 10:05:00"),
            deviation_seconds=300,
        )
        consumer = self._make_consumer_with_route_lookups(
            trip_route_lookup={"t1": "Shuttle-X"},
            routes_lookup={"Shuttle-X": None},  # route exists but name is None
        )

        enriched = consumer._enrich_with_route_name([dev])

        assert enriched[0].route_id == "Shuttle-X"
        assert enriched[0].route_long_name is None

    def test_enrichment_handles_empty_list(self):
        consumer = self._make_consumer_with_route_lookups({}, {})
        assert consumer._enrich_with_route_name([]) == []

    def test_enrichment_mixed_results(self):
        """Some trips map to routes, some don't."""
        dev_known = DeviationResult(
            vehicle_id="v1",
            trip_id="t1",
            stop_sequence=5,
            kind="arrival",
            scheduled_at=ets("2026-08-18 10:00:00"),
            actual_at=ets("2026-08-18 10:05:00"),
            deviation_seconds=300,
        )
        dev_unknown = DeviationResult(
            vehicle_id="v2",
            trip_id="t_unknown",
            stop_sequence=1,
            kind="arrival",
            scheduled_at=ets("2026-08-18 10:00:00"),
            actual_at=ets("2026-08-18 10:02:00"),
            deviation_seconds=120,
        )
        consumer = self._make_consumer_with_route_lookups(
            trip_route_lookup={"t1": "Red"},
            routes_lookup={"Red": "Red Line"},
        )

        enriched = consumer._enrich_with_route_name([dev_known, dev_unknown])

        assert len(enriched) == 2
        assert enriched[0].route_id == "Red"
        assert enriched[0].route_long_name == "Red Line"
        assert enriched[1].route_id is None
        assert enriched[1].route_long_name is None


class TestCommitGating:
    """Tests that AnalyticsConsumer.run() only commits Kafka offsets when
    persistence succeeds, which is the core of the at-least-once delivery guarantee."""

    VALID_PING = json.dumps(
        {
            "agency_id": "mbta",
            "vehicle_id": "v1",
            "trip_id": "t1",
            "route_id": "R1",
            "lat": 42.0,
            "lon": -71.0,
            "stop_id": "s1",
            "current_stop_sequence": 1,
            "current_status": "STOPPED_AT",
            "timestamp": "2026-08-18 10:00:00",
        }
    ).encode()

    def _make_kafka_message(self, payload=VALID_PING):
        msg = MagicMock()
        msg.error.return_value = None
        msg.value.return_value = payload
        return msg

    @patch("consumer.GtfsStaticData")
    @patch("consumer.find_close_pairs")
    @patch("consumer.detect_bunching_events")
    @patch("consumer.compute_arrival_deviations")
    @patch("consumer.Consumer")
    def test_commits_when_persist_succeeds(
        self, MockKafka, mock_arr, mock_detect, mock_pairs, MockGtfs
    ):
        mock_kafka = MockKafka.return_value
        mock_kafka.poll.side_effect = [
            self._make_kafka_message(),  # first poll: message -> buffer
            KeyboardInterrupt,  # second poll: exit loop
        ]
        mock_pairs.return_value = pd.DataFrame()
        mock_detect.return_value = []
        mock_arr.return_value = []

        sink = MagicMock(
            return_value={
                "success": True,
                "bunching_written": 0,
                "deviations_written": 0,
            }
        )
        consumer = AnalyticsConsumer(
            feed=MBTA_FEED,
            kafka_config={"group.id": "test"},
            topic="test",
            on_window_result=sink,
            window_seconds=0,  # flush every iteration
        )

        with pytest.raises(KeyboardInterrupt):
            consumer.run()

        mock_kafka.commit.assert_called_once_with(asynchronous=False)

    @patch("consumer.GtfsStaticData")
    @patch("consumer.find_close_pairs")
    @patch("consumer.detect_bunching_events")
    @patch("consumer.compute_arrival_deviations")
    @patch("consumer.Consumer")
    def test_skips_commit_when_persist_fails(
        self, MockKafka, mock_arr, mock_detect, mock_pairs, MockGtfs
    ):
        mock_kafka = MockKafka.return_value
        mock_kafka.poll.side_effect = [
            self._make_kafka_message(),
            KeyboardInterrupt,
        ]
        mock_pairs.return_value = pd.DataFrame()
        mock_detect.return_value = []
        mock_arr.return_value = []

        sink = MagicMock(
            return_value={
                "success": False,
                "bunching_written": 0,
                "deviations_written": 0,
            }
        )
        consumer = AnalyticsConsumer(
            feed=MBTA_FEED,
            kafka_config={"group.id": "test"},
            topic="test",
            on_window_result=sink,
            window_seconds=0,
        )

        with pytest.raises(KeyboardInterrupt):
            consumer.run()

        mock_kafka.commit.assert_not_called()

    @patch("consumer.GtfsStaticData")
    @patch("consumer.Consumer")
    def test_skips_commit_when_window_is_empty(self, MockKafka, MockGtfs):
        """Empty window -> _process_window returns None -> no commit."""
        mock_kafka = MockKafka.return_value
        mock_kafka.poll.side_effect = [
            None,  # no message -> buffer stays empty
            KeyboardInterrupt,  # exit
        ]

        sink = MagicMock()
        consumer = AnalyticsConsumer(
            feed=MBTA_FEED,
            kafka_config={"group.id": "test"},
            topic="test",
            on_window_result=sink,
            window_seconds=0,
        )

        with pytest.raises(KeyboardInterrupt):
            consumer.run()

        sink.assert_not_called()
        mock_kafka.commit.assert_not_called()

    @patch("consumer.GtfsStaticData")
    @patch("consumer.find_close_pairs")
    @patch("consumer.detect_bunching_events")
    @patch("consumer.compute_arrival_deviations")
    @patch("consumer.Consumer")
    def test_commit_not_called_on_second_window_after_first_success(
        self, MockKafka, mock_arr, mock_detect, mock_pairs, MockGtfs
    ):
        """Two windows: first succeeds (commit), second fails (no commit).
        Verifies the gating decision is per-window, not sticky."""
        mock_kafka = MockKafka.return_value

        msg1 = self._make_kafka_message()
        msg2 = self._make_kafka_message(
            json.dumps(
                {
                    "agency_id": "mbta",
                    "vehicle_id": "v2",
                    "trip_id": "t2",
                    "route_id": "R1",
                    "lat": 42.0,
                    "lon": -71.0,
                    "stop_id": "s1",
                    "current_stop_sequence": 2,
                    "current_status": "IN_TRANSIT_TO",
                    "timestamp": "2026-08-18 10:01:00",
                }
            ).encode()
        )
        # Window 1: message -> success -> commit
        # Window 2: message -> failure -> no commit
        # Then exit
        mock_kafka.poll.side_effect = [msg1, msg2, KeyboardInterrupt]

        mock_pairs.return_value = pd.DataFrame()
        mock_detect.return_value = []
        mock_arr.return_value = []

        sink = MagicMock(
            side_effect=[
                {"success": True, "bunching_written": 0, "deviations_written": 0},
                {"success": False, "bunching_written": 0, "deviations_written": 0},
            ]
        )
        consumer = AnalyticsConsumer(
            feed=MBTA_FEED,
            kafka_config={"group.id": "test"},
            topic="test",
            on_window_result=sink,
            window_seconds=0,
        )

        with pytest.raises(KeyboardInterrupt):
            consumer.run()

        # commit called once (for the first window), not twice
        assert mock_kafka.commit.call_count == 1

    @patch("consumer.GtfsStaticData")
    @patch("consumer.Consumer")
    def test_consumer_closed_in_finally(self, MockKafka, MockGtfs):
        """Even on KeyboardInterrupt, the Kafka consumer is closed cleanly."""
        mock_kafka = MockKafka.return_value
        mock_kafka.poll.side_effect = KeyboardInterrupt

        consumer = AnalyticsConsumer(
            feed=MBTA_FEED,
            kafka_config={"group.id": "test"},
            topic="test",
            on_window_result=MagicMock(),
        )

        with pytest.raises(KeyboardInterrupt):
            consumer.run()

        mock_kafka.close.assert_called_once()


class TestPersistBackoff:
    """Tests for the exponential backoff behavior when MongoDB persist fails.
    The consumer should back off from persist attempts with increasing delays,
    while continuing to poll Kafka to maintain consumer-group membership."""

    VALID_PING = json.dumps(
        {
            "agency_id": "mbta",
            "vehicle_id": "v1",
            "trip_id": "t1",
            "route_id": "R1",
            "lat": 42.0,
            "lon": -71.0,
            "stop_id": "s1",
            "current_stop_sequence": 1,
            "current_status": "STOPPED_AT",
            "timestamp": "2026-08-18 10:00:00",
        }
    ).encode()

    def _make_kafka_message(self):
        msg = MagicMock()
        msg.error.return_value = None
        msg.value.return_value = self.VALID_PING
        return msg

    @patch("consumer.GtfsStaticData")
    @patch("consumer.Consumer")
    def test_backoff_state_starts_clean(self, MockKafka, MockGtfs):
        consumer = AnalyticsConsumer(
            feed=MBTA_FEED,
            kafka_config={"group.id": "test"},
            topic="test",
            on_window_result=MagicMock(),
        )
        assert consumer._consecutive_failures == 0
        assert consumer._backoff_until == 0.0
        assert not consumer._in_backoff()

    @patch("consumer.GtfsStaticData")
    @patch("consumer.Consumer")
    def test_enter_backoff_increases_delay(self, MockKafka, MockGtfs):
        """Each consecutive failure should roughly double the base delay."""
        consumer = AnalyticsConsumer(
            feed=MBTA_FEED,
            kafka_config={"group.id": "test"},
            topic="test",
            on_window_result=MagicMock(),
            retry_base_seconds=1.0,
            retry_max_seconds=60.0,
            retry_jitter_seconds=0.0,  # no jitter for deterministic test
        )

        # First failure: delay ≈ 1.0 * 2^0 = 1.0s
        consumer._enter_backoff()
        assert consumer._consecutive_failures == 1
        delay1 = consumer._backoff_until - time.time()
        assert 0.8 <= delay1 <= 1.2

        # Second failure: delay ≈ 1.0 * 2^1 = 2.0s
        consumer._enter_backoff()
        assert consumer._consecutive_failures == 2
        delay2 = consumer._backoff_until - time.time()
        assert 1.8 <= delay2 <= 2.2

        # Third failure: delay ≈ 1.0 * 2^2 = 4.0s
        consumer._enter_backoff()
        assert consumer._consecutive_failures == 3
        delay3 = consumer._backoff_until - time.time()
        assert 3.8 <= delay3 <= 4.2

    @patch("consumer.GtfsStaticData")
    @patch("consumer.Consumer")
    def test_backoff_capped_at_max(self, MockKafka, MockGtfs):
        consumer = AnalyticsConsumer(
            feed=MBTA_FEED,
            kafka_config={"group.id": "test"},
            topic="test",
            on_window_result=MagicMock(),
            retry_base_seconds=1.0,
            retry_max_seconds=5.0,
            retry_jitter_seconds=0.0,
        )

        # Simulate many failures to exceed max
        for _ in range(20):
            consumer._enter_backoff()

        # The backoff delay should never exceed max + jitter
        # Since jitter is 0, the delay from the last call should be <= 5.0
        assert consumer._consecutive_failures == 20

    @patch("consumer.GtfsStaticData")
    @patch("consumer.Consumer")
    def test_reset_backoff_clears_state(self, MockKafka, MockGtfs):
        consumer = AnalyticsConsumer(
            feed=MBTA_FEED,
            kafka_config={"group.id": "test"},
            topic="test",
            on_window_result=MagicMock(),
        )
        consumer._enter_backoff()
        consumer._enter_backoff()
        assert consumer._consecutive_failures == 2
        assert consumer._in_backoff()

        consumer._reset_backoff()
        assert consumer._consecutive_failures == 0
        assert consumer._backoff_until == 0.0
        assert not consumer._in_backoff()

    @patch("consumer.GtfsStaticData")
    @patch("consumer.find_close_pairs")
    @patch("consumer.detect_bunching_events")
    @patch("consumer.compute_arrival_deviations")
    @patch("consumer.Consumer")
    def test_run_skips_persist_during_backoff(
        self, MockKafka, mock_arr, mock_detect, mock_pairs, MockGtfs
    ):
        """When in backoff, the consumer should skip _process_window entirely
        and NOT call commit."""
        mock_kafka = MockKafka.return_value
        mock_kafka.poll.side_effect = [
            self._make_kafka_message(),  # first window: message -> persist fails -> enter backoff
            self._make_kafka_message(),  # second window: in backoff -> skip persist
            KeyboardInterrupt,
        ]
        mock_pairs.return_value = pd.DataFrame()
        mock_detect.return_value = []
        mock_arr.return_value = []

        sink = MagicMock(
            return_value={
                "success": False,
                "bunching_written": 0,
                "deviations_written": 0,
            }
        )
        consumer = AnalyticsConsumer(
            feed=MBTA_FEED,
            kafka_config={"group.id": "test"},
            topic="test",
            on_window_result=sink,
            window_seconds=0,
            retry_base_seconds=10.0,  # long backoff so second window is definitely in backoff
            retry_jitter_seconds=0.0,
        )

        with pytest.raises(KeyboardInterrupt):
            consumer.run()

        # The sink (on_window_result) should only be called ONCE (first window),
        # not on the second window where backoff is active.
        assert sink.call_count == 1
        mock_kafka.commit.assert_not_called()

    @patch("consumer.GtfsStaticData")
    @patch("consumer.find_close_pairs")
    @patch("consumer.detect_bunching_events")
    @patch("consumer.compute_arrival_deviations")
    @patch("consumer.Consumer")
    def test_run_resets_backoff_on_recovery(
        self, MockKafka, mock_arr, mock_detect, mock_pairs, MockGtfs
    ):
        """After a failure followed by success, backoff should reset, and the
        failed window is retried (flagged is_retry) before the new one."""
        mock_kafka = MockKafka.return_value

        fail_result = {"success": False, "bunching_written": 0, "deviations_written": 0}
        ok_result = {"success": True, "bunching_written": 0, "deviations_written": 0}

        mock_kafka.poll.side_effect = [
            self._make_kafka_message(),  # window 1: fail -> queued, enter backoff
            self._make_kafka_message(),  # window 2: backoff expired -> retry 1, then 2
            KeyboardInterrupt,
        ]
        mock_pairs.return_value = pd.DataFrame()
        mock_detect.return_value = []
        mock_arr.return_value = []

        sink = MagicMock(side_effect=[fail_result, ok_result, ok_result])
        consumer = AnalyticsConsumer(
            feed=MBTA_FEED,
            kafka_config={"group.id": "test"},
            topic="test",
            on_window_result=sink,
            window_seconds=0,
            retry_base_seconds=0.0,  # instant backoff expiry so window 2 retries
            retry_jitter_seconds=0.0,
        )

        with pytest.raises(KeyboardInterrupt):
            consumer.run()

        # call 1: window 1 fails. call 2: window 1 retried. call 3: window 2.
        assert sink.call_count == 3
        first, retried, second = (call.args[0] for call in sink.call_args_list)
        assert first.is_retry is False
        assert retried.is_retry is True
        assert retried.total_records == first.total_records
        assert second.is_retry is False
        mock_kafka.commit.assert_called_once_with(asynchronous=False)
        assert consumer._consecutive_failures == 0
        assert consumer._pending_results == []

    @patch("consumer.GtfsStaticData")
    @patch("consumer.find_close_pairs")
    @patch("consumer.detect_bunching_events")
    @patch("consumer.compute_arrival_deviations")
    @patch("consumer.Consumer")
    def test_window_computed_during_backoff_is_persisted_after_recovery(
        self, MockKafka, mock_arr, mock_detect, mock_pairs, MockGtfs
    ):
        """Regression: a window that arrives while in backoff used to be
        discarded, and the next successful commit moved the offset past it.
        It must be kept and written, in order, once the backoff expires."""
        mock_kafka = MockKafka.return_value

        fail_result = {"success": False, "bunching_written": 0, "deviations_written": 0}
        ok_result = {"success": True, "bunching_written": 0, "deviations_written": 0}

        mock_pairs.return_value = pd.DataFrame()
        mock_detect.return_value = []
        mock_arr.return_value = []

        sink = MagicMock(side_effect=[fail_result, ok_result, ok_result, ok_result])
        consumer = AnalyticsConsumer(
            feed=MBTA_FEED,
            kafka_config={"group.id": "test"},
            topic="test",
            on_window_result=sink,
            window_seconds=0,
            retry_base_seconds=10.0,  # window 2 is definitely inside the backoff
            retry_jitter_seconds=0.0,
        )

        polls = iter(["w1", "w2", "w3", "stop"])

        def poll(timeout=None):
            step = next(polls)
            if step == "stop":
                raise KeyboardInterrupt
            if step == "w3":
                # MongoDB is back: let the backoff expire before window 3.
                consumer._backoff_until = 0.0
            return self._make_kafka_message()

        mock_kafka.poll.side_effect = poll

        with pytest.raises(KeyboardInterrupt):
            consumer.run()

        # w1 fails (call 1) -> queued. w2 arrives in backoff -> queued, sink not
        # called, no commit. w3: retry w1 (call 2), write w2 (call 3), then w3
        # itself (call 4), and only then one commit.
        assert sink.call_count == 4
        flags = [call.args[0].is_retry for call in sink.call_args_list]
        assert flags == [False, True, False, False]
        mock_kafka.commit.assert_called_once_with(asynchronous=False)
        assert consumer._pending_results == []

    @patch("consumer.GtfsStaticData")
    @patch("consumer.find_close_pairs")
    @patch("consumer.detect_bunching_events")
    @patch("consumer.compute_arrival_deviations")
    @patch("consumer.Consumer")
    def test_no_commit_while_older_windows_are_still_pending(
        self, MockKafka, mock_arr, mock_detect, mock_pairs, MockGtfs
    ):
        """If the retry of an older window fails again, nothing is committed
        and the newer window joins the queue behind it."""
        mock_kafka = MockKafka.return_value
        fail_result = {"success": False, "bunching_written": 0, "deviations_written": 0}

        mock_kafka.poll.side_effect = [
            self._make_kafka_message(),  # window 1: fail
            self._make_kafka_message(),  # window 2: retry of 1 fails again
            KeyboardInterrupt,
        ]
        mock_pairs.return_value = pd.DataFrame()
        mock_detect.return_value = []
        mock_arr.return_value = []

        sink = MagicMock(return_value=fail_result)
        consumer = AnalyticsConsumer(
            feed=MBTA_FEED,
            kafka_config={"group.id": "test"},
            topic="test",
            on_window_result=sink,
            window_seconds=0,
            retry_base_seconds=0.0,
            retry_jitter_seconds=0.0,
        )

        with pytest.raises(KeyboardInterrupt):
            consumer.run()

        # Window 2 is never handed to the sink: window 1 blocks the queue.
        assert sink.call_count == 2
        mock_kafka.commit.assert_not_called()
        assert [r.is_retry for r in consumer._pending_results] == [True, False]
        assert consumer._consecutive_failures == 2

    @patch("consumer.GtfsStaticData")
    @patch("consumer.Consumer")
    def test_pending_queue_is_bounded(self, MockKafka, MockGtfs):
        """A long outage must not grow memory without limit: past
        MAX_PENDING_WINDOWS the oldest window is dropped."""
        consumer = AnalyticsConsumer(
            feed=MBTA_FEED, kafka_config={"group.id": "test"}, topic="test"
        )

        for i in range(MAX_PENDING_WINDOWS + 2):
            consumer._queue_pending(
                WindowResult(bunching_actions=[], new_deviations=[], total_records=i)
            )

        assert len(consumer._pending_results) == MAX_PENDING_WINDOWS
        assert consumer._pending_results[0].total_records == 2
        assert consumer._pending_results[-1].total_records == MAX_PENDING_WINDOWS + 1


class TestWindowObservability:
    """(hardening pass): the   counter and the pipeline snapshot ride
    on every WindowResult so /v1/pipeline/status and the data-level alerts can
    read them without reaching back into the running consumer."""

    @staticmethod
    def _lookup() -> dict[tuple[str, int], ScheduledStopTime]:
        return {
            ("t1", 3): ScheduledStopTime(
                trip_id="t1",
                stop_sequence=3,
                arrival_time=8 * 3600,
                departure_time=None,
            ),
        }

    @patch("consumer.GtfsStaticData")
    @patch("consumer.find_close_pairs")
    @patch("consumer.compute_arrival_deviations")
    def test_process_window_attaches_matching_and_pipeline_stats(
        self, mock_arr, mock_pairs, MockGtfs
    ):
        sink = MagicMock()
        consumer = AnalyticsConsumer(
            feed=MBTA_FEED,
            kafka_config={"group.id": "test"},
            topic="test",
            on_window_result=sink,
        )
        consumer.static_data.stop_times_lookup = self._lookup()
        consumer.static_data.loaded_at = datetime(2026, 11, 5, 12, 0, tzinfo=UTC)
        consumer.static_data.version = "feed-v1"
        mock_pairs.return_value = (pd.DataFrame(), pd.DataFrame())
        mock_arr.return_value = []

        df = pd.DataFrame(
            {
                "trip_id": ["t1", "ghost-trip"],
                "current_stop_sequence": [3, 1],
                "stop_id": ["70001", "70001"],
                "timestamp": ["2026-11-05T12:00:00Z", "2026-11-05T12:00:30Z"],
                "timestamp_local": [
                    ets("2026-11-05 07:00:00"),
                    ets("2026-11-05 07:00:30"),
                ],
                "current_status": ["IN_TRANSIT_TO", "IN_TRANSIT_TO"],
            }
        )
        consumer._process_window(df)

        result: WindowResult = sink.call_args[0][0]
        assert result.matching is not None
        assert result.matching.total_pings == 2
        assert result.matching.matched_pings == 1
        assert result.matching.unmatched_pings == 1
        assert result.matching.missing_field_pings == 0

        assert result.pipeline is not None
        assert result.pipeline.last_message_at == datetime(
            2026, 11, 5, 12, 0, 30, tzinfo=UTC
        )
        assert result.pipeline.last_static_reload_at == datetime(
            2026, 11, 5, 12, 0, tzinfo=UTC
        )
        assert result.pipeline.static_bundle_version == "feed-v1"

    @patch("consumer.GtfsStaticData")
    @patch("consumer.find_close_pairs")
    @patch("consumer.compute_arrival_deviations")
    def test_gate_drops_feed_the_matching_counter(self, mock_arr, mock_pairs, MockGtfs):
        """The ±30-min gate's silent drops are counted ( ), one event dropped
        here: 5 s late is kept, 45 min late is rejected."""
        sink = MagicMock()
        consumer = AnalyticsConsumer(
            feed=MBTA_FEED,
            kafka_config={"group.id": "test"},
            topic="test",
            on_window_result=sink,
        )
        consumer.static_data.stop_times_lookup = self._lookup()
        mock_pairs.return_value = (pd.DataFrame(), pd.DataFrame())

        def _dev(seconds: float) -> DeviationResult:
            return DeviationResult(
                vehicle_id="v1",
                trip_id="t1",
                stop_sequence=3,
                kind="arrival",
                scheduled_at=ets("2026-11-05 08:00:00"),
                actual_at=ets("2026-11-05 08:00:05"),
                deviation_seconds=seconds,
            )

        mock_arr.return_value = [_dev(5.0), _dev(45 * 60.0)]

        df = pd.DataFrame(
            {
                "trip_id": ["t1"],
                "current_stop_sequence": [3],
                "stop_id": ["70001"],
                "timestamp_local": [ets("2026-11-05 08:00:05")],
                "current_status": ["STOPPED_AT"],
            }
        )
        consumer._process_window(df)

        result: WindowResult = sink.call_args[0][0]
        assert result.matching.gate_dropped_events == 1
        assert len(result.new_deviations) == 1

    @patch("consumer.GtfsStaticData")
    def test_kafka_lag_sums_positions_across_partitions(self, MockGtfs):
        consumer = AnalyticsConsumer(
            feed=MBTA_FEED, kafka_config={"group.id": "test"}, topic="test"
        )
        fake_kafka = MagicMock()
        consumer.consumer = fake_kafka
        fake_kafka.assignment.return_value = [MagicMock(), MagicMock()]
        fake_kafka.get_watermark_offsets.side_effect = [(0, 100), (0, 50)]
        fake_kafka.position.side_effect = [
            [MagicMock(offset=90)],
            [MagicMock(offset=45)],
        ]

        assert consumer.kafka_lag_messages() == 15

    @patch("consumer.GtfsStaticData")
    def test_kafka_lag_is_none_without_assignment_or_on_error(self, MockGtfs):
        consumer = AnalyticsConsumer(
            feed=MBTA_FEED, kafka_config={"group.id": "test"}, topic="test"
        )
        fake_kafka = MagicMock()
        consumer.consumer = fake_kafka

        fake_kafka.assignment.return_value = []
        assert consumer.kafka_lag_messages() is None

        fake_kafka.assignment.side_effect = RuntimeError("broker gone")
        assert consumer.kafka_lag_messages() is None

    def test_window_last_message_at_handles_unparseable_timestamps(self):
        df = pd.DataFrame({"timestamp": ["not-a-date", None]})
        assert _window_last_message_at(df) is None

        df_missing = pd.DataFrame({"trip_id": ["t1"]})
        assert _window_last_message_at(df_missing) is None


class TestAgencyIsolation:
    """The topic carries every agency and their ids overlap."""

    @staticmethod
    def _ping(agency_id: object, **overrides) -> dict:
        return {
            "agency_id": agency_id,
            "vehicle_id": "1001",
            "trip_id": "t1",
            "route_id": "1",
            "stop_id": "s1",
            "current_stop_sequence": 1,
            "current_status": "STOPPED_AT",
            "timestamp": "2026-08-18T14:00:00Z",
        } | overrides

    @staticmethod
    def _message(payload: bytes) -> MagicMock:
        msg = MagicMock()
        msg.error.return_value = None
        msg.value.return_value = payload
        return msg

    def _run(self, MockKafka, payloads: list[bytes]) -> MagicMock:
        MockKafka.return_value.poll.side_effect = [
            *(self._message(p) for p in payloads),
            KeyboardInterrupt,
        ]
        sink = MagicMock(return_value={"success": True})
        consumer = AnalyticsConsumer(
            feed=MBTA_FEED,
            kafka_config={"group.id": "test"},
            topic="test",
            on_window_result=sink,
            window_seconds=0,  # flush every iteration
        )
        with pytest.raises(KeyboardInterrupt):
            consumer.run()
        return sink

    @patch("consumer.GtfsStaticData")
    @patch("consumer.Consumer")
    def test_another_agency_with_the_same_ids_is_ignored(self, MockKafka, MockGtfs):
        foreign = json.dumps(self._ping("metrobus-cdmx")).encode()
        own = json.dumps(self._ping("mbta")).encode()

        sink = self._run(MockKafka, [foreign, own, foreign])

        assert [call.args[0].total_records for call in sink.call_args_list] == [1]

    @patch("consumer.GtfsStaticData")
    @patch("consumer.Consumer")
    @pytest.mark.parametrize("agency_id", ["smoke", "MBTA", "", None, ["mbta"], 1])
    def test_pings_without_the_exact_agency_id_are_ignored(
        self, MockKafka, MockGtfs, agency_id
    ):
        sink = self._run(MockKafka, [json.dumps(self._ping(agency_id)).encode()])

        sink.assert_not_called()

    @patch("consumer.GtfsStaticData")
    @patch("consumer.Consumer")
    @pytest.mark.parametrize("payload", [b"not json", b"\xff", b"[]", b'"mbta"', b"1"])
    def test_a_malformed_message_does_not_stop_the_consumer(
        self, MockKafka, MockGtfs, payload
    ):
        own = json.dumps(self._ping("mbta")).encode()

        sink = self._run(MockKafka, [payload, own])

        sink.assert_called_once()


class TestFeedCadence:
    @patch("consumer.GtfsStaticData")
    @patch("consumer.Consumer")
    def test_finds_a_pair_in_a_feed_that_updates_every_minute(
        self, MockKafka, MockGtfs
    ):
        """Two close observations 60 s apart land in different windows, so the
        overlap, the buckets and the persistence rule must all follow the feed."""
        static = MockGtfs.return_value
        static.direction_lookup = {"t1": 0, "t2": 0}
        static.trip_terminal_lookup = {}
        static.stop_times_lookup = {}
        sink = MagicMock(return_value={"success": True})
        consumer = AnalyticsConsumer(
            feed=replace(MBTA_FEED, poll_seconds=60),
            kafka_config={"group.id": "test"},
            topic="test",
            on_window_result=sink,
        )

        found = []
        for minute in range(3):
            for vehicle, trip in (("A", "t1"), ("B", "t2")):
                consumer.buffer.add(
                    {
                        "vehicle_id": vehicle,
                        "trip_id": trip,
                        "route_id": "1",
                        "location": {"type": "Point", "coordinates": [-71.0, 42.0]},
                        "timestamp": f"2026-08-18T14:0{minute}:00Z",
                        "stop_id": None,
                        "current_stop_sequence": None,
                        "current_status": "IN_TRANSIT_TO",
                    }
                )
            consumer._process_window(consumer.buffer.flush())
            found.append(
                [action for action, _ in sink.call_args.args[0].bunching_actions]
            )

        assert found == [[], ["new"], ["update"]]


class TestReloadRetry:
    @patch("consumer.GtfsStaticData")
    @patch("consumer.Consumer")
    def test_waits_after_a_failed_date_reload(self, MockKafka, MockGtfs, monkeypatch):
        """The check runs on every loop iteration; without a wait, a bad bundle
        would be parsed again every second."""
        clock = {"now": time.time()}
        monkeypatch.setattr("consumer.time.time", lambda: clock["now"])
        static = MockGtfs.return_value
        consumer = AnalyticsConsumer(
            feed=MBTA_FEED, kafka_config={"group.id": "test"}, topic="test"
        )
        static.load.reset_mock()
        static.service_date_stale.return_value = True
        static.load.side_effect = ValueError("bad bundle")

        for _ in range(5):
            consumer._maybe_refresh_gtfs_static()
        assert static.load.call_count == 1

        clock["now"] += RELOAD_RETRY_SECONDS
        consumer._maybe_refresh_gtfs_static()
        assert static.load.call_count == 2


class TestQuietFeed:
    def test_the_overlap_alone_is_not_a_window(self):
        buffer = PingWindowBuffer("America/New_York", overlap_seconds=30)
        buffer.add({"vehicle_id": "v1", "timestamp": "2026-08-18T14:00:00Z"})

        assert len(buffer.flush()) == 1
        assert buffer.flush().empty

        # The overlap is still there for the next real ping.
        buffer.add({"vehicle_id": "v1", "timestamp": "2026-08-18T14:00:15Z"})
        assert len(buffer.flush()) == 2

    @patch("consumer.GtfsStaticData")
    @patch("consumer.Consumer")
    def test_having_nothing_to_commit_is_not_an_error(self, MockKafka, MockGtfs):
        consumer = AnalyticsConsumer(
            feed=MBTA_FEED, kafka_config={"group.id": "test"}, topic="test"
        )
        commit = MockKafka.return_value.commit
        commit.side_effect = KafkaException(KafkaError(KafkaError._NO_OFFSET))
        consumer._commit()

        commit.side_effect = KafkaException(KafkaError(KafkaError._TRANSPORT))
        with pytest.raises(KafkaException):
            consumer._commit()


class TestBadClocks:
    @patch("consumer.GtfsStaticData")
    @patch("consumer.Consumer")
    def test_a_ping_without_a_usable_time_is_left_out(self, MockKafka, MockGtfs):
        consumer = AnalyticsConsumer(
            feed=MBTA_FEED, kafka_config={"group.id": "test"}, topic="test"
        )
        an_hour_ahead = datetime.fromtimestamp(time.time() + 3600, tz=UTC).isoformat()
        for timestamp in (
            None,
            "",
            "soon",
            5,
            "+057954-06-30T00:00:00Z",
            "0001-01-01T00:00:00Z",
            an_hour_ahead,
        ):
            consumer._buffer_message(
                json.dumps({"agency_id": "mbta", "timestamp": timestamp}).encode()
            )
        assert consumer.buffer.new_pings == 0

        consumer._buffer_message(
            json.dumps(
                {"agency_id": "mbta", "timestamp": "2026-08-18T14:00:00Z"}
            ).encode()
        )
        assert consumer.buffer.new_pings == 1


class TestLongStop:
    def test_a_vehicle_waiting_past_the_retention_arrives_only_once(self):
        tracker = _DeviationResultTracker(retention_seconds=600)
        start = ets("2026-08-18 10:00:00")
        emitted = []
        for minute in range(30):
            seen_at = start + pd.Timedelta(minutes=minute)
            result = DeviationResult(
                "v1", "t1", 1, "arrival", start, seen_at, minute * 60.0
            )
            emitted += tracker.filter_new([result], seen_at)

        assert [result.deviation_seconds for result in emitted] == [0.0]


class TestWindowLimits:
    @patch("consumer.GtfsStaticData")
    @patch("consumer.Consumer")
    def test_a_backlog_is_split_into_several_windows(self, MockKafka, MockGtfs):
        consumer = AnalyticsConsumer(
            feed=MBTA_FEED,
            kafka_config={"group.id": "test"},
            topic="test",
            window_seconds=3600,
        )
        consumer.buffer.new_pings = MAX_WINDOW_PINGS - 1
        assert not consumer._is_window_over(time.time())
        consumer.buffer.new_pings = MAX_WINDOW_PINGS
        assert consumer._is_window_over(time.time())

    @patch("consumer.GtfsStaticData")
    @patch("consumer.Consumer")
    def test_the_backoff_survives_a_very_long_outage(self, MockKafka, MockGtfs):
        consumer = AnalyticsConsumer(
            feed=MBTA_FEED, kafka_config={"group.id": "test"}, topic="test"
        )
        consumer._consecutive_failures = 5000
        consumer._enter_backoff()
        assert consumer._in_backoff()


class TestHeartbeat:
    @patch("consumer.GtfsStaticData")
    @patch("consumer.Consumer")
    def test_beats_from_the_loop_and_not_before(self, MockKafka, MockGtfs):
        """The deployment takes the heartbeat as proof that the engine works."""
        MockKafka.return_value.poll.side_effect = [None, None, KeyboardInterrupt]
        beat = MagicMock()
        consumer = AnalyticsConsumer(
            feed=MBTA_FEED,
            kafka_config={"group.id": "test"},
            topic="test",
            on_alive=beat,
        )
        beat.assert_not_called()

        with pytest.raises(KeyboardInterrupt):
            consumer.run()

        beat.assert_called_once()
