import { distanceMeters } from './geo.js';
import type { LatLon } from './types.js';

/** A route's shape with the distance traveled at each of its points. */
export interface RoutePath {
    points: LatLon[];
    traveled: number[];
}

/** A place on the path: how far along it, and how far from it. */
export interface Projection {
    progress: number;
    offset: number;
}

export function createPath(points: LatLon[]): RoutePath {
    const traveled = [0];
    for (let i = 1; i < points.length; i++) {
        traveled.push(traveled[i - 1]! + distanceMeters(points[i - 1]!, points[i]!));
    }
    return { points, traveled };
}

function projectOnSegment(point: LatLon, start: LatLon, end: LatLon): { share: number; offset: number } {
    const scale = Math.cos(point[0] * (Math.PI / 180));
    const ax = (end[1] - start[1]) * scale;
    const ay = end[0] - start[0];
    const length = ax * ax + ay * ay;
    const along = (point[1] - start[1]) * scale * ax + (point[0] - start[0]) * ay;
    const share = length === 0 ? 0 : Math.min(1, Math.max(0, along / length));
    const closest: LatLon = [start[0] + share * ay, start[1] + share * (end[1] - start[1])];
    return { share, offset: distanceMeters(point, closest) };
}

/**
 * Every place where the path passes a point: the local minimums of the
 * distance to it. There can be several, because loops and streets used in both
 * directions pass the same point twice.
 */
export function projectOnPath({ points, traveled }: RoutePath, point: LatLon, maxOffset: number): Projection[] {
    const nearest = points.slice(1).map((end, index): Projection => {
        const { share, offset } = projectOnSegment(point, points[index]!, end);
        return { progress: traveled[index]! + share * (traveled[index + 1]! - traveled[index]!), offset };
    });
    return nearest.filter(({ offset }, index) => {
        const before = nearest[index - 1]?.offset ?? Infinity;
        const after = nearest[index + 1]?.offset ?? Infinity;
        return offset <= maxOffset && offset < before && offset <= after;
    });
}

/** Direction of travel at a place, as a unit vector [north, east]. */
export function headingAt({ points, traveled }: RoutePath, progress: number): [number, number] {
    const next = traveled.findIndex((distance) => distance > progress);
    const index = next === -1 ? points.length - 1 : Math.max(1, next);
    const start = points[index - 1]!;
    const end = points[index]!;
    const north = end[0] - start[0];
    const east = (end[1] - start[1]) * Math.cos(start[0] * (Math.PI / 180));
    const length = Math.hypot(north, east) || 1;
    return [north / length, east / length];
}

/** A stop this far from where it should be costs as much as leaving it out. */
const SKIP_COST_METERS = 1000;
/** With fewer stops on the path, it is the shape of something else. */
const MIN_PLACED_SHARE = 0.8;

/**
 * Places the stops of a route on its path, in order and as close as possible.
 * Taking the closest place of each stop alone would put a stop of a loop on
 * the wrong pass. A stop that does not fit gets null.
 */
function placeStops(path: RoutePath, stops: LatLon[], maxOffset: number): (number | null)[] | null {
    interface Option { progress: number; placed: number | null; cost: number; previous: Option | null }
    const cheapest = (options: Option[]): Option | null => {
        return options.reduce<Option | null>((best, option) => (!best || option.cost < best.cost ? option : best), null);
    };
    let options: Option[] = [{ progress: -1, placed: null, cost: 0, previous: null }];
    for (const stop of stops) {
        const next = options.map((previous): Option => {
            return { progress: previous.progress, placed: null, cost: previous.cost + SKIP_COST_METERS, previous };
        });
        for (const { progress, offset } of projectOnPath(path, stop, maxOffset)) {
            const previous = cheapest(options.filter((option) => option.progress < progress));
            if (previous) next.push({ progress, placed: progress, cost: previous.cost + offset, previous });
        }
        options = next;
    }
    const placed: (number | null)[] = [];
    for (let option = cheapest(options); option?.previous; option = option.previous) placed.unshift(option.placed);
    const count = placed.filter((progress) => progress !== null).length;
    return count >= stops.length * MIN_PLACED_SHARE ? placed : null;
}

/** Metrobús publishes its shapes backwards, from the last stop to the first. */
export function orientPath(shape: LatLon[], stops: LatLon[], maxOffset: number): { path: RoutePath; placed: (number | null)[] } | null {
    for (const points of [shape, [...shape].reverse()]) {
        const path = createPath(points);
        const placed = placeStops(path, stops, maxOffset);
        if (placed) return { path, placed };
    }
    return null;
}
