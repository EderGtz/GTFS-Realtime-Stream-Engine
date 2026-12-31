import pg from 'pg';
import { config } from '../config.js';
import { LOOKBACK_DAYS, MIN_HOURS, type ComparedHour, type Usual } from '../usual.js';
import { logger } from '../utils/logger.js';
import type { Heading } from './types.js';

/** Twice what the comparison needs, so the period can be reviewed later. */
const KEEP_DAYS = 120;
const TIMEOUT_MS = 10_000;

/**
 * Our own figures, never the positions of the feed. Kept apart from
 * route_hourly_stats because a wait belongs to a station, not to a route.
 */
const DDL = `
CREATE TABLE IF NOT EXISTS station_hourly_waits (
    agency_id    TEXT NOT NULL,
    station_id   TEXT NOT NULL,
    line         TEXT NOT NULL,
    heading      TEXT NOT NULL,
    hour         TIMESTAMPTZ NOT NULL,
    wait_seconds INTEGER NOT NULL,
    passages     INTEGER NOT NULL,
    PRIMARY KEY (agency_id, station_id, line, heading, hour)
)`;

export interface WaitRow {
    station_id: string;
    line: string;
    heading: Heading;
    wait_seconds: number;
    passages: number;
}

export interface WaitStore {
    save(agencyId: string, hour: Date, rows: WaitRow[]): Promise<void>;
    /** By `waitKey`. Leaves out the directions without enough hours. */
    usual(agencyId: string, timezone: string, compared: ComparedHour, now: Date): Promise<Map<string, Usual>>;
}

export function waitKey({ station_id: station, line, heading }: Pick<WaitRow, 'station_id' | 'line' | 'heading'>): string {
    return JSON.stringify([station, line, heading]);
}

function openPool(): pg.Pool {
    const pool = new pg.Pool({
        connectionString: config.pg.dsn, max: 2, connectionTimeoutMillis: TIMEOUT_MS, statement_timeout: TIMEOUT_MS,
    });
    // Without a listener, a restart of PostgreSQL would end this process.
    pool.on('error', (err) => { logger.warn({ err }, 'PostgreSQL closed an idle connection.'); });
    return pool;
}

/** Connects on first use, so a database problem never stops the live map. */
export function createWaitStore(open: () => Pick<pg.Pool, 'query'> = openPool): WaitStore {
    let pool: Pick<pg.Pool, 'query'> | null = null;
    let isReady = false;

    async function ready(): Promise<Pick<pg.Pool, 'query'>> {
        pool ??= open();
        if (!isReady) await pool.query(DDL);
        isReady = true;
        return pool;
    }

    return {
        async save(agencyId, hour, rows) {
            const db = await ready();
            await db.query(
                `INSERT INTO station_hourly_waits (agency_id, hour, station_id, line, heading, wait_seconds, passages)
                 SELECT $1, $2, * FROM unnest($3::text[], $4::text[], $5::text[], $6::int[], $7::int[])
                 ON CONFLICT DO NOTHING`,
                [
                    agencyId, hour,
                    rows.map((row) => row.station_id), rows.map((row) => row.line), rows.map((row) => row.heading),
                    rows.map((row) => row.wait_seconds), rows.map((row) => row.passages),
                ],
            );
            if (hour.getUTCHours() !== 0) return;
            await db.query(
                `DELETE FROM station_hourly_waits WHERE agency_id = $1 AND hour < $2::timestamptz - make_interval(days => $3)`,
                [agencyId, hour, KEEP_DAYS],
            );
        },
        async usual(agencyId, timezone, { hour, isWeekend }, now) {
            const db = await ready();
            const { rows } = await db.query<Pick<WaitRow, 'station_id' | 'line' | 'heading'> & { usual: number; high: number }>(
                `SELECT station_id, line, heading,
                        percentile_cont(0.5) WITHIN GROUP (ORDER BY wait_seconds) AS usual,
                        percentile_cont(0.9) WITHIN GROUP (ORDER BY wait_seconds) AS high
                 FROM station_hourly_waits
                 WHERE agency_id = $1
                   AND hour >= $2::timestamptz - make_interval(days => $3)
                   AND hour < $2::timestamptz - interval '2 hours'
                   AND extract(hour FROM hour AT TIME ZONE $4::text) = $5
                   AND (extract(isodow FROM hour AT TIME ZONE $4::text) >= 6) = $6
                 GROUP BY station_id, line, heading
                 HAVING count(*) >= $7`,
                [agencyId, now, LOOKBACK_DAYS, timezone, hour, isWeekend, MIN_HOURS],
            );
            return new Map(rows.map((row) => [waitKey(row), { seconds: row.usual, highSeconds: row.high }]));
        },
    };
}
