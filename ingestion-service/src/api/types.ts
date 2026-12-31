/**
 * Response types for GET /v1/delays/live.
 * Shapes match the MongoDB documents written by analytics-engine's
 * MetricsWriter, projected into the API response contract.
 */

/** GeoJSON Point — consistent with MongoDB's 2dsphere format. */
export interface GeoJsonPoint {
    type: 'Point';
    coordinates: [number, number]; // [longitude, latitude]
}

/** One schedule deviation entry (arrival or departure). */
export interface DelayEntry {
    vehicle_id: string;
    trip_id: string;
    route_id: string | null;
    route_long_name: string | null;
    direction_id: number | null;
    kind: 'arrival' | 'departure';
    deviation_seconds: number;
    scheduled_at: string; // ISO 8601
    actual_at: string;    // ISO 8601
    location: GeoJsonPoint | null;
}

/** One bunching event — two vehicles too close for too long. */
export interface BunchingEntry {
    route_id: string;
    direction_id: number;
    vehicle_a: string;
    vehicle_b: string;
    start_time: string; // ISO 8601
    end_time: string;   // ISO 8601
    observation_count: number;
    min_distance_meters: number;
}

/** Metadata about the response for debugging / monitoring. */
export interface LiveResponseMeta {
    generated_at: string; // ISO 8601
    delay_count: number;
    bunching_count: number;
}

/** Full response shape for GET /v1/delays/live. */
export interface LiveResponse {
    delays: DelayEntry[];
    bunching: BunchingEntry[];
    meta: LiveResponseMeta;
}

/** Deviation statistics for a single route within the live window. */
export interface RouteDeviationStats {
    count: number;
    avg_seconds: number;
    p95_seconds: number;
    max_seconds: number;
    vehicles_on_time_pct: number;
}

/** Bunching statistics for a single route within the live window. */
export interface RouteBunchingStats {
    active_events: number;
    worst_distance_meters: number | null;
}

/** Full response shape for GET /v1/routes/:id/performance. */
export interface RoutePerformanceResponse {
    route_id: string;
    route_long_name: string | null;
    period: 'current';
    deviation: RouteDeviationStats;
    bunching: RouteBunchingStats;
}

/** One hourly data point in the history trend. */
export interface HourlyDataPoint {
    hour: string;
    avg_deviation: number;
    p95_deviation: number;
    vehicle_count: number;
    on_time_pct: number;
    /** Pairs within 100 m of each other. */
    bunching_events: number;
    /**
     * Vehicles that reached a stop after another one, and how many came in under
     * 25% or over 175% of the scheduled time. Null when it was not measured.
     */
    headway_passages: number | null;
    headway_bunched: number | null;
    headway_gapped: number | null;
}

/** Full response shape for GET /v1/routes/:id/history. */
export interface RouteHistoryResponse {
    route_id: string;
    days: number;
    data_points: HourlyDataPoint[];
}

/** The last hour of one route against the same hour on other days. */
export interface RouteComparison {
    route_id: string;
    route_long_name: string | null;
    /** Average distance from the timetable, early or late. */
    now_seconds: number;
    usual_seconds: number;
    is_worse: boolean;
}

/** Full response shape for GET /v1/routes/comparison. Routes without enough data are left out. */
export interface RouteComparisonResponse {
    generated_at: string;
    is_weekend: boolean;
    routes: RouteComparison[];
}

/**
 * Per-window / cumulative ping-matching counts (the   counter, written by
 * analytics-engine's metrics/schedule_deviation.MatchingStats).
 */
export interface MatchingCounts {
    total_pings: number;
    matched_pings: number;
    missing_field_pings: number;
    unmatched_pings: number;
    gate_dropped_events: number;
    matched_ratio: number | null;
}

/**   counters for the last window and accumulated since process start. */
export interface PipelineMatching {
    last_window: MatchingCounts;
    cumulative: MatchingCounts;
}

/**
 * Full response shape for GET /v1/pipeline/status — the "how would you know
 * if it broke?" endpoint. *_age_seconds fields are computed at read time
 * against `generated_at`, so a stale analytics engine shows up as growing
 * status_age_seconds (and last_message_age_seconds with it).
 */
export interface PipelineStatusResponse {
    generated_at: string;
    reported_at: string;
    status_age_seconds: number | null;
    last_message_at: string | null;
    last_message_age_seconds: number | null;
    consumer_lag_messages: number | null;
    last_static_reload_at: string | null;
    static_bundle_version: string | null;
    window_total_records: number;
    matching: PipelineMatching | null;
    alerts: string[];
}
