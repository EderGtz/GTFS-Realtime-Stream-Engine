import { Router } from 'express';
import type pg from 'pg';
import type { ApiCollections } from '../../db/connection.js';
import { comparedHour, isWorse, LOOKBACK_DAYS, MIN_HOURS, type ComparedHour, type Usual } from '../../usual.js';
import { AGENCY_ID, AGENCY_TIMEZONE } from '../agency.js';
import type { RouteComparison, RouteComparisonResponse } from '../types.js';

const HOUR_MS = 60 * 60_000;
/** One vehicle alone says how that vehicle did, not the route. */
const MIN_VEHICLES = 2;
const CACHE_TTL_MS = 60_000;

interface LastHour {
    _id: string;
    seconds: number;
    vehicles: string[];
    name: string | null;
}

function readLastHour(collections: ApiCollections, nowMs: number): Promise<LastHour[]> {
    return collections.deviations.aggregate<LastHour>([
        { $match: { agency_id: AGENCY_ID, actual_at: { $gte: new Date(nowMs - HOUR_MS) }, route_id: { $ne: null } } },
        {
            $group: {
                _id: '$route_id',
                // Early counts the same as late, like in the hourly history.
                seconds: { $avg: { $abs: '$deviation_seconds' } },
                vehicles: { $addToSet: '$vehicle_id' },
                name: { $first: '$route_long_name' },
            },
        },
    ]).toArray();
}

async function readUsual(pgPool: pg.Pool, { hour, isWeekend }: ComparedHour, nowMs: number): Promise<Map<string, Usual>> {
    const { rows } = await pgPool.query<{ route_id: string; usual: number; high: number }>(
        `SELECT route_id,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY avg_deviation) AS usual,
                percentile_cont(0.9) WITHIN GROUP (ORDER BY avg_deviation) AS high
         FROM route_hourly_stats
         WHERE agency_id = $1
           AND hour >= $2 AND hour < $3
           AND vehicle_count >= $4
           AND extract(hour FROM hour AT TIME ZONE $5::text) = $6
           AND (extract(isodow FROM hour AT TIME ZONE $5::text) >= 6) = $7
         GROUP BY route_id
         HAVING count(*) >= $8`,
        [
            AGENCY_ID, new Date(nowMs - LOOKBACK_DAYS * 24 * HOUR_MS), new Date(nowMs - 2 * HOUR_MS),
            MIN_VEHICLES, AGENCY_TIMEZONE, hour, isWeekend, MIN_HOURS,
        ],
    );
    return new Map(rows.map(({ route_id: id, usual, high }) => [id, { seconds: usual, highSeconds: high }]));
}

/**
 * Says which routes are doing worse than they usually do.
 *
 * Mounts:  GET /v1/routes/comparison
 *
 * Every visitor gets the same answer, so it is worked out once a minute, and
 * what is usual once an hour.
 */
export function createRouteComparisonRouter(
    collections: ApiCollections,
    pgPool: pg.Pool,
    now: () => number = Date.now,
): Router {
    const router = Router();
    let usual: { key: string; routes: Map<string, Usual> } | null = null;
    let answer: { at: number; response: Promise<RouteComparisonResponse> } | null = null;

    async function compare(nowMs: number): Promise<RouteComparisonResponse> {
        const compared = comparedHour(AGENCY_TIMEZONE, nowMs);
        const key = `${compared.hour}/${compared.isWeekend}`;
        const [lastHour, known] = await Promise.all([
            readLastHour(collections, nowMs),
            usual?.key === key ? usual.routes : readUsual(pgPool, compared, nowMs),
        ]);
        usual = { key, routes: known };
        const routes = lastHour.flatMap(({ _id: id, seconds, vehicles, name }): RouteComparison[] => {
            const normal = known.get(id);
            if (!normal || vehicles.length < MIN_VEHICLES) return [];
            return [{
                route_id: id,
                route_long_name: name ?? null,
                now_seconds: Math.round(seconds),
                usual_seconds: Math.round(normal.seconds),
                is_worse: isWorse(seconds, normal),
            }];
        });
        routes.sort((a, b) => (b.now_seconds - b.usual_seconds) - (a.now_seconds - a.usual_seconds));
        return { generated_at: new Date(nowMs).toISOString(), is_weekend: compared.isWeekend, routes };
    }

    router.get('/routes/comparison', async (_req, res, next) => {
        const nowMs = now();
        if (!answer || nowMs - answer.at >= CACHE_TTL_MS) answer = { at: nowMs, response: compare(nowMs) };
        const current = answer;
        try {
            res.set('Cache-Control', 'public, max-age=30').json(await current.response);
        } catch (err) {
            // A failure is not kept: the next request tries again.
            if (answer === current) answer = null;
            next(err);
        }
    });

    return router;
}
