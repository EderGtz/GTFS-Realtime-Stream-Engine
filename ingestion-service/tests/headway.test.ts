import AdmZip from 'adm-zip';
import { describe, expect, test } from 'vitest';

import { createHeadwayTracker, isMostlyUnseen, summarize } from '../src/fleet/headway.js';
import { createPath, headingAt, orientPath, projectOnPath } from '../src/fleet/path.js';
import { readFleetRoutes } from '../src/fleet/routes.js';
import { activeServices, localTime, previousDate } from '../src/fleet/service-day.js';
import type { StationNetwork } from '../src/fleet/stations.js';
import type { FleetVehicle, LatLon } from '../src/fleet/types.js';

const TIMEZONE = 'America/Mexico_City';
const DAY = '2026-12-28'; // A Monday
/** 08:00 in Mexico City. */
const EIGHT = Date.parse('2026-12-28T14:00:00Z');
const MINUTE = 60_000;
/** Stations A, B, C and D every 0.02 degrees, about 2.2 km, going north. */
const STOPS: Record<string, number> = { A: 19.40, B: 19.42, C: 19.44, D: 19.46 };
const LONGITUDE = -99.1;

function trip(id: string, stops: string[], start: string): string {
    const [hour, minute] = start.split(':').map(Number);
    return stops.map((stop, index) => {
        return `${id},${String(hour).padStart(2, '0')}:${String(minute! + index * 5).padStart(2, '0')}:00,${stop},${index + 1}\n`;
    }).join('');
}

function feed(overrides: Record<string, string> = {}): Buffer {
    const north = ['A', 'B', 'C', 'D'];
    const south = [...north].reverse();
    const files = {
        'routes.txt': 'route_id,route_short_name,route_long_name,route_color\nN,1,north,D40D0D\nS,1,south,D40D0D\nM,1,short north,D40D0D\nX,2,other line,8D1A96\n',
        'trips.txt': 'route_id,service_id,trip_id,shape_id\nN,week,n1,up\nN,week,n2,up\nS,week,s1,down\nM,week,m1,up\nX,week,x1,up\nN,sunday,z1,up\n',
        // "up" is published backwards, like the real feed does.
        'shapes.txt': `shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\nup,19.46,${LONGITUDE},1\nup,19.40,${LONGITUDE},2\ndown,19.46,${LONGITUDE},1\ndown,19.40,${LONGITUDE},2\n`,
        'stops.txt': 'stop_id,stop_name,stop_lat,stop_lon\n' + Object.entries(STOPS).map(([id, lat]) => `${id},Station ${id},${lat},-99.1003\n`).join(''),
        'stop_times.txt': 'trip_id,departure_time,stop_id,stop_sequence\n'
            + trip('n1', north, '08:00') + trip('n2', north, '25:10') + trip('s1', south, '08:00')
            + trip('m1', ['A', 'B', 'C'], '08:30') + trip('x1', north, '08:00') + trip('z1', north, '08:00'),
        'calendar.txt': 'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nweek,1,1,1,1,1,0,0,20260101,20271231\nsunday,0,0,0,0,0,0,1,20260101,20271231\n',
        ...overrides,
    };
    const zip = new AdmZip();
    for (const [name, content] of Object.entries(files)) zip.addFile(name, Buffer.from(content));
    return zip.toBuffer();
}

const network = (overrides?: Record<string, string>, date = DAY): StationNetwork => readFleetRoutes(feed(overrides), date).network;

function bus(id: string, lat: number, atMs: number, route = 'N', lon = LONGITUDE): FleetVehicle {
    return {
        id, label: id, line: '1', route_id: route, route_name: '', position: [lat, lon], speed_kmh: null,
        reported_at: new Date(atMs).toISOString(),
    };
}

/** Reports every 30 s of a bus that goes from A to D at a steady 0.002 degrees per report. */
function ride(id: string, startMs: number, route = 'N'): { atMs: number; vehicle: FleetVehicle }[] {
    return Array.from({ length: 31 }, (_, step) => {
        const atMs = startMs + step * 30_000;
        const lat = route === 'S' ? 19.46 - step * 0.002 : 19.40 + step * 0.002;
        return { atMs, vehicle: bus(id, lat, atMs, route) };
    });
}

function measure(reports: { atMs: number; vehicle: FleetVehicle }[], nowMs: number, stations = network()) {
    const tracker = createHeadwayTracker();
    for (const { atMs, vehicle } of [...reports].sort((a, b) => a.atMs - b.atMs)) tracker.observe([vehicle], stations, atMs);
    tracker.observe([], stations, nowMs);
    const report = tracker.report(stations, TIMEZONE, nowMs);
    return (id: string, toward: string) => report.find((station) => station.id === id)?.directions.find((entry) => entry.line === '1' && entry.toward.includes(toward));
}

