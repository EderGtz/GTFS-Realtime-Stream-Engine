import { afterEach, describe, expect, test, vi } from 'vitest';
import type { Request, Response } from 'express';
import { errorHandler } from '../../src/api/middleware/errorHandler.js';

vi.mock('../../src/utils/logger.js', () => ({ logger: { error: vi.fn() } }));

afterEach(() => {
    vi.unstubAllEnvs();
});

describe('errorHandler', () => {
    test('hides the cause from the client in production', () => {
        vi.stubEnv('NODE_ENV', 'production');
        const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };

        errorHandler(new Error('connect ECONNREFUSED postgres:5432'), {} as Request, res as unknown as Response, vi.fn());

        expect(res.status).toHaveBeenCalledWith(500);
        expect(res.json).toHaveBeenCalledWith({ error: 'Internal server error' });
    });

    test('keeps the status of a malformed request', () => {
        const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };

        errorHandler(Object.assign(new Error('Failed to decode param'), { status: 400 }), {} as Request, res as unknown as Response, vi.fn());

        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith({ error: 'Invalid request' });
    });
});
