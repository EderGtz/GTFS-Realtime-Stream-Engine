/**
 * System overview: the headline, the legend with live counts, and the lists
 * of the latest vehicles and bunched pairs. The lists are also the keyboard
 * path to what the map shows.
 */

import type { BunchingEntry, DelayEntry } from '../../src/api/types.js';
import { mustGetElement, updateHtml } from '../lib/dom.js';
import { escapeHtml } from '../lib/format.js';
import { t } from '../lib/i18n.js';
import { SEVERITIES, SLIGHT_LIMIT_SECONDS, deviationLabel, severityOf } from '../lib/severity.js';
import type { SeverityId } from '../lib/severity.js';
import type { FreshnessState } from './freshness.js';

const WORST_LIST_LENGTH = 6;
const BUNCHING_LIST_LENGTH = 4;

export function countBySeverity(delays: DelayEntry[]): Record<SeverityId, number> {
    const counts: Record<SeverityId, number> = {
        'very-late': 0, 'late': 0, 'slight': 0, 'early': 0, 'on-time': 0,
    };
    for (const delay of delays) counts[severityOf(delay.deviation_seconds)]++;
    return counts;
}

/** Vehicles past the "late" limit, worst first. */
export function latestVehicles(delays: DelayEntry[]): DelayEntry[] {
    return delays
        .filter((delay) => delay.deviation_seconds > SLIGHT_LIMIT_SECONDS)
        .sort((a, b) => b.deviation_seconds - a.deviation_seconds)
        .slice(0, WORST_LIST_LENGTH);
}

/** Explains an empty map: a quiet night and a stopped feed look the same. */
export function emptyMessage(state: FreshnessState): string {
    if (state === 'live') {
        return t('No vehicle at a stop in the last 3 minutes. That is normal overnight.');
    }
    return t('No recent positions. The feed or the pipeline may be down.');
}

function renderHeadline(delays: DelayEntry[], counts: Record<SeverityId, number>, state: FreshnessState): void {
    const headline = mustGetElement<HTMLElement>('headline');
    if (delays.length === 0) {
        headline.innerHTML = `<span class="headline-text">${emptyMessage(state)}</span>`;
        return;
    }
    const seriouslyLate = counts['late'] + counts['very-late'];
    const isOne = seriouslyLate === 1;
    const text = delays.length === 1
        ? t(isOne ? 'of {total} vehicle is more than 5&nbsp;minutes late' : 'of {total} vehicle are more than 5&nbsp;minutes late', { total: delays.length })
        : t(isOne ? 'of {total} vehicles is more than 5&nbsp;minutes late' : 'of {total} vehicles are more than 5&nbsp;minutes late', { total: delays.length });
    headline.innerHTML = `
        <span class="headline-figure">${seriouslyLate}</span>
        <span class="headline-text">${text}</span>
    `;
}

/** Zeros would read as "nobody is late" while the feed is down. */
function legendCount(count: number, hasData: boolean): string {
    return hasData ? String(count) : '–';
}

function renderLegend(counts: Record<SeverityId, number>, bunchingCount: number, hasData: boolean): void {
    const largest = Math.max(...Object.values(counts));
    for (const severity of SEVERITIES) {
        const row = document.querySelector<HTMLElement>(`[data-severity="${severity.id}"]`);
        if (!row) continue;
        const count = counts[severity.id];
        const countEl = row.querySelector('.legend-count');
        const bar = row.querySelector<HTMLElement>('.legend-bar span');
        if (countEl) countEl.textContent = legendCount(count, hasData);
        // Set through the DOM because the CSP rejects inline style attributes.
        if (bar) bar.style.width = largest > 0 ? `${(count / largest) * 100}%` : '0';
    }
    const bunching = document.querySelector('[data-severity="bunched"] .legend-count');
    if (bunching) bunching.textContent = legendCount(bunchingCount, hasData);
}

function vehicleItem(delay: DelayEntry): string {
    const severity = severityOf(delay.deviation_seconds);
    return `
        <li><button type="button" class="list-button" data-focus-vehicle="${escapeHtml(delay.vehicle_id)}">
            <span class="route-id">${escapeHtml(delay.route_id ?? '?')}</span>
            <span class="list-name">${escapeHtml(delay.route_long_name ?? t('Unknown route'))}</span>
            <span class="list-value list-value--${severity}">${deviationLabel(delay.deviation_seconds)}</span>
        </button></li>`;
}

function bunchingItem(event: BunchingEntry, locatable: ReadonlySet<string>): string {
    const vehicle = [event.vehicle_a, event.vehicle_b].find((id) => locatable.has(id));
    const content = `
        <span class="route-id">${escapeHtml(event.route_id)}</span>
        <span class="list-name">${escapeHtml(event.vehicle_a)} + ${escapeHtml(event.vehicle_b)}</span>
        <span class="list-value">${t('closest {distance} m', { distance: Math.round(event.min_distance_meters) })}</span>`;
    return vehicle
        ? `<li><button type="button" class="list-button" data-focus-vehicle="${escapeHtml(vehicle)}" data-focus-pair>${content}</button></li>`
        : `<li class="list-button list-button--static">${content}</li>`;
}

function setListHtml(id: string, html: string): void {
    updateHtml(mustGetElement<HTMLElement>(id), html);
}

function renderRouteOptions(delays: DelayEntry[]): void {
    const names = new Map<string, string>();
    for (const delay of delays) {
        if (delay.route_id) names.set(delay.route_id, delay.route_long_name ?? '');
    }
    const options = [...names]
        .sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }))
        .map(([id, name]) => `<option value="${escapeHtml(id)}">${escapeHtml(name)}</option>`);
    setListHtml('route-options', options.join(''));
}

export function renderOverview(
    delays: DelayEntry[],
    bunching: BunchingEntry[],
    locatable: ReadonlySet<string>,
    state: FreshnessState,
): void {
    const counts = countBySeverity(delays);
    renderHeadline(delays, counts, state);
    const hasData = delays.length > 0 || state === 'live';
    renderLegend(counts, bunching.length, hasData);

    const worst = latestVehicles(delays);
    setListHtml('worst-list', worst.length > 0
        ? worst.map(vehicleItem).join('')
        : `<li class="empty-note">${hasData ? t('No vehicle is more than 5 minutes late.') : t('Unknown while positions are missing.')}</li>`);

    mustGetElement<HTMLElement>('bunching-section').hidden = bunching.length === 0;
    setListHtml('bunching-list', bunching
        .slice(0, BUNCHING_LIST_LENGTH)
        .map((event) => bunchingItem(event, locatable))
        .join(''));

    renderRouteOptions(delays);
}

/** First load failed: there are no numbers to keep on screen. */
export function renderLoadError(): void {
    mustGetElement<HTMLElement>('headline').innerHTML =
        `<span class="headline-text">${t('Live data did not load. Trying again every 30 seconds.')}</span>`;
    setListHtml('worst-list', `<li class="empty-note">${t('Nothing to list until the data loads.')}</li>`);
}
