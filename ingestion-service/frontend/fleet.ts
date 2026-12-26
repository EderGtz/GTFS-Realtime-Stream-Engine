/**
 * Entry point of the live map of any feed in snapshot mode (fleet.html). What
 * differs between cities comes from its connector, through the API.
 */
import * as L from 'leaflet';

import type { FleetSnapshot, FleetVehicle } from '../src/fleet/types.js';
import { countByLine, creditText, headlineHtml, legendHtml, pairsHtml, popupHtml } from './fleet-logic.js';
import { fetchFleet, fetchFleetLines } from './lib/api.js';
import { mustGetElement } from './lib/dom.js';
import { escapeHtml } from './lib/format.js';
import { mutedTileLayer } from './lib/muted-tiles.js';
import { busSymbol, createSymbolMarker, initSymbols, ringSymbol, type SymbolMarker } from './lib/symbol-marker.js';
import { prefersReducedMotion } from './lib/theme.js';
import { markDataReceived, markOffline, startFreshnessTimer } from './panels/freshness.js';
import { initCitySwitch } from './panels/city-switch.js';
import { initInfoToggle } from './panels/info-toggle.js';
import { initSheet, setSheetExpanded } from './panels/sheet.js';

/** The last part of /map/:agencyId. */
const AGENCY_ID = decodeURIComponent(location.pathname.split('/')[2] ?? '');
const REFRESH_INTERVAL_MS = 30_000;
const FAR_ZOOM = 13;
const VEHICLE_ZOOM = 16;

const animate = !prefersReducedMotion();
const narrowScreen = window.matchMedia('(max-width: 760px)');

const map = L.map('map', { zoomControl: false, attributionControl: false, zoomAnimation: animate, fadeAnimation: animate });
const attribution = L.control.attribution({ prefix: false }).addTo(map);
const zoom = L.control.zoom().addTo(map);

function placeControls(): void {
    attribution.setPosition(narrowScreen.matches ? 'topright' : 'bottomright');
    zoom.setPosition(narrowScreen.matches ? 'bottomleft' : 'topright');
}
placeControls();
narrowScreen.addEventListener('change', placeControls);

mutedTileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    maxZoom: 19,
    updateWhenZooming: false,
}).addTo(map);

const shapeLayer = L.layerGroup().addTo(map);
initSymbols(map);
const busLayer = L.layerGroup().addTo(map);

function updateDetailLevel(): void {
    map.getContainer().classList.toggle('is-far', map.getZoom() <= FAR_ZOOM);
}
map.on('zoomend', updateDetailLevel);

let lines: Awaited<ReturnType<typeof fetchFleetLines>>['lines'] = [];
let colors = new Map<string, string>();
let snapshot: FleetSnapshot | null = null;
let selectedLine: string | null = null;
const buses = new Map<string, { marker: SymbolMarker; line: string }>();
let rings: { marker: SymbolMarker; line: string }[] = [];
let shapes: { layer: L.Polyline; line: string }[] = [];

function highlight(marker: SymbolMarker, line: string): void {
    const element = marker.getElement();
    element?.classList.toggle('is-dimmed', selectedLine !== null && selectedLine !== line);
    element?.classList.toggle('is-selected', selectedLine === line);
}

function applySelection(): void {
    for (const { marker, line } of [...buses.values(), ...rings]) highlight(marker, line);
    for (const { layer, line } of shapes) {
        layer.setStyle({ opacity: selectedLine === null ? 0.55 : selectedLine === line ? 0.9 : 0.12 });
    }
}

function drawShapes(): void {
    shapeLayer.clearLayers();
    shapes = lines.flatMap(({ id, color, paths }) => paths.map((path) => ({
        line: id,
        layer: L.polyline(path, { color: `#${color}`, weight: 3, opacity: 0.55, interactive: false }).addTo(shapeLayer),
    })));
}

function drawBuses(fleet: FleetSnapshot, byId: ReadonlyMap<string, FleetVehicle>): void {
    for (const [id, { marker }] of buses) {
        if (byId.has(id)) continue;
        busLayer.removeLayer(marker);
        buses.delete(id);
    }
    for (const vehicle of fleet.vehicles) {
        const pair = fleet.pairs.find(({ vehicle_a, vehicle_b }) => vehicle_a === vehicle.id || vehicle_b === vehicle.id);
        const partner = pair && byId.get(pair.vehicle_a === vehicle.id ? pair.vehicle_b : pair.vehicle_a);
        const html = popupHtml(vehicle, partner, pair?.distance_meters ?? null, Date.now());
        const symbol = busSymbol(vehicle.line, colors.get(vehicle.line) ?? '');
        const known = buses.get(vehicle.id);
        if (known) {
            known.marker.setLatLng(vehicle.position).setSymbol(symbol).setPopupContent(html);
            known.line = vehicle.line;
        } else {
            const marker = createSymbolMarker(vehicle.position, symbol).addTo(busLayer);
            marker.bindPopup(html);
            buses.set(vehicle.id, { marker, line: vehicle.line });
        }
    }
}

