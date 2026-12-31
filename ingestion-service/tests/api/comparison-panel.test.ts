// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('leaflet', () => ({}));

import { buildZones } from '../../frontend/lib/zones.js';
import { initComparison } from '../../frontend/panels/comparison.js';
import { stationHtml } from '../../frontend/station-logic.js';
import { answerHtml } from '../../frontend/zones-logic.js';
import type { RouteComparison } from '../../src/api/types.js';
import type { FleetDirection, FleetStation, LatLon } from '../../src/fleet/types.js';

const MAP_HTML = readFileSync(join(import.meta.dirname, '../../src/public/map.html'), 'utf8');
const HOSTILE = '<img src=x onerror=alert(1)>';

function route(id: string, overrides: Partial<RouteComparison> = {}): RouteComparison {
    return { route_id: id, route_long_name: `Name of ${id}`, now_seconds: 370, usual_seconds: 185, is_worse: true, ...overrides };
}

const answer = (routes: RouteComparison[], isWeekend = false) => ({ generated_at: '2026-12-30T13:45:00Z', is_weekend: isWeekend, routes });
const el = (id: string): HTMLElement => document.getElementById(id)!;

beforeEach(() => { document.documentElement.innerHTML = new DOMParser().parseFromString(MAP_HTML, 'text/html').documentElement.innerHTML; });

describe('worse than usual', () => {
    test('lists only the routes that are worse', () => {
        initComparison().update(answer([route('28'), route('1', { is_worse: false })]));
        expect(el('worse-section').hidden).toBe(false);
        expect(el('worse-list').textContent).toContain('6 min, usual 3');
        expect(el('worse-list').querySelectorAll('[data-open-route]')).toHaveLength(1);
    });

    test('hides the list when no route is, and when the answer is missing', () => {
        const panel = initComparison();
        panel.update(answer([route('28')]));
        panel.update(null);
        expect(el('worse-section').hidden).toBe(true);
        panel.update(answer([route('28', { is_worse: false })]));
        expect(el('worse-section').hidden).toBe(true);
    });

    test('explains the open route', () => {
        const panel = initComparison();
        panel.update(answer([route('28')], true));
        expect(el('route-usual-section').hidden).toBe(true);
        panel.showRoute('28');
        expect(el('route-usual').textContent).toMatch(/Worse than usual[\s\S]*weekend[\s\S]*3m 5s is usual/);
        panel.showRoute('unknown');
        expect(el('route-usual-section').hidden).toBe(true);
    });

    test('escapes the names of the feed', () => {
        initComparison().update(answer([route(HOSTILE, { route_long_name: HOSTILE })]));
        expect(el('worse-list').querySelector('img')).toBeNull();
    });
});

describe('usual wait of a station', () => {
    const direction = (usual: FleetDirection['usual']): FleetDirection => ({
        line: '1', toward: 'North', heading: 'N', passages: 20, every_seconds: 600, longest_seconds: 900,
        wait_seconds: 360, scheduled_seconds: 300, usual, last_passage_at: null,
    });
    const station = (usual: FleetDirection['usual'], index = 0): FleetStation => {
        const position: LatLon = [19.4 + (index % 2) * 0.02, -99.1 + Math.floor(index / 2) * 0.02];
        return { id: `S${index}`, name: `S${index}`, position, directions: [direction(usual)] };
    };
    const zoneText = (usual: FleetDirection['usual']): string => {
        const place = buildZones([0, 1, 2, 3].map((index) => station(usual, index)))!.places[0]!;
        return answerHtml(place, 0, new Map(), false);
    };

    test('is shown with its station and its zone', () => {
        const worse = { wait_seconds: 120, is_worse: true };
        expect(stationHtml(station(worse), new Map(), 0)).toContain('2 min, now it is worse');
        expect(zoneText(worse)).toContain('Worse than usual: at this hour it is 2');
        expect(zoneText({ wait_seconds: 300, is_worse: false })).toContain('Usual at this hour: 5');
    });

    test('is left out until it is known', () => {
        expect(stationHtml(station(null), new Map(), 0)).not.toContain('Usual wait');
        expect(zoneText(null)).not.toMatch(/usual/i);
    });
});
