import AdmZip from 'adm-zip';
import { describe, expect, test, vi } from 'vitest';

vi.mock('../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() } }));
vi.mock('../src/config.js', () => ({ config: {} }));

import type { Connector } from '../src/connectors/connector.js';
import { keepRouteLines, readRouteLines } from '../src/fleet/route-lines.js';

function feed(): Buffer {
    const zip = new AdmZip();
    const files = {
        'routes.txt': 'route_id,route_type,route_color\nRed,1,DA291C\n28,3,FFC72C\nShuttle,3,FFC72C\n',
        'trips.txt': 'route_id,service_id,trip_id,direction_id,shape_id\nRed,week,1,0,usual\nRed,week,2,0,usual\nRed,week,3,0,odd\nRed,week,4,1,back\n28,week,5,0,bus\nShuttle,never,6,0,bus\n',
        'shapes.txt': 'shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n'
            + ['usual', 'odd', 'back', 'bus'].map((id, i) => `${id},42.${i}1,-71,1\n${id},42.${i}2,-71,2\n`).join(''),
        'calendar.txt': 'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nweek,1,1,1,1,1,1,1,20260101,20271231\nnever,0,0,0,0,0,0,0,20260101,20271231\n',
    };
    for (const [name, content] of Object.entries(files)) zip.addFile(name, Buffer.from(content));
    return zip.toBuffer();
}

describe('readRouteLines', () => {
    test('keeps the usual path of each direction, for routes that run that day', () => {
        const lines = readRouteLines(feed(), '2026-12-28');
        expect(lines.map(({ id, rail }) => [id, rail])).toEqual([['Red', true], ['28', false]]);
        expect(lines[0]?.paths).toEqual([[[42.01, -71], [42.02, -71]], [[42.21, -71], [42.22, -71]]]);
    });
});

describe('keepRouteLines', () => {
    const connector = {
        id: 'mbta', name: 'MBTA', timezone: 'America/New_York', auth: { type: 'none' },
        realtime: { vehiclePositionsUrl: 'https://x.test/rt' }, static: { url: 'https://x.test/gtfs.zip' },
    } as Connector;

    test('tries again soon after a failure, and a day after a success', async () => {
        const saveLines = vi.fn(async () => {});
        const fetchStatic = vi.fn(async () => feed()).mockRejectedValueOnce(new Error('down'));
        const pauses: number[] = [];
        const pause = async (ms: number): Promise<void> => {
            pauses.push(ms);
            if (pauses.length === 2) throw new Error('STOP_LOOP');
        };
        const store = { saveLines, saveSnapshot: vi.fn(), saveStations: vi.fn() };

        await expect(keepRouteLines(connector, {}, store, fetchStatic, pause)).rejects.toThrow('STOP_LOOP');

        expect(pauses).toEqual([10 * 60_000, 24 * 60 * 60_000]);
        expect(saveLines).toHaveBeenCalledTimes(1);
    });
});
