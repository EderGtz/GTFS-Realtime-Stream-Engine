import { existsSync } from 'node:fs';
import express from 'express';
import pg from 'pg';
import request from 'supertest';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import { createRouteComparisonRouter } from '../../src/api/routes/routeComparison.js';
import type { ApiCollections } from '../../src/db/connection.js';
import { createWaitStore, waitKey, type WaitRow } from '../../src/fleet/wait-store.js';

const describeIfDocker = existsSync('/var/run/docker.sock') ? describe : describe.skip;
const DAY_MS = 24 * 60 * 60_000;
const ROW: WaitRow = { station_id: 'A', line: '1', heading: 'N', wait_seconds: 0, passages: 9 };

/** The usual figures depend on SQL that only a real PostgreSQL can check. */
describeIfDocker('what is usual, in PostgreSQL', () => {
    let container: StartedTestContainer;
    let pool: pg.Pool;

    beforeAll(async () => {
        container = await new GenericContainer('postgres:16-alpine')
            .withEnvironment({ POSTGRES_PASSWORD: 'test' })
            .withExposedPorts(5432)
            .withWaitStrategy(Wait.forLogMessage(/ready to accept connections/, 2))
            .start();
        pool = new pg.Pool({ host: container.getHost(), port: container.getMappedPort(5432), user: 'postgres', password: 'test' });
    }, 120_000);

    afterAll(async () => {
        await pool?.end();
        await container?.stop();
    });

    test('waits: same hour, same kind of day, enough of them and of the same agency', async () => {
        const store = createWaitStore(() => pool);
        // Wednesday, 08:45 in Mexico City.
        const now = new Date('2026-12-30T14:45:00Z');
        const at = (daysAgo: number, hourUtc: number): Date => new Date(Date.UTC(2026, 11, 30 - daysAgo, hourUtc));
        const compared = { hour: 8, isWeekend: false };
        const usual = () => store.usual('metrobus', 'America/Mexico_City', compared, now);

        const weekdays = [1, 2, 5, 6, 7];
        for (const [index, daysAgo] of weekdays.entries()) await store.save('metrobus', at(daysAgo, 14), [{ ...ROW, wait_seconds: 100 + index * 10 }]);
        // None of these may count.
        await store.save('metrobus', at(3, 14), [{ ...ROW, wait_seconds: 9000 }]);
        await store.save('metrobus', at(1, 15), [{ ...ROW, wait_seconds: 9000 }]);
        await store.save('metrobus', at(90, 14), [{ ...ROW, wait_seconds: 9000 }]);
        await store.save('metrobus', at(0, 14), [{ ...ROW, wait_seconds: 9000 }]);
        await store.save('other', at(8, 14), [{ ...ROW, wait_seconds: 9000 }]);
        expect(await usual()).toEqual(new Map());

        await store.save('metrobus', at(8, 14), [{ ...ROW, wait_seconds: 150 }]);
        expect(await usual()).toEqual(new Map([[waitKey(ROW), { seconds: 125, highSeconds: 145 }]]));
    });

    test('waits: an hour is kept once, and old ones are deleted', async () => {
        const store = createWaitStore(() => pool);
        const old = new Date('2026-01-01T05:00:00Z');
        await store.save('keep', old, [{ ...ROW, wait_seconds: 1 }]);
        await store.save('keep', old, [{ ...ROW, wait_seconds: 2 }]);
        const count = async (agency: string) => (await pool.query('SELECT wait_seconds FROM station_hourly_waits WHERE agency_id = $1', [agency])).rows;
        expect(await count('keep')).toEqual([{ wait_seconds: 1 }]);

        const before = (await count('metrobus')).length;
        await store.save('keep', new Date('2026-06-01T00:00:00Z'), [{ ...ROW, wait_seconds: 3 }]);
        expect(await count('keep')).toEqual([{ wait_seconds: 3 }]);
        expect(await count('metrobus')).toHaveLength(before);
    });

    test('routes: compares with the hours stored by the analytics engine', async () => {
        await pool.query(`CREATE TABLE route_hourly_stats (
            agency_id TEXT, route_id TEXT, hour TIMESTAMPTZ, avg_deviation DOUBLE PRECISION, vehicle_count INTEGER)`);
        // Wednesday, 08:45 in Boston.
        const now = Date.parse('2026-12-30T13:45:00Z');
        const insert = (route: string, daysAgo: number, value: number, vehicles = 5) => pool.query(
            'INSERT INTO route_hourly_stats VALUES ($1, $2, $3, $4, $5)',
            ['mbta', route, new Date(Date.parse('2026-12-30T13:00:00Z') - daysAgo * DAY_MS), value, vehicles],
        );
        for (const daysAgo of [1, 2, 5, 6, 7, 8]) await insert('28', daysAgo, 200);
        await insert('28', 9, 9000, 1);
        await insert('28', 4, 9000);
        const lastHour = [{ _id: '28', seconds: 400, vehicles: ['a', 'b'], name: 'Mattapan' }];
        const collections = { deviations: { aggregate: () => ({ toArray: async () => lastHour }) } } as unknown as ApiCollections;
        const app = express().use('/v1', createRouteComparisonRouter(collections, pool, () => now));
        const { body } = await request(app).get('/v1/routes/comparison');
        expect(body.routes).toEqual([{ route_id: '28', route_long_name: 'Mattapan', now_seconds: 400, usual_seconds: 200, is_worse: true }]);
    });
});
