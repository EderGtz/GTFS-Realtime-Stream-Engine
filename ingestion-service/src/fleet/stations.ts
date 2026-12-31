import type AdmZip from 'adm-zip';
import { distanceMeters, roundPosition } from './geo.js';
import { headingAt, orientPath, type RoutePath } from './path.js';
import { previousDate, servicesOn, type ServiceDay } from './service-day.js';
import type { Heading, LatLon } from './types.js';
import { readRows, visitRows, type Row } from './zip.js';

/** Stations are drawn beside the avenue, not on the shape. */
const MAX_STOP_OFFSET_METERS = 150;
const MAX_DESTINATIONS = 2;
/** The feed has one stop per direction; people see a single station. */
const SAME_STATION_METERS = 600;
/**
 * Index 0 is the last hour of yesterday, then the 24 hours of today, then the
 * service of today that runs after midnight.
 */
export const HOUR_SLOTS = 26;

/** A route's stop where riders can board, and the platform it belongs to. */
export interface RouteStop {
    platformId: string;
    progress: number;
}

export interface RouteTrack {
    path: RoutePath;
    stops: RouteStop[];
}

/** Buses of one line leaving a station in one direction: what a rider waits for. */
export interface Platform {
    id: string;
    stationId: string;
    line: string;
    toward: string;
    heading: Heading;
    /** Departures in the timetable, by hour slot. */
    scheduled: number[];
}

export interface StationInfo {
    id: string;
    name: string;
    position: LatLon;
}

export interface StationNetwork {
    /** Local date the timetable was read for. */
    date: string;
    stations: StationInfo[];
    platforms: ReadonlyMap<string, Platform>;
    tracks: ReadonlyMap<string, RouteTrack>;
}

interface RouteTimetable {
    /** Stops of the longest trip, in order. */
    stopIds: string[];
    trips: number;
    /** Departures by stop and hour slot. */
    departures: Map<string, number[]>;
}

interface Trip {
    routeId: string;
    runsToday: boolean;
    runsYesterday: boolean;
}

/** Two platforms of a station go opposite ways, so they never share a letter. */
function compass([north, east]: [number, number]): Heading {
    if (Math.abs(north) >= Math.abs(east)) return north >= 0 ? 'N' : 'S';
    return east > 0 ? 'E' : 'W';
}

function hourSlots(trip: Trip, departureTime: string): number[] {
    const hour = Number.parseInt(departureTime, 10);
    if (!Number.isFinite(hour)) return [];
    const slots: number[] = [];
    // GTFS writes 25:10 for 1:10 of the next day.
    if (trip.runsToday && hour <= 24) slots.push(hour + 1);
    if (trip.runsYesterday && hour >= 23 && hour < 47) slots.push(hour - 23);
    return slots;
}

/**
 * Metrobús adds its holiday timetable without removing the regular one, which
 * would count every bus twice. With `addedReplaces`, a route that has added
 * service on a date runs only that.
 */
function createServiceCheck(day: ServiceDay, tripRows: Row[], addedReplaces: boolean): (routeId: string, serviceId: string) => boolean {
    const replaced = new Set(tripRows
        .filter((row) => addedReplaces && day.added.has(row['service_id'] ?? ''))
        .map((row) => row['route_id'] ?? ''));
    return (routeId, serviceId) => {
        return day.added.has(serviceId) || (day.regular.has(serviceId) && !replaced.has(routeId));
    };
}

function readTimetables(zip: AdmZip, date: string, addedReplaces: boolean): Map<string, RouteTimetable> {
    const tripRows = readRows(zip, 'trips.txt');
    const isToday = createServiceCheck(servicesOn(zip, date), tripRows, addedReplaces);
    const isYesterday = createServiceCheck(servicesOn(zip, previousDate(date)), tripRows, addedReplaces);
    const trips = new Map<string, Trip>();
    const timetables = new Map<string, RouteTimetable>();
    for (const row of tripRows) {
        const routeId = row['route_id'] ?? '';
        const serviceId = row['service_id'] ?? '';
        trips.set(row['trip_id'] ?? '', {
            routeId, runsToday: isToday(routeId, serviceId), runsYesterday: isYesterday(routeId, serviceId),
        });
        const timetable = timetables.get(routeId) ?? { stopIds: [], trips: 0, departures: new Map<string, number[]>() };
        timetable.trips++;
        timetables.set(routeId, timetable);
    }

    // Rows of a trip come together, but not always in order.
    let currentTrip = '';
    let stops: { sequence: number; stopId: string }[] = [];
    const finishTrip = (): void => {
        const timetable = timetables.get(trips.get(currentTrip)?.routeId ?? '');
        if (timetable && stops.length > timetable.stopIds.length) {
            timetable.stopIds = stops.sort((a, b) => a.sequence - b.sequence).map(({ stopId }) => stopId);
        }
        stops = [];
    };
    visitRows(zip, 'stop_times.txt', ['trip_id', 'stop_id', 'stop_sequence', 'departure_time'], ([tripId, stopId, sequence, time]) => {
        if (tripId !== currentTrip) {
            finishTrip();
            currentTrip = tripId!;
        }
        const trip = trips.get(tripId!);
        const timetable = timetables.get(trip?.routeId ?? '');
        if (!trip || !timetable) return;
        stops.push({ sequence: Number(sequence), stopId: stopId! });
        for (const slot of hourSlots(trip, time!)) {
            const counts = timetable.departures.get(stopId!) ?? new Array<number>(HOUR_SLOTS).fill(0);
            counts[slot]!++;
            timetable.departures.set(stopId!, counts);
        }
    });
    finishTrip();
    return timetables;
}

