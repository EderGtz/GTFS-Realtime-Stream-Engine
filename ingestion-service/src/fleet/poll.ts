import type { Connector } from '../connectors/connector.js';
import { safeError, type FeedUrlSource } from '../connectors/feedAccess.js';
import type { DecodedVehiclePosition } from '../ingestion/decoder.js';
import { logger } from '../utils/logger.js';
import { requestWithRetry } from '../utils/requestWithRetry.js';
import { createPairTracker } from './pairs.js';
import { readFleetRoutes, type FleetRoutes } from './routes.js';
import type { FleetStore } from './store.js';
import { vehiclesInService } from './vehicles.js';

const STATIC_REFRESH_MS = 24 * 60 * 60_000;
const STATIC_RETRY_MS = 10 * 60_000;
const STATIC_TIMEOUT_MS = 60_000;
const MAX_STATIC_BYTES = 50 * 1024 * 1024;

export type FetchStatic = (urls: FeedUrlSource, name: string) => Promise<Buffer>;

const downloadStatic: FetchStatic = async (urls, name) => {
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

/** One cycle of a feed that only keeps its latest state. */
export function createSnapshotCycle(
    connector: Connector,
    urls: FeedUrlSource,
    fetchEntities: () => Promise<DecodedVehiclePosition[]>,
    store: FleetStore,
    fetchStatic: FetchStatic = downloadStatic,
    now: () => number = Date.now,
): () => Promise<void> {
    const trackPairs = createPairTracker();
    let current: FleetRoutes | null = null;
    let refreshAt = 0;

    async function loadRoutes(): Promise<FleetRoutes> {
        const fresh = readFleetRoutes(await fetchStatic(urls, connector.name));
        await store.saveLines({ agency_id: connector.id, lines: fresh.lines });
        return fresh;
    }

    async function currentRoutes(): Promise<FleetRoutes> {
        if (current && now() < refreshAt) return current;
        const previous = current;
        try {
            current = await loadRoutes();
            refreshAt = now() + STATIC_REFRESH_MS;
            return current;
        } catch (error) {
            if (!previous) throw error;
            // Yesterday's routes are better than an empty map.
            refreshAt = now() + STATIC_RETRY_MS;
            logger.warn({ err: error, feed: connector.name }, 'Route refresh failed, keeping the previous routes.');
            return previous;
        }
    }

    return async () => {
        const { routes } = await currentRoutes();
        const entities = await fetchEntities();
        const vehicles = vehiclesInService(entities, routes, connector.realtime.maxPositionAgeSeconds * 1000, now());
        const pairs = trackPairs(vehicles, routes);
        await store.saveSnapshot({
            agency_id: connector.id,
            name: connector.name,
            attribution: connector.attribution,
            map: connector.map,
            updated_at: new Date(now()).toISOString(),
            vehicles,
            pairs,
        });
        logger.info('%s: %d of %d vehicles in service, %d pairs.', connector.name, vehicles.length, entities.length, pairs.length);
    };
}
