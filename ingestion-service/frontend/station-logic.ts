/**
 * Figures and markup of a station: how often a bus really leaves, against the
 * timetable. Tested directly (tests/api/station-page.test.ts).
 */

import type { FleetDirection, FleetStation, FleetStations } from '../src/fleet/types.js';
import { lineBadge } from './fleet-logic.js';
import { escapeHtml } from './lib/format.js';

const GAP_LIST_LENGTH = 5;
/** Shorter gaps bother nobody, however far they are from the timetable. */
const MIN_NOTABLE_GAP_SECONDS = 8 * 60;
const NOTABLE_RATIO = 2;
const WARM_UP_MS = 55 * 60_000;

type Colors = ReadonlyMap<string, string>;

export function minutes(seconds: number): string {
    return seconds < 60 ? 'under 1 min' : `${Math.round(seconds / 60)} min`;
}

function row(label: string, value: string): string {
    return `<div><dt>${label}</dt><dd>${escapeHtml(value)}</dd></div>`;
}

function lastBus(direction: FleetDirection, nowMs: number): string {
    if (!direction.last_passage_at) return 'not seen yet';
    return `${minutes(Math.max(0, nowMs - Date.parse(direction.last_passage_at)) / 1000)} ago`;
}

function directionHtml(direction: FleetDirection, colors: Colors, nowMs: number): string {
    const { line, toward, every_seconds: every, longest_seconds: longest, wait_seconds: wait, scheduled_seconds: scheduled } = direction;
    if (scheduled === null && direction.passages === 0) {
        return `
        <section class="direction">
            <div class="direction-heading">
                ${lineBadge(line, colors.get(line) ?? '')}
                <h3>To ${escapeHtml(toward)}</h3>
            </div>
            <p class="empty-note">No service at this hour.</p>
        </section>`;
    }
    const headline = every === null
        ? 'Not enough buses to say'
        : `A bus every ${minutes(every)}`;
    return `
        <section class="direction">
            <div class="direction-heading">
                ${lineBadge(line, colors.get(line) ?? '')}
                <h3>To ${escapeHtml(toward)}</h3>
            </div>
            <p class="direction-headline">${headline}</p>
            <dl class="facts">
                ${row('Timetable', scheduled === null ? 'no service at this hour' : `every ${minutes(scheduled)}`)}
                ${wait === null ? '' : row('Average wait', minutes(wait))}
                ${longest === null ? '' : row('Longest gap', minutes(longest))}
                ${row('Last bus left', lastBus(direction, nowMs))}
                ${row('Buses counted', String(direction.passages))}
            </dl>
        </section>`;
}

export function measuringNote({ measured_since: since, measured_at: at }: Pick<FleetStations, 'measured_since' | 'measured_at'>): string {
    if (!since) return 'Not measured yet.';
    const elapsedMs = Date.parse(at) - Date.parse(since);
    if (elapsedMs < 60_000) return 'The measuring has just started. The figures settle after one hour.';
    return elapsedMs >= WARM_UP_MS
        ? 'Measured over the last hour.'
        : `Measured over the last ${minutes(elapsedMs / 1000)}. The figures settle after one hour.`;
}

export function stationHtml(station: FleetStation, colors: Colors, nowMs: number): string {
    return station.directions.map((direction) => directionHtml(direction, colors, nowMs)).join('');
}

/** For each line and direction, the station with its longest gap, if it is notable. */
export function notableGaps(stations: FleetStation[]): { station: FleetStation; direction: FleetDirection }[] {
    const worst = new Map<string, { station: FleetStation; direction: FleetDirection }>();
    for (const station of stations) {
        for (const direction of station.directions) {
            const { longest_seconds: longest, scheduled_seconds: scheduled } = direction;
            if (longest === null || scheduled === null) continue;
            if (longest < MIN_NOTABLE_GAP_SECONDS || longest < scheduled * NOTABLE_RATIO) continue;
            const key = `${direction.line}/${direction.toward}`;
            const known = worst.get(key);
            if (!known || longest > known.direction.longest_seconds!) worst.set(key, { station, direction });
        }
    }
    return [...worst.values()]
        .sort((a, b) => b.direction.longest_seconds! - a.direction.longest_seconds!)
        .slice(0, GAP_LIST_LENGTH);
}

export function gapsHtml(stations: FleetStation[], colors: Colors): string {
    if (!stations.some(({ directions }) => directions.some(({ every_seconds: every }) => every !== null))) {
        return '<li class="empty-note">Not enough buses seen yet.</li>';
    }
    const gaps = notableGaps(stations);
    if (gaps.length === 0) return '<li class="empty-note">Nothing far from the timetable.</li>';
    return gaps.map(({ station, direction }) => `
        <li><button type="button" class="list-button" data-open-station="${escapeHtml(station.id)}">
            ${lineBadge(direction.line, colors.get(direction.line) ?? '')}
            <span class="list-name">${escapeHtml(station.name)}, to ${escapeHtml(direction.toward)}</span>
            <span class="list-value">${minutes(direction.longest_seconds!)}</span>
        </button></li>`).join('');
}

function normalize(text: string): string {
    return text.normalize('NFD').replace(/\p{Diacritic}/gu, '').trim().toLowerCase();
}

/** By full name, then by the start of it, then by any part. Accents are optional. */
export function findStation(stations: FleetStation[], text: string): FleetStation | null {
    const wanted = normalize(text);
    if (wanted === '') return null;
    return stations.find(({ name }) => normalize(name) === wanted)
        ?? stations.find(({ name }) => normalize(name).startsWith(wanted))
        ?? stations.find(({ name }) => normalize(name).includes(wanted))
        ?? null;
}

export function stationOptionsHtml(stations: FleetStation[]): string {
    return [...new Set(stations.map(({ name }) => name))]
        .sort((a, b) => a.localeCompare(b, 'es'))
        .map((name) => `<option value="${escapeHtml(name)}"></option>`)
        .join('');
}
