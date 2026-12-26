/**
 * Stateful core behind the live transit map.
 *
 * WHAT THIS FILE OWNS:
 *   - marker caches (vehicles + bunching events) and their eviction
 *   - popup HTML builders for both marker kinds
 *   - the route and severity filters (dim everything else)
 *
 * Markers are SVG symbols styled by map.css (see lib/symbol-marker.ts). This
 * file only decides which symbol and classes apply.
 *
 * Exercised by tests/api/map-logic.test.ts, which mocks Leaflet: functions
 * that touch the map receive their layer as a parameter for that reason.
 */

import * as L from 'leaflet';
import type { LatLng, LayerGroup, Polyline, PopupOptions } from 'leaflet';

import type { BunchingEntry, DelayEntry } from '../src/api/types.js';
import { escapeHtml, formatSeconds } from './lib/format.js';
import { t } from './lib/i18n.js';
import { chooseLabels } from './lib/label-placement.js';
import { deviationLabel, markerText, severityOf } from './lib/severity.js';
import type { SeverityId } from './lib/severity.js';
import { createSymbolMarker, ringSymbol, vehicleSymbol } from './lib/symbol-marker.js';
import type { SymbolMarker } from './lib/symbol-marker.js';

// ── Constants ────────────────────────────────────────────────────────────

const REFRESH_INTERVAL_MS = 30_000;

/** Refreshes a vehicle may miss before its marker is removed. */
const GRACE_REFRESHES = 2;

// Boston city center. Typed as a tuple so Leaflet's strict typings accept it.
const MAP_CENTER: [number, number] = [42.3601, -71.0589];
const MAP_ZOOM = 12;

const DIMMED_CLASS = 'is-dimmed';
const SELECTED_CLASS = 'is-selected';
const STALE_CLASS = 'is-stale';
const LABELLED_CLASS = 'is-labelled';

/** Free space between two printed delays when the map is zoomed out. */
const LABEL_SPACING_PX = 40;

// ── Types ────────────────────────────────────────────────────────────────

/** Leaflet position tuple ([lat, lon], not GeoJSON order). */
type LatLon = [number, number];

interface DelayMarkerEntry {
    marker: SymbolMarker;
    /** Consecutive refreshes this vehicle was absent from. */
    misses: number;
    route_id: string | null;
    severity: SeverityId;
    text: string;
    deviationSeconds: number;
}

/** A legend category: one severity, or the vehicles of bunched pairs. */
type SeverityFilter = SeverityId | 'bunched';

/** Vehicle A, vehicle B, link. A slot is null while its position is unknown. */
type BunchingMarkers = [SymbolMarker | null, SymbolMarker | null, Polyline | null];

interface BunchingMarkerEntry {
    markers: BunchingMarkers;
    vehicleIds: [string, string];
    /** Consecutive refreshes this event was absent from. */
    misses: number;
    route_id: string | null;
}

// ── State ────────────────────────────────────────────────────────────────

const delayCache = new Map<string, DelayMarkerEntry>();
const bunchingCache = new Map<string, BunchingMarkerEntry>();

let activeRouteFilter: string | null = null;
let activeSeverityFilter: SeverityFilter | null = null;

// ── Cache keys ───────────────────────────────────────────────────────────

function delayMarkerKey(entry: DelayEntry): string {
    return entry.vehicle_id;
}

function bunchingKey(entry: BunchingEntry): string {
    return `${entry.route_id}:${entry.vehicle_a}:${entry.vehicle_b}`;
}

// ── Popups ───────────────────────────────────────────────────────────────

function popupRow(label: string, value: string): string {
    return `<div><dt>${label}</dt><dd>${escapeHtml(value)}</dd></div>`;
}

function routeButton(routeId: string | null): string {
    if (!routeId) return '';
    const id = escapeHtml(routeId);
    return `<button type="button" class="text-button" data-open-route="${id}">${t('See route {route}', { route: id })}</button>`;
}

