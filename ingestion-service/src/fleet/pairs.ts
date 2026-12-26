import { distanceMeters } from './geo.js';
import type { FleetRoute } from './routes.js';
import type { FleetPair, FleetVehicle, LatLon } from './types.js';

/** Same rule as the MBTA analysis, see metrics/bunching.py. */
const PAIR_DISTANCE_METERS = 100;
const TERMINAL_RADIUS_METERS = 250;
const MIN_OBSERVATIONS = 2;
/** Buses parked side by side are not running together. */
const MIN_TRAVEL_METERS = 200;
const MAX_STILL_MS = 5 * 60_000;

interface Candidate {
    since: string;
    /** Last place from which the first bus advanced, and when it did. */
    anchor: LatLon;
    movedAtMs: number | null;
    observations: number;
    /** Report times of both buses when they were last counted. */
    reports: string;
}

type Routes = ReadonlyMap<string, FleetRoute>;

function isAtTerminal({ position, route_id: routeId }: FleetVehicle, routes: Routes): boolean {
    return routes.get(routeId)?.terminals.some((terminal) => {
        return distanceMeters(position, terminal) <= TERMINAL_RADIUS_METERS;
    }) ?? false;
}

function closeCouples(vehicles: FleetVehicle[], routes: Routes): [FleetVehicle, FleetVehicle, number][] {
    const couples: [FleetVehicle, FleetVehicle, number][] = [];
    const sorted = [...vehicles].sort((a, b) => a.id.localeCompare(b.id));
    sorted.forEach((a, index) => {
        for (const b of sorted.slice(index + 1)) {
            // For whoever waits, another route of the line is just as good.
            if (a.line !== b.line) continue;
            const distance = distanceMeters(a.position, b.position);
            if (distance > PAIR_DISTANCE_METERS) continue;
            if (isAtTerminal(a, routes) && isAtTerminal(b, routes)) continue;
            couples.push([a, b, distance]);
        }
    });
    return couples;
}

/**
 * Finds buses of the same line running together. Two buses passing by chance
 * are not a pair: they must advance together over consecutive reports, which
 * also leaves out the ones that cross in opposite directions.
 */
export function createPairTracker(): (vehicles: FleetVehicle[], routes: Routes) => FleetPair[] {
    let candidates = new Map<string, Candidate>();

    return (vehicles, routes) => {
        const next = new Map<string, Candidate>();
        const pairs: FleetPair[] = [];
        for (const [a, b, distance] of closeCouples(vehicles, routes)) {
            const key = `${a.line}:${a.id}:${b.id}`;
            const reports = `${a.reported_at}|${b.reported_at}`;
            const known = candidates.get(key);
            // The same report downloaded twice is not new evidence.
            const observations = (known?.observations ?? 0) + (known?.reports === reports ? 0 : 1);
            const since = known?.since ?? a.reported_at;
            const reportedMs = Date.parse(a.reported_at);
            const hasAdvanced = known !== undefined && distanceMeters(known.anchor, a.position) >= MIN_TRAVEL_METERS;
            const anchor = !known || hasAdvanced ? a.position : known.anchor;
            const movedAtMs = hasAdvanced ? reportedMs : known?.movedAtMs ?? null;
            next.set(key, { since, anchor, movedAtMs, observations, reports });
            if (observations < MIN_OBSERVATIONS) continue;
            if (movedAtMs === null || reportedMs - movedAtMs > MAX_STILL_MS) continue;
            pairs.push({
                line: a.line, vehicle_a: a.id, vehicle_b: b.id, distance_meters: Math.round(distance), since,
            });
        }
        candidates = next;
        return pairs;
    };
}
