/**
 * System overview: the headline, the legend with live counts, and the lists
 * of the latest vehicles and bunched pairs. The lists are also the keyboard
 * path to what the map shows.
 */

import type { BunchingEntry, DelayEntry } from '../../src/api/types.js';
import { mustGetElement } from '../lib/dom.js';
import { escapeHtml } from '../lib/format.js';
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
        return 'No vehicle at a stop in the last 3 minutes. That is normal overnight.';
    }
    return 'No recent positions. The feed or the pipeline may be down.';
}

function renderHeadline(delays: DelayEntry[], counts: Record<SeverityId, number>, state: FreshnessState): void {
    const headline = mustGetElement<HTMLElement>('headline');
    if (delays.length === 0) {
        headline.innerHTML = `<span class="headline-text">${emptyMessage(state)}</span>`;
        return;
    }
    const seriouslyLate = counts['late'] + counts['very-late'];
    const noun = delays.length === 1 ? 'vehicle' : 'vehicles';
    const verb = seriouslyLate === 1 ? 'is' : 'are';
    headline.innerHTML = `
        <span class="headline-figure">${seriouslyLate}</span>
        <span class="headline-text">of ${delays.length} ${noun} ${verb} more than 5&nbsp;minutes late</span>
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
            <span class="list-name">${escapeHtml(delay.route_long_name ?? 'Unknown route')}</span>
            <span class="list-value list-value--${severity}">${deviationLabel(delay.deviation_seconds)}</span>
        </button></li>`;
}

function bunchingItem(event: BunchingEntry, locatable: ReadonlySet<string>): string {
    const vehicle = [event.vehicle_a, event.vehicle_b].find((id) => locatable.has(id));
    const content = `
        <span class="route-id">${escapeHtml(event.route_id)}</span>
        <span class="list-name">${escapeHtml(event.vehicle_a)} + ${escapeHtml(event.vehicle_b)}</span>
        <span class="list-value">closest ${Math.round(event.min_distance_meters)} m</span>`;
    return vehicle
        ? `<li><button type="button" class="list-button" data-focus-vehicle="${escapeHtml(vehicle)}" data-focus-pair>${content}</button></li>`
        : `<li class="list-button list-button--static">${content}</li>`;
}

/** Last markup per list, compared as a string: the DOM re-serializes it. */
const renderedHtml = new WeakMap<HTMLElement, string>();

/** Rewriting a list drops keyboard focus, so skip it when nothing changed. */
function setListHtml(id: string, html: string): void {
    const list = mustGetElement<HTMLElement>(id);
    if (renderedHtml.get(list) === html) return;
    const focused = document.activeElement instanceof HTMLElement && list.contains(document.activeElement)
        ? document.activeElement.dataset['focusVehicle']
        : undefined;
    list.innerHTML = html;
    renderedHtml.set(list, html);
    if (focused === undefined) return;
    const buttons = [...list.querySelectorAll<HTMLElement>('[data-focus-vehicle]')];
    const next = buttons.find((button) => button.dataset['focusVehicle'] === focused) ?? buttons[0];
    next?.focus({ preventScroll: true });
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
        : `<li class="empty-note">${hasData ? 'No vehicle is more than 5 minutes late.' : 'Unknown while positions are missing.'}</li>`);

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
        '<span class="headline-text">Live data did not load. Trying again every 30 seconds.</span>';
    setListHtml('worst-list', '<li class="empty-note">Nothing to list until the data loads.</li>');
}
