import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, test } from 'vitest';
import { requestWithRetry } from '../src/utils/requestWithRetry.js';

const ONE_ATTEMPT = { maxAttempts: 1 };
let server: Server | null = null;

async function serve(listener: RequestListener): Promise<string> {
    server = createServer(listener);
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

afterEach(() => {
    server?.closeAllConnections();
    server?.close();
    server = null;
});

describe('requestWithRetry timeout', () => {
    test('gives up on a server that never answers', async () => {
        const url = await serve(() => {});
        await expect(requestWithRetry({ url, timeout: 100 }, ONE_ATTEMPT)).rejects.toThrow();
    });

    test('gives up on a server that keeps sending a byte now and then', async () => {
        const url = await serve((_req, res) => {
            const timer = setInterval(() => res.write('x'), 20);
            res.on('close', () => clearInterval(timer));
        });
        await expect(requestWithRetry({ url, timeout: 200 }, ONE_ATTEMPT)).rejects.toThrow();
    });

    test('each attempt has its own time', async () => {
        let requests = 0;
        const url = await serve((_req, res) => {
            requests++;
            if (requests > 1) res.end('ok');
        });
        expect(await requestWithRetry({ url, timeout: 100 }, { maxAttempts: 2, baseDelayMs: 1 })).toBe('ok');
    });
});
