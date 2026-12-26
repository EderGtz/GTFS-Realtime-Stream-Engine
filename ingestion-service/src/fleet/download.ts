import { safeError, type FeedUrlSource } from '../connectors/feedAccess.js';
import { requestWithRetry } from '../utils/requestWithRetry.js';

export const STATIC_REFRESH_MS = 24 * 60 * 60_000;
export const STATIC_RETRY_MS = 10 * 60_000;
const STATIC_TIMEOUT_MS = 60_000;
const MAX_STATIC_BYTES = 50 * 1024 * 1024;

export type FetchStatic = (urls: FeedUrlSource, name: string) => Promise<Buffer>;

export const downloadStatic: FetchStatic = async (urls, name) => {
    const { static: url } = await urls();
    const content = await requestWithRetry<ArrayBuffer>({
        url,
        responseType: 'arraybuffer',
        timeout: STATIC_TIMEOUT_MS,
        maxRedirects: 0,
        maxContentLength: MAX_STATIC_BYTES,
    }).catch((error: unknown) => {
        throw safeError(`${name} static download`, error);
    });
    return Buffer.from(content);
};