/** One row per bunched partner, and a note for partners missing from the map. */
function partnerHtml(vehicleId: string, pairs: BunchingEntry[], located: ReadonlySet<string>): { rows: string; notes: string } {
    let rows = '';
    let notes = '';
    for (const pair of pairs) {
        if (pair.vehicle_a !== vehicleId && pair.vehicle_b !== vehicleId) continue;
        const partner = pair.vehicle_a === vehicleId ? pair.vehicle_b : pair.vehicle_a;
        rows += popupRow(t('Bunched with'), t('{vehicle}, closest {distance} m', {
            vehicle: partner, distance: Math.round(pair.min_distance_meters),
        }));
        if (!located.has(partner)) notes += missingPartnerNote(partner);
    }
    return { rows, notes };
}

function missingPartnerNote(vehicleId: string): string {
    return `<p class="popup-note">${t('{vehicle} is not on the map: it has not reached a stop in the last 3 minutes.', { vehicle: escapeHtml(vehicleId) })}</p>`;
}

function formatPopup(
    entry: DelayEntry,
    pairs: BunchingEntry[] = [],
    located: ReadonlySet<string> = new Set(),
): string {
    const partners = partnerHtml(entry.vehicle_id, pairs, located);
    const title = entry.route_long_name || entry.route_id || t('Unknown route');
    const severity = severityOf(entry.deviation_seconds);
    const offset = formatSeconds(entry.deviation_seconds);
    const against = entry.deviation_seconds < 0
        ? t('{time} ahead of schedule', { time: offset })
        : t('{time} behind schedule', { time: offset });
    return `
        <p class="popup-status popup-status--${severity}">${deviationLabel(entry.deviation_seconds)}</p>
        <p class="popup-title">${escapeHtml(title)}</p>
        <dl class="popup-facts">
            ${popupRow(t('Route'), entry.route_id || t('Unknown'))}
            ${popupRow(t('Vehicle'), entry.vehicle_id)}
            ${popupRow(entry.kind === 'departure' ? t('Last departure') : t('Last arrival'), against)}
            ${popupRow(t('Trip'), entry.trip_id || t('Unknown'))}
            ${partners.rows}
        </dl>
        ${partners.notes}
        ${routeButton(entry.route_id)}
    `;
}

function formatBunchingPopup(entry: BunchingEntry, missingVehicles: string[] = []): string {
    const durationMs = new Date(entry.end_time).getTime() - new Date(entry.start_time).getTime();
    return `
        <p class="popup-status popup-status--bunched">${t('Bunched pair')}</p>
        <p class="popup-title">${t('Two vehicles running together on route {route}', { route: escapeHtml(entry.route_id || t('unknown')) })}</p>
        <dl class="popup-facts">
            ${popupRow(t('Vehicles'), `${entry.vehicle_a} + ${entry.vehicle_b}`)}
            ${popupRow(t('Closest'), t('{distance} m apart', { distance: Math.round(entry.min_distance_meters) }))}
            ${popupRow(t('Together for'), formatSeconds(durationMs / 1000))}
        </dl>
        ${missingVehicles.map(missingPartnerNote).join('')}
        ${routeButton(entry.route_id)}
    `;
}

/** Room for the attribution above the popup and the zoom buttons below it. */
const POPUP_OPTIONS: PopupOptions = {
    offset: [0, -4],
    autoPanPaddingTopLeft: [12, 36],
    autoPanPaddingBottomRight: [12, 100],
};

const popupHtml = new WeakMap<SymbolMarker | Polyline, string>();

/**
 * Replacing a popup's content drops keyboard focus inside it, so do it only
 * when the content changed, and put the focus back on the popup's button.
 */
function updatePopup(layer: SymbolMarker | Polyline, html: string): void {
    if (popupHtml.get(layer) === html) return;
    popupHtml.set(layer, html);

    const focused = document.activeElement;
    const wasInPopup = Boolean(focused?.closest('.leaflet-popup-content'));
    layer.setPopupContent(html);
    if (wasInPopup && !focused?.isConnected) focusPopup();
}

function focusPopup(): void {
    document.querySelector<HTMLElement>('.leaflet-popup-content button')?.focus({ preventScroll: true });
}

// ── Vehicle position index ───────────────────────────────────────────────

/**
 * Keep the most recent stop event per vehicle: a vehicle has one document per
 * stop it visited, and only the last one says where it is now.
 */
