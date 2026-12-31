import { describe, expect, test, vi } from 'vitest';

vi.mock('leaflet', () => ({}));

import { baseStyle, lineOpacity } from '../../frontend/panels/route-lines.js';
import { findStation, gapsHtml, measuringNote, minutes, notableGaps, stationHtml, stationOptionsHtml } from '../../frontend/station-logic.js';
import type { FleetDirection, FleetStation } from '../../src/fleet/types.js';

const NOW = Date.parse('2026-12-28T14:00:00Z');
const HOSTILE = '<img src=x onerror=alert(1)>';
const COLORS = new Map([['1', 'D40D0D']]);

function direction(overrides: Partial<FleetDirection> = {}): FleetDirection {
    return {
        line: '1', toward: 'El Caminero', passages: 12, every_seconds: 290, longest_seconds: 660, wait_seconds: 190,
        scheduled_seconds: 180, heading: 'N', usual: null, last_passage_at: new Date(NOW - 130_000).toISOString(), ...overrides,
    };
}

function station(name: string, directions = [direction()]): FleetStation {
    return { id: name, name, position: [19.4, -99.1], directions };
}

describe('station view', () => {
    test('compares the real service with the timetable', () => {
        const html = stationHtml(station('Reforma'), COLORS, NOW);
        for (const text of ['A bus every 5 min', 'every 3 min', '11 min', '2 min ago', 'To El Caminero']) expect(html).toContain(text);
    });

    test('says so when there are too few buses, or no service', () => {
        const few = direction({ passages: 2, every_seconds: null, longest_seconds: null, wait_seconds: null });
        expect(stationHtml(station('A', [few]), COLORS, NOW)).toContain('Not enough buses to say');
        const none = direction({ passages: 0, every_seconds: null, longest_seconds: null, wait_seconds: null, scheduled_seconds: null, last_passage_at: null });
        expect(stationHtml(station('A', [none]), COLORS, NOW)).toContain('No service at this hour');
    });

    test('explains a missing wait when most scheduled buses were not seen', () => {
        const unseen = direction({ passages: 4, every_seconds: null, longest_seconds: null, wait_seconds: null });
        const html = stationHtml(station('A', [unseen]), COLORS, NOW);
        expect(html).toContain('Most scheduled buses were not seen');
        expect(html).toContain('detour');
        expect(html).not.toContain('Average wait');
        expect(gapsHtml([station('A', [unseen]), station('B', [direction({ longest_seconds: 200 })])], COLORS)).toContain('Nothing far');
    });

    test('says for how long it has been measuring', () => {
        const note = (minutesAgo: number) => measuringNote({ measured_since: new Date(NOW - minutesAgo * 60_000).toISOString(), measured_at: new Date(NOW).toISOString() });
        expect(note(0)).toContain('just started');
        expect(note(20)).toContain('last 20 min');
        expect(note(300)).toBe('Measured over the last hour.');
    });

    test('formats minutes', () => {
        expect([20, 90, 600].map(minutes)).toEqual(['under 1 min', '2 min', '10 min']);
    });
});

describe('longest gaps', () => {
    test('lists the worst station of each line and direction', () => {
        const stations = [station('A', [direction({ longest_seconds: 900 })]), station('B', [direction({ longest_seconds: 1200 })])];
        expect(notableGaps(stations).map((gap) => gap.station.name)).toEqual(['B']);
    });

    test.each([
        ['short', { longest_seconds: 400 }],
        ['close to the timetable', { longest_seconds: 900, scheduled_seconds: 800 }],
        ['without a timetable', { longest_seconds: 900, scheduled_seconds: null }],
    ])('leaves out a gap that is %s', (_case, overrides) => {
        expect(notableGaps([station('A', [direction(overrides)])])).toEqual([]);
    });
});

test('does not call the service regular before measuring it', () => {
    expect(gapsHtml([station('A', [direction({ every_seconds: null, longest_seconds: null })])], COLORS)).toContain('Not enough buses seen yet');
    expect(gapsHtml([station('A', [direction({ longest_seconds: 200 })])], COLORS)).toContain('Nothing far from the timetable');
});

describe('station search', () => {
    const stations = ['Etiopía L2', 'Etiopía L3', 'Insurgentes', 'La Raza L1'].map((name) => station(name));

    test.each([['etiopia l3', 'Etiopía L3'], ['ETIO', 'Etiopía L2'], ['raza', 'La Raza L1']])('%s finds %s', (text, name) => {
        expect(findStation(stations, text)?.name).toBe(name);
    });

    test.each(['', '   ', 'zzz'])('"%s" finds nothing', (text) => {
        expect(findStation(stations, text)).toBeNull();
    });
});

test('escapes every text of the feed', () => {
    const hostile = station(HOSTILE, [direction({ toward: HOSTILE, line: HOSTILE, longest_seconds: 3000 })]);
    const html = stationHtml(hostile, COLORS, NOW) + gapsHtml([hostile], COLORS) + stationOptionsHtml([hostile]);
    expect(html).not.toContain('<img');
});

describe('route lines', () => {
    test('keeps buses in the background only where there are trains', () => {
        const bus = { rail: false };
        const train = { rail: true };
        expect(baseStyle(bus, [bus, train]).opacity).toBeLessThan(baseStyle(train, [bus, train]).opacity);
        expect(baseStyle(bus, [bus])).toEqual(baseStyle(train, [train]));
    });

    test('hides the lines, except the chosen one', () => {
        expect(lineOpacity('1', 0.5, null, true)).toBe(0.5);
        expect(lineOpacity('1', 0.5, null, false)).toBe(0);
        expect(lineOpacity('1', 0.5, '1', false)).toBeGreaterThan(0.9);
        expect(lineOpacity('2', 0.5, '1', false)).toBe(0);
        expect(lineOpacity('2', 0.5, '1', true)).toBeLessThan(0.5);
    });
});
