import { describe, expect, test, vi } from 'vitest';

vi.mock('leaflet', () => ({}));

import { countByLine, creditText, headlineHtml, legendHtml, pairsHtml, popupHtml } from '../../frontend/fleet-logic.js';
import { busSymbol } from '../../frontend/lib/symbol-marker.js';
import { citySwitchHtml } from '../../frontend/panels/city-switch.js';
import type { FleetSnapshot, FleetVehicle } from '../../src/fleet/types.js';

const HOSTILE = '<img src=x onerror=alert(1)>';

function bus(overrides: Partial<FleetVehicle> = {}): FleetVehicle {
    return {
        id: '1', label: '2305', line: '1', route_id: '10', route_name: 'indios verdes - insurgentes',
        position: [19.4, -99.1], speed_kmh: 33.6, reported_at: '2026-12-26T18:00:00Z', ...overrides,
    };
}
const NOW = Date.parse('2026-12-26T18:00:20Z');

describe('live fleet page', () => {
    test('counts buses by line', () => {
        expect([...countByLine([bus(), bus({ id: '2' }), bus({ id: '3', line: '7' })])]).toEqual([['1', 2], ['7', 1]]);
    });

    test('marks the pressed line and shows zero for a line without buses', () => {
        const html = legendHtml([{ id: '1', color: 'D40D0D', paths: [] }, { id: '2', color: '8D1A96', paths: [] }], new Map([['1', 4]]), '1');
        expect(html).toContain('data-line="1" aria-pressed="true"');
        expect(html).toContain('data-line="2" aria-pressed="false"');
        expect(html).toContain('<span class="legend-count">0</span>');
    });

    test('says how many buses and pairs there are', () => {
        const fleet = (vehicles: FleetVehicle[], pairs: unknown[]) => ({ vehicles, pairs } as FleetSnapshot);
        expect(headlineHtml(fleet([bus()], []), 'live')).toContain('bus in service');
        expect(headlineHtml(fleet([bus(), bus(), bus()], [{ vehicle_a: '1', vehicle_b: '2' }, { vehicle_a: '2', vehicle_b: '3' }]), 'live')).toContain('buses in service, 3 running together with another');
        expect(headlineHtml(fleet([], []), 'live')).toContain('normal overnight');
        expect(headlineHtml(fleet([], []), 'stale')).toContain('The feed may be down');
    });

    test('shows the partner of a pair in the popup', () => {
        const html = popupHtml(bus(), bus({ label: '900' }), 42, NOW);
        expect(html).toContain('34 km/h');
        expect(html).toContain('900, 42 m apart');
    });

    test('credits the provider of the feed', () => {
        expect(creditText({ name: 'Metrobús', attribution: 'Metrobús, Ciudad de México' }))
            .toBe('Data: Metrobús, Ciudad de México. Independent project, not affiliated with or endorsed by Metrobús.');
        expect(creditText({ name: 'Other', attribution: null })).toContain('Data: Other.');
    });

    test('links every live city and marks the current one', () => {
        const html = citySwitchHtml([{ agency_id: 'metrobus-cdmx', city: 'Mexico City' }, { agency_id: 'x', city: HOSTILE }], '/map/metrobus-cdmx');
        expect(html).toContain('<a href="/map">Boston</a>');
        expect(html).toContain('<a href="/map/metrobus-cdmx" aria-current="page">Mexico City</a>');
        expect(html).not.toContain('<img');
    });

    test('escapes every text of the feed', () => {
        const hostile = bus({ line: HOSTILE, label: HOSTILE, route_name: HOSTILE, id: HOSTILE });
        const pair = { line: HOSTILE, vehicle_a: HOSTILE, vehicle_b: 'x', distance_meters: 1, since: '' };
        const html = popupHtml(hostile, hostile, 1, NOW)
            + pairsHtml([pair], new Map([[HOSTILE, hostile]]), new Map([[HOSTILE, HOSTILE]]))
            + legendHtml([{ id: HOSTILE, color: HOSTILE, paths: [] }], new Map(), null);
        expect(html).not.toContain('<img');
    });

    test('draws only a short line number and a real color', () => {
        expect(busSymbol('3', '7A9A01').svg).toContain('fill="#7A9A01"');
        expect(busSymbol(HOSTILE, HOSTILE).svg).not.toContain('img');
    });
});
