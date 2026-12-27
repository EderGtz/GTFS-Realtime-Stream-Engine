/**
 * Stations: search, markers and the view with how often a bus leaves. The
 * open station and its marker are one state.
 */

import * as L from 'leaflet';
import type { Map as LeafletMap } from 'leaflet';

import type { FleetStation, FleetStations } from '../../src/fleet/types.js';
import { mustGetElement, updateHtml } from '../lib/dom.js';
import { t } from '../lib/i18n.js';
import { createSymbolMarker, stationSymbol, type SymbolMarker } from '../lib/symbol-marker.js';
import { findStation, gapsHtml, measuringNote, stationHtml, stationOptionsHtml } from '../station-logic.js';
import { setSheetExpanded } from './sheet.js';

const STATION_ZOOM = 15;
const OPEN_SHEET_SHARE = 0.84;

/** Pixels of the map under the open sheet of a narrow screen, as in map.css. */
function coveredByTheSheet(map: LeafletMap): number {
    if (!window.matchMedia('(max-width: 760px)').matches) return 0;
    return map.getSize().y - window.innerHeight * (1 - OPEN_SHEET_SHARE);
}

export interface StationView {
    /** New figures, every refresh. */
    update(data: FleetStations, colors: ReadonlyMap<string, string>): void;
}

export function initStationView(map: LeafletMap, animate: boolean, onOpen: (station: FleetStation) => void): StationView {
    const view = mustGetElement<HTMLElement>('station-view');
    const overview = mustGetElement<HTMLElement>('overview');
    const input = mustGetElement<HTMLInputElement>('station-input');
    const message = mustGetElement<HTMLElement>('station-message');
    const layer = L.layerGroup().addTo(map);
    const markers = new Map<string, SymbolMarker>();
    let data: FleetStations | null = null;
    let colors: ReadonlyMap<string, string> = new Map();
    let openId: string | null = null;

    const byId = (id: string | null): FleetStation | undefined => data?.stations.find((station) => station.id === id);

    function render(): void {
        const station = byId(openId);
        view.hidden = !station;
        overview.hidden = Boolean(station);
        if (!station || !data) return;
        mustGetElement<HTMLElement>('station-title').textContent = station.name;
        mustGetElement<HTMLElement>('station-note').textContent = measuringNote(data);
        mustGetElement<HTMLElement>('station-directions').innerHTML = stationHtml(station, colors, Date.now());
    }

    function setOpen(id: string | null): void {
        if (openId) markers.get(openId)?.setSymbol(stationSymbol(false));
        openId = id;
        if (id) markers.get(id)?.setSymbol(stationSymbol(true));
        message.textContent = '';
        render();
    }

    function open(id: string): void {
        const station = byId(id);
        if (!station) return;
        setOpen(id);
        map.closePopup();
        setSheetExpanded(true);
        const zoom = Math.max(map.getZoom(), STATION_ZOOM);
        const center = map.project(station.position, zoom).add([0, coveredByTheSheet(map) / 2]);
        map.setView(map.unproject(center, zoom), zoom, { animate });
        const title = mustGetElement<HTMLElement>('station-title');
        title.focus({ preventScroll: true });
        title.scrollIntoView({ block: 'nearest' });
        onOpen(station);
    }

    function drawMarkers(stations: FleetStation[]): void {
        const known = new Set(stations.map(({ id }) => id));
        for (const [id, marker] of markers) {
            if (known.has(id)) continue;
            layer.removeLayer(marker);
            markers.delete(id);
        }
        for (const { id, position } of stations) {
            if (markers.has(id)) continue;
            const marker = createSymbolMarker(position, stationSymbol(id === openId)).addTo(layer);
            marker.on('click', () => { open(id); });
            markers.set(id, marker);
        }
    }

    mustGetElement<HTMLFormElement>('station-form').addEventListener('submit', (event) => {
        event.preventDefault();
        const station = findStation(data?.stations ?? [], input.value);
        if (station) {
            open(station.id);
            input.value = '';
            return;
        }
        message.textContent = input.value.trim() === '' ? t('Type the name of a station.') : t('No station has that name.');
    });
    mustGetElement<HTMLButtonElement>('station-back').addEventListener('click', () => {
        setOpen(null);
        input.focus({ preventScroll: true });
    });
    document.addEventListener('click', (event) => {
        if (!(event.target instanceof Element)) return;
        const id = event.target.closest<HTMLElement>('[data-open-station]')?.dataset['openStation'];
        if (id) open(id);
    });

    return {
        update(fresh, lineColors) {
            const isFirst = data === null;
            data = fresh;
            colors = lineColors;
            if (isFirst) mustGetElement<HTMLElement>('station-options').innerHTML = stationOptionsHtml(fresh.stations);
            drawMarkers(fresh.stations);
            updateHtml(mustGetElement<HTMLElement>('gaps-list'), gapsHtml(fresh.stations, colors));
            render();
        },
    };
}
