import { mkdtemp, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AxiosError } from 'axios';
import { describe, expect, test, vi } from 'vitest';

import { loadConnector, loadEnabledConnectors, parseConnector, type Connector } from '../src/connectors/connector.js';
import { createFeedUrlSource } from '../src/connectors/feedAccess.js';
import { reportFeed } from '../src/connectors/feedReport.js';
import type { DecodedVehiclePosition } from '../src/ingestion/decoder.js';

const port = (server: Server): number => (server.address() as AddressInfo).port;

const METROBUS_PATH = join(import.meta.dirname, '../../connectors/metrobus-cdmx.json');
const ENV = { METROBUS_USER: 'user', METROBUS_PASSWORD: 'hunter2' };
const ANSWER = { urlRealTime: 'https://files.test/rt?sig=1', urlStatic: 'https://files.test/static?sig=1' };

function rawConnector(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        id: 'demo', name: 'Demo', enabled: true, delivery: 'pipeline', timezone: 'America/New_York',
        realtime: { vehiclePositionsUrl: 'https://demo.test/rt', pollSeconds: 15, timeoutSeconds: 10, maxPositionAgeSeconds: 300 },
        static: { url: 'https://demo.test/static' },
        auth: { type: 'none' },
        ...overrides,
    };
}

describe('parseConnector', () => {
    test('accepts the Metrobús file', async () => {
        expect((await loadConnector(METROBUS_PATH)).id).toBe('metrobus-cdmx');
    });

    test.each([
        ['an unknown time zone', { timezone: 'Mexico/Nowhere' }, 'time zone'],
        ['a feed that does not say if it is enabled', { enabled: undefined }, '"enabled"'],
        ['an unknown delivery', { delivery: 'mail' }, 'delivery'],
        ['a snapshot feed without a map', { delivery: 'snapshot' }, '"map"'],
        ['a center that is not a position', { map: { city: 'X', center: [1], zoom: 12 } }, '"center"'],
        ['a missing name', { name: '' }, '"name"'],
        ['an unknown auth type', { auth: { type: 'magic' } }, 'auth type'],
        ['plain http', { static: { url: 'http://demo.test/static' } }, 'https'],
        ['no URL without a token exchange', { static: { url: null } }, '"url"'],
    ])('rejects %s', (_case, overrides, message) => {
        expect(() => parseConnector(rawConnector(overrides))).toThrow(message);
    });

    test('rejects something that is not an object', () => {
        expect(() => parseConnector(null)).toThrow('must be an object');
    });
});

describe('loadEnabledConnectors', () => {
    async function directoryWith(files: Record<string, unknown>): Promise<string> {
        const directory = await mkdtemp(join(tmpdir(), 'connectors-'));
        for (const [name, content] of Object.entries(files)) {
            await writeFile(join(directory, name), JSON.stringify(content));
        }
        return directory;
    }

    test('the repository polls the MBTA in full and Metrobús as a snapshot', async () => {
        const [mbta, metrobus, ...others] = await loadEnabledConnectors(join(import.meta.dirname, '../../connectors'));
        expect(others).toEqual([]);
        expect(mbta).toMatchObject({
            id: 'mbta',
            delivery: 'pipeline',
            realtime: {
                vehiclePositionsUrl: 'https://cdn.mbta.com/realtime/VehiclePositions.pb',
                pollSeconds: 15,
            },
            heartbeatEnv: 'HEALTHCHECKS_PING_URL',
        });
        expect(metrobus).toMatchObject({ id: 'metrobus-cdmx', delivery: 'snapshot', map: { city: 'Mexico City' } });
        expect(metrobus?.attribution).toBeTruthy();
    });

    test('leaves disabled feeds out', async () => {
        const directory = await directoryWith({
            'demo.json': rawConnector(),
            'off.json': rawConnector({ id: 'off', enabled: false }),
        });
        expect((await loadEnabledConnectors(directory)).map(({ id }) => id)).toEqual(['demo']);
    });

    test('refuses a file named after another agency', async () => {
        const directory = await directoryWith({ 'other.json': rawConnector() });
        await expect(loadEnabledConnectors(directory)).rejects.toThrow('"demo"');
    });

    test('refuses to start with nothing to poll', async () => {
        const directory = await directoryWith({ 'demo.json': rawConnector({ enabled: false }) });
        await expect(loadEnabledConnectors(directory)).rejects.toThrow('No enabled connector');
    });
});

describe('token exchange over the network', () => {
    test('does not send the password after a redirect', async () => {
        const seen: string[] = [];
        const other = createServer((req, res) => { seen.push(req.url ?? ''); res.end('{}'); });
        const first = createServer((_req, res) => { res.writeHead(307, { location: `http://127.0.0.1:${port(other)}/stolen` }).end(); });
        await Promise.all([other, first].map((server) => new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))));
        const connector = await loadConnector(METROBUS_PATH);
        const auth = { ...connector.auth, url: `http://127.0.0.1:${port(first)}/token` } as Connector['auth'];

        await expect(createFeedUrlSource({ ...connector, auth }, ENV)()).rejects.toThrow('HTTP 307');

        expect(seen).toEqual([]);
        first.close();
        other.close();
    });
});

