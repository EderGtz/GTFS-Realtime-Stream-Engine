// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';

vi.mock('leaflet', () => ({}));

import { buildZones, clip, placeName, type Place, type ZoneMap } from '../../frontend/lib/zones.js';
import { answerHtml, distanceText, waitColor, waitText, zoneLegendHtml, zoneListHtml, zoneTargets } from '../../frontend/zones-logic.js';
import type { FleetDirection, FleetStation, LatLon } from '../../src/fleet/types.js';

const HOSTILE = '<img src=x onerror=alert(1)>';
const COLORS = new Map([['1', 'D40D0D']]);
/** About 2.2 km. */
const STEP = 0.02;

function direction(overrides: Partial<FleetDirection> = {}): FleetDirection {
    return {
        line: '1', toward: 'North', passages: 20, every_seconds: 200, longest_seconds: 400, wait_seconds: 120,
        scheduled_seconds: 180, heading: 'N', usual: null, last_passage_at: null, ...overrides,
    };
}

function station(name: string, position: LatLon, directions = [direction()]): FleetStation {
    return { id: name, name, position, directions };
}

/** Rows and columns of stations, 2.2 km apart. */
function grid(size: number): FleetStation[] {
    return Array.from({ length: size * size }, (_, index) => {
        return station(`S${index}`, [19.4 + Math.floor(index / size) * STEP, -99.1 + (index % size) * STEP]);
    });
}

function mustBuild(stations: FleetStation[]): ZoneMap {
    const zones = buildZones(stations);
    if (!zones) throw new Error('no zones');
    return zones;
}

function contains(shape: LatLon[], [lat, lon]: LatLon): boolean {
    const sides = shape.map(([lat1, lon1], index) => {
        const [lat2, lon2] = shape[(index + 1) % shape.length]!;
        return (lon2 - lon1) * (lat - lat1) - (lat2 - lat1) * (lon - lon1);
    });
    return shape.length > 2 && (sides.every((side) => side > 0) || sides.every((side) => side < 0));
}

/** Always the same points, so a failure can be repeated. */
function scattered(count: number): LatLon[] {
    let seed = 7;
    const next = (): number => (seed = (seed * 48271) % 2147483647) / 2147483647;
    return Array.from({ length: count }, () => [19.3 + next() * 0.2, -99.2 + next() * 0.2]);
}

describe('zones', () => {
    test('every point is in the zone of its closest station, and in no other', () => {
        const zones = mustBuild(scattered(40).map((at, index) => station(`S${index}`, at)));
        let checked = 0;
        for (const point of scattered(2_040).slice(40)) {
            const owners = zones.places.filter(({ zone }) => contains(zone, point));
            if (owners.length === 0) continue; // Outside the network.
            expect(owners).toEqual([zones.closest(point).place]);
            checked += 1;
        }
        expect(checked).toBeGreaterThan(1_000);
    });

    test('the walkable part ends at one kilometer', () => {
        const [first] = mustBuild(grid(3)).places;
        const tops = first!.reach.map(([lat]) => Math.abs(lat - first!.at[0]) * 111_320);
        expect(Math.max(...tops)).toBeCloseTo(1_000, 0);
    });

    test('joins the platforms of one place, but not two stations', () => {
        const [first, ...others] = grid(3);
        const { places } = mustBuild([
            { ...first!, name: 'Hidalgo L3' }, station('Hidalgo L7', [19.4005, -99.1], [direction({ line: '7' })]), ...others,
        ]);
        expect(places).toHaveLength(9);
        expect(places[0]).toMatchObject({ name: 'Hidalgo', lines: ['1', '7'] });
        expect(places[0]!.stations.map(({ name }) => name)).toEqual(['Hidalgo L3', 'Hidalgo L7']);
    });

    test('finds the hole left by a missing station', () => {
        // The center of a grid of five by five.
        const { spots } = mustBuild(grid(5).filter((_, index) => index !== 12));
        // Its neighbors to the north are farther than those to the east (2,226 m
        // against 2,100), so the point as far from three of them is 123 m away.
        expect(Math.abs(spots[0]!.at[0] - (19.4 + 2 * STEP)) * 111_320).toBeCloseTo(123, -1);
        expect(spots[0]!.at[1]).toBeCloseTo(-99.1 + 2 * STEP, 3);
        expect(spots[0]!.meters).toBeGreaterThan(spots[1]!.meters + 500);
    });

    test.each([
        ['no stations', []],
        ['three stations', grid(2).slice(1)],
        ['stations in a line', grid(5).slice(0, 5)],
        ['one place repeated', Array.from({ length: 6 }, (_, index) => station(`S${index}`, [19.4, -99.1]))],
    ])('gives no zones with %s', (_case, stations) => {
        expect(buildZones(stations)).toBeNull();
    });

    test('a place has the middle wait of its directions, without the unknown ones', () => {
        const [first, ...others] = grid(3);
        const directions = [60, 300, null, 90].map((wait) => direction({ wait_seconds: wait }));
        const unknown = station('X', others.at(-1)!.position, [direction({ wait_seconds: null })]);
        const { places } = mustBuild([{ ...first!, directions }, ...others.slice(0, -1), unknown]);
        expect(places[0]!.wait).toEqual({ seconds: 90, plannedSeconds: 90, bestSeconds: 60, worstSeconds: 300, usual: null });
        expect(places.at(-1)!.wait).toBeNull();
    });

    test('clips a shape by another one', () => {
        const square: [number, number][] = [[0, 0], [2, 0], [2, 2], [0, 2]];
        const moved = square.map(([x, y]): [number, number] => [x + 1, y + 1]);
        expect(clip(square, moved).map(String).sort()).toEqual(['1,1', '1,2', '2,1', '2,2']);
        expect(clip(square, square.map(([x, y]) => [x + 9, y]))).toEqual([]);
        expect(clip(moved, square.map(([x, y]) => [x * 9 - 9, y * 9 - 9]))).toEqual(moved);
    });

    test.each([
        [['Juárez L3 Sur'], 'Juárez L3 Sur'],
        [['Hidalgo L3', 'Hidalgo L7'], 'Hidalgo'],
        [['Calle 6', 'Calle 6 (ret)'], 'Calle 6'],
        [['San Lázaro Norte', 'San Lázaro L4 Ote', 'San Lázaro Sur'], 'San Lázaro'],
        [['San Juan', 'San Pablo'], 'San Juan / San Pablo'],
    ])('%s is one place called %s', (names, expected) => {
        expect(placeName(names)).toBe(expected);
    });
});

