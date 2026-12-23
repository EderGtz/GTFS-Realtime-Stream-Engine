/** Totals for one route over the selected range of hourly points. */

import type { HourlyDataPoint } from '../../src/api/types.js';

export interface HistorySummary {
    onTimePct: number;
    avgDeviationSeconds: number;
    worstHour: HourlyDataPoint;
    bunchingEvents: number;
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
    };
}