function buildVehiclePositions(delays: DelayEntry[]): {
    uniqueDelays: DelayEntry[];
    positions: Map<string, LatLon>;
} {
    const latestByVehicle = new Map<string, DelayEntry>();
    for (const delay of delays) {
        const existing = latestByVehicle.get(delay.vehicle_id);
        if (!existing || new Date(delay.actual_at) > new Date(existing.actual_at)) {
            latestByVehicle.set(delay.vehicle_id, delay);
        }
    }

    const uniqueDelays = [...latestByVehicle.values()];
    const positions = new Map<string, LatLon>();
    for (const delay of uniqueDelays) {
        const position = positionOf(delay);
        if (position) positions.set(delay.vehicle_id, position);
    }
    return { uniqueDelays, positions };
}

function positionOf(delay: DelayEntry): LatLon | null {
    if (!delay.location?.coordinates) return null;
    const [lon, lat] = delay.location.coordinates;
    return [lat, lon];
}

// ── Marker appearance ────────────────────────────────────────────────────

function isOtherRoute(routeId: string | null): boolean {
    return activeRouteFilter !== null && routeId !== activeRouteFilter;
}

function isBunched(vehicleId: string): boolean {
    return [...bunchingCache.values()].some((entry) => entry.vehicleIds.includes(vehicleId));
}

function isVehicleDimmed(vehicleId: string, entry: DelayMarkerEntry): boolean {
    if (isOtherRoute(entry.route_id)) return true;
    if (activeSeverityFilter === null) return false;
    if (activeSeverityFilter === 'bunched') return !isBunched(vehicleId);
    return entry.severity !== activeSeverityFilter;
}

function isBunchingDimmed(entry: BunchingMarkerEntry): boolean {
    if (isOtherRoute(entry.route_id)) return true;
    return activeSeverityFilter !== null && activeSeverityFilter !== 'bunched';
}

/**
 * Single place that turns state into classes. Filter and staleness used to
 * write opacities separately, so the last writer hid the other's state.
 */
function applyClasses(layers: ReadonlyArray<SymbolMarker | Polyline | null>, dimmed: boolean, stale: boolean): void {
    const isFiltering = activeRouteFilter !== null || activeSeverityFilter !== null;
    for (const layer of layers) {
        const classes = layer?.getElement()?.classList;
        classes?.toggle(DIMMED_CLASS, dimmed);
        classes?.toggle(SELECTED_CLASS, isFiltering && !dimmed);
        classes?.toggle(STALE_CLASS, stale);
    }
}

function applyVehicleState(vehicleId: string, entry: DelayMarkerEntry): void {
    applyClasses([entry.marker], isVehicleDimmed(vehicleId, entry), entry.misses > 0);
}

function applyBunchingState(entry: BunchingMarkerEntry): void {
    applyClasses(entry.markers, isBunchingDimmed(entry), entry.misses > 0);
}

function applyAllStates(): void {
    for (const [vehicleId, entry] of delayCache) applyVehicleState(vehicleId, entry);
    for (const entry of bunchingCache.values()) applyBunchingState(entry);
}

// ── Vehicle markers ──────────────────────────────────────────────────────

function createDelayMarker(delay: DelayEntry, position: LatLon, popup: string, layer: LayerGroup): DelayMarkerEntry {
    const severity = severityOf(delay.deviation_seconds);
    const text = markerText(delay.deviation_seconds);
    const marker = createSymbolMarker(position, vehicleSymbol(severity, text));
    marker
        .bindPopup(popup, POPUP_OPTIONS)
        .addTo(layer);

    const entry = { marker, misses: 0, route_id: delay.route_id, severity, text, deviationSeconds: delay.deviation_seconds };
    applyVehicleState(delay.vehicle_id, entry);
    return entry;
}

function updateDelayMarker(entry: DelayMarkerEntry, delay: DelayEntry, position: LatLon, popup: string): void {
    const severity = severityOf(delay.deviation_seconds);
    const text = markerText(delay.deviation_seconds);

    entry.marker.setLatLng(position);
    updatePopup(entry.marker, popup);
    // Redrawing replaces the symbol's elements, so skip it when nothing changed.
    if (severity !== entry.severity || text !== entry.text) {
        entry.marker.setSymbol(vehicleSymbol(severity, text));
        entry.severity = severity;
        entry.text = text;
    }
    entry.deviationSeconds = delay.deviation_seconds;
    entry.route_id = delay.route_id;
    entry.misses = 0;
    applyVehicleState(delay.vehicle_id, entry);
}