describe('path', () => {
    const loop = createPath([[19.40, -99.10], [19.42, -99.10], [19.42, -99.0995], [19.40, -99.0995]]);

    test('finds both passes over the same place', () => {
        const passes = projectOnPath(loop, [19.41, -99.09975], 60);
        expect(passes).toHaveLength(2);
        expect(passes[1]!.progress).toBeGreaterThan(passes[0]!.progress + 2000);
    });

    test('ignores places too far from the path', () => {
        expect(projectOnPath(loop, [19.41, -99.08], 60)).toEqual([]);
    });

    test('knows the direction of travel', () => {
        expect(headingAt(loop, 100)[0]).toBeCloseTo(1);
        expect(headingAt(loop, loop.traveled.at(-1)! - 100)[0]).toBeCloseTo(-1);
    });

    test('turns a shape that was published backwards', () => {
        const stops: LatLon[] = [[19.40, -99.1], [19.42, -99.1], [19.44, -99.1]];
        const placed = orientPath([[19.44, -99.1], [19.40, -99.1]], stops, 100)?.placed;
        expect(placed?.[0]).toBeCloseTo(0, 0);
        expect(placed?.[1]).toBeCloseTo(2226, 0);
    });

    test('leaves out one stop in the wrong place, but not half of them', () => {
        const shape: LatLon[] = [[19.40, -99.1], [19.50, -99.1]];
        const good: LatLon[] = [19.40, 19.42, 19.44, 19.46, 19.48].map((lat) => [lat, -99.1]);
        const wrong: LatLon = [19.40, -99.05];
        expect(orientPath(shape, [good[0]!, wrong, ...good.slice(1)], 100)?.placed[1]).toBeNull();
        expect(orientPath(shape, [good[0]!, wrong, good[1]!, wrong], 100)).toBeNull();
    });
});

describe('service day', () => {
    test('uses the local date and hour', () => {
        expect(localTime(TIMEZONE, Date.parse('2026-12-28T05:59:00Z'))).toEqual({ date: '2026-12-27', hour: 23, minute: 59 });
        expect(localTime(TIMEZONE, Date.parse('2026-12-28T06:00:00Z'))).toEqual({ date: '2026-12-28', hour: 0, minute: 0 });
        expect(previousDate('2027-01-01')).toBe('2026-12-31');
    });

    test('applies an exception only to its own date', () => {
        const zip = new AdmZip(feed({ 'calendar_dates.txt': 'service_id,date,exception_type\nweek,20261228,2\nsunday,20261228,1\n' }));
        expect([...activeServices(zip, '2026-12-28')]).toEqual(['sunday']);
        expect([...activeServices(zip, '2026-12-29')]).toEqual(['week']);
    });
});

