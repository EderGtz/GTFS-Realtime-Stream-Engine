import { EventEmitter } from 'node:events';
import { expect, test, vi } from 'vitest';

const pool = vi.hoisted(() => ({ current: null as unknown }));

vi.mock('../src/config.js', () => ({ config: {} }));
vi.mock('../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));
vi.mock('pg', () => ({ default: { Pool: function Pool() { return pool.current; } } }));

import { connectPgWithRetry } from '../src/db/pg-connection.js';

test('survives PostgreSQL closing an idle connection', async () => {
    const fake = Object.assign(new EventEmitter(), { connect: async () => ({ release: vi.fn() }) });
    pool.current = fake;
    await connectPgWithRetry('postgresql://fake', 1);
    // An EventEmitter throws when nobody listens to "error".
    expect(() => fake.emit('error', new Error('terminating connection'))).not.toThrow();
});
