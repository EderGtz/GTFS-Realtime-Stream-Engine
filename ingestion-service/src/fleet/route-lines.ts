import AdmZip from 'adm-zip';
import type { Connector } from '../connectors/connector.js';
import { createFeedUrlSource } from '../connectors/feedAccess.js';
import { logger } from '../utils/logger.js';
import { wait } from '../utils/requestWithRetry.js';
import { downloadStatic, STATIC_REFRESH_MS, STATIC_RETRY_MS, type FetchStatic } from './download.js';
import { roundPosition, simplify } from './geo.js';
import { isRail, mostCommon, readShapes, routeColor } from './routes.js';
import { activeServices, localTime } from './service-day.js';
import { createFleetStore, type FleetStore } from './store.js';
import type { FleetLine } from './types.js';
import { readRows, visitRows } from './zip.js';

const SHAPE_TOLERANCE_METERS = 20;

/** The usual path, in each direction, of every route that runs on a date. */
export function readRouteLines(staticFeed: Buffer, date: string): FleetLine[] {
    const zip = new AdmZip(staticFeed);
    const services = activeServices(zip, date);
    const shapesOf = new Map<string, Map<string, string[]>>();
    visitRows(zip, 'trips.txt', ['route_id', 'service_id', 'direction_id', 'shape_id'], ([route, service, direction, shape]) => {
        if (!services.has(service!) || !shape) return;
        const directions = shapesOf.get(route!) ?? new Map<string, string[]>();
        directions.set(direction!, [...(directions.get(direction!) ?? []), shape]);
        shapesOf.set(route!, directions);
    });

    const usual = new Map([...shapesOf].map(([route, directions]) => {
        return [route, [...directions.values()].flatMap((shapes) => mostCommon(shapes) ?? [])];
    }));
    const shapes = readShapes(zip, new Set([...usual.values()].flat()));
    return readRows(zip, 'routes.txt').flatMap((row): FleetLine[] => {
        const id = row['route_id'] ?? '';
        const paths = (usual.get(id) ?? [])
            .map((shape) => simplify(shapes.get(shape) ?? [], SHAPE_TOLERANCE_METERS).map(roundPosition))
            .filter((path) => path.length > 1);
        return paths.length > 0 ? [{ id, color: routeColor(row), rail: isRail(row), paths }] : [];
    });
}

/**
 * Keeps the route lines of a feed whose positions go through the pipeline. Its
 * own loop: whatever happens here must not touch the polling of positions.
 */
export async function keepRouteLines(
    connector: Connector,
    env: NodeJS.ProcessEnv = process.env,
    store: FleetStore = createFleetStore(),
    fetchStatic: FetchStatic = downloadStatic,
    pause: (ms: number) => Promise<void> = wait,
): Promise<never> {
    const urls = createFeedUrlSource(connector, env);
    while (true) {
        let nextMs = STATIC_REFRESH_MS;
        try {
            const { date } = localTime(connector.timezone, Date.now());
            const lines = readRouteLines(await fetchStatic(urls, connector.name), date);
            await store.saveLines({ agency_id: connector.id, lines });
            logger.info('%s: %d route lines updated.', connector.name, lines.length);
        } catch (error) {
            nextMs = STATIC_RETRY_MS;
            logger.warn({ err: error, feed: connector.name }, 'Route lines failed, trying again later.');
        }
        await pause(nextMs);
    }
}
