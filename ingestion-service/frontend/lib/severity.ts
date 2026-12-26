/**
 * The one definition of how far off schedule a vehicle is.
 *
 * "On time" is within 3 minutes either way because that is what the API
 * (routePerformance.ts) and the hourly history (pg_writer.py) compute. The map
 * must use the same limit or it contradicts the route panel beside it.
 */

import { t } from './i18n.js';

export const ON_TIME_LIMIT_SECONDS = 180;
export const SLIGHT_LIMIT_SECONDS = 300;
export const LATE_LIMIT_SECONDS = 600;

export type SeverityId = 'very-late' | 'late' | 'slight' | 'early' | 'on-time';

export interface Severity {
    id: SeverityId;
    label: string;
    range: string;
    /** Stacking order on the map: the worst vehicle is never covered. */
    rank: number;
}

/** Worst first: the order of the legend and of the map's stacking. */
export const SEVERITIES: readonly Severity[] = [
    { id: 'very-late', label: 'Very late', range: 'over 10 min', rank: 4 },
    { id: 'late', label: 'Late', range: '5 to 10 min', rank: 3 },
    { id: 'slight', label: 'Slightly late', range: '3 to 5 min', rank: 2 },
    { id: 'early', label: 'Early', range: 'over 3 min', rank: 1 },
    { id: 'on-time', label: 'On time', range: 'within 3 min', rank: 0 },
];

export function severityOf(deviationSeconds: number): SeverityId {
    if (deviationSeconds < -ON_TIME_LIMIT_SECONDS) return 'early';
    if (deviationSeconds <= ON_TIME_LIMIT_SECONDS) return 'on-time';
    if (deviationSeconds <= SLIGHT_LIMIT_SECONDS) return 'slight';
    if (deviationSeconds <= LATE_LIMIT_SECONDS) return 'late';
    return 'very-late';
}

export function severityRank(id: SeverityId): number {
    return SEVERITIES.find((severity) => severity.id === id)?.rank ?? 0;
}

/**
 * Completed minutes, not rounded ones: rounding would show 9m 40s as "10" in
 * the "5 to 10 min" color next to a real 10 in the "over 10 min" color.
 */
function wholeMinutes(deviationSeconds: number): number {
    return Math.floor(Math.abs(deviationSeconds) / 60);
}

export function deviationLabel(deviationSeconds: number): string {
    const severity = severityOf(deviationSeconds);
    if (severity === 'on-time') return t('on time');
    const minutes = wholeMinutes(deviationSeconds);
    return severity === 'early' ? t('{minutes} min early', { minutes }) : t('{minutes} min late', { minutes });
}

/** Text drawn inside the marker. Only serious delays carry a number. */
export function markerText(deviationSeconds: number): string {
    return deviationSeconds > SLIGHT_LIMIT_SECONDS
        ? String(wholeMinutes(deviationSeconds))
        : '';
}
