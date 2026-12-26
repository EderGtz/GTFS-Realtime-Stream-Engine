import axios from 'axios';
import { requestWithRetry } from '../utils/requestWithRetry.js';
import { requireHttps, type Connector, type TokenExchangeAuth } from './connector.js';

export interface FeedUrls {
    realtime: string;
    static: string;
}

export type FeedUrlSource = () => Promise<FeedUrls>;
type Post = (url: string, body: Record<string, string>, timeoutMs: number) => Promise<unknown>;

/** Renew early, so a URL cannot expire between being read and being used. */
const RENEWAL_MARGIN_MS = 60_000;

const postJson: Post = (url, data, timeout) => requestWithRetry<unknown>({
    // The body has the password: it must not follow a redirect to another site.
    method: 'POST', url, data, timeout, maxRedirects: 0,
});

/**
 * Axios errors carry the whole request, password and signed URL included, and
 * the logger prints errors in full. Keep only the reason.
 */
export function safeError(action: string, error: unknown): Error {
    const status = axios.isAxiosError(error) ? error.response?.status : undefined;
    const code = axios.isAxiosError(error) ? error.code : undefined;
    return new Error(`${action} failed (${status ? `HTTP ${status}` : code ?? 'unexpected answer'})`);
}

function credential(env: NodeJS.ProcessEnv, name: string): string {
    const value = env[name];
    if (!value) throw new Error(`Missing environment variable ${name}`);
    return value;
}

function readUrl(answer: unknown, field: string): string {
    const value = (answer as Record<string, unknown> | null)?.[field];
    if (typeof value !== 'string') throw new Error(`The token exchange answered without "${field}"`);
    return requireHttps(value, `the answer's "${field}"`);
}

function tokenExchangeSource(
    auth: TokenExchangeAuth,
    timeoutMs: number,
    env: NodeJS.ProcessEnv,
    post: Post,
    now: () => number,
): FeedUrlSource {
    let cached: { urls: FeedUrls; renewAt: number } | null = null;

    return async () => {
        if (cached && now() < cached.renewAt) return cached.urls;

        const body = {
            [auth.userField]: credential(env, auth.userEnv),
            [auth.passwordField]: credential(env, auth.passwordEnv),
        };
        // Counted from our own clock: the expiry in the answer has no time zone.
        const requestedAt = now();
        const answer = await post(auth.url, body, timeoutMs).catch((error: unknown) => {
            throw safeError('Token exchange', error);
        });
        const urls = {
            realtime: readUrl(answer, auth.realtimeUrlField),
            static: readUrl(answer, auth.staticUrlField),
        };
        cached = { urls, renewAt: requestedAt + auth.validSeconds * 1000 - RENEWAL_MARGIN_MS };
        return urls;
    };
}

/** Where to download the feed right now, renewing expired URLs when needed. */
export function createFeedUrlSource(
    connector: Connector,
    env: NodeJS.ProcessEnv = process.env,
    post: Post = postJson,
    now: () => number = Date.now,
): FeedUrlSource {
    const { auth, realtime } = connector;
    if (auth.type === 'token-exchange') {
        return tokenExchangeSource(auth, realtime.timeoutSeconds * 1000, env, post, now);
    }
    const realtimeUrl = realtime.vehiclePositionsUrl;
    const staticUrl = connector.static.url;
    if (!realtimeUrl || !staticUrl) throw new Error(`Connector ${connector.id} has no feed URLs`);
    return async () => ({ realtime: realtimeUrl, static: staticUrl });
}
