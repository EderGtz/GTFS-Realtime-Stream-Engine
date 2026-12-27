/**
 * The zones around each station: a button on the map, a card with the answer
 * for one point, and a list in the sidebar. The buses hide meanwhile.
 */

import * as L from 'leaflet';
import type { LatLng, Map as LeafletMap } from 'leaflet';

import type { FleetStations, LatLon } from '../../src/fleet/types.js';
import { mustGetElement, updateHtml } from '../lib/dom.js';
import { t } from '../lib/i18n.js';
import { buildZones, WALK_LIMIT_METERS, type Place, type ZoneMap } from '../lib/zones.js';
import { measuringNote } from '../station-logic.js';
import {
    answerHtml, HOLE_COLOR, modeTitle, waitColor, zoneLegendHtml, zoneListHtml, zoneTargets, type ZoneMode,
} from '../zones-logic.js';
import { setSheetExpanded } from './sheet.js';

const PANE_NAME = 'zones';
const INK = '#14202b';

/** The point that was asked about. `place` settles the corners shared by several zones. */
interface Choice {
    at: LatLon;
    place: Place;
    isPinned: boolean;
}

export interface Zones {
    /** New figures, every refresh. */
    update(data: FleetStations, colors: ReadonlyMap<string, string>): void;
    /** Marks the zone of a point, if the zones are open. */
    pin(at: LatLon): void;
    close(): void;
}

