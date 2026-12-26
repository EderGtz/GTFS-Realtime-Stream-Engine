// @vitest-environment jsdom
/**
 * Sidebar panels against the real markup of map.html, so a renamed id breaks
 * a test instead of the page.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('leaflet', () => ({}));
vi.mock('../../frontend/charts/history-chart.js', () => ({ drawChart: vi.fn() }));

import type {
    BunchingEntry,
    DelayEntry,
    HourlyDataPoint,
    LiveResponse,
    PipelineStatusResponse,
    RoutePerformanceResponse,
} from '../../src/api/types.js';
import { drawChart } from '../../frontend/charts/history-chart.js';
import { ApiError } from '../../frontend/lib/api.js';
import { summarizeHistory } from '../../frontend/lib/history-summary.js';
import { SEVERITIES } from '../../frontend/lib/severity.js';
import { getActiveRouteFilter, getActiveSeverityFilter, resetState } from '../../frontend/map-logic.js';
import {
    DELAYED_AFTER_MS,
    STALE_AFTER_MS,
    dataAgeMs,
    describeFreshness,
    markDataReceived,
    markOffline,
    renderFreshness,
    resetFreshness,
} from '../../frontend/panels/freshness.js';
import { emptyMessage, latestVehicles, renderLoadError, renderOverview } from '../../frontend/panels/overview.js';
import { historySummaryHtml, initRouteSearch, liveFiguresHtml, searchErrorMessage } from '../../frontend/panels/route-search.js';
import { initSeverityFilter } from '../../frontend/panels/severity-filter.js';
import { initSheet } from '../../frontend/panels/sheet.js';

const MAP_HTML = readFileSync(join(import.meta.dirname, '../../src/public/map.html'), 'utf8');

function el(id: string): HTMLElement {
    const found = document.getElementById(id);
    if (!found) throw new Error(`missing #${id}`);
    return found;
}

function makeDelay(overrides: Partial<DelayEntry> = {}): DelayEntry {
    return {
        vehicle_id: 'y1', trip_id: 't1', route_id: '28', route_long_name: 'Mattapan - Ruggles',
        direction_id: 0, kind: 'arrival', deviation_seconds: 0,
        scheduled_at: '2026-12-22T12:00:00.000Z', actual_at: '2026-12-22T12:00:00.000Z',
        location: { type: 'Point', coordinates: [-71.06, 42.36] },
        ...overrides,
    };
}

function makeBunching(overrides: Partial<BunchingEntry> = {}): BunchingEntry {
    return {
        route_id: '28', direction_id: 0, vehicle_a: 'y1', vehicle_b: 'y2',
        start_time: '2026-12-22T12:00:00.000Z', end_time: '2026-12-22T12:02:00.000Z',
        observation_count: 5, min_distance_meters: 40, ...overrides,
    };
}

function makePoint(overrides: Partial<HourlyDataPoint> = {}): HourlyDataPoint {
    return {
        hour: '2026-12-22T12:00:00.000Z', avg_deviation: 60, p95_deviation: 120,
        vehicle_count: 10, on_time_pct: 80, bunching_events: 1,
        headway_passages: null, headway_bunched: null, headway_gapped: null, ...overrides,
    };
}

function makePerformance(routeId: string, count = 4): RoutePerformanceResponse {
    return {
        route_id: routeId, route_long_name: `Name of ${routeId}`, period: 'current',
        deviation: { count, avg_seconds: 60, p95_seconds: 120, max_seconds: 130, vehicles_on_time_pct: 75 },
        bunching: { active_events: 0, worst_distance_meters: null },
    };
}

beforeEach(() => {
    document.documentElement.innerHTML = MAP_HTML;
    Element.prototype.scrollIntoView = vi.fn();
    resetState();
    resetFreshness();
    vi.mocked(drawChart).mockClear();
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('map.html', () => {
    test('has a legend row for every severity with the same wording as the code', () => {
        for (const severity of SEVERITIES) {
            const row = document.querySelector(`[data-severity="${severity.id}"]`);
            expect(row?.querySelector('.legend-label')?.textContent).toBe(severity.label);
            expect(row?.querySelector('.legend-range')?.textContent).toBe(severity.range);
        }
    });

    test('has no inline styles, which the CSP rejects', () => {
        expect(document.querySelectorAll('[style], style')).toHaveLength(0);
    });

    test('names every button', () => {
        for (const button of document.querySelectorAll('button')) {
            const name = button.getAttribute('aria-label') ?? button.textContent?.trim();
            expect(name).toBeTruthy();
        }
    });
});

describe('freshness', () => {
    const live = (delays: DelayEntry[]): LiveResponse => ({
        delays, bunching: [],
        meta: { generated_at: '2026-12-22T12:01:00.000Z', delay_count: delays.length, bunching_count: 0 },
    });
    const pipeline = (age: number | null) => ({ last_message_age_seconds: age }) as PipelineStatusResponse;

    test('prefers the age reported by the pipeline', () => {
        expect(dataAgeMs(live([makeDelay()]), pipeline(42))).toBe(42_000);
    });

    test('falls back to the newest stop event when the pipeline is unknown', () => {
        const older = makeDelay({ actual_at: '2026-12-22T11:59:00.000Z' });
        expect(dataAgeMs(live([older, makeDelay()]), null)).toBe(60_000);
        expect(dataAgeMs(live([makeDelay()]), pipeline(null))).toBe(60_000);
    });

    test('is unknown without the pipeline and without events', () => {
        expect(dataAgeMs(live([]), null)).toBeNull();
    });

    test('moves from live to delayed to stale', () => {
        expect(describeFreshness(DELAYED_AFTER_MS - 1, false).state).toBe('live');
        expect(describeFreshness(DELAYED_AFTER_MS, false).state).toBe('delayed');
        expect(describeFreshness(STALE_AFTER_MS, false).state).toBe('stale');
        expect(describeFreshness(null, false).state).toBe('loading');
        expect(describeFreshness(null, true).state).toBe('offline');
    });

    test('a stopped pipeline reads as stale even though polling works', () => {
        markDataReceived(4_000_000);
        expect(el('freshness').dataset['state']).toBe('stale');
        expect(el('freshness').textContent).toContain('1h 6m');
    });

    test('keeps the age of the data while offline', () => {
        markDataReceived(30_000);
        markOffline();
        expect(el('freshness').dataset['state']).toBe('offline');
        expect(el('freshness').textContent).toContain('30s');
    });

    test('announces changes of state, not every second', () => {
        vi.useFakeTimers();
        markDataReceived(10_000);
        const announced = el('freshness-announcer').textContent;
        vi.advanceTimersByTime(5_000);
        renderFreshness();
        expect(el('freshness').textContent).toBe('Live, 15s old');
        expect(el('freshness-announcer').textContent).toBe(announced);
    });
});

describe('overview', () => {
    const noneLocated = new Set<string>();

    test('counts vehicles past 5 minutes in the headline', () => {
        renderOverview([
            makeDelay({ deviation_seconds: 301 }),
            makeDelay({ deviation_seconds: 900 }),
            makeDelay({ deviation_seconds: 300 }),
        ], [], noneLocated, 'live');
        expect(document.querySelector('.headline-figure')?.textContent).toBe('2');
        expect(el('headline').textContent).toContain('of 3 vehicles are more than');
    });

    test('fills the legend counts and scales bars to the largest group', () => {
        renderOverview([makeDelay(), makeDelay(), makeDelay({ deviation_seconds: 700 })], [], noneLocated, 'live');
        const row = document.querySelector('[data-severity="very-late"]');
        expect(row?.querySelector('.legend-count')?.textContent).toBe('1');
        expect(row?.querySelector<HTMLElement>('.legend-bar span')?.style.width).toBe('50%');
    });

    test('tells a quiet night from a stopped feed', () => {
        renderOverview([], [], noneLocated, 'live');
        expect(el('headline').textContent).toContain('normal overnight');
        renderOverview([], [], noneLocated, 'stale');
        expect(el('headline').textContent).toContain('may be down');
        expect(emptyMessage('offline')).toBe(emptyMessage('stale'));
    });

    test('does not claim that nobody is late while the feed is down', () => {
        renderOverview([], [], noneLocated, 'stale');
        expect(el('worst-list').textContent).toContain('Unknown');
        expect(document.querySelector('[data-severity="late"] .legend-count')?.textContent).toBe('–');
        renderOverview([], [], noneLocated, 'live');
        expect(el('worst-list').textContent).toContain('No vehicle is more than 5 minutes late');
    });

    test('lists the latest vehicles worst first', () => {
        const delays = [310, 900, 100, 600].map((s) => makeDelay({ vehicle_id: `v${s}`, deviation_seconds: s }));
        expect(latestVehicles(delays).map((delay) => delay.vehicle_id)).toEqual(['v900', 'v600', 'v310']);
    });

    test('escapes route names', () => {
        renderOverview([makeDelay({ deviation_seconds: 900, route_long_name: '<img src=x>' })], [], noneLocated, 'live');
        expect(el('worst-list').querySelector('img')).toBeNull();
    });

    test('links a bunched pair only when one of its vehicles is on the map', () => {
        renderOverview([makeDelay()], [makeBunching()], new Set(['y2']), 'live');
        expect(el('bunching-section').hidden).toBe(false);
        expect(el('bunching-list').querySelector('button')?.dataset['focusVehicle']).toBe('y2');

        renderOverview([makeDelay()], [makeBunching()], noneLocated, 'live');
        expect(el('bunching-list').querySelector('button')).toBeNull();
    });

    test('keeps keyboard focus on the same vehicle after a refresh', () => {
        const late = (id: string, s: number) => makeDelay({ vehicle_id: id, deviation_seconds: s });
        renderOverview([late('a', 900), late('b', 800)], [], noneLocated, 'live');
        el('worst-list').querySelector<HTMLElement>('[data-focus-vehicle="b"]')?.focus();
        renderOverview([late('b', 950), late('a', 900)], [], noneLocated, 'live');
        expect((document.activeElement as HTMLElement).dataset['focusVehicle']).toBe('b');

        renderOverview([late('c', 700)], [], noneLocated, 'live');
        expect((document.activeElement as HTMLElement).dataset['focusVehicle']).toBe('c');
    });

    test('explains a failed first load', () => {
        renderLoadError();
        expect(el('headline').textContent).toContain('did not load');
    });
});

describe('summarizeHistory', () => {
    test('weights averages by vehicles and skips hours without service', () => {
        const summary = summarizeHistory([
            makePoint({ on_time_pct: 100, avg_deviation: 0, vehicle_count: 1 }),
            makePoint({ on_time_pct: 50, avg_deviation: 100, vehicle_count: 9 }),
            makePoint({ on_time_pct: 0, vehicle_count: 0, bunching_events: 0 }),
        ]);
        expect(summary?.onTimePct).toBeCloseTo(55);
        expect(summary?.avgDeviationSeconds).toBeCloseTo(90);
        expect(summary?.worstHour.on_time_pct).toBe(50);
        expect(summary?.bunchingEvents).toBe(2);
    });

    test('measures bunching over all the stops, not as an average of hours', () => {
        const summary = summarizeHistory([
            makePoint({ headway_passages: 90, headway_bunched: 9, headway_gapped: 0 }),
            makePoint({ headway_passages: 10, headway_bunched: 9, headway_gapped: 5 }),
            makePoint(), // from before the timetable was used
        ]);
        expect(summary?.headway).toEqual({ bunchedPct: 18, gappedPct: 5 });
    });

    test('shows the count of close pairs only while there is nothing better', () => {
        const html = (point: HourlyDataPoint) =>
            historySummaryHtml({ route_id: '1', days: 1, data_points: [point] });
        expect(html(makePoint())).toContain('Bunching events');

        const measured = html(makePoint({ headway_passages: 50, headway_bunched: 4, headway_gapped: 3 }));
        expect(measured).not.toContain('Bunching events');
        expect(measured).toMatch(/Bunched at stops[^%]*8%/);
        expect(measured).toMatch(/After a long gap[^%]*6%/);
    });

    test('returns null when no hour had service', () => {
        expect(summarizeHistory([])).toBeNull();
        expect(summarizeHistory([makePoint({ vehicle_count: 0 })])).toBeNull();
    });
});

describe('route view', () => {
    function setup() {
        const onOpen = vi.fn();
        const onClose = vi.fn();
        return { view: initRouteSearch({ onOpen, onClose }), onOpen, onClose };
    }

    function stubFetch(answer: (url: string) => unknown, status = 200) {
        const fetchMock = vi.fn(async (url: string) => ({
            ok: status < 400, status, json: async () => answer(url),
        }));
        vi.stubGlobal('fetch', fetchMock);
        return fetchMock;
    }

    const answerAny = (url: string) => url.includes('/history')
        ? { route_id: 'x', days: 7, data_points: [makePoint()] }
        : makePerformance(url.split('/')[3] ?? '');

    test('opens a route, filters the map and loads its history', async () => {
        stubFetch(answerAny);
        const { view, onOpen } = setup();
        await view.open(' 28 ');
        await vi.waitFor(() => { expect(drawChart).toHaveBeenCalledTimes(1); });

        expect(el('overview').hidden).toBe(true);
        expect(el('route-title').textContent).toBe('Name of 28');
        expect(getActiveRouteFilter()).toBe('28');
        expect(onOpen).toHaveBeenCalledWith('28');
    });

    test('shows history for the second route too', async () => {
        stubFetch(answerAny);
        const { view } = setup();
        await view.open('28');
        await view.open('1');
        await vi.waitFor(() => { expect(el('history-chart-wrap').hidden).toBe(false); });
        expect(el('route-title').textContent).toBe('Name of 1');
    });

    test('ignores a slow answer for a route that is no longer wanted', async () => {
        let releaseSlow = (): void => {};
        const slow = new Promise<void>((resolve) => { releaseSlow = resolve; });
        vi.stubGlobal('fetch', vi.fn(async (url: string) => {
            if (url.includes('/routes/28/')) await slow;
            return { ok: true, status: 200, json: async () => answerAny(url) };
        }));
        const { view } = setup();
        const first = view.open('28');
        await view.open('1');
        releaseSlow();
        await first;
        expect(el('route-title').textContent).toBe('Name of 1');
    });

    test('goes back to all routes', async () => {
        stubFetch(answerAny);
        const { view, onClose } = setup();
        await view.open('28');
        el('route-back').click();
        expect(el('route-view').hidden).toBe(true);
        expect(el('route-chip').hidden).toBe(true);
        expect(getActiveRouteFilter()).toBeNull();
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    test('rejects an invalid ID without calling the API', async () => {
        const fetchMock = stubFetch(answerAny);
        await setup().view.open('<script>');
        expect(fetchMock).not.toHaveBeenCalled();
        expect(el('route-search-message').textContent).toContain('letters, numbers and hyphens');
        expect(el('route-search-input').getAttribute('aria-invalid')).toBe('true');
    });

    test('keeps the overview when the route does not exist', async () => {
        stubFetch(() => ({}), 404);
        await setup().view.open('999');
        expect(el('overview').hidden).toBe(false);
        expect(el('route-search-message').textContent).toContain('No route has that ID');
    });

    test('keeps the last figures when a refresh fails', async () => {
        stubFetch(answerAny);
        const { view } = setup();
        await view.open('28');
        const before = el('route-live').innerHTML;
        stubFetch(() => ({}), 500);
        await view.refresh();
        expect(el('route-live').innerHTML).toBe(before);
    });

    test('keeps the route name when the route goes quiet', async () => {
        stubFetch(answerAny);
        const { view } = setup();
        await view.open('28');
        stubFetch(() => ({ ...makePerformance('28', 0), route_long_name: null }));
        await view.refresh();
        expect(el('route-title').textContent).toBe('Name of 28');
    });

    test('clears a pending search when going back', async () => {
        stubFetch(answerAny);
        const { view } = setup();
        await view.open('28');
        vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
        void view.open('Red');
        expect(el('route-search-message').textContent).toBe('Searching');
        el('route-back').click();
        expect(el('route-search-message').textContent).toBe('');
    });

    test('separates network failures from server errors', () => {
        expect(searchErrorMessage(new TypeError('failed'))).toContain('Could not reach the server');
        expect(searchErrorMessage(new ApiError(429))).toContain('Too many requests');
        expect(searchErrorMessage(new ApiError(503))).toContain('HTTP 503');
    });

    test('labels the count as stops, and explains an idle route', () => {
        expect(liveFiguresHtml(makePerformance('28', 4))).toContain('75% of 4');
        expect(liveFiguresHtml(makePerformance('28', 0))).toContain('No vehicle on this route');
    });
});

describe('severity filter', () => {
    const button = (id: string) => document.querySelector<HTMLButtonElement>(`.legend button[data-severity="${id}"]`);

    test('turns on, switches category and turns off', () => {
        initSeverityFilter();
        button('late')?.click();
        expect(getActiveSeverityFilter()).toBe('late');
        expect(button('late')?.getAttribute('aria-pressed')).toBe('true');

        button('bunched')?.click();
        expect(getActiveSeverityFilter()).toBe('bunched');
        expect(button('late')?.getAttribute('aria-pressed')).toBe('false');

        button('bunched')?.click();
        expect(getActiveSeverityFilter()).toBeNull();
        expect(button('bunched')?.getAttribute('aria-pressed')).toBe('false');
    });
});

describe('bottom sheet', () => {
    test('toggles and reports its state', () => {
        initSheet();
        const toggle = el('sheet-toggle');
        toggle.click();
        expect(el('sidebar').classList.contains('is-expanded')).toBe(true);
        expect(toggle.getAttribute('aria-expanded')).toBe('true');
        toggle.click();
        expect(toggle.getAttribute('aria-expanded')).toBe('false');
    });
});
