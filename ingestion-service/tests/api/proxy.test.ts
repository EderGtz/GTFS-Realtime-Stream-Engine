import { describe, expect, test, vi } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

vi.mock('../../src/utils/logger.js', () => ({
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

import { RATE_LIMIT_MAX } from '../../src/api/middleware/rateLimiter.js';
import { createApp } from '../../src/api/server.js';

describe('address of the client', () => {
    /** Requests left for whoever sends this X-Forwarded-For. */
    async function remaining(app: Express, forwardedFor: string): Promise<number> {
        const res = await request(app).get('/health').set('X-Forwarded-For', forwardedFor);
        return Number(/remaining=(\d+)/.exec(res.headers['ratelimit'] ?? '')?.[1]);
    }

    test('behind the proxy, each client has its own limit', async () => {
        const app = createApp(undefined, undefined, 1);
        expect(await remaining(app, '203.0.113.1')).toBe(RATE_LIMIT_MAX - 1);
        expect(await remaining(app, '203.0.113.2')).toBe(RATE_LIMIT_MAX - 1);
        expect(await remaining(app, '203.0.113.1')).toBe(RATE_LIMIT_MAX - 2);
    });

    test('a client cannot pass as another one', async () => {
        const app = createApp(undefined, undefined, 1);
        // Only the last address is the one that the proxy saw.
        const first = await remaining(app, '198.51.100.1, 203.0.113.9');
        expect(await remaining(app, '198.51.100.2, 203.0.113.9')).toBe(first - 1);
    });

    test('without a proxy, the header is ignored', async () => {
        const app = createApp();
        const first = await remaining(app, '203.0.113.21');
        expect(await remaining(app, '203.0.113.22')).toBe(first - 1);
    });
});