/**
 * Create or update a marker per vehicle. `pairs` lets a popup name the bunched
 * partner. Returns the vehicle IDs seen.
 */
function updateDelayMarkers(delays: DelayEntry[], layer: LayerGroup, pairs: BunchingEntry[] = []): Set<string> {
    const seen = new Set<string>();
    const located = new Set(delays.filter(positionOf).map(delayMarkerKey));

    for (const delay of delays) {
        const position = positionOf(delay);
        if (!position) continue;

        const key = delayMarkerKey(delay);
        seen.add(key);

        const popup = formatPopup(delay, pairs, located);
        const cached = delayCache.get(key);
        if (cached) {
            updateDelayMarker(cached, delay, position, popup);
        } else {
            delayCache.set(key, createDelayMarker(delay, position, popup, layer));
        }
    }

    evictStaleDelays(seen, layer);
    return seen;
}

/**
 * Fade vehicles missing from the latest response and remove them after the
 * grace period, so one late window does not make the map flicker.
 */
function evictStaleDelays(seenIds: Set<string>, layer: LayerGroup): void {
    for (const [key, entry] of delayCache) {
        if (seenIds.has(key)) continue;

        entry.misses++;
        if (entry.misses >= GRACE_REFRESHES) {
            layer.removeLayer(entry.marker);
            delayCache.delete(key);
        } else {
            applyVehicleState(key, entry);
        }
    }
}

/**
 * Mark the worst delays that fit without touching. Zoomed out, map.css prints
 * the minutes only on these. `project` turns a position into screen pixels.
 */
function placeLabels(project: (position: LatLng) => { x: number; y: number }): void {
    const candidates = [...delayCache]
        .filter(([, entry]) => entry.text !== '')
        .map(([id, entry]) => {
            const { x, y } = project(entry.marker.getLatLng());
            return { id, x, y, weight: entry.deviationSeconds };
        });
    const labelled = chooseLabels(candidates, LABEL_SPACING_PX);
    for (const [id, entry] of delayCache) {
        const element = entry.marker.getElement();
        element?.classList.toggle(LABELLED_CLASS, labelled.has(id));
        // Last in its group is drawn on top, so no equal vehicle hides the number.
        if (labelled.has(id)) element?.parentElement?.append(element);
    }
}

// ── Bunching markers ─────────────────────────────────────────────────────

function createBunchingRing(position: LatLon, isFirst: boolean, popup: string, layer: LayerGroup): SymbolMarker {
    const ring = createSymbolMarker(position, ringSymbol(isFirst));
    ring.bindPopup(popup, POPUP_OPTIONS).addTo(layer);
    return ring;
}

function placeBunchingRing(
    ring: SymbolMarker | null,
    position: LatLon | undefined,
    isFirst: boolean,
    popup: string,
    layer: LayerGroup,
): SymbolMarker | null {
    if (!position) return ring;
    if (!ring) return createBunchingRing(position, isFirst, popup, layer);
    ring.setLatLng(position);
    updatePopup(ring, popup);
    return ring;
}

function placeBunchingLink(
    link: Polyline | null,
    positionA: LatLon | undefined,
    positionB: LatLon | undefined,
    popup: string,
    layer: LayerGroup,
): Polyline | null {
    if (!positionA || !positionB) return link;
    if (!link) {
        return L.polyline([positionA, positionB], { className: 'bunching-link' })
            .bindPopup(popup, POPUP_OPTIONS)
            .addTo(layer);
    }
    link.setLatLngs([positionA, positionB]);
    updatePopup(link, popup);
    return link;
}

/**
 * Draw or move one event. Either position may arrive in a later refresh than
 * the event itself, so missing parts are created whenever they become known.
 */