interface Stop {
    id: string;
    position: LatLon;
    station: StationInfo;
}

function readStops(zip: AdmZip): Map<string, Stop> {
    const stops = new Map<string, Stop>();
    const byName = new Map<string, StationInfo[]>();
    for (const row of readRows(zip, 'stops.txt')) {
        const id = row['stop_id'] ?? '';
        const position: LatLon = [Number.parseFloat(row['stop_lat'] ?? ''), Number.parseFloat(row['stop_lon'] ?? '')];
        if (!id || !position.every(Number.isFinite)) continue;

        const name = (row['stop_name'] || id).trim().replace(/\.$/, '');
        const namesakes = byName.get(name) ?? [];
        const existing = namesakes.find((station) => distanceMeters(station.position, position) <= SAME_STATION_METERS);
        const station = existing ?? { id, name, position: roundPosition(position) };
        if (!existing) byName.set(name, [...namesakes, station]);
        stops.set(id, { id, position, station });
    }
    return stops;
}

/**
 * Groups the routes a rider can choose from: same station, same line and same
 * direction of travel. The feed cannot tell the direction, because every route
 * says 0, so it is taken from the shape.
 */
export function readStationNetwork(
    zip: AdmZip,
    lineOfRoute: ReadonlyMap<string, string>,
    shapeOfRoute: ReadonlyMap<string, LatLon[]>,
    date: string,
    addedReplaces: boolean,
): StationNetwork {
    const stopsById = readStops(zip);
    const timetables = readTimetables(zip, date, addedReplaces);
    const tracks = new Map<string, RouteTrack>();
    const platforms = new Map<string, Platform>();
    const headings = new Map<string, [number, number]>();
    const destinations = new Map<string, string[]>();

    function platformFor(stationId: string, line: string, heading: [number, number]): Platform {
        for (let index = 0; ; index++) {
            const id = `${stationId}/${line}/${index}`;
            const existing = platforms.get(id);
            if (!existing) {
                const platform: Platform = {
                    id, stationId, line, toward: '', heading: compass(heading), scheduled: new Array<number>(HOUR_SLOTS).fill(0),
                };
                platforms.set(id, platform);
                headings.set(id, heading);
                return platform;
            }
            const other = headings.get(id)!;
            if (other[0] * heading[0] + other[1] * heading[1] > 0) return existing;
        }
    }

    // Busiest routes first: they name the direction.
    const byTrips = [...timetables].sort(([, a], [, b]) => b.trips - a.trips);
    for (const [routeId, { stopIds, departures }] of byTrips) {
        const line = lineOfRoute.get(routeId);
        const shape = shapeOfRoute.get(routeId);
        // Some trips list their last stop twice.
        const known = stopIds
            .filter((id, index) => id !== stopIds[index - 1])
            .flatMap((id) => stopsById.get(id) ?? []);
        if (!line || !shape || shape.length < 2 || known.length < 2) continue;

        const oriented = orientPath(shape, known.map(({ position }) => position), MAX_STOP_OFFSET_METERS);
        if (!oriented) continue;
        const { path, placed } = oriented;
        const destination = known.at(-1)!.station.name;
        const used = new Set<string>();
        // Nobody boards at the last stop.
        const stops = known.slice(0, -1).flatMap((stop, index): RouteStop[] => {
            const progress = placed[index] ?? null;
            if (progress === null) return [];
            const platform = platformFor(stop.station.id, line, headingAt(path, progress));
            // Two stops of the same station would count each bus twice.
            if (used.has(platform.id)) return [];
            used.add(platform.id);
            const names = destinations.get(platform.id) ?? [];
            if (!names.includes(destination)) destinations.set(platform.id, [...names, destination]);
            departures.get(stop.id)?.forEach((count, slot) => { platform.scheduled[slot]! += count; });
            return [{ platformId: platform.id, progress }];
        });
        tracks.set(routeId, { path, stops });
    }
    for (const platform of platforms.values()) {
        platform.toward = (destinations.get(platform.id) ?? []).slice(0, MAX_DESTINATIONS).join(' / ');
    }
    const inUse = new Set([...platforms.values()].map(({ stationId }) => stationId));
    const stations = new Set([...stopsById.values()].map(({ station }) => station));
    return { date, stations: [...stations].filter(({ id }) => inUse.has(id)), platforms, tracks };
}
