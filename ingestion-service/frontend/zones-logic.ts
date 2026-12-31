/**
 * Texts and colors of the zones around each station.
 * Tested directly (tests/api/zones.test.ts).
 */

import { lineBadge } from './fleet-logic.js';
import { escapeHtml } from './lib/format.js';
import { t } from './lib/i18n.js';
import { WALK_LIMIT_METERS, WALK_METERS_PER_MINUTE, type Place, type ZoneMap } from './lib/zones.js';

export type ZoneMode = 'wait' | 'near' | 'far';

const LIST_LENGTH = 8;
/** Closer than this, the point is the station itself. */
const AT_THE_STATION_METERS = 10;
/** A smaller difference between directions is not worth a line. */
const NOTABLE_RANGE_SECONDS = 30;

/** One hue, light to dark: more minutes, darker. */
const WAIT_STEPS = [
    { upTo: 1.5, color: '#cce3fd' },
    { upTo: 2.5, color: '#84b9f3' },
    { upTo: 4, color: '#338ced' },
    { upTo: 6, color: '#1b64be' },
    { upTo: Infinity, color: '#0e3d7e' },
];
const NO_WAIT_COLOR = '#bdbdbd';
export const HOLE_COLOR = '#e76624';

export function waitColor(wait: Place['wait']): string {
    if (!wait) return NO_WAIT_COLOR;
    return WAIT_STEPS.find(({ upTo }) => wait.seconds / 60 <= upTo)!.color;
}

/** With decimals, unlike the station panel: most waits are between 1 and 3 minutes. */
export function waitText(seconds: number): string {
    return seconds < 60 ? t('under 1 min') : `${Math.round(seconds / 6) / 10} min`;
}

export function distanceText(meters: number): string {
    return meters < 995 ? `${Math.round(meters / 10) * 10} m` : `${(meters / 1000).toFixed(1)} km`;
}

export function modeTitle(mode: ZoneMode): string {
    if (mode === 'wait') return t('Where do riders wait the most?');
    return mode === 'near' ? t('Which station is closest?') : t('Where are stations missing?');
}

function swatch(color: string, text: string): string {
    // An attribute, because the CSP rejects inline styles.
    return `<li><svg class="zone-swatch" viewBox="0 0 22 14" aria-hidden="true"><rect width="22" height="14" rx="3" fill="${color}"/></svg>${text}</li>`;
}

export function zoneLegendHtml(mode: ZoneMode): string {
    if (mode === 'near') return '';
    if (mode === 'far') return swatch(HOLE_COLOR, t('Circle with no station inside'));
    const steps = WAIT_STEPS.map(({ upTo, color }, index) => {
        const from = WAIT_STEPS[index - 1]?.upTo;
        if (from === undefined) return swatch(color, t('Up to {to} min', { to: upTo }));
        return swatch(color, upTo === Infinity ? t('Over {from} min', { from }) : t('{from} to {to} min', { from, to: upTo }));
    });
    return [...steps, swatch(NO_WAIT_COLOR, t('Not measured'))].join('');
}

function waitLines({ wait, lines }: Place): string[] {
    if (!wait) return [t('The wait cannot be measured: too few buses were seen, maybe because of a detour.')];
    const texts = [t('Average wait: {wait}. By the timetable: {planned}.', {
        wait: waitText(wait.seconds), planned: waitText(wait.plannedSeconds),
    })];
    if (wait.usual) {
        const usual = waitText(wait.usual.seconds);
        texts.push(wait.usual.isWorse ? t('Worse than usual: at this hour it is {usual}.', { usual }) : t('Usual at this hour: {usual}.', { usual }));
    }
    if (wait.worstSeconds - wait.bestSeconds >= NOTABLE_RANGE_SECONDS) {
        const range = { best: waitText(wait.bestSeconds), worst: waitText(wait.worstSeconds) };
        texts.push(lines.length > 1
            ? t('From {best} to {worst}, depending on the line and direction.', range)
            : t('From {best} to {worst}, depending on the direction.', range));
    }
    return texts;
}

/** `isPinned`: the point stays, so its buttons can be reached with the pointer. */
export function answerHtml(place: Place, meters: number, colors: ReadonlyMap<string, string>, isPinned: boolean): string {
    const texts = waitLines(place);
    if (meters >= AT_THE_STATION_METERS) {
        const walk = Math.max(1, Math.round(meters / WALK_METERS_PER_MINUTE));
        texts.unshift(t('{distance} away, about {walk} min on foot.', { distance: distanceText(meters), walk }));
    }
    if (meters > WALK_LIMIT_METERS) texts.push(t('Too far for most people to walk.'));
    const buttons = !isPinned ? '' : place.stations.map(({ id, name }) => `
        <button type="button" class="text-button" data-open-station="${escapeHtml(id)}">${t('See {station}', { station: escapeHtml(name) })}</button>`).join('');
    return `
        <p class="zones-place">${place.lines.map((line) => lineBadge(line, colors.get(line) ?? '')).join('')}<strong>${escapeHtml(place.name)}</strong></p>
        ${texts.map((text) => `<p>${text}</p>`).join('')}${buttons}`;
}

/** The rows of the list, in the order of `zoneTargets`. */
export function zoneListHtml(mode: ZoneMode, zones: ZoneMap): string {
    const rows = zoneTargets(mode, zones).map(({ place, value }, index) => `
        <li><button type="button" class="list-button" data-zone-target="${index}">
            <span class="zone-number">${index + 1}</span>
            <span class="list-name">${mode === 'far' ? t('Near {station}', { station: escapeHtml(place.name) }) : escapeHtml(place.name)}</span>
            <span class="list-value">${value}</span>
        </button></li>`);
    return rows.join('') || `<li class="empty-note">${t('Not enough buses seen yet.')}</li>`;
}

/** Where each row of the list takes the map. */
export function zoneTargets(mode: ZoneMode, { places, spots }: ZoneMap): { at: Place['at']; place: Place; value: string }[] {
    if (mode === 'far') return spots.map(({ at, nearest, meters }) => ({ at, place: nearest, value: distanceText(meters) }));
    return places
        .filter(({ wait }) => wait !== null)
        .sort((a, b) => b.wait!.seconds - a.wait!.seconds)
        .slice(0, LIST_LENGTH)
        .map((place) => ({ at: place.at, place, value: waitText(place.wait!.seconds) }));
}
