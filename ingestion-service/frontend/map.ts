/**
 * esbuild packs this module and everything it imports into a single file
 * (src/public/dist/map.js) which map.html loads as
 * `<script type="module" src="/dist/map.js">`.
 *
 * Wires the map, the sidebar panels and the 30 s refresh loop together.
 */
import * as L from 'leaflet';
import 'leaflet/dist/leaflet.css';

import {
    REFRESH_INTERVAL_MS,
    MAP_CENTER,
    MAP_ZOOM,
    buildVehiclePositions,
    focusPopup,
    getVehicleMarker,
    isVehicleHidden,
    placeLabels,
    routePositions,
    updateBunchingMarkers,
    updateDelayMarkers,
} from './map-logic.js';
import { fetchLiveData, fetchPipelineStatus, fetchRouteComparison, fetchRouteShapes } from './lib/api.js';
import { initLanguage } from './lib/i18n.js';
import { mutedTileLayer } from './lib/muted-tiles.js';
import { initSymbols } from './lib/symbol-marker.js';
import { prefersReducedMotion } from './lib/theme.js';
import {
    currentFreshness,
    dataAgeMs,
    markDataReceived,
    markOffline,
    startFreshnessTimer,
} from './panels/freshness.js';
import { initCitySwitch } from './panels/city-switch.js';
import { initComparison } from './panels/comparison.js';
import { initInfoToggle } from './panels/info-toggle.js';
import { renderLoadError, renderOverview } from './panels/overview.js';
import { initRouteLines } from './panels/route-lines.js';
import { initRouteSearch } from './panels/route-search.js';
import { initSeverityFilter, setSeverityFilter } from './panels/severity-filter.js';
import { initSheet, setSheetExpanded } from './panels/sheet.js';

initLanguage();

const NARROW_SCREEN = '(max-width: 760px)';
const VEHICLE_ZOOM = 16;
/** At this zoom and below, a city's worth of vehicles overlaps at full size. */
const FAR_ZOOM = 12;
const ROUTE_MAX_ZOOM = 14;
const ROUTE_PADDING_PX = 48;

const narrowScreen = window.matchMedia(NARROW_SCREEN);
const animate = !prefersReducedMotion();

/** Narrow maps start one step out so greater Boston still fits. */
function homeZoom(): number {
    return narrowScreen.matches ? MAP_ZOOM - 1 : MAP_ZOOM;
}

const map = L.map('map', {
    zoomControl: false,
    attributionControl: false,
    zoomAnimation: animate,
    fadeAnimation: animate,
}).setView(MAP_CENTER, homeZoom());

const attribution = L.control.attribution({ prefix: false }).addTo(map);
const zoom = L.control.zoom().addTo(map);

/**
 * The expanded sheet covers the bottom of a narrow map, and the tile policy
 * forbids hiding the attribution under the interface.
 */
function placeControls(): void {
    attribution.setPosition(narrowScreen.matches ? 'topright' : 'bottomright');
    zoom.setPosition(narrowScreen.matches ? 'bottomleft' : 'topright');
}
placeControls();
narrowScreen.addEventListener('change', placeControls);

mutedTileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    maxZoom: 19,
    // Load tiles when a gesture ends instead of at every level it crosses.
    updateWhenZooming: false,
}).addTo(map);

initSymbols(map);
const routeLines = initRouteLines(map, async () => (await fetchRouteShapes()).lines);

/**
 * Switch between the overview symbols and the full ones. Runs when a zoom
 * ends, never during the gesture, so it cannot slow it down.
 */
function updateDetailLevel(): void {
    map.getContainer().classList.toggle('is-far', map.getZoom() <= FAR_ZOOM);
    placeLabels((position) => map.latLngToLayerPoint(position));
}
map.on('zoomend', updateDetailLevel);

const vehicleLayer = L.layerGroup().addTo(map);
const bunchingLayer = L.layerGroup().addTo(map);

initInfoToggle();
void initCitySwitch('/map');
// The map is complete without the lines, so their failure is only logged.
routeLines.load().catch((err: unknown) => { console.error('Route lines did not load:', err); });
initSheet();
initSeverityFilter();
const comparison = initComparison();
const routeView = initRouteSearch({
    onOpen(routeId) {
        map.closePopup();
        setSeverityFilter(null);
        routeLines.highlight(routeId);
        comparison.showRoute(routeId);
        const positions = routePositions(routeId);
        if (positions.length === 0) return;
        map.fitBounds(L.latLngBounds(positions), {
            padding: [ROUTE_PADDING_PX, ROUTE_PADDING_PX],
            maxZoom: ROUTE_MAX_ZOOM,
            animate,
        });
    },
    onClose() {
        routeLines.highlight(null);
        comparison.showRoute(null);
        map.setView(MAP_CENTER, homeZoom(), { animate });
    },
});

function focusVehicle(vehicleId: string, showPopup: boolean): void {
    const marker = getVehicleMarker(vehicleId);
    if (!marker) return;
    if (isVehicleHidden(vehicleId)) setSeverityFilter(null);
    setSheetExpanded(false);
    map.setView(marker.getLatLng(), Math.max(map.getZoom(), VEHICLE_ZOOM), { animate });
    if (!showPopup) {
        map.getContainer().focus({ preventScroll: true });
        return;
    }
    marker.openPopup();
    focusPopup();
}

// Popups and lists are rewritten on every refresh, so their buttons are
// handled here once instead of being rewired each time.
document.addEventListener('click', (event) => {
    if (!(event.target instanceof Element)) return;
    const routeId = event.target.closest<HTMLElement>('[data-open-route]')?.dataset['openRoute'];
    if (routeId) {
        setSheetExpanded(true);
        void routeView.open(routeId);
        return;
    }
    const item = event.target.closest<HTMLElement>('[data-focus-vehicle]');
    const vehicleId = item?.dataset['focusVehicle'];
    // For a pair, a popup on one vehicle would cover the other.
    if (item && vehicleId) focusVehicle(vehicleId, item.dataset['focusPair'] === undefined);
});

let hasLoaded = false;

async function refresh(): Promise<void> {
    try {
        const [live, pipeline] = await Promise.all([
            fetchLiveData(),
            // Optional: without it, freshness falls back to the newest event.
            fetchPipelineStatus().catch(() => null),
        ]);
        const { uniqueDelays, positions } = buildVehiclePositions(live.delays);

        updateDelayMarkers(uniqueDelays, vehicleLayer, live.bunching);
        updateBunchingMarkers(live.bunching, positions, bunchingLayer);
        updateDetailLevel();
        markDataReceived(dataAgeMs(live, pipeline));
        renderOverview(uniqueDelays, live.bunching, new Set(positions.keys()), currentFreshness().state);
        hasLoaded = true;
        void routeView.refresh();
        // The map is complete without it.
        void fetchRouteComparison().then(comparison.update, (err: unknown) => {
            console.error('The comparison did not load:', err);
            comparison.update(null);
        });
    } catch (err) {
        console.error('Failed to refresh:', err);
        markOffline();
        if (!hasLoaded) renderLoadError();
    }
}

startFreshnessTimer();
void refresh();
setInterval(() => { void refresh(); }, REFRESH_INTERVAL_MS);
