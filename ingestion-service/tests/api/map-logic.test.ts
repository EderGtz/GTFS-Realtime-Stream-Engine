// @vitest-environment jsdom
/**
 * Unit tests for map-logic.ts — the pure logic layer behind the
 * MBTA live transit map.
 *
 * Leaflet (L) is mocked since we run in jsdom, not a browser.
 * Every function that touches Leaflet receives its layer objects as
 * parameters, so the mocks only need to track method calls.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';

// ── Leaflet mock ──────────────────────────────────────────────────────

function createLayerMock() {
    return {
        addLayer: vi.fn(),
        removeLayer: vi.fn(),
        addTo: vi.fn().mockReturnThis(),
        refreshClusters: vi.fn(),
    };
}

function createMarkerMock() {
    const element = document.createElement('div');
    return {
        setLatLng: vi.fn().mockReturnThis(),
        setLatLngs: vi.fn().mockReturnThis(),
        setSymbol: vi.fn().mockReturnThis(),
        setPopupContent: vi.fn().mockReturnThis(),
        bindPopup: vi.fn().mockReturnThis(),
        addTo: vi.fn().mockReturnThis(),
        getElement: () => element,
        element,
    };
}

// map-logic.ts imports Leaflet from npm (bundled by esbuild), so the mock
// replaces the MODULE instead of a global. vi.hoisted builds it before the
// hoisted vi.mock registration runs; `L` here is the same object the module
// under test receives.

const { L } = vi.hoisted(() => {
    // Minimal Leaflet module — just enough for the functions under test.
    const L = {
        polyline: vi.fn(() => createMarkerMock()),
    };
    return { L };
});

vi.mock('leaflet', () => L);

// The real symbol builders, with a fake marker: drawing needs a live map.
const { createSymbolMarker } = vi.hoisted(() => ({ createSymbolMarker: vi.fn() }));
vi.mock('../../frontend/lib/symbol-marker.ts', async (importOriginal) => ({
    ...(await importOriginal()),
    createSymbolMarker,
}));

beforeEach(() => {
    // The module mock is shared across tests — zero the call history so the
    // per-test call-count assertions start from 0 (implementations stay).
    vi.clearAllMocks();
    createSymbolMarker.mockImplementation(() => createMarkerMock());
});

// ── Import after the module mock is set up ────────────────────────────

const mod = await import('../../frontend/map-logic.ts');
const { fetchLiveData } = await import('../../frontend/lib/api.ts');
const { escapeHtml, formatAge, formatSeconds } = await import('../../frontend/lib/format.ts');
const { SEVERITIES, deviationLabel, markerText, severityOf } = await import('../../frontend/lib/severity.ts');

const {
    formatPopup,
    formatBunchingPopup,
    delayMarkerKey,
    bunchingKey,
    buildVehiclePositions,
    updateDelayMarkers,
    updateBunchingMarkers,
    placeLabels,
    filterByRoute,
    getActiveRouteFilter,
    filterBySeverity,
    isVehicleHidden,
    resetState,
    delayCache,
    bunchingCache,
    GRACE_REFRESHES,
} = mod;

// ── Fixtures ──────────────────────────────────────────────────────────

function makeDelay(overrides = {}) {
    return {
        vehicle_id: 'bus-101',
        trip_id: 'trip-1',
        kind: 'arrival',
        deviation_seconds: 60,
        actual_at: new Date().toISOString(),
        location: { type: 'Point', coordinates: [-71.0589, 42.3601] },
        route_id: 'Red',
        route_long_name: 'Red Line',
        ...overrides,
    };
}

function makeBunching(overrides = {}) {
    return {
        route_id: 'Red',
        route_long_name: 'Red Line',
        vehicle_a: 'bus-101',
        vehicle_b: 'bus-202',
        min_distance_meters: 12.5,
        start_time: new Date(Date.now() - 180_000).toISOString(),
        end_time: new Date(Date.now() - 20_000).toISOString(),
        ...overrides,
    };
}

// ═══════════════════════════════════════════════════════════════════════
// Deviation helpers
// ═══════════════════════════════════════════════════════════════════════

describe('severityOf', () => {
    test('uses the same 3-minute limit as the API and the hourly history', () => {
        expect(severityOf(-181)).toBe('early');
        expect(severityOf(-180)).toBe('on-time');
        expect(severityOf(0)).toBe('on-time');
        expect(severityOf(180)).toBe('on-time');
        expect(severityOf(181)).toBe('slight');
    });

    test('separates slight, late and very late at 5 and 10 minutes', () => {
        expect(severityOf(300)).toBe('slight');
        expect(severityOf(301)).toBe('late');
        expect(severityOf(600)).toBe('late');
        expect(severityOf(601)).toBe('very-late');
    });

    test('ranks severities from worst to best', () => {
        const ranks = SEVERITIES.map((severity) => severity.rank);
        expect(ranks).toEqual([...ranks].sort((a, b) => b - a));
    });
});

describe('deviationLabel', () => {
    test('says on time within 3 minutes either way', () => {
        expect(deviationLabel(0)).toBe('on time');
        expect(deviationLabel(180)).toBe('on time');
        expect(deviationLabel(-180)).toBe('on time');
    });

    test('says how early or late beyond that', () => {
        expect(deviationLabel(-240)).toBe('4 min early');
        expect(deviationLabel(300)).toBe('5 min late');
    });

    test('counts completed minutes so the text never leaves its band', () => {
        expect(deviationLabel(580)).toBe('9 min late');
        expect(deviationLabel(601)).toBe('10 min late');
    });
});

describe('markerText', () => {
    test('prints the minutes only for serious delays', () => {
        expect(markerText(301)).toBe('5');
        expect(markerText(900)).toBe('15');
        expect(markerText(300)).toBe('');
        expect(markerText(0)).toBe('');
        expect(markerText(-900)).toBe('');
    });
});

describe('formatSeconds', () => {
    test('carries rounded seconds into the minutes', () => {
        expect(formatSeconds(119.6)).toBe('2m');
        expect(formatSeconds(59.7)).toBe('1m');
    });

    test('formats the absolute value', () => {
        expect(formatSeconds(-90)).toBe('1m 30s');
        expect(formatSeconds(0)).toBe('0s');
    });
});

describe('escapeHtml', () => {
    test('escapes markup and both kinds of quotes', () => {
        expect(escapeHtml(`<a b="c" d='e'>&`)).toBe('&lt;a b=&quot;c&quot; d=&#39;e&#39;&gt;&amp;');
    });
});

// ═══════════════════════════════════════════════════════════════════════
// formatAge
// ═══════════════════════════════════════════════════════════════════════

describe('formatAge', () => {
    test('< 1 second → "just now"', () => {
        expect(formatAge(500)).toBe('just now');
    });

    test('seconds only', () => {
        expect(formatAge(5000)).toBe('5s');
    });

    test('minutes and seconds', () => {
        expect(formatAge(90_000)).toBe('1m 30s');
    });

    test('exact minute', () => {
        expect(formatAge(120_000)).toBe('2m 0s');
    });

    test('hours and minutes', () => {
        expect(formatAge(4_000_000)).toBe('1h 6m');
    });
});

// ═══════════════════════════════════════════════════════════════════════
// Cache keys
// ═══════════════════════════════════════════════════════════════════════

describe('delayMarkerKey', () => {
    test('returns vehicle_id', () => {
        expect(delayMarkerKey(makeDelay())).toBe('bus-101');
    });
});

describe('bunchingKey', () => {
    test('returns route:vehicleA:vehicleB', () => {
        expect(bunchingKey(makeBunching())).toBe('Red:bus-101:bus-202');
    });
});

// ═══════════════════════════════════════════════════════════════════════
// Popup formatters
// ═══════════════════════════════════════════════════════════════════════

describe('formatPopup', () => {
    test('includes route, vehicle, status, and kind', () => {
        const html = formatPopup(makeDelay());
        expect(html).toContain('Red Line');
        expect(html).toContain('bus-101');
        expect(html).toContain('on time');
        expect(html).toContain('arrival');
        expect(html).toContain('trip-1');
    });

    test('falls back to route_id when route_long_name missing', () => {
        const html = formatPopup(makeDelay({ route_long_name: undefined }));
        expect(html).toContain('Red');
    });

    test('escapes every value that comes from the feed', () => {
        const attack = '<img src=x onerror=alert(1)>';
        const html = formatPopup(makeDelay({
            vehicle_id: attack, trip_id: attack, route_id: attack, route_long_name: attack,
        }));
        expect(html).not.toContain('<img');
        expect(html).toContain('&lt;img');
    });

    test('says ahead of or behind schedule', () => {
        expect(formatPopup(makeDelay({ deviation_seconds: -240 }))).toContain('4m ahead of schedule');
        expect(formatPopup(makeDelay({ deviation_seconds: 240 }))).toContain('4m behind schedule');
    });
});

describe('bunched partner in popups', () => {
    test('names the partner and says when it is not on the map', () => {
        const html = formatPopup(makeDelay(), [makeBunching()], new Set(['bus-101']));
        expect(html).toContain('bus-202, closest 13 m');
        expect(html).toContain('bus-202 is not on the map');
    });

    test('omits the note when both vehicles are on the map', () => {
        const html = formatPopup(makeDelay(), [makeBunching()], new Set(['bus-101', 'bus-202']));
        expect(html).toContain('Bunched with');
        expect(html).not.toContain('not on the map');
    });

    test('says nothing for a vehicle outside every pair', () => {
        expect(formatPopup(makeDelay({ vehicle_id: 'bus-9' }), [makeBunching()])).not.toContain('Bunched with');
    });

    test('escapes the partner ID', () => {
        const html = formatPopup(makeDelay(), [makeBunching({ vehicle_b: '<i>' })]);
        expect(html).not.toContain('<i>');
    });
});

describe('formatBunchingPopup', () => {
    test('includes route, vehicles, distance, duration', () => {
        const html = formatBunchingPopup(makeBunching());
        expect(html).toContain('route Red');
        expect(html).toContain('bus-101');
        expect(html).toContain('bus-202');
        expect(html).toContain('13 m');  // Math.round(12.5) = 13
        expect(html).toContain('2m 40s');
        expect(html).toContain('Bunched pair');
    });

    test('escapes route and vehicle IDs', () => {
        const html = formatBunchingPopup(makeBunching({ route_id: '<b>', vehicle_a: '<i>' }));
        expect(html).not.toContain('<b>');
        expect(html).not.toContain('<i>');
    });
});

// ═══════════════════════════════════════════════════════════════════════
// buildVehiclePositions
// ═══════════════════════════════════════════════════════════════════════

describe('buildVehiclePositions', () => {
    test('returns Map of vehicle_id → [lat, lon]', () => {
        const { positions } = buildVehiclePositions([
            makeDelay(),
            makeDelay({
                vehicle_id: 'bus-202',
                location: { type: 'Point', coordinates: [-71.065, 42.352] },
            }),
        ]);

        expect(positions).toBeInstanceOf(Map);
        expect(positions.get('bus-101')).toEqual([42.3601, -71.0589]);
        expect(positions.get('bus-202')).toEqual([42.352, -71.065]);
    });

    test('deduplicates by vehicle_id keeping the most recent', () => {
        const older = makeDelay({ actual_at: new Date(Date.now() - 60_000).toISOString() });
        const newer = makeDelay({ actual_at: new Date().toISOString() });

        const { uniqueDelays } = buildVehiclePositions([older, newer]);
        expect(uniqueDelays).toHaveLength(1);
        expect(uniqueDelays[0]).toBe(newer);
    });

    test('skips entries without location', () => {
        const { positions } = buildVehiclePositions([
            makeDelay({ location: null }),
        ]);
        expect(positions.size).toBe(0);
    });

    test('swaps GeoJSON [lon, lat] to Leaflet [lat, lon]', () => {
        const { positions } = buildVehiclePositions([
            makeDelay({
                location: { type: 'Point', coordinates: [-80.0, 40.0] },
            }),
        ]);
        expect(positions.get('bus-101')).toEqual([40.0, -80.0]);
    });
});

// ═══════════════════════════════════════════════════════════════════════
// Vehicle markers
// ═══════════════════════════════════════════════════════════════════════

describe('updateDelayMarkers', () => {
    beforeEach(() => resetState());

    test('creates new markers and returns the vehicles seen', () => {
        const seen = updateDelayMarkers(
            [makeDelay(), makeDelay({ vehicle_id: 'bus-202' })],
            createLayerMock(),
        );
        expect(seen).toEqual(new Set(['bus-101', 'bus-202']));
        expect(delayCache.size).toBe(2);
    });

    test('draws severity as class and text, and stacks the worst on top', () => {
        const layer = createLayerMock();
        updateDelayMarkers([
            makeDelay(),
            makeDelay({ vehicle_id: 'bus-202', deviation_seconds: 720 }),
        ], layer);

        const [onTime, veryLate] = createSymbolMarker.mock.calls.map(([, symbol]) => symbol);
        expect(onTime.className).toContain('vehicle--on-time');
        expect(veryLate.className).toContain('vehicle--very-late');
        expect(veryLate.svg).toContain('>12<');
        expect(veryLate.level).toBeGreaterThan(onTime.level);
        expect(createSymbolMarker.mock.results[0].value.addTo).toHaveBeenCalledWith(layer);
    });

    test('skips vehicles without a location', () => {
        const seen = updateDelayMarkers([makeDelay({ location: null })], createLayerMock());
        expect(seen.size).toBe(0);
        expect(createSymbolMarker).not.toHaveBeenCalled();
    });

    test('moves an existing marker and changes its icon only with its severity', () => {
        const layer = createLayerMock();
        updateDelayMarkers([makeDelay()], layer);
        const { marker } = delayCache.get('bus-101');

        updateDelayMarkers([makeDelay({ deviation_seconds: 90 })], layer);
        expect(marker.setLatLng).toHaveBeenCalledWith([42.3601, -71.0589]);
        expect(marker.setPopupContent).toHaveBeenCalled();
        expect(marker.setSymbol).not.toHaveBeenCalled();

        updateDelayMarkers([makeDelay({ deviation_seconds: 700 })], layer);
        expect(delayCache.get('bus-101').marker).toBe(marker);
        expect(marker.setSymbol).toHaveBeenCalledTimes(1);
    });

    test('leaves the popup alone while its content is the same', () => {
        const layer = createLayerMock();
        updateDelayMarkers([makeDelay({ deviation_seconds: 90 })], layer);
        const { marker } = delayCache.get('bus-101');
        updateDelayMarkers([makeDelay({ deviation_seconds: 95 })], layer);
        updateDelayMarkers([makeDelay({ deviation_seconds: 95 })], layer);
        expect(marker.setPopupContent).toHaveBeenCalledTimes(1);
    });

    test('fades a missing vehicle, then removes it after the grace period', () => {
        const layer = createLayerMock();
        updateDelayMarkers([makeDelay()], layer);
        const { marker } = delayCache.get('bus-101');

        for (let i = 1; i < GRACE_REFRESHES; i++) updateDelayMarkers([], layer);
        expect(marker.element.classList.contains('is-stale')).toBe(true);
        expect(delayCache.has('bus-101')).toBe(true);

        updateDelayMarkers([], layer);
        expect(layer.removeLayer).toHaveBeenCalledWith(marker);
        expect(delayCache.has('bus-101')).toBe(false);
    });

    test('restores a vehicle that comes back within the grace period', () => {
        const layer = createLayerMock();
        updateDelayMarkers([makeDelay()], layer);
        updateDelayMarkers([], layer);
        updateDelayMarkers([makeDelay()], layer);

        const entry = delayCache.get('bus-101');
        expect(entry.misses).toBe(0);
        expect(entry.marker.element.classList.contains('is-stale')).toBe(false);
    });
});

// ═══════════════════════════════════════════════════════════════════════
// Bunching markers
// ═══════════════════════════════════════════════════════════════════════

describe('updateBunchingMarkers', () => {
    const bothPositions = new Map([
        ['bus-101', [42.36, -71.05]],
        ['bus-202', [42.35, -71.06]],
    ]);

    beforeEach(() => resetState());

    test('draws a ring per vehicle and a link between them', () => {
        const seen = updateBunchingMarkers([makeBunching()], bothPositions, createLayerMock());
        expect(seen).toEqual(new Set(['Red:bus-101:bus-202']));
        expect(createSymbolMarker).toHaveBeenCalledTimes(2);
        expect(L.polyline).toHaveBeenCalledWith(
            [[42.36, -71.05], [42.35, -71.06]],
            { className: 'bunching-link' },
        );
    });

    test('draws one ring and no link while one position is unknown', () => {
        const onlyA = new Map([['bus-101', [42.36, -71.05]]]);
        updateBunchingMarkers([makeBunching()], onlyA, createLayerMock());
        expect(createSymbolMarker).toHaveBeenCalledTimes(1);
        expect(L.polyline).not.toHaveBeenCalled();
    });

    test('marks one ring per pair with a 2, even with one position known', () => {
        const ringHtml = () => createSymbolMarker.mock.calls.map(([, symbol]) => symbol.svg);
        updateBunchingMarkers([makeBunching()], new Map([['bus-202', [42.35, -71.06]]]), createLayerMock());
        expect(ringHtml()).toHaveLength(1);
        expect(ringHtml()[0]).toContain('>2<');

        updateBunchingMarkers([makeBunching()], bothPositions, createLayerMock());
        expect(ringHtml().filter((html) => html.includes('>2<'))).toHaveLength(1);
    });

    test('completes the pair when the missing position arrives later', () => {
        const layer = createLayerMock();
        updateBunchingMarkers([makeBunching()], new Map(), layer);
        expect(bunchingCache.get('Red:bus-101:bus-202').markers).toEqual([null, null, null]);

        updateBunchingMarkers([makeBunching()], bothPositions, layer);
        expect(bunchingCache.get('Red:bus-101:bus-202').markers).not.toContain(null);
    });

    test('moves the existing parts instead of drawing them again', () => {
        const layer = createLayerMock();
        updateBunchingMarkers([makeBunching()], bothPositions, layer);
        const [ringA, , link] = bunchingCache.get('Red:bus-101:bus-202').markers;

        updateBunchingMarkers([makeBunching()], bothPositions, layer);
        expect(createSymbolMarker).toHaveBeenCalledTimes(2);
        expect(ringA.setLatLng).toHaveBeenCalledWith([42.36, -71.05]);
        expect(link.setLatLngs).toHaveBeenCalled();
    });

    test('fades every part of a missing event, then removes them all', () => {
        const layer = createLayerMock();
        updateBunchingMarkers([makeBunching()], bothPositions, layer);
        const { markers } = bunchingCache.get('Red:bus-101:bus-202');

        for (let i = 1; i < GRACE_REFRESHES; i++) updateBunchingMarkers([], bothPositions, layer);
        for (const part of markers) expect(part.element.classList.contains('is-stale')).toBe(true);

        updateBunchingMarkers([], bothPositions, layer);
        expect(layer.removeLayer).toHaveBeenCalledTimes(3);
        expect(bunchingCache.size).toBe(0);
    });
});

// ═══════════════════════════════════════════════════════════════════════
// Route filter
// ═══════════════════════════════════════════════════════════════════════

describe('filterByRoute', () => {
    const classesOf = (vehicleId) => delayCache.get(vehicleId).marker.element.classList;
    const twoRoutes = () => [makeDelay(), makeDelay({ vehicle_id: 'bus-202', route_id: '28' })];

    beforeEach(() => resetState());

    test('dims other routes and highlights the chosen one', () => {
        updateDelayMarkers(twoRoutes(), createLayerMock());
        filterByRoute('28');
        expect(getActiveRouteFilter()).toBe('28');
        expect(classesOf('bus-101').contains('is-dimmed')).toBe(true);
        expect(classesOf('bus-202').contains('is-dimmed')).toBe(false);
        expect(classesOf('bus-202').contains('is-selected')).toBe(true);
    });

    test('applies to vehicles that appear in a later refresh', () => {
        filterByRoute('28');
        updateDelayMarkers(twoRoutes(), createLayerMock());
        expect(classesOf('bus-101').contains('is-dimmed')).toBe(true);
    });

    test('keeps a stale vehicle faded while filtering', () => {
        const layer = createLayerMock();
        updateDelayMarkers(twoRoutes(), layer);
        updateDelayMarkers([], layer);
        filterByRoute('28');
        expect(classesOf('bus-202').contains('is-stale')).toBe(true);
    });

    test('shows everything again when cleared', () => {
        updateDelayMarkers(twoRoutes(), createLayerMock());
        filterByRoute('28');
        filterByRoute(null);
        expect(classesOf('bus-101').contains('is-dimmed')).toBe(false);
        expect(classesOf('bus-202').contains('is-selected')).toBe(false);
    });
});

// ═══════════════════════════════════════════════════════════════════════
// fetchLiveData (lib/api.ts — typed fetch wrapper)
// ═══════════════════════════════════════════════════════════════════════

describe('fetchLiveData', () => {
    test('returns parsed JSON on success', async () => {
        const body = { delays: [], bunching: [], meta: {} };
        globalThis.fetch = vi.fn().mockResolvedValue({
            ok: true,
            json: () => Promise.resolve(body),
        });

        const result = await fetchLiveData();
        expect(result).toEqual(body);
        // The endpoint lives in lib/api.ts now — lock the URL.
        expect(globalThis.fetch).toHaveBeenCalledWith('/v1/status/live');
    });

    test('throws on non-OK response', async () => {
        globalThis.fetch = vi.fn().mockResolvedValue({
            ok: false,
            status: 503,
        });

        await expect(fetchLiveData())
            .rejects.toThrow('HTTP 503');
    });
});

// ═══════════════════════════════════════════════════════════════════════
// resetState
// ═══════════════════════════════════════════════════════════════════════

describe('placeLabels', () => {
    const isLabelled = (vehicleId) => delayCache.get(vehicleId).marker.element.classList.contains('is-labelled');

    beforeEach(() => resetState());

    test('labels the worst of two overlapping delays, never a vehicle without minutes', () => {
        updateDelayMarkers([
            makeDelay({ deviation_seconds: 400 }),
            makeDelay({ vehicle_id: 'bus-202', deviation_seconds: 900 }),
            makeDelay({ vehicle_id: 'bus-303' }),
        ], createLayerMock());
        for (const { marker } of delayCache.values()) marker.getLatLng = () => ({ lat: 0, lng: 0 });

        placeLabels(() => ({ x: 0, y: 0 }));
        expect(isLabelled('bus-101')).toBe(false);
        expect(isLabelled('bus-202')).toBe(true);
        expect(isLabelled('bus-303')).toBe(false);
    });
});

describe('placeLabels stacking', () => {
    beforeEach(() => resetState());

    test('draws the labelled vehicle over an equal one in the same spot', () => {
        updateDelayMarkers([
            makeDelay({ deviation_seconds: 900 }),
            makeDelay({ vehicle_id: 'bus-202', deviation_seconds: 700 }),
        ], createLayerMock());
        const group = document.createElement('div');
        for (const { marker } of delayCache.values()) {
            marker.getLatLng = () => ({ lat: 0, lng: 0 });
            group.append(marker.element);
        }
        placeLabels(() => ({ x: 0, y: 0 }));
        expect(group.lastElementChild).toBe(delayCache.get('bus-101').marker.element);
    });
});

describe('filterBySeverity', () => {
    const isDimmed = (vehicleId) => delayCache.get(vehicleId).marker.element.classList.contains('is-dimmed');
    const lateAndOnTime = () => [makeDelay({ deviation_seconds: 400 }), makeDelay({ vehicle_id: 'bus-202' })];

    beforeEach(() => resetState());

    test('highlights one severity and dims the rest', () => {
        updateDelayMarkers(lateAndOnTime(), createLayerMock());
        filterBySeverity('late');
        expect(isDimmed('bus-101')).toBe(false);
        expect(isDimmed('bus-202')).toBe(true);
        expect(isVehicleHidden('bus-202')).toBe(true);
        filterBySeverity(null);
        expect(isDimmed('bus-202')).toBe(false);
    });

    test('follows a vehicle whose severity changes', () => {
        const layer = createLayerMock();
        updateDelayMarkers(lateAndOnTime(), layer);
        filterBySeverity('late');
        updateDelayMarkers([makeDelay(), makeDelay({ vehicle_id: 'bus-202', deviation_seconds: 500 })], layer);
        expect(isDimmed('bus-101')).toBe(true);
        expect(isDimmed('bus-202')).toBe(false);
    });

    test('highlights the vehicles of bunched pairs, also when the pair appears later', () => {
        const layer = createLayerMock();
        const { uniqueDelays, positions } = buildVehiclePositions([...lateAndOnTime(), makeDelay({ vehicle_id: 'bus-303' })]);
        updateDelayMarkers(uniqueDelays, layer);
        filterBySeverity('bunched');
        expect(isDimmed('bus-101')).toBe(true);
        updateBunchingMarkers([makeBunching()], positions, layer);
        expect(isDimmed('bus-101')).toBe(false);
        expect(isDimmed('bus-303')).toBe(true);
    });

    test('dims the rings of bunched pairs under any other category', () => {
        updateBunchingMarkers([makeBunching()], new Map([['bus-101', [42.36, -71.05]]]), createLayerMock());
        filterBySeverity('late');
        const [ring] = bunchingCache.get('Red:bus-101:bus-202').markers;
        expect(ring.element.classList.contains('is-dimmed')).toBe(true);
    });

    test('combines with the route filter', () => {
        updateDelayMarkers([
            makeDelay({ deviation_seconds: 400 }),
            makeDelay({ vehicle_id: 'bus-202', deviation_seconds: 400, route_id: '28' }),
        ], createLayerMock());
        filterByRoute('28');
        filterBySeverity('late');
        expect(isDimmed('bus-101')).toBe(true);
        expect(isDimmed('bus-202')).toBe(false);
    });
});

describe('resetState', () => {
    test('clears the caches and the filter', () => {
        updateDelayMarkers([makeDelay()], createLayerMock());
        filterByRoute('28');

        resetState();

        expect(delayCache.size).toBe(0);
        expect(bunchingCache.size).toBe(0);
        expect(getActiveRouteFilter()).toBeNull();
    });
});
