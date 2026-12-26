import { describe, expect, test, vi } from 'vitest';
import request from 'supertest';
import type { ApiCollections } from '../../src/db/connection.js';

vi.mock('../../src/utils/logger.js', () => ({
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));
vi.mock('../../src/config.js', () => ({ config: {} }));

import { createApp } from '../../src/api/server.js';

const SNAPSHOT = { agency_id: 'metrobus-cdmx', name: 'Metrobús', vehicles: [], pairs: [], positions_at: null };

function setUp(document: unknown) {
    const findOne = vi.fn().mockResolvedValue(document);
    const toArray = vi.fn().mockResolvedValue([{ agency_id: 'metrobus-cdmx', name: 'Metrobús', map: { city: 'Mexico City' } }]);
    const app = createApp({ fleet: { findOne, find: vi.fn(() => ({ sort: () => ({ toArray }) })) } } as unknown as ApiCollections);
    return { app, findOne };
}

describe('GET /v1/fleet', () => {
    test('lists the agencies with fresh data', async () => {
        const res = await request(setUp(null).app).get('/v1/fleet');
        expect(res.body).toEqual({ agencies: [{ agency_id: 'metrobus-cdmx', city: 'Mexico City' }] });
    });

    test('serves the latest state and asks only for a recent one', async () => {
        const { app, findOne } = setUp(SNAPSHOT);
        const res = await request(app).get('/v1/fleet/metrobus-cdmx');
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ ...SNAPSHOT, age_seconds: null });
        const [filter] = findOne.mock.calls[0]!;
        expect(filter._id).toBe('metrobus-cdmx:vehicles');
        const ageMs = Date.now() - Date.parse(filter.updated_at.$gte);
        expect(ageMs).toBeGreaterThan(9 * 60_000);
        expect(ageMs).toBeLessThan(11 * 60_000);
    });

    test.each(['/v1/fleet/metrobus-cdmx', '/v1/fleet/metrobus-cdmx/lines', '/v1/fleet/metrobus-cdmx/stations', '/v1/routes/shapes'])('%s is 404 while the feed is off', async (path) => {
        expect((await request(setUp(null).app).get(path)).status).toBe(404);
    });

    test('says how old the positions are, by its own clock', async () => {
        const { app } = setUp({ ...SNAPSHOT, positions_at: new Date(Date.now() - 90_000).toISOString() });
        const { age_seconds: age } = (await request(app).get('/v1/fleet/metrobus-cdmx')).body;
        expect(age).toBeGreaterThanOrEqual(90);
        expect(age).toBeLessThan(95);
    });

    test('answers JSON for an unknown path and 400 for a malformed one', async () => {
        const { app } = setUp(null);
        const unknown = await request(app).get('/v1/nothing-here');
        expect([unknown.status, unknown.body]).toEqual([404, { error: 'Not found' }]);
        expect((await request(app).get('/v1/fleet/%E0%A4%A')).status).toBe(400);
    });

    test('rejects an agency that is not an identifier without asking the database', async () => {
        const { app, findOne } = setUp(SNAPSHOT);
        expect((await request(app).get('/v1/fleet/..%2Fadmin')).status).toBe(404);
        expect(findOne).not.toHaveBeenCalled();
    });

    test.each(['/v1/fleet', '/v1/fleet/metrobus-cdmx', '/V1/Fleet/metrobus-cdmx'])('%s cannot be read by other sites', async (path) => {
        const res = await request(setUp(SNAPSHOT).app).get(path).set('Origin', 'https://other.test');
        expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });
});

describe('GET /map/:agencyId', () => {
    test('serves the same page for any agency, and says it is not official', async () => {
        const [one, other] = await Promise.all(['metrobus-cdmx', 'another-city'].map((id) => request(createApp()).get(`/map/${id}`)));
        expect(one?.status).toBe(200);
        expect(one?.text).toBe(other?.text);
        expect(one?.text).toContain('not an official site');
        expect(one?.text).toContain('/dist/fleet.js');
        expect(one?.text).not.toMatch(/ style=/);
        expect(one?.text).not.toMatch(/metrob/i);
    });

    test('is 404 for something that is not an identifier', async () => {
        expect((await request(createApp()).get('/map/Not%20An%20Id')).status).toBe(404);
    });
});
