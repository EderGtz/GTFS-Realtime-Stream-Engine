import { describe, expect, test, vi } from 'vitest';

vi.mock('../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../src/config.js', () => ({ config: {} }));

import type { FleetStation } from '../src/fleet/types.js';
import { createWaitHistory } from '../src/fleet/wait-history.js';
import { waitKey, type WaitRow, type WaitStore } from '../src/fleet/wait-store.js';
import { comparedHour, isWorse, type Usual } from '../src/usual.js';

const MINUTE = 60_000;
/** Monday, 08:00 in Mexico City. */
const EIGHT = Date.parse('2026-12-28T14:00:00Z');
const feed = { id: 'metrobus-cdmx', name: 'Metrobús', timezone: 'America/Mexico_City' };

function station(wait: number | null): FleetStation {
    return {
        id: 'A', name: 'A', position: [19.4, -99.1],
        directions: [{
            line: '1', toward: 'B', heading: 'N', passages: 10, every_seconds: 300, longest_seconds: 600,
            wait_seconds: wait, scheduled_seconds: 300, usual: null, last_passage_at: null,
        }],
    };
}

describe('comparedHour', () => {
    test('takes the clock hour that holds most of the last 60 minutes', () => {
        expect(comparedHour(feed.timezone, EIGHT + 20 * MINUTE)).toEqual({ hour: 7, isWeekend: false });
        expect(comparedHour(feed.timezone, EIGHT + 40 * MINUTE)).toEqual({ hour: 8, isWeekend: false });
    });

    test('uses the local day, not the one in UTC', () => {
        // Sunday 20:00 in Mexico City is already Monday in UTC.
        expect(comparedHour(feed.timezone, Date.parse('2026-12-28T02:00:00Z'))).toEqual({ hour: 19, isWeekend: true });
        expect(comparedHour(feed.timezone, Date.parse('2026-12-26T02:00:00Z'))).toEqual({ hour: 19, isWeekend: false });
    });
});

test('is worse only over nine of every ten hours, and by a minute or more', () => {
    const usual = { seconds: 200, highSeconds: 300 };
    expect(isWorse(301, usual)).toBe(true);
    expect(isWorse(300, usual)).toBe(false);
    expect(isWorse(240, { seconds: 200, highSeconds: 210 })).toBe(false);
});

describe('history of waits', () => {
    function setUp(known = new Map<string, Usual>()) {
        const saved: { hour: string; rows: WaitRow[] }[] = [];
        const store = {
            save: vi.fn<WaitStore['save']>(async (_agency, hour, rows) => { saved.push({ hour: hour.toISOString(), rows }); }),
            usual: vi.fn<WaitStore['usual']>(async () => known),
        };
        const history = createWaitHistory(feed, store);
        let last: FleetStation[] = [];
        /** One update every minute, as if the feed never stopped. */
        const run = async (from: number, to: number, { wait = 150 as number | null, isRecent = true } = {}): Promise<void> => {
            for (let minute = from; minute <= to; minute++) {
                last = history.update([station(wait)], isRecent, EIGHT + minute * MINUTE);
                await new Promise((resolve) => { setImmediate(resolve); });
            }
        };
        return { run, saved, store, direction: () => last[0]!.directions[0]! };
    }

    test('keeps each hour once, when it ends', async () => {
        const { run, saved } = setUp();
        await run(0, 125);
        expect(saved.map(({ hour }) => hour)).toEqual(['2026-12-28T14:00:00.000Z', '2026-12-28T15:00:00.000Z']);
        expect(saved[0]?.rows).toEqual([{ station_id: 'A', line: '1', heading: 'N', wait_seconds: 150, passages: 10 }]);
    });

    test('does not keep an hour that was not measured whole', async () => {
        const { run, saved } = setUp();
        await run(30, 65);
        expect(saved).toEqual([]);
        await run(66, 125);
        expect(saved).toHaveLength(1);
    });

    test.each([['a pause of the service', true], ['a stopped feed', false]])('does not keep an hour with %s', async (_case, isPause) => {
        const { run, saved } = setUp();
        await run(0, 20);
        if (!isPause) await run(21, 29, { isRecent: false });
        await run(30, 65);
        expect(saved).toEqual([]);
    });

    test('does not keep what could not be measured', async () => {
        const { run, saved } = setUp();
        await run(0, 65, { wait: null });
        expect(saved).toEqual([]);
    });

    test('says when the wait is worse than usual', async () => {
        const known = new Map([[waitKey({ station_id: 'A', line: '1', heading: 'N' }), { seconds: 100.4, highSeconds: 140 }]]);
        const { run, direction } = setUp(known);
        await run(0, 1, { wait: 200 });
        expect(direction().usual).toEqual({ wait_seconds: 100, is_worse: true });
        await run(2, 2, { wait: 120 });
        expect(direction().usual).toEqual({ wait_seconds: 100, is_worse: false });
        await run(3, 3, { wait: null });
        expect(direction().usual?.is_worse).toBe(false);
    });

    test('asks once for each hour', async () => {
        const { run, store } = setUp();
        await run(0, 100);
        expect(store.usual.mock.calls.map(([, , { hour }]) => hour)).toEqual([7, 8, 9]);
    });

    test('goes on without the database, and saves the hour when it is back', async () => {
        const { run, saved, store, direction } = setUp();
        await run(0, 58);
        store.save.mockRejectedValueOnce(new Error('down'));
        await run(59, 65);
        expect(direction().wait_seconds).toBe(150);
        expect(saved).toEqual([]);
        await run(66, 75);
        expect(saved.map(({ hour }) => hour)).toEqual(['2026-12-28T14:00:00.000Z']);
    });
});
