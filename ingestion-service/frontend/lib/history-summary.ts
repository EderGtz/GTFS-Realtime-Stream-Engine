/** Totals for one route over the selected range of hourly points. */

import type { HourlyDataPoint } from '../../src/api/types.js';

export interface HistorySummary {
    onTimePct: number;
    avgDeviationSeconds: number;
    worstHour: HourlyDataPoint;
    bunchingEvents: number;
    /** Null when no hour of the range was measured against the timetable. */
    headway: HeadwayShares | null;
}

export interface HeadwayShares {
    bunchedPct: number;
    gappedPct: number;
}

/** Shares over all the hours together, so a quiet hour does not weigh as much. */
export function headwayShares(points: HourlyDataPoint[]): HeadwayShares | null {
    let passages = 0;
    let bunched = 0;
    let gapped = 0;
    for (const point of points) {
        passages += point.headway_passages ?? 0;
        bunched += point.headway_bunched ?? 0;
        gapped += point.headway_gapped ?? 0;
    }
    if (passages === 0) return null;
    return { bunchedPct: (bunched / passages) * 100, gappedPct: (gapped / passages) * 100 };
}

/**
 * Averages are weighted by vehicles, like the chart line, so a 3 AM hour with
 * one bus does not weigh as much as rush hour. Hours without service are
 * stored as 0% on time and must not count. Returns null when no hour had any.
 */
export function summarizeHistory(points: HourlyDataPoint[]): HistorySummary | null {
    const served = points.filter((point) => point.vehicle_count > 0);
    const [first] = served;
    if (!first) return null;

    let weight = 0;
    let onTimeSum = 0;
    let deviationSum = 0;
    let worstHour = first;
    for (const point of served) {
        weight += point.vehicle_count;
        onTimeSum += point.on_time_pct * point.vehicle_count;
        deviationSum += point.avg_deviation * point.vehicle_count;
        if (point.on_time_pct < worstHour.on_time_pct) worstHour = point;
    }
    return {
        onTimePct: onTimeSum / weight,
        avgDeviationSeconds: deviationSum / weight,
        worstHour,
        bunchingEvents: points.reduce((sum, point) => sum + point.bunching_events, 0),
        headway: headwayShares(points),
    };
}