function drawRings(fleet: FleetSnapshot, byId: ReadonlyMap<string, FleetVehicle>): void {
    for (const { marker } of rings) busLayer.removeLayer(marker);
    rings = fleet.pairs.flatMap((pair) => [pair.vehicle_a, pair.vehicle_b].flatMap((id, index) => {
        const vehicle = byId.get(id);
        if (!vehicle) return [];
        return [{ line: pair.line, marker: createSymbolMarker(vehicle.position, ringSymbol(index === 0)).addTo(busLayer) }];
    }));
}

/** Replacing the list drops keyboard focus, so it goes back where it was. */
function renderLegend(): void {
    const list = mustGetElement<HTMLElement>('lines');
    const focused = document.activeElement?.closest<HTMLElement>('#lines [data-line]')?.dataset['line'];
    list.innerHTML = legendHtml(lines, countByLine(snapshot?.vehicles ?? []), selectedLine);
    if (focused) list.querySelector<HTMLElement>(`[data-line="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
}

/** Once, when the first answer says which city this is. */
function introduce(fleet: FleetSnapshot): void {
    const { name, attribution: source, map: home } = fleet;
    document.title = `${name} Live Map`;
    mustGetElement<HTMLElement>('page-title').textContent = `${name} Live`;
    mustGetElement<HTMLElement>('credit').textContent = creditText(fleet);
    mustGetElement<HTMLElement>('about-credit').textContent = creditText(fleet);
    attribution.addAttribution(`Data: ${escapeHtml(source ?? name)}`);
    if (home) map.setView(home.center, narrowScreen.matches ? home.zoom - 1 : home.zoom);
    updateDetailLevel();
}

function render(fleet: FleetSnapshot): void {
    const byId = new Map(fleet.vehicles.map((vehicle) => [vehicle.id, vehicle]));
    drawBuses(fleet, byId);
    drawRings(fleet, byId);
    applySelection();
    renderLegend();
    mustGetElement<HTMLElement>('headline').innerHTML = headlineHtml(fleet);
    mustGetElement<HTMLElement>('pairs-list').innerHTML = pairsHtml(fleet.pairs, byId, colors);
}

document.addEventListener('click', (event) => {
    if (!(event.target instanceof Element)) return;
    const line = event.target.closest<HTMLElement>('[data-line]')?.dataset['line'];
    if (line) {
        selectedLine = selectedLine === line ? null : line;
        applySelection();
        renderLegend();
        return;
    }
    const id = event.target.closest<HTMLElement>('[data-focus-vehicle]')?.dataset['focusVehicle'];
    const bus = id ? buses.get(id) : undefined;
    if (!bus) return;
    selectedLine = null;
    applySelection();
    renderLegend();
    setSheetExpanded(false);
    map.setView(bus.marker.getLatLng(), Math.max(map.getZoom(), VEHICLE_ZOOM), { animate });
});

async function refresh(): Promise<void> {
    try {
        const fleet = await fetchFleet(AGENCY_ID);
        if (!snapshot) introduce(fleet);
        if (lines.length === 0) {
            ({ lines } = await fetchFleetLines(AGENCY_ID));
            colors = new Map(lines.map(({ id, color }) => [id, color]));
            drawShapes();
        }
        snapshot = fleet;
        markDataReceived(Math.max(0, Date.now() - new Date(snapshot.updated_at).getTime()));
        render(snapshot);
    } catch (err) {
        console.error('Failed to refresh:', err);
        markOffline();
        if (snapshot) return;
        mustGetElement<HTMLElement>('headline').innerHTML =
            '<span class="headline-text">Live data did not load. Trying again every 30 seconds.</span>';
    }
}

void initCitySwitch(location.pathname.replace(/\/$/, ''));
initInfoToggle();
initSheet();
startFreshnessTimer();
void refresh();
setInterval(() => { void refresh(); }, REFRESH_INTERVAL_MS);