function placeBunchingEvent(
    entry: BunchingMarkerEntry,
    positionA: LatLon | undefined,
    positionB: LatLon | undefined,
    popup: string,
    layer: LayerGroup,
): void {
    const [oldRingA, oldRingB, link] = entry.markers;
    const ringA = placeBunchingRing(oldRingA, positionA, oldRingB === null, popup, layer);
    const ringB = placeBunchingRing(oldRingB, positionB, ringA === null, popup, layer);
    entry.markers = [
        ringA,
        ringB,
        placeBunchingLink(link, positionA, positionB, popup, layer),
    ];
    entry.misses = 0;
    applyBunchingState(entry);
}

function updateBunchingMarkers(
    events: BunchingEntry[],
    positions: Map<string, LatLon>,
    layer: LayerGroup,
): Set<string> {
    const seen = new Set<string>();

    for (const event of events) {
        const key = bunchingKey(event);
        seen.add(key);

        let entry = bunchingCache.get(key);
        if (!entry) {
            entry = {
                markers: [null, null, null],
                vehicleIds: [event.vehicle_a, event.vehicle_b],
                misses: 0,
                route_id: event.route_id,
            };
            bunchingCache.set(key, entry);
        }
        placeBunchingEvent(
            entry,
            positions.get(event.vehicle_a),
            positions.get(event.vehicle_b),
            formatBunchingPopup(event, [event.vehicle_a, event.vehicle_b].filter((id) => !positions.has(id))),
            layer,
        );
    }

    evictStaleBunching(seen, layer);
    // Vehicles are drawn before the pairs, so the pairs may have just changed
    // which vehicles this filter highlights.
    if (activeSeverityFilter === 'bunched') applyAllStates();
    return seen;
}

/** Same grace period as evictStaleDelays, for every part of an event. */
function evictStaleBunching(seenKeys: Set<string>, layer: LayerGroup): void {
    for (const [key, entry] of bunchingCache) {
        if (seenKeys.has(key)) continue;

        entry.misses++;
        if (entry.misses >= GRACE_REFRESHES) {
            for (const part of entry.markers) {
                if (part) layer.removeLayer(part);
            }
            bunchingCache.delete(key);
        } else {
            applyBunchingState(entry);
        }
    }
}

// ── Filters ──────────────────────────────────────────────────────────────

/** Dim every marker outside `routeId`; null shows all routes again. */
function filterByRoute(routeId: string | null): void {
    activeRouteFilter = routeId;
    applyAllStates();
}

/** Dim every marker outside one legend category; null shows them all again. */
function filterBySeverity(filter: SeverityFilter | null): void {
    activeSeverityFilter = filter;
    applyAllStates();
}

function getActiveSeverityFilter(): SeverityFilter | null { return activeSeverityFilter; }

function getActiveRouteFilter(): string | null { return activeRouteFilter; }

/** Current marker positions of one route, to frame it on the map. */
function routePositions(routeId: string): LatLon[] {
    return [...delayCache.values()]
        .filter((entry) => entry.route_id === routeId)
        .map((entry) => {
            const { lat, lng } = entry.marker.getLatLng();
            return [lat, lng];
        });
}

function isVehicleHidden(vehicleId: string): boolean {
    const entry = delayCache.get(vehicleId);
    return entry !== undefined && isVehicleDimmed(vehicleId, entry);
}

function getVehicleMarker(vehicleId: string): SymbolMarker | null {
    return delayCache.get(vehicleId)?.marker ?? null;
}

// ── Test helpers ─────────────────────────────────────────────────────────

/** Reset mutable state between tests. */
function resetState(): void {
    delayCache.clear();
    bunchingCache.clear();
    activeRouteFilter = null;
    activeSeverityFilter = null;
}

export {
    REFRESH_INTERVAL_MS,
    GRACE_REFRESHES,
    MAP_CENTER,
    MAP_ZOOM,
    delayCache,
    bunchingCache,
    delayMarkerKey,
    bunchingKey,
    formatPopup,
    formatBunchingPopup,
    buildVehiclePositions,
    updateDelayMarkers,
    updateBunchingMarkers,
    placeLabels,
    filterByRoute,
    getActiveRouteFilter,
    filterBySeverity,
    getActiveSeverityFilter,
    isVehicleHidden,
    routePositions,
    getVehicleMarker,
    focusPopup,
    resetState,
};

export type { SeverityFilter, DelayMarkerEntry, BunchingMarkerEntry, LatLon };
