import type { Connector } from '../connectors/connector.js';
import { comparedHour, isWorse, type Usual } from '../usual.js';
import { logger } from '../utils/logger.js';
import type { FleetStation } from './types.js';
import { waitKey, type WaitRow, type WaitStore } from './wait-store.js';

const HOUR_MS = 60 * 60_000;
/** The figures cover the last hour, so they are taken when one has just ended. */
const MAX_LATE_MS = 5 * 60_000;
/** Buses pass unseen during a pause, and that looks like a long wait. */
const MAX_PAUSE_MS = 3 * 60_000;
const MIN_STEADY_MS = 58 * 60_000;
const RETRY_MS = 10 * 60_000;
/** A day of hours waiting for the database. */
const MAX_PENDING = 24;

export interface WaitHistory {
    /**
     * Adds what is usual to the figures and keeps those of each hour. It never
     * waits for the database: what it does not know yet is null.
     */
    update(stations: FleetStation[], hasRecentPositions: boolean, nowMs: number): FleetStation[];
}

function measuredRows(stations: FleetStation[]): WaitRow[] {
    return stations.flatMap(({ id, directions }) => directions.flatMap(({ line, heading, wait_seconds: wait, passages }) => {
        return wait === null ? [] : [{ station_id: id, line, heading, wait_seconds: wait, passages }];
    }));
}

export function createWaitHistory({ id, name, timezone }: Pick<Connector, 'id' | 'name' | 'timezone'>, store: WaitStore): WaitHistory {
    let steadySince: number | null = null;
    let lastUpdate: number | null = null;
    let usual: ReadonlyMap<string, Usual> = new Map();
    let usualHour = '';
    let pending: { hour: Date; rows: WaitRow[] }[] = [];
    let isBusy = false;
    let retryAt = 0;

    function closeHour(stations: FleetStation[], nowMs: number): void {
        const previous = lastUpdate;
        const start = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
        const hasJustEnded = previous !== null && previous < start && nowMs - start <= MAX_LATE_MS;
        if (!hasJustEnded || steadySince === null || nowMs - steadySince < MIN_STEADY_MS) return;
        const rows = measuredRows(stations);
        if (rows.length > 0) pending = [...pending, { hour: new Date(start - HOUR_MS), rows }].slice(-MAX_PENDING);
    }

    async function synchronize(nowMs: number): Promise<void> {
        for (let next = pending[0]; next; next = pending[0]) {
            await store.save(id, next.hour, next.rows);
            pending = pending.filter((other) => other !== next);
        }
        const compared = comparedHour(timezone, nowMs);
        const key = `${compared.hour}/${compared.isWeekend}`;
        if (key === usualHour) return;
        // Another hour has other figures: better none than the wrong ones.
        usual = new Map();
        usual = await store.usual(id, timezone, compared, new Date(nowMs));
        usualHour = key;
    }

    function startSynchronizing(nowMs: number): void {
        if (isBusy || nowMs < retryAt) return;
        isBusy = true;
        synchronize(nowMs)
            .catch((err: unknown) => {
                retryAt = nowMs + RETRY_MS;
                logger.warn({ err, feed: name }, 'The history of waits is not available, trying again later.');
            })
            .finally(() => { isBusy = false; });
    }

    return {
        update(stations, hasRecentPositions, nowMs) {
            const hasPaused = lastUpdate !== null && nowMs - lastUpdate > MAX_PAUSE_MS;
            if (!hasRecentPositions) steadySince = null;
            else if (steadySince === null || hasPaused) steadySince = nowMs;
            closeHour(stations, nowMs);
            lastUpdate = nowMs;
            startSynchronizing(nowMs);
            return stations.map((station) => ({
                ...station,
                directions: station.directions.map((direction) => {
                    const normal = usual.get(waitKey({ station_id: station.id, ...direction }));
                    const wait = direction.wait_seconds;
                    return {
                        ...direction,
                        usual: normal ? { wait_seconds: Math.round(normal.seconds), is_worse: wait !== null && isWorse(wait, normal) } : null,
                    };
                }),
            }));
        },
    };
}