describe('station network', () => {
    test('separates the two directions of a station and joins the routes that share one', () => {
        const atB = [...network().platforms.values()].filter(({ stationId, line }) => stationId === 'B' && line === '1');
        expect(atB.map(({ toward }) => toward).sort()).toEqual(['Station A', 'Station D / Station C']);
    });

    test('counts the departures of the day by hour, with the late ones of yesterday', () => {
        const platform = [...network().platforms.values()].find(({ stationId, toward }) => stationId === 'B' && toward.startsWith('Station D'));
        // Slot 9 is 08:00. n1 and m1 leave B at that hour; the Sunday trip does not run.
        expect(platform?.scheduled[9]).toBe(2);
        // DAY is a Monday, so the 25:10 trip of the day before does not exist.
        expect(platform?.scheduled[2]).toBe(0);
        const tuesday = [...network({}, '2026-12-29').platforms.values()].find(({ id }) => id === platform?.id);
        expect(tuesday?.scheduled[2]).toBe(1);
    });

    test('takes an added timetable as a replacement only where the connector says so', () => {
        const holiday = {
            'calendar_dates.txt': 'service_id,date,exception_type\nsunday,20261228,1\n',
        };
        const at8 = (addedReplaces: boolean): number | undefined => {
            const { platforms } = readFleetRoutes(feed(holiday), DAY, addedReplaces).network;
            return [...platforms.values()].find(({ stationId, toward }) => stationId === 'B' && toward.startsWith('Station D'))?.scheduled[9];
        };
        // n1 regular, z1 added, and m1 of a route without added service.
        expect(at8(false)).toBe(3);
        expect(at8(true)).toBe(2);
    });

    test('has no platform at the last stop, where nobody boards', () => {
        const atD = [...network().platforms.values()].filter(({ stationId }) => stationId === 'D');
        expect(atD.map(({ toward }) => toward)).toEqual(['Station A']);
    });

    test('joins the stops of a station, which has one per direction', () => {
        const stops = 'stop_id,stop_name,stop_lat,stop_lon\nA,Station A,19.40,-99.1\nB,Station B,19.42,-99.1\nB2,Station B.,19.421,-99.1\nC,Station C,19.44,-99.1\nD,Station D,19.46,-99.1\nFar,Station B,19.60,-99.1\n';
        const times = 'trip_id,departure_time,stop_id,stop_sequence\n' + trip('n1', ['A', 'B', 'C', 'D'], '08:00') + trip('s1', ['D', 'C', 'B2', 'A'], '08:00');
        const { stations, platforms } = network({ 'stops.txt': stops, 'stop_times.txt': times });
        expect(stations.map(({ name }) => name).filter((name) => name === 'Station B')).toHaveLength(1);
        expect([...platforms.values()].filter(({ stationId }) => stationId === 'B').map(({ toward }) => toward).sort()).toEqual(['Station A', 'Station D']);
    });

    test('accepts a last stop listed twice', () => {
        const times = 'trip_id,departure_time,stop_id,stop_sequence\nn1,08:00:00,A,1\nn1,08:05:00,B,2\nn1,08:10:00,D,3\nn1,08:10:00,D,4\n';
        expect(network({ 'stop_times.txt': times }).tracks.has('N')).toBe(true);
    });
});

describe('headway', () => {
    test('measures the time between buses at each station', () => {
        const starts = [0, 6, 12, 24].map((minute) => EIGHT + minute * MINUTE);
        const at = measure(starts.flatMap((start, index) => ride(`bus${index}`, start)), EIGHT + 32 * MINUTE);
        // Nothing is scheduled at 09:00, so the time since the last one does not count.
        expect(at('B', 'Station D')).toMatchObject({ passages: 4, every_seconds: 8 * 60, longest_seconds: 12 * 60 });
        // B is ten reports from A: five minutes.
        expect(at('B', 'Station D')?.last_passage_at).toBe(new Date(EIGHT + 29 * MINUTE).toISOString());
    });

    test('does not count the buses of the other direction', () => {
        const rides = [0, 6, 12].flatMap((minute, index) => ride(`bus${index}`, EIGHT + minute * MINUTE, 'S'));
        const at = measure(rides, EIGHT + 20 * MINUTE);
        expect(at('B', 'Station D')?.passages).toBe(0);
        expect(at('B', 'Station A')?.passages).toBe(3);
    });

    test('counts together the routes a rider can take', () => {
        const at = measure([...ride('a', EIGHT), ...ride('b', EIGHT + 4 * MINUTE, 'M'), ...ride('c', EIGHT + 8 * MINUTE)], EIGHT + 20 * MINUTE);
        expect(at('B', 'Station D')).toMatchObject({ passages: 3, every_seconds: 4 * 60 });
        // Route M ends at C.
        expect(at('C', 'Station D')?.passages).toBe(2);
    });

    test('counts a bus once while it waits at a station and its position trembles', () => {
        const waiting = [19.4195, 19.4202, 19.4198, 19.4203, 19.4199, 19.4202, 19.4212].map((lat, step) => {
            return { atMs: EIGHT + step * 30_000, vehicle: bus('a', lat, EIGHT + step * 30_000) };
        });
        expect(measure(waiting, EIGHT + 5 * MINUTE)('B', 'Station D')?.passages).toBe(1);
    });

    test('does not invent the stations crossed during a long silence', () => {
        const reports = [{ atMs: EIGHT, vehicle: bus('a', 19.41, EIGHT) }, { atMs: EIGHT + 4 * MINUTE, vehicle: bus('a', 19.43, EIGHT + 4 * MINUTE) }];
        expect(measure(reports, EIGHT + 5 * MINUTE)('B', 'Station D')?.passages).toBe(0);
    });

    test('does not believe an impossible jump', () => {
        const reports = [{ atMs: EIGHT, vehicle: bus('a', 19.401, EIGHT) }, { atMs: EIGHT + 30_000, vehicle: bus('a', 19.459, EIGHT + 30_000) }];
        expect(measure(reports, EIGHT + MINUTE)('B', 'Station D')?.passages).toBe(0);
    });

    test('ignores a bus away from its route', () => {
        const reports = ride('a', EIGHT).map(({ atMs, vehicle }) => ({ atMs, vehicle: bus('a', vehicle.position[0], atMs, 'N', -99.09) }));
        expect(measure(reports, EIGHT + 16 * MINUTE)('B', 'Station D')?.passages).toBe(0);
    });

    test('counts the departure from the first stop when the bus is first seen on its way', () => {
        const [, , ...late] = ride('a', EIGHT);
        const departure = measure(late, EIGHT + 5 * MINUTE)('A', 'Station D');
        expect(departure?.passages).toBe(1);
        expect(Math.abs(Date.parse(departure!.last_passage_at!) - EIGHT)).toBeLessThan(2 * MINUTE);
    });

    test('forgets what happened more than an hour ago', () => {
        expect(measure(ride('a', EIGHT), EIGHT + 70 * MINUTE)('B', 'Station D')).toMatchObject({ passages: 0, last_passage_at: null });
    });

    test('names each direction by where it goes', () => {
        const at = measure([], EIGHT);
        expect(at('B', 'Station D')?.heading).toBe('N');
        expect(at('B', 'Station A')?.heading).toBe('S');
    });

    test('compares with the timetable of the last hour', () => {
        // Two departures between 08:00 and 09:00, seen at 08:59.
        expect(measure([], EIGHT + 59 * MINUTE)('B', 'Station D')?.scheduled_seconds).toBeCloseTo(1831, -1);
        expect(measure([], EIGHT + 5 * 60 * MINUTE)('B', 'Station D')?.scheduled_seconds).toBeNull();
    });
});