describe('zone texts', () => {
    const wait = (seconds: number): Place['wait'] => ({ seconds, plannedSeconds: 60, bestSeconds: seconds, worstSeconds: seconds });

    test('a longer wait is darker, and an unknown one has its own color', () => {
        const colors = [wait(60), wait(120), wait(200), wait(300), wait(900), null].map(waitColor);
        expect(new Set(colors).size).toBe(6);
        expect(waitColor(wait(90))).toBe(waitColor(wait(60)));
        for (const color of colors) expect(zoneLegendHtml('wait')).toContain(color);
    });

    test('formats waits and distances', () => {
        expect([40, 60, 158].map(waitText)).toEqual(['under 1 min', '1 min', '2.6 min']);
        expect([42, 994, 999, 4_405].map(distanceText)).toEqual(['40 m', '990 m', '1.0 km', '4.4 km']);
    });

    test('answers for one point', () => {
        const [place] = mustBuild(grid(3)).places;
        const html = answerHtml(place!, 577, COLORS, false);
        for (const text of ['580 m away, about 10 min on foot', 'Average wait: 2 min. By the timetable: 1.5 min']) expect(html).toContain(text);
        expect(html).not.toContain('Too far');
        expect(html).not.toContain('data-open-station');
        const far = answerHtml({ ...place!, wait: null }, 1_500, COLORS, true);
        for (const text of ['Too far', 'cannot be measured', 'data-open-station="S0"']) expect(far).toContain(text);
        expect(answerHtml(place!, 0, COLORS, true)).not.toContain('away');
    });

    test('lists the longest waits, and the largest holes', () => {
        const stations = grid(4).map((entry, index) => ({ ...entry, directions: [direction({ wait_seconds: index === 5 ? null : 60 + index })] }));
        const zones = mustBuild(stations);
        expect(zoneTargets('wait', zones).map(({ place }) => place.name)).toEqual(['S15', 'S14', 'S13', 'S12', 'S11', 'S10', 'S9', 'S8']);
        expect(zoneTargets('far', zones).map(({ at }) => at)).toEqual(zones.spots.map(({ at }) => at));
        expect(zoneListHtml('far', zones)).toContain('Near ');
        expect(zoneListHtml('wait', { ...zones, places: [] })).toContain('Not enough buses seen yet');
    });

    test('escapes every text of the feed', () => {
        const hostile = mustBuild(grid(3).map((entry) => ({ ...entry, id: HOSTILE, name: HOSTILE, directions: [direction({ line: HOSTILE })] })));
        const html = answerHtml(hostile.places[0]!, 500, COLORS, true) + zoneListHtml('wait', hostile) + zoneListHtml('far', hostile);
        expect(html).not.toContain('<img');
    });
});

test('the page has every element of the zones', () => {
    document.documentElement.innerHTML = readFileSync(join(import.meta.dirname, '../../src/public/fleet.html'), 'utf8');
    const source = readFileSync(join(import.meta.dirname, '../../frontend/panels/zones.ts'), 'utf8');
    const ids = [...source.matchAll(/mustGetElement<\w+>\('([\w-]+)'\)/g)].map(([, id]) => id!);
    expect(ids.length).toBeGreaterThan(8);
    expect(ids.filter((id) => !document.getElementById(id))).toEqual([]);
});
