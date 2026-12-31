/**
 * Figures and markup of a station: how often a bus really leaves, against the
 * timetable. Tested directly (tests/api/station-page.test.ts).
 */

import type { FleetDirection, FleetStation, FleetStations } from '../src/fleet/types.js';
import { lineBadge } from './fleet-logic.js';
import { escapeHtml } from './lib/format.js';
import { t } from './lib/i18n.js';

const GAP_LIST_LENGTH = 5;
/** Shorter gaps bother nobody, however far they are from the timetable. */
const MIN_NOTABLE_GAP_SECONDS = 8 * 60;
const NOTABLE_RATIO = 2;
/** The server gives no figures below this many buses. */
const MIN_PASSAGES = 3;
const WARM_UP_MS = 55 * 60_000;

type Colors = ReadonlyMap<string, string>;

export function minutes(seconds: number): string {
    return seconds < 60 ? t('under 1 min') : `${Math.round(seconds / 60)} min`;
}

function row(label: string, value: string): string {
    return `<div><dt>${label}</dt><dd>${escapeHtml(value)}</dd></div>`;
}

function lastBus(direction: FleetDirection, nowMs: number): string {
    if (!direction.last_passage_at) return t('not seen yet');
    return t('{time} ago', { time: minutes(Math.max(0, nowMs - Date.parse(direction.last_passage_at)) / 1000) });
}

function headlineHtml({ every_seconds: every, passages }: FleetDirection): string {
    if (every !== null) return `<p class="direction-headline">${t('A bus every {time}', { time: minutes(every) })}</p>`;
    if (passages < MIN_PASSAGES) return `<p class="direction-headline">${t('Not enough buses to say')}</p>`;
    return `
            <p class="direction-headline">${t('Most scheduled buses were not seen')}</p>
            <p class="empty-note">${t('They may be on a detour or not running, so the wait cannot be measured.')}</p>`;
}

function usualRow({ usual }: FleetDirection): string {
    if (!usual) return '';
    const time = minutes(usual.wait_seconds);
    return row(t('Usual wait at this hour'), usual.is_worse ? t('{time}, now it is worse', { time }) : time);
}

function directionHtml(direction: FleetDirection, colors: Colors, nowMs: number): string {
    const { line, toward, longest_seconds: longest, wait_seconds: wait, scheduled_seconds: scheduled } = direction;
    if (scheduled === null && direction.passages === 0) {
        return `
        <section class="direction">
            <div class="direction-heading">
                ${lineBadge(line, colors.get(line) ?? '')}
                <h3>${t('To {destination}', { destination: escapeHtml(toward) })}</h3>
            </div>
            <p class="empty-note">${t('No service at this hour.')}</p>
        </section>`;
    }
    return `
        <section class="direction">
            <div class="direction-heading">
                ${lineBadge(line, colors.get(line) ?? '')}
                <h3>${t('To {destination}', { destination: escapeHtml(toward) })}</h3>
            </div>
            ${headlineHtml(direction)}
            <dl class="facts">
                ${row(t('Timetable'), scheduled === null ? t('no service at this hour') : t('every {time}', { time: minutes(scheduled) }))}
                ${wait === null ? '' : row(t('Average wait'), minutes(wait))}
                ${wait === null ? '' : usualRow(direction)}
                ${longest === null ? '' : row(t('Longest gap'), minutes(longest))}
                ${row(t('Last bus left'), lastBus(direction, nowMs))}
                ${row(t('Buses counted'), String(direction.passages))}
            </dl>
        </section>`;
}

export function measuringNote({ measured_since: since, measured_at: at }: Pick<FleetStations, 'measured_since' | 'measured_at'>): string {
    if (!since) return t('Not measured yet.');
    const elapsedMs = Date.parse(at) - Date.parse(since);
    if (elapsedMs < 60_000) return t('The measuring has just started. The figures settle after one hour.');
    return elapsedMs >= WARM_UP_MS
        ? t('Measured over the last hour.')
        : t('Measured over the last {time}. The figures settle after one hour.', { time: minutes(elapsedMs / 1000) });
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
        return `<li class="empty-note">${t('Not enough buses seen yet.')}</li>`;
    }
    const gaps = notableGaps(stations);
    if (gaps.length === 0) return `<li class="empty-note">${t('Nothing far from the timetable.')}</li>`;
    return gaps.map(({ station, direction }) => `
        <li><button type="button" class="list-button" data-open-station="${escapeHtml(station.id)}">
            ${lineBadge(direction.line, colors.get(direction.line) ?? '')}
            <span class="list-name">${t('{station}, to {destination}', { station: escapeHtml(station.name), destination: escapeHtml(direction.toward) })}</span>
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
