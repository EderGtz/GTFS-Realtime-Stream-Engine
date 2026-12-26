/**
 * Markup and figures of the live fleet page. No map or network here, so it is
 * tested directly (tests/api/fleet-page.test.ts).
 */

import type { FleetLine, FleetPair, FleetSnapshot, FleetVehicle } from '../src/fleet/types.js';
import { escapeHtml, formatAge } from './lib/format.js';
import { t } from './lib/i18n.js';
import type { FreshnessState } from './panels/freshness.js';

const PAIR_LIST_LENGTH = 8;

export function countByLine(vehicles: FleetVehicle[]): Map<string, number> {
    const counts = new Map<string, number>();
    for (const { line } of vehicles) counts.set(line, (counts.get(line) ?? 0) + 1);
    return counts;
}

export function lineBadge(line: string, color: string): string {
    // An attribute, because the CSP rejects inline styles.
    return `<svg class="line-badge" viewBox="-12 -12 24 24" aria-hidden="true"><circle r="12" fill="#${escapeHtml(color)}"/><text dy="0.35em">${escapeHtml(line)}</text></svg>`;
}

export function legendHtml(lines: FleetLine[], counts: ReadonlyMap<string, number>, selected: string | null): string {
    return lines.map(({ id, color }) => `
        <li><button type="button" data-line="${escapeHtml(id)}" aria-pressed="${id === selected}">
            <span class="legend-symbol">${lineBadge(id, color)}</span>
            <span class="legend-label">${t('Line {line}', { line: escapeHtml(id) })}</span>
            <span class="legend-count">${counts.get(id) ?? 0}</span>
        </button></li>`).join('');
}

export function headlineHtml({ vehicles, pairs }: Pick<FleetSnapshot, 'vehicles' | 'pairs'>, state: FreshnessState): string {
    // A quiet night and a stopped feed look the same on the map.
    if (vehicles.length === 0) {
        const text = state === 'live'
            ? t('No buses in service right now. That is normal overnight.')
            : t('No recent positions. The feed may be down.');
        return `<span class="headline-text">${text}</span>`;
    }
    const count = new Set(pairs.flatMap(({ vehicle_a, vehicle_b }) => [vehicle_a, vehicle_b])).size;
    const text = vehicles.length === 1 ? t('bus in service')
        : count === 0 ? t('buses in service, none running together')
        : t('buses in service, {count} running together with another', { count });
    return `<span class="headline-figure">${vehicles.length}</span>
        <span class="headline-text">${text}</span>`;
}

export function pairsHtml(
    pairs: FleetPair[],
    vehicles: ReadonlyMap<string, FleetVehicle>,
    colors: ReadonlyMap<string, string>,
): string {
    if (pairs.length === 0) return `<li class="empty-note">${t('None right now.')}</li>`;
    return [...pairs]
        .sort((a, b) => a.distance_meters - b.distance_meters)
        .slice(0, PAIR_LIST_LENGTH)
        .map((pair) => `
        <li><button type="button" class="list-button" data-focus-vehicle="${escapeHtml(pair.vehicle_a)}">
            ${lineBadge(pair.line, colors.get(pair.line) ?? '')}
            <span class="list-name route-name">${escapeHtml(vehicles.get(pair.vehicle_a)?.route_name ?? '')}</span>
            <span class="list-value">${pair.distance_meters} m</span>
        </button></li>`)
        .join('');
}

/** Every provider gets its credit and the notice that this site is not theirs. */
export function creditText({ name, attribution }: Pick<FleetSnapshot, 'name' | 'attribution'>): string {
    return t('Data: {source}. Independent project, not affiliated with or endorsed by {name}.', { source: attribution ?? name, name });
}

function row(label: string, value: string): string {
    return `<div><dt>${label}</dt><dd>${escapeHtml(value)}</dd></div>`;
}

export function popupHtml(vehicle: FleetVehicle, partner: FleetVehicle | undefined, distance: number | null, nowMs: number): string {
    const age = formatAge(Math.max(0, nowMs - new Date(vehicle.reported_at).getTime()));
    return `
        <p class="popup-status">${t('Line {line}', { line: escapeHtml(vehicle.line) })}</p>
        <p class="popup-title route-name">${escapeHtml(vehicle.route_name)}</p>
        <dl class="popup-facts">
            ${row(t('Bus'), vehicle.label)}
            ${vehicle.speed_kmh === null ? '' : row(t('Speed'), `${Math.round(vehicle.speed_kmh)} km/h`)}
            ${row(t('Position'), t('{age} old', { age }))}
            ${partner && distance !== null ? row(t('Running with'), t('{vehicle}, {distance} m apart', { vehicle: partner.label, distance })) : ''}
        </dl>`;
}
