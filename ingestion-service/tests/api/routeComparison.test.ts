import express from 'express';
import type pg from 'pg';
import request from 'supertest';
import { describe, expect, test, vi } from 'vitest';

import { createRouteComparisonRouter } from '../../src/api/routes/routeComparison.js';
import type { ApiCollections } from '../../src/db/connection.js';

/** Wednesday, 08:45 in Boston. */
const NOW = Date.parse('2026-12-30T13:45:00Z');

function setUp() {
    const lastHour = [
        { _id: '1', seconds: 400, vehicles: ['a', 'b'], name: 'One' },
        { _id: '28', seconds: 500, vehicles: ['c', 'd'], name: null },
        { _id: '39', seconds: 210, vehicles: ['e', 'f'], name: 'Quiet' },
        { _id: 'lonely', seconds: 900, vehicles: ['g'], name: null },
        { _id: 'new', seconds: 900, vehicles: ['h', 'i'], name: null },
    ];
    const usual = [
        { route_id: '1', usual: 200, high: 300 }, { route_id: '28', usual: 200.4, high: 300 },
        { route_id: '39', usual: 200, high: 300 }, { route_id: 'lonely', usual: 200, high: 300 },
    ];
    const aggregate = vi.fn((_pipeline: unknown[]) => ({ toArray: async () => lastHour }));
    const query = vi.fn(async (_sql: string, _values: unknown[]) => ({ rows: usual }));
    let now = NOW;
    const app = express();
    app.use('/v1', createRouteComparisonRouter(
        { deviations: { aggregate } } as unknown as ApiCollections, { query } as unknown as pg.Pool, () => now,
    ));
    app.use((_err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(500).end(); });
    return { get: () => request(app).get('/v1/routes/comparison'), aggregate, query, advance: (ms: number) => { now += ms; } };
}

describe('GET /v1/routes/comparison', () => {
    test('lists the routes, furthest from their usual first', async () => {
        const { body } = await setUp().get();
        expect(body).toEqual({
            generated_at: new Date(NOW).toISOString(),
            is_weekend: false,
            routes: [
                { route_id: '28', route_long_name: null, now_seconds: 500, usual_seconds: 200, is_worse: true },
                { route_id: '1', route_long_name: 'One', now_seconds: 400, usual_seconds: 200, is_worse: true },
                { route_id: '39', route_long_name: 'Quiet', now_seconds: 210, usual_seconds: 200, is_worse: false },
            ],
        });
    });

    test('compares with the same hour of the agency, on weekdays', async () => {
        const { get, query } = setUp();
        await get();
        expect(query.mock.calls[0]?.[1].slice(4)).toEqual(['America/New_York', 8, false, 6]);
    });

    test('asks the databases once for everybody', async () => {
        const { get, aggregate, query, advance } = setUp();
        await Promise.all([get(), get(), get()]);
        expect(aggregate).toHaveBeenCalledTimes(1);
        advance(61_000);
        await get();
        expect(aggregate).toHaveBeenCalledTimes(2);
        expect(query).toHaveBeenCalledTimes(1);
        advance(60 * 60_000);
        await get();
        expect(query).toHaveBeenCalledTimes(2);
    });

    test('does not remember a failure', async () => {
        const { get, query } = setUp();
        query.mockRejectedValueOnce(new Error('down'));
        expect((await get()).status).toBe(500);
        expect((await get()).status).toBe(200);
    });
});