export function initZones(map: LeafletMap, animate: boolean): Zones {
    const button = mustGetElement<HTMLButtonElement>('zones-toggle');
    const card = mustGetElement<HTMLElement>('zones-card');
    const section = mustGetElement<HTMLElement>('zones-section');
    const answer = mustGetElement<HTMLElement>('zones-answer');
    const list = mustGetElement<HTMLElement>('zones-list');
    const modeButtons = [...card.querySelectorAll<HTMLButtonElement>('[data-zone-mode]')];
    const hasPointer = window.matchMedia('(hover: hover)').matches;

    map.createPane(PANE_NAME).classList.add('zones-pane');
    const options = { pane: PANE_NAME, renderer: L.canvas({ pane: PANE_NAME, padding: 0.5 }), interactive: false };
    const areas = L.layerGroup();
    const marks = L.layerGroup();

    let data: FleetStations | null = null;
    let colors: ReadonlyMap<string, string> = new Map();
    let zones: ZoneMap | null = null;
    let mode: ZoneMode = 'wait';
    let choice: Choice | null = null;
    let isOpen = false;

    function drawAreas(): void {
        areas.clearLayers();
        for (const place of zones?.places ?? []) {
            // To compare waits only the walkable part counts; the rest needs the whole zone.
            const style = mode === 'wait'
                ? { color: '#ffffff', fillColor: waitColor(place.wait), fillOpacity: 0.72 }
                : { color: INK, opacity: 0.55, fill: false };
            L.polygon(mode === 'wait' ? place.reach : place.zone, { ...options, weight: 1, ...style }).addTo(areas);
        }
        if (mode !== 'far') return;
        zones?.spots.forEach(({ at, meters }, index) => {
            L.circle(at, { ...options, radius: meters, color: HOLE_COLOR, weight: 2, fillOpacity: 0.14 }).addTo(areas);
            const icon = L.divIcon({ className: 'zone-spot', iconSize: [26, 26], html: String(index + 1) });
            L.marker(at, { icon, interactive: false, keyboard: false }).addTo(areas);
        });
    }

    function drawChoice(): void {
        marks.clearLayers();
        if (!choice || !zones) {
            updateHtml(answer, `<p class="empty-note">${hasPointer
                ? t('Move the pointer over the map. A click keeps the point, and another one releases it.')
                : t('Tap the map to choose a point.')}</p>`);
            return;
        }
        const { at, place, isPinned } = choice;
        L.polygon(mode === 'wait' ? place.reach : place.zone, { ...options, color: INK, weight: 3, fill: false }).addTo(marks);
        L.polyline([at, place.at], { ...options, color: INK, weight: 2, dashArray: '4 5' }).addTo(marks);
        L.circleMarker(place.at, { ...options, radius: 5, color: '#ffffff', weight: 2, fillColor: INK, fillOpacity: 1 }).addTo(marks);
        updateHtml(answer, answerHtml(place, map.distance(at, place.at), colors, isPinned));
    }

    function choose(at: LatLon, isPinned: boolean, place = zones?.closest(at).place): void {
        choice = place ? { at, place, isPinned } : null;
        drawChoice();
    }

    function drawTexts(): void {
        mustGetElement<HTMLElement>('zones-title').textContent = modeTitle(mode);
        mustGetElement<HTMLElement>('zones-note').textContent = data && mode === 'wait' ? measuringNote(data) : '';
        updateHtml(mustGetElement<HTMLElement>('zones-legend'), zoneLegendHtml(mode));
        for (const modeButton of modeButtons) {
            modeButton.setAttribute('aria-pressed', String(modeButton.dataset['zoneMode'] === mode));
        }
        section.hidden = !isOpen || mode === 'near';
        if (!zones || section.hidden) return;
        mustGetElement<HTMLElement>('zones-list-title').textContent = mode === 'wait' ? t('Longest average waits') : t('Largest areas without a station');
        updateHtml(list, zoneListHtml(mode, zones));
    }

    function draw(): void {
        drawAreas();
        drawTexts();
        drawChoice();
    }

    function setOpen(next: boolean): void {
        if (next === isOpen) return;
        isOpen = next;
        button.setAttribute('aria-expanded', String(isOpen));
        card.hidden = !isOpen;
        section.hidden = !isOpen;
        map.getContainer().classList.toggle('is-zones', isOpen);
        map.closePopup();
        choice = null;
        for (const layer of [areas, marks]) {
            if (isOpen) layer.addTo(map);
            else layer.remove();
        }
        if (!isOpen || !data) return;
        zones = buildZones(data.stations);
        draw();
    }

    const toLatLon = ({ lat, lng }: LatLng): LatLon => [lat, lng];
    map.on('mousemove', ({ latlng }) => {
        if (isOpen && hasPointer && !choice?.isPinned) choose(toLatLon(latlng), false);
    });
    map.on('click', ({ latlng }) => {
        if (isOpen) choose(toLatLon(latlng), !hasPointer || !choice?.isPinned);
    });
    button.addEventListener('click', () => { setOpen(!isOpen); });
    for (const modeButton of modeButtons) {
        modeButton.addEventListener('click', () => {
            mode = modeButton.dataset['zoneMode'] as ZoneMode;
            choice = null;
            draw();
        });
    }
    /** Shows a circle whole, in the part of the map that the card leaves free. */
    function showAround(at: LatLon, meters: number): void {
        const [mapBox, cardBox] = [map.getContainer().getBoundingClientRect(), card.getBoundingClientRect()];
        const isNarrow = cardBox.width > mapBox.width / 2;
        map.fitBounds(L.latLng(at).toBounds(2 * meters), {
            animate,
            paddingTopLeft: isNarrow ? [0, cardBox.bottom - mapBox.top] : [cardBox.right - mapBox.left, 0],
        });
    }

    list.addEventListener('click', (event) => {
        const row = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-zone-target]') : null;
        const target = row && zones && zoneTargets(mode, zones)[Number(row.dataset['zoneTarget'])];
        if (!target) return;
        setSheetExpanded(false);
        // First the answer, which changes the height of the card.
        choose(target.at, true, target.place);
        showAround(target.at, Math.max(WALK_LIMIT_METERS, map.distance(target.at, target.place.at)));
    });

    return {
        update(fresh, lineColors) {
            data = fresh;
            colors = lineColors;
            // Without zones there is nothing to offer.
            if (button.hidden) button.hidden = buildZones(fresh.stations) === null;
            if (!isOpen) return;
            zones = buildZones(fresh.stations);
            const before = choice;
            if (before) {
                const place = zones?.places.find(({ name, at }) => name === before.place.name && map.distance(at, before.place.at) < 1);
                choice = place ? { ...before, place } : null;
            }
            draw();
        },
        pin(at) {
            if (isOpen) choose(at, true);
        },
        close() { setOpen(false); },
    };
}