describe('createFeedUrlSource', () => {
    const metrobus = (): Promise<Connector> => loadConnector(METROBUS_PATH);

    test('returns fixed URLs for a public feed', async () => {
        const source = createFeedUrlSource(parseConnector(rawConnector()));
        expect(await source()).toEqual({ realtime: 'https://demo.test/rt', static: 'https://demo.test/static' });
    });

    test('exchanges credentials using the field names of the vendor', async () => {
        const post = vi.fn(async () => ANSWER);
        const source = createFeedUrlSource(await metrobus(), ENV, post);
        expect((await source()).realtime).toBe(ANSWER.urlRealTime);
        expect(post).toHaveBeenCalledWith(
            expect.stringContaining('partnerValidation'), { usuario: 'user', senha: 'hunter2' }, 15_000,
        );
    });

    test('reuses the URLs and renews them before they expire', async () => {
        let now = 0;
        const post = vi.fn(async () => ANSWER);
        const source = createFeedUrlSource(await metrobus(), ENV, post, () => now);
        await source();
        now = 8 * 60_000;
        await source();
        expect(post).toHaveBeenCalledTimes(1);
        now = 9 * 60_000;
        await source();
        expect(post).toHaveBeenCalledTimes(2);
    });

    test('names the missing variable', async () => {
        const source = createFeedUrlSource(await metrobus(), { METROBUS_USER: 'user' }, async () => ANSWER);
        await expect(source()).rejects.toThrow('METROBUS_PASSWORD');
    });

    test('never leaks the password in an error', async () => {
        const failure = new AxiosError('rejected', 'ERR_BAD_REQUEST', { data: { senha: 'hunter2' } } as never);
        const source = createFeedUrlSource(await metrobus(), ENV, async () => { throw failure; });
        const error = await source().catch((reason: unknown) => reason as Error);
        expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain('hunter2');
        expect(error).toHaveProperty('message', 'Token exchange failed (ERR_BAD_REQUEST)');
    });

    test.each([
        ['without URLs', {}, 'without "urlRealTime"'],
        ['that is empty', null, 'without "urlRealTime"'],
        ['with an insecure URL', { ...ANSWER, urlRealTime: 'http://files.test/rt' }, 'https'],
    ])('rejects an answer %s', async (_case, answer, message) => {
        const source = createFeedUrlSource(await metrobus(), ENV, async () => answer);
        await expect(source()).rejects.toThrow(message);
    });
});

describe('reportFeed', () => {
    const ids = { routes: new Set(['1']), trips: new Set(['t1']) };

    function entity(id: string, timestamp: number, trip: object, extra: object = {}): DecodedVehiclePosition {
        return {
            id,
            vehicle: { trip, vehicle: { id }, position: { latitude: 19.4, longitude: -99.1 }, timestamp: String(timestamp), ...extra },
        };
    }

    test('turns on only headway and bunching for a feed without trips, like Metrobús', () => {
        const entities = [entity('a', 1000, { routeId: '1', directionId: 0 })];
        const report = reportFeed([{ entities, receivedAtMs: 1_010_000 }], ids, 300);
        expect(report.metrics).toEqual({ scheduleDeviation: false, bunching: true, headway: true });
        expect(report.fields).toMatchObject({ route_id: 100, trip_id: 0 });
    });

    test('turns on deviation when trips match and stops are reported', () => {
        const stop = { stopId: 's', currentStopSequence: 0, currentStatus: 'STOPPED_AT' };
        const entities = [entity('a', 1000, { tripId: 't1', routeId: '1', directionId: 1 }, stop)];
        expect(reportFeed([{ entities, receivedAtMs: 1_010_000 }], ids, 300).metrics.scheduleDeviation).toBe(true);
    });

    test('turns everything off when the routes are not in the static feed', () => {
        const entities = [entity('a', 1000, { routeId: 'unknown', directionId: 0 })];
        const report = reportFeed([{ entities, receivedAtMs: 1_010_000 }], ids, 300);
        expect(report.knownRoutePct).toBe(0);
        expect(Object.values(report.metrics)).toEqual([false, false, false]);
    });

    test('measures cadence from new positions and counts stale vehicles', () => {
        const at = (time: number) => ({
            entities: [entity('a', time, {}), entity('parked', 100, {})], receivedAtMs: (time + 5) * 1000,
        });
        const report = reportFeed([at(1000), at(1030), at(1030), at(1060)], null, 300);
        expect(report.cadenceSeconds).toBe(30);
        expect(report.stalePct).toBe(50);
        expect(report.knownRoutePct).toBeNull();
    });

    test('judges the feed by its vehicles in service, not by the parked ones', () => {
        const moving = entity('a', 1000, { routeId: '1', directionId: 0 });
        const parked = ['b', 'c', 'd'].map((id) => entity(id, 100, {}));
        const report = reportFeed([{ entities: [moving, ...parked], receivedAtMs: 1_010_000 }], ids, 300);
        expect(report).toMatchObject({ vehiclesPerSample: 4, stalePct: 75, knownRoutePct: 100 });
        expect(report.metrics.headway).toBe(true);
    });

    test('reports an empty feed instead of failing', () => {
        const report = reportFeed([{ entities: [], receivedAtMs: 0 }], ids, 300);
        expect(report.vehiclesPerSample).toBe(0);
        expect(Object.values(report.metrics)).toEqual([false, false, false]);
    });
});