describe('buses that nobody sees', () => {
    /** One departure every two minutes from 08:00 to 08:58. */
    const busy = network({
        'trips.txt': 'route_id,service_id,trip_id,shape_id\n' + Array.from({ length: 30 }, (_, index) => `N,week,n${index},up\n`).join(''),
        'stop_times.txt': 'trip_id,departure_time,stop_id,stop_sequence\n'
            + Array.from({ length: 30 }, (_, index) => trip(`n${index}`, ['A'], `08:${index * 2}`) + `n${index},09:30:00,D,2\n`).join(''),
    });
    const seen = (count: number) => {
        const rides = Array.from({ length: count }, (_, index) => ride(`bus${index}`, EIGHT + index * 2 * MINUTE));
        return measure(rides.flat(), EIGHT + 59 * MINUTE, busy)('A', 'Station D');
    };

    test('a few buses of a busy line give no wait, only the count', () => {
        const few = seen(5);
        expect(few).toMatchObject({ passages: 5, every_seconds: null, longest_seconds: null, wait_seconds: null });
        expect(few?.last_passage_at).not.toBeNull();
        expect(few?.scheduled_seconds).toBeLessThan(130);
    });

    test('most of the buses are enough', () => {
        expect(seen(20)).toMatchObject({ passages: 20, every_seconds: 120, wait_seconds: 60 });
    });

    test('compares only with the time measured so far', () => {
        expect(isMostlyUnseen(6, 30, 60 * MINUTE)).toBe(true);
        expect(isMostlyUnseen(6, 30, 20 * MINUTE)).toBe(false);
        expect(isMostlyUnseen(15, 30, 5 * 60 * MINUTE)).toBe(false);
        expect(isMostlyUnseen(0, 0, 60 * MINUTE)).toBe(false);
    });
});

describe('summarize', () => {
    const at = (...minutes: number[]): number[] => minutes.map((minute) => EIGHT + minute * MINUTE);

    test('says nothing with fewer than three buses', () => {
        expect(summarize(at(0, 5), EIGHT + 6 * MINUTE)).toMatchObject({ passages: 2, every_seconds: null, wait_seconds: null });
    });

    test('bunched buses make people wait more than half the average gap', () => {
        expect(summarize(at(0, 10, 20), EIGHT + 20 * MINUTE)).toMatchObject({ every_seconds: 600, wait_seconds: 300 });
        // Same average gap, but one bus right behind another.
        expect(summarize(at(0, 1, 20), EIGHT + 20 * MINUTE)).toMatchObject({ every_seconds: 600, wait_seconds: 543 });
    });

    test('the time since the last bus of the night is not a gap', () => {
        expect(summarize(at(0, 5, 10), EIGHT + 30 * MINUTE, true).longest_seconds).toBe(5 * 60);
    });

    test('the current gap counts once it is the longest', () => {
        expect(summarize(at(0, 5, 10), EIGHT + 30 * MINUTE).longest_seconds).toBe(20 * 60);
    });
});
