import { describe, test, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import type pg from 'pg';
import { createRouteHistoryRouter } from '../../src/api/routes/routeHistory.js';

/**
 * Tests for GET /v1/routes/:id/history.
 * Uses a mock pg.Pool — no live PostgreSQL required.
 */

function makeMockPool(rows: any[] = []): { pool: pg.Pool; queryMock: ReturnType<typeof vi.fn> } {
    const queryMock = vi.fn().mockResolvedValue({ rows });
    const pool = { query: queryMock } as unknown as pg.Pool;
    return { pool, queryMock };
}

function makeApp(pool: pg.Pool) {
    const app = express();
    app.use('/v1', createRouteHistoryRouter(pool));
    return app;
}

const sampleRows = [
    {
        hour: '2026-10-05T10:00:00.000Z',
        avg_deviation: 120.5,
        p95_deviation: 350.0,
        vehicle_count: 18,
        on_time_pct: 72.2,
        bunching_events: 2,
    },
    {
        hour: '2026-10-05T11:00:00.000Z',
        avg_deviation: 95.0,
        p95_deviation: 280.0,
        vehicle_count: 22,
        on_time_pct: 81.8,
        bunching_events: 0,
    },
];

describe('GET /v1/routes/:id/history', () => {
    test('returns history data for a valid route', async () => {
        const { pool } = makeMockPool(sampleRows);
        const app = makeApp(pool);

        const res = await request(app).get('/v1/routes/28/history?days=7');

        expect(res.status).toBe(200);
        expect(res.body.route_id).toBe('28');
        expect(res.body.days).toBe(7);
        expect(res.body.data_points).toHaveLength(2);
        expect(res.body.data_points[0].on_time_pct).toBe(72.2);
        expect(res.body.data_points[0].hour).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    test('returns empty array when no data exists', async () => {
        const { pool } = makeMockPool([]);
        const app = makeApp(pool);

        const res = await request(app).get('/v1/routes/28/history?days=7');

        expect(res.status).toBe(200);
        expect(res.body.data_points).toEqual([]);
    });

    // Route-ID validation: bounds, not a charset whitelist. GTFS allows
    // underscores, dots and spaces; the query is parameterized ($1), so odd
    // characters are treated as opaque IDs, never SQL syntax.
    test('treats special characters in route IDs as an opaque ID', async () => {
        const { pool, queryMock } = makeMockPool();
        const app = makeApp(pool);

        const res = await request(app).get('/v1/routes/<script>/history');

        expect(res.status).toBe(200);
        expect(res.body.route_id).toBe('<script>');
        // Bound as a parameter value — never interpolated into the SQL.
        expect(queryMock.mock.calls[0]?.[1]?.[0]).toBe('<script>');
    });

    test('returns 400 for route IDs over the length bound', async () => {
        const { pool } = makeMockPool();
        const app = makeApp(pool);

        const res = await request(app).get(`/v1/routes/${'a'.repeat(65)}/history`);

        expect(res.status).toBe(400);
    });

    test('returns 400 for route IDs with control characters', async () => {
        const { pool } = makeMockPool();
        const app = makeApp(pool);

        const res = await request(app).get('/v1/routes/a%0Ab/history');

        expect(res.status).toBe(400);
    });

    test('defaults to 7 days when days param is missing', async () => {
        const { pool, queryMock } = makeMockPool([]);
        const app = makeApp(pool);

        const res = await request(app).get('/v1/routes/28/history');

        expect(res.status).toBe(200);
        expect(res.body.days).toBe(7);
        // Verify the query received 7 as the days value
        expect(queryMock).toHaveBeenCalledWith(
            expect.stringContaining('$2'),
            ['28', '7', 'mbta'],
        );
    });

    test('clamps days to maximum of 90', async () => {
        const { pool } = makeMockPool([]);
        const app = makeApp(pool);

        const res = await request(app).get('/v1/routes/28/history?days=999');

        expect(res.status).toBe(200);
        expect(res.body.days).toBe(90);
    });

    test('falls back to 7 for non-numeric days', async () => {
        const { pool } = makeMockPool([]);
        const app = makeApp(pool);

        const res = await request(app).get('/v1/routes/28/history?days=abc');

        expect(res.status).toBe(200);
        expect(res.body.days).toBe(7);
    });

    test('falls back to 7 for negative days', async () => {
        const { pool } = makeMockPool([]);
        const app = makeApp(pool);

        const res = await request(app).get('/v1/routes/28/history?days=-5');

        expect(res.status).toBe(200);
        expect(res.body.days).toBe(7);
    });

    test('rounds numeric fields correctly', async () => {
        const { pool } = makeMockPool([
            {
                hour: '2026-10-05T10:00:00.000Z',
                avg_deviation: 123.456,
                p95_deviation: 350.789,
                vehicle_count: 18,
                on_time_pct: 72.256,
                bunching_events: 2,
            },
        ]);
        const app = makeApp(pool);

        const res = await request(app).get('/v1/routes/28/history?days=7');

        expect(res.body.data_points[0].avg_deviation).toBe(123.5); // rounded to 1 decimal
        expect(res.body.data_points[0].p95_deviation).toBe(351);    // rounded to integer
        expect(res.body.data_points[0].on_time_pct).toBe(72.3);     // rounded to 1 decimal
    });

    test('calls query with correct SQL shape', async () => {
        const { pool, queryMock } = makeMockPool([]);
        const app = makeApp(pool);

        await request(app).get('/v1/routes/Red/history?days=3');

        const [sql, params] = queryMock.mock.calls[0];
        expect(sql).toContain('route_hourly_stats');
        expect(sql).toContain('route_id');
        expect(sql).toContain('hour >=');
        expect(params).toEqual(['Red', '3', 'mbta']);
    });
});

describe('GET /v1/routes/:id/history — route ID resolution', () => {
    test('canonicalizes the ID before querying and echoes the canonical ID', async () => {
        const { pool, queryMock } = makeMockPool(sampleRows);
        const resolve = vi.fn().mockResolvedValue('Orange');
        const app = express();
        app.use('/v1', createRouteHistoryRouter(pool, resolve));

        const res = await request(app).get('/v1/routes/orange/history');

        expect(res.status).toBe(200);
        expect(res.body.route_id).toBe('Orange');
        expect(queryMock.mock.calls[0]?.[1]?.[0]).toBe('Orange');
    });

    test('returns 404 with a hint for unknown route IDs, without querying', async () => {
        const { pool, queryMock } = makeMockPool(sampleRows);
        const resolve = vi.fn().mockResolvedValue(null);
        const app = express();
        app.use('/v1', createRouteHistoryRouter(pool, resolve));

        const res = await request(app).get('/v1/routes/sl1/history');

        expect(res.status).toBe(404);
        expect(res.body.error).toBe('No route with that ID found');
        expect(res.body.hint).toBeDefined();
        expect(queryMock).not.toHaveBeenCalled();
    });
});
