import type { Connector } from '../connectors/connector.js';
import type { FeedUrlSource } from '../connectors/feedAccess.js';
import type { DecodedVehiclePosition } from '../ingestion/decoder.js';
import { logger } from '../utils/logger.js';
import { downloadStatic, STATIC_REFRESH_MS, STATIC_RETRY_MS, type FetchStatic } from './download.js';
import { createHeadwayTracker } from './headway.js';
import { createPairTracker } from './pairs.js';
import { readFleetRoutes, type FleetRoutes } from './routes.js';
import { localTime } from './service-day.js';
import type { FleetStore } from './store.js';
import { newestReport, vehiclesInService } from './vehicles.js';
import { createWaitHistory } from './wait-history.js';
import type { WaitStore } from './wait-store.js';

/** One cycle of a feed that only keeps its latest state. */
export function createSnapshotCycle(
    connector: Connector,
    urls: FeedUrlSource,
    fetchEntities: () => Promise<DecodedVehiclePosition[]>,
    store: FleetStore,
    waitStore: WaitStore,
    fetchStatic: FetchStatic = downloadStatic,
    now: () => number = Date.now,
): () => Promise<void> {
    const trackPairs = createPairTracker();
    const headway = createHeadwayTracker();
    const waitHistory = createWaitHistory(connector, waitStore);
    const today = (): string => localTime(connector.timezone, now()).date;
    let current: FleetRoutes | null = null;
    let refreshAt = 0;
    let isRetrying = false;

    async function loadRoutes(): Promise<FleetRoutes> {
        const fresh = readFleetRoutes(await fetchStatic(urls, connector.name), today(), connector.static.addedServiceReplaces);
        await store.saveLines({ agency_id: connector.id, lines: fresh.lines });
        return fresh;
    }

    async function currentRoutes(): Promise<FleetRoutes> {
        // Another day has another timetable, but a failed try waits its turn.
        const isCurrent = current?.network.date === today() || isRetrying;
        if (current && isCurrent && now() < refreshAt) return current;
        const previous = current;
        try {
            current = await loadRoutes();
            refreshAt = now() + STATIC_REFRESH_MS;
            isRetrying = false;
            return current;
        } catch (error) {
            if (!previous) throw error;
            // Yesterday's routes are better than an empty map.
            refreshAt = now() + STATIC_RETRY_MS;
            isRetrying = true;
            logger.warn({ err: error, feed: connector.name }, 'Route refresh failed, keeping the previous routes.');
            return previous;
        }
    }

    return async () => {
        const { routes, network } = await currentRoutes();
        const entities = await fetchEntities();
        const newest = newestReport(entities, now());
        const maxAgeMs = connector.realtime.maxPositionAgeSeconds * 1000;
        const vehicles = vehiclesInService(entities, routes, maxAgeMs, now());
        const pairs = trackPairs(vehicles, routes);
        headway.observe(vehicles, network, now());
        const since = headway.measuredSince();
        const isStopped = newest === null || now() - newest > maxAgeMs;
        const stations = waitHistory.update(headway.report(network, connector.timezone, now()), !isStopped, now());
        await store.saveStations({
            agency_id: connector.id,
            measured_since: since === null ? null : new Date(since).toISOString(),
            measured_at: new Date(now()).toISOString(),
            stations,
        });
        await store.saveSnapshot({
            agency_id: connector.id,
            name: connector.name,
            attribution: connector.attribution,
            map: connector.map,
            updated_at: new Date(now()).toISOString(),
            positions_at: newest === null ? null : new Date(newest).toISOString(),
            vehicles,
            pairs,
        });
        logger.info('%s: %d of %d vehicles in service, %d pairs.', connector.name, vehicles.length, entities.length, pairs.length);
        // Parked buses report all night, so silence means a stopped feed. Saved
        // first, so the page can say how old it is; failing raises the alert.
        if (isStopped) {
            throw new Error(`${connector.name} answers, but without recent positions`);
        }
    };
}
