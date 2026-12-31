import AdmZip from 'adm-zip';
import { describe, expect, test, vi } from 'vitest';

vi.mock('../src/utils/logger.js', () => ({
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));
vi.mock('../src/config.js', () => ({ config: {} }));

import type { Connector } from '../src/connectors/connector.js';
import { distanceMeters, simplify } from '../src/fleet/geo.js';
import { createPairTracker } from '../src/fleet/pairs.js';
import { createSnapshotCycle } from '../src/fleet/poll.js';
import { readFleetRoutes } from '../src/fleet/routes.js';
import type { FleetSnapshot, FleetVehicle, LatLon } from '../src/fleet/types.js';
import { vehiclesInService } from '../src/fleet/vehicles.js';
import type { DecodedVehiclePosition } from '../src/ingestion/decoder.js';

const NOW = Date.parse('2026-12-26T18:00:00Z');
const DAY = '2026-12-26';
const FIVE_MINUTES = 5 * 60_000;

function staticFeed(overrides: Record<string, string> = {}): Buffer {
    const zip = new AdmZip();
    const files = {
        'routes.txt': 'route_id,route_short_name,route_long_name,route_color\n'
            + '10,1,L01a02-1 indios verdes - insurgentes,D40D0D\n'
            + '11,1,L01a02-2 insurgentes - indios verdes,D40D0D\n'
            + '12,1,L01a21-1 tepalcates,42A76B\n'
            + '20,2,,"red;background:url(x)"\n',
        'trips.txt': 'route_id,trip_id,shape_id\n10,t1,s1\n11,t2,s1\n',
        'shapes.txt': 'shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\ns1,19.50,-99.10,3\ns1,19.40,-99.10,1\ns1,19.45,-99.10,2\n',
        'stops.txt': 'stop_id,stop_name,stop_lat,stop_lon\nA,Indios Verdes,19.40,-99.1002\nB,Potrero,19.45,-99.1002\nC,Insurgentes.,19.50,-99.1002\n',
        'stop_times.txt': 'trip_id,departure_time,stop_id,stop_sequence\nt1,08:00:00,A,1\nt1,08:10:00,B,2\nt1,08:20:00,C,3\n',
        ...overrides,
    };
    for (const [name, content] of Object.entries(files)) zip.addFile(name, Buffer.from(content));
    return zip.toBuffer();
}

function entity(overrides: Record<string, unknown> = {}): DecodedVehiclePosition {
    return {
        id: 'e',
        vehicle: {
            trip: { routeId: '10' },
            vehicle: { id: '1', label: '2305', licensePlate: 'SECRET-PLATE' },
            position: { latitude: 19.45, longitude: -99.1, speed: 34 },
            timestamp: String(NOW / 1000 - 20),
            ...overrides,
        },
    } as unknown as DecodedVehiclePosition;
}

function bus(id: string, position: LatLon, seconds = 0, route = '10'): FleetVehicle {
    return {
        id, label: id, line: '1', route_id: route, route_name: 'r', position, speed_kmh: null,
        reported_at: new Date(NOW + seconds * 1000).toISOString(),
    };
}

describe('readFleetRoutes', () => {
    test('reads lines, names, colors and shapes', () => {
        const { routes, lines } = readFleetRoutes(staticFeed(), DAY);
        expect(routes.get('10')).toEqual({
            line: '1', name: 'indios verdes - insurgentes', terminals: [[19.4, -99.1], [19.5, -99.1]],
        });
        expect(lines[0]).toMatchObject({ id: '1', color: 'D40D0D' });
        expect(lines[0]?.paths[0]).toEqual([[19.4, -99.1], [19.5, -99.1]]);
    });

    test('accepts nothing but a color as a color', () => {
        expect(readFleetRoutes(staticFeed(), DAY).lines[1]?.color).toBe('52616D');
    });

    test('fails when a file is missing', () => {
        const zip = new AdmZip(staticFeed());
        zip.deleteFile('shapes.txt');
        expect(() => readFleetRoutes(zip.toBuffer(), DAY)).toThrow('shapes.txt');
    });
});

describe('vehiclesInService', () => {
    const { routes } = readFleetRoutes(staticFeed(), DAY);
    const inService = (entities: DecodedVehiclePosition[]) => vehiclesInService(entities, routes, FIVE_MINUTES, NOW);

    test('keeps a bus on a known route, without its plate', () => {
        const [vehicle] = inService([entity()]);
        expect(vehicle).toMatchObject({ id: '1', label: '2305', line: '1', position: [19.45, -99.1], speed_kmh: 34 });
        expect(JSON.stringify(vehicle)).not.toContain('SECRET-PLATE');
    });

    test.each([
        ['no route', { trip: undefined }],
        ['an unknown route', { trip: { routeId: '999' } }],
        ['an old report', { timestamp: String(NOW / 1000 - 301) }],
        ['a report from the future', { timestamp: String(NOW / 1000 + 120) }],
        ['no time', { timestamp: undefined }],
        ['no position', { position: undefined }],
        ['no ID', { vehicle: undefined }],
    ])('leaves out a bus with %s', (_case, overrides) => {
        expect(inService([entity(overrides)])).toEqual([]);
    });
});

describe('createPairTracker', () => {
    const { routes } = readFleetRoutes(staticFeed(), DAY);
    const near: LatLon = [19.4504, -99.1];

    const ahead: LatLon = [19.453, -99.1];
    const nearAhead: LatLon = [19.4534, -99.1];

    test('needs two consecutive reports', () => {
        const track = createPairTracker();
        expect(track([bus('A', [19.45, -99.1]), bus('B', near)], routes)).toEqual([]);
        expect(track([bus('A', [19.45, -99.1]), bus('B', near)], routes)).toEqual([]);
        const [pair] = track([bus('A', ahead, 30), bus('B', nearAhead, 30)], routes);
        expect(pair).toMatchObject({ vehicle_a: 'A', vehicle_b: 'B', since: new Date(NOW).toISOString() });
        expect(pair?.distance_meters).toBeLessThan(100);
    });

    test('starts again after the buses separate', () => {
        const track = createPairTracker();
        track([bus('A', [19.45, -99.1]), bus('B', near)], routes);
        track([bus('A', [19.45, -99.1], 30), bus('B', [19.46, -99.1], 30)], routes);
        expect(track([bus('A', ahead, 60), bus('B', nearAhead, 60)], routes)).toEqual([]);
    });

    test('finds buses of the same line on different routes', () => {
        const track = createPairTracker();
        track([bus('A', [19.45, -99.1]), bus('B', near, 0, '11')], routes);
        expect(track([bus('A', ahead, 30), bus('B', nearAhead, 30, '11')], routes)).toHaveLength(1);
    });

    test('ignores buses of different lines', () => {
        const track = createPairTracker();
        const other = (position: LatLon, seconds: number) => ({ ...bus('B', position, seconds), line: '2' });
        track([bus('A', [19.45, -99.1]), other(near, 0)], routes);
        expect(track([bus('A', ahead, 30), other(nearAhead, 30)], routes)).toEqual([]);
    });

    test('ignores buses that cross in opposite directions', () => {
        const track = createPairTracker();
        track([bus('A', [19.45, -99.1]), bus('B', near)], routes);
        expect(track([bus('A', ahead, 30), bus('B', [19.4474, -99.1], 30)], routes)).toEqual([]);
    });

    test('ignores buses parked side by side', () => {
        const track = createPairTracker();
        for (let i = 0; i < 10; i++) {
            expect(track([bus('A', [19.45, -99.1], i * 30), bus('B', near, i * 30)], routes)).toEqual([]);
        }
    });

    test('forgets a pair that parked on the way', () => {
        const track = createPairTracker();
        track([bus('A', [19.45, -99.1]), bus('B', near)], routes);
        expect(track([bus('A', ahead, 30), bus('B', nearAhead, 30)], routes)).toHaveLength(1);
        expect(track([bus('A', ahead, 240), bus('B', nearAhead, 240)], routes)).toHaveLength(1);
        expect(track([bus('A', ahead, 400), bus('B', nearAhead, 400)], routes)).toEqual([]);
    });

    test('ignores buses arriving at a terminal together', () => {
        const track = createPairTracker();
        track([bus('A', [19.404, -99.1]), bus('B', [19.4044, -99.1])], routes);
        expect(track([bus('A', [19.4, -99.1], 30), bus('B', [19.4004, -99.1], 30)], routes)).toEqual([]);
    });
});

describe('createSnapshotCycle', () => {
    const connector = {
        id: 'metrobus-cdmx', timezone: 'America/Mexico_City', name: 'Metrobús', attribution: 'Metrobús',
        map: { city: 'Mexico City', center: [19.4, -99.14], zoom: 12 },
        realtime: { maxPositionAgeSeconds: 300 },
        static: { url: null, addedServiceReplaces: true },
    } as Connector;
    const urls = async () => ({ realtime: 'https://x.test/rt', static: 'https://x.test/static' });

    function setUp(fetchStatic = vi.fn(async () => staticFeed())) {
        let now = NOW;
        // Always reported 20 seconds ago, unless a test says otherwise.
        let entities: DecodedVehiclePosition[] | null = null;
        const saved: FleetSnapshot[] = [];
        const store = {
            saveSnapshot: vi.fn(async (snapshot: FleetSnapshot) => { saved.push(snapshot); }),
            saveLines: vi.fn(async () => {}),
            saveStations: vi.fn(async () => {}),
        };
        const waitStore = { save: vi.fn(async () => {}), usual: vi.fn(async () => { throw new Error('no database'); }) };
        const cycle = createSnapshotCycle(connector, urls, async () => entities ?? [entity({ timestamp: String(now / 1000 - 20) })], store, waitStore, fetchStatic, () => now);
        return { cycle, saved, store, fetchStatic, setEntities: (next: DecodedVehiclePosition[]) => { entities = next; }, advance: (ms: number) => { now += ms; } };
    }

    test('saves the latest state and the lines', async () => {
        const { cycle, saved, store } = setUp();
        await cycle();
        expect(saved[0]).toMatchObject({ agency_id: 'metrobus-cdmx', attribution: 'Metrobús', map: { city: 'Mexico City' }, pairs: [] });
        expect(saved[0]?.vehicles).toHaveLength(1);
        expect(store.saveLines).toHaveBeenCalledTimes(1);
        expect(store.saveStations).toHaveBeenCalledWith(expect.objectContaining({
            measured_since: new Date(NOW).toISOString(), stations: expect.arrayContaining([expect.objectContaining({ name: 'Potrero' })]),
        }));
    });

    test('reads the timetable again when the local day changes', async () => {
        const { cycle, fetchStatic, advance } = setUp();
        await cycle();
        advance(11 * 60 * 60_000); // 23:00 in Mexico City, already tomorrow in UTC
        await cycle();
        expect(fetchStatic).toHaveBeenCalledTimes(1);
        advance(60 * 60_000);
        await cycle();
        expect(fetchStatic).toHaveBeenCalledTimes(2);
    });

    test('downloads the static feed once a day', async () => {
        const { cycle, fetchStatic, advance } = setUp();
        await cycle();
        await cycle();
        expect(fetchStatic).toHaveBeenCalledTimes(1);
        advance(24 * 60 * 60_000);
        await cycle();
        expect(fetchStatic).toHaveBeenCalledTimes(2);
    });

    test('keeps the previous routes when a refresh fails', async () => {
        const fetchStatic = vi.fn(async () => staticFeed()).mockResolvedValueOnce(staticFeed()).mockRejectedValue(new Error('down'));
        const { cycle, saved, advance } = setUp(fetchStatic);
        await cycle();
        advance(24 * 60 * 60_000);
        await cycle();
        await cycle();
        expect(saved).toHaveLength(3);
        expect(fetchStatic).toHaveBeenCalledTimes(2);
    });

    test('saves a stopped feed with its real age, and fails so that someone is told', async () => {
        const { cycle, saved, setEntities } = setUp();
        setEntities([entity({ timestamp: String(NOW / 1000 - 3600) })]);
        await expect(cycle()).rejects.toThrow('without recent positions');
        expect(saved[0]).toMatchObject({ vehicles: [], positions_at: new Date(NOW - 3600_000).toISOString() });
    });

    test('fails the cycle when there are no routes yet', async () => {
        const { cycle, saved } = setUp(vi.fn(async (): Promise<Buffer> => { throw new Error('down'); }));
        await expect(cycle()).rejects.toThrow('down');
        expect(saved).toEqual([]);
    });
});

describe('geo', () => {
    test('measures meters', () => {
        expect(distanceMeters([19.4, -99.1], [19.401, -99.1])).toBeCloseTo(111.3, 0);
    });

    test('keeps corners and drops points on a straight line', () => {
        const path: LatLon[] = [[19.4, -99.1], [19.41, -99.1], [19.42, -99.1], [19.42, -99.09]];
        expect(simplify(path, 8)).toEqual([[19.4, -99.1], [19.42, -99.1], [19.42, -99.09]]);
    });
});
