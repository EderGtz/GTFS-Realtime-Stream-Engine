/**
 * The zone of each station: the part of the city that has it closest. That is a
 * Voronoi diagram. Only geometry here, nothing of the page.
 *
 * Notebook 06 does the same with SciPy and explains the choices.
 */

import { Delaunay } from 'd3-delaunay';

import type { FleetStation, LatLon } from '../../src/fleet/types.js';

/** Meters to the east and to the north of the center of the network. */
type Point = [number, number];
type Shape = Point[];

const METERS_PER_DEGREE = 111_320;
/** Platforms this close are one place for a rider: each line has its own stop. */
const SAME_PLACE_METERS = 100;
/** A usual limit for how far people walk to a rapid bus. */
export const WALK_LIMIT_METERS = 1_000;
/** 4.5 km/h, on streets that make the walk 30% longer than a straight line. */
export const WALK_METERS_PER_MINUTE = 75 / 1.3;
const CIRCLE_SIDES = 64;
const SPOT_COUNT = 10;

/** The same hour on other days. */
export interface UsualWait {
    seconds: number;
    isWorse: boolean;
}

export interface Place {
    name: string;
    lines: string[];
    at: LatLon;
    /** More than one where several lines meet. */
    stations: { id: string; name: string }[];
    /** Null when no direction could be measured. */
    wait: { seconds: number; plannedSeconds: number; bestSeconds: number; worstSeconds: number; usual: UsualWait | null } | null;
    /** Its zone, up to the outline of the network. */
    zone: LatLon[];
    /** The part of its zone that is close enough to walk. */
    reach: LatLon[];
}

/** The middle of a hole: no station is closer than this. */
export interface Spot {
    at: LatLon;
    meters: number;
    nearest: Place;
}

export interface ZoneMap {
    places: Place[];
    /** The largest holes inside the network, largest first. */
    spots: Spot[];
    closest(at: LatLon): { place: Place; meters: number };
}

interface Plane {
    toMeters(at: LatLon): Point;
    toDegrees(point: Point): LatLon;
}

/** Degrees to meters around the center. Exact enough for one city. */
function createPlane(positions: LatLon[]): Plane {
    const latitude = mean(positions.map(([lat]) => lat));
    const longitude = mean(positions.map(([, lon]) => lon));
    const perLongitude = METERS_PER_DEGREE * Math.cos(latitude * Math.PI / 180);
    return {
        toMeters: ([lat, lon]) => [(lon - longitude) * perLongitude, (lat - latitude) * METERS_PER_DEGREE],
        toDegrees: ([x, y]) => [y / METERS_PER_DEGREE + latitude, x / perLongitude + longitude],
    };
}

function mean(values: number[]): number {
    return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    const half = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[half]! : (sorted[half - 1]! + sorted[half]!) / 2;
}

function distance([x1, y1]: Point, [x2, y2]: Point): number {
    return Math.hypot(x1 - x2, y1 - y2);
}

/** Platforms that belong together, also through another one in between. */
function groupPlatforms(points: Point[]): number[][] {
    const pending = new Set(points.keys());
    const groups: number[][] = [];
    for (const first of points.keys()) {
        if (!pending.delete(first)) continue;
        const group = [first];
        // The group grows while it is read.
        for (const member of group) {
            for (const other of pending) {
                if (distance(points[member]!, points[other]!) > SAME_PLACE_METERS) continue;
                pending.delete(other);
                group.push(other);
            }
        }
        groups.push(group);
    }
    return groups;
}

/** What the names of its platforms share: "Hidalgo L3" and "Hidalgo L7" are "Hidalgo". */
export function placeName(names: string[]): string {
    if (names.length === 1) return names[0]!;
    // The code of a line at the end only tells the platforms apart.
    const plain = [...new Set(names.map((name) => name.replace(/(\s+[A-Z]\d+)+$/, '')))].sort();
    const words = plain.map((name) => name.split(/\s+/));
    const differs = words[0]!.findIndex((word, index) => words.some((other) => other[index] !== word));
    const shared = words[0]!.slice(0, differs === -1 ? undefined : differs).join(' ');
    // One word may be a coincidence, as in "San Juan" and "San Pablo".
    return plain.includes(shared) || shared.includes(' ') ? shared : plain.join(' / ');
}

/** Worse when at least half of its directions are. */
function placeUsual(stations: FleetStation[]): UsualWait | null {
    const known = stations.flatMap(({ directions }) => directions).flatMap(({ wait_seconds: wait, scheduled_seconds: scheduled, usual }) => {
        return wait === null || scheduled === null || !usual ? [] : [usual];
    });
    if (known.length === 0) return null;
    return {
        seconds: median(known.map(({ wait_seconds: seconds }) => seconds)),
        isWorse: known.filter(({ is_worse: isWorse }) => isWorse).length * 2 >= known.length,
    };
}

/** The middle value of its directions. The server leaves out what it could not measure. */
function placeWait(stations: FleetStation[]): Place['wait'] {
    const known = stations.flatMap(({ directions }) => directions).flatMap(({ wait_seconds: wait, scheduled_seconds: scheduled }) => {
        return wait === null || scheduled === null ? [] : [{ wait, scheduled }];
    });
    if (known.length === 0) return null;
    const waits = known.map(({ wait }) => wait);
    return {
        seconds: median(waits),
        // With regular buses, a rider waits half of the time between two.
        plannedSeconds: median(known.map(({ scheduled }) => scheduled / 2)),
        bestSeconds: Math.min(...waits),
        worstSeconds: Math.max(...waits),
        usual: placeUsual(stations),
    };
}

/** Positive when the corners turn to the left. */
function signedArea(shape: Shape): number {
    return shape.reduce((sum, [x, y], index) => {
        const [nextX, nextY] = shape[(index + 1) % shape.length]!;
        return sum + (x * nextY - nextX * y) / 2;
    }, 0);
}

/**
 * The part of `shape` inside `limit` (Sutherland-Hodgman). Both are convex, and
 * `limit` turns to the left: each of its sides cuts away what is on its right.
 */
export function clip(shape: Shape, limit: Shape): Shape {
    return limit.reduce<Shape>((rest, from, side) => {
        const to = limit[(side + 1) % limit.length]!;
        const offset = ([x, y]: Point): number => (to[0] - from[0]) * (y - from[1]) - (to[1] - from[1]) * (x - from[0]);
        return rest.flatMap((corner, index) => {
            const previous = rest[(index || rest.length) - 1]!;
            const [before, now] = [offset(previous), offset(corner)];
            const kept: Shape = now >= 0 ? [corner] : [];
            if (before >= 0 === now >= 0) return kept;
            const share = before / (before - now);
            const crossing: Point = [previous[0] + share * (corner[0] - previous[0]), previous[1] + share * (corner[1] - previous[1])];
            return [crossing, ...kept];
        });
    }, shape);
}

function circle([x, y]: Point, radius: number): Shape {
    return Array.from({ length: CIRCLE_SIDES }, (_, index) => {
        const angle = index / CIRCLE_SIDES * 2 * Math.PI;
        return [x + radius * Math.cos(angle), y + radius * Math.sin(angle)];
    });
}

/** The zone of each point. The outer ones never end, so a box around closes them. */
function voronoi(diagram: Delaunay<Point>, points: Point[]): Shape[] {
    const xs = points.map(([x]) => x);
    const ys = points.map(([, y]) => y);
    // Beyond the walkable part, so the box cuts nothing that is drawn.
    const margin = 2 * WALK_LIMIT_METERS;
    const cells = diagram.voronoi([
        Math.min(...xs) - margin, Math.min(...ys) - margin, Math.max(...xs) + margin, Math.max(...ys) + margin,
    ]);
    // The last corner repeats the first one.
    return points.map((_, index) => (cells.cellPolygon(index) ?? []).slice(0, -1).map(([x, y]) => [x!, y!]));
}

/**
 * Inside a zone, the farthest point from its station is always a corner of the
 * zone, so only the corners need to be measured.
 */
function farthestCorners(zones: Shape[], points: Point[]): { corner: Point; meters: number; owner: number }[] {
    const corners = zones
        .flatMap((zone, owner) => zone.map((corner) => ({ corner, owner, meters: distance(corner, points[owner]!) })))
        .sort((a, b) => b.meters - a.meters);
    const chosen: typeof corners = [];
    for (const candidate of corners) {
        if (chosen.length === SPOT_COUNT) break;
        // Another corner of the same hole says nothing new.
        if (chosen.every(({ corner, meters }) => distance(corner, candidate.corner) > meters)) chosen.push(candidate);
    }
    return chosen;
}

/** Null when there are no zones to speak of: few stations, or all in a line. */
export function buildZones(stations: FleetStation[]): ZoneMap | null {
    if (stations.length === 0) return null;
    const plane = createPlane(stations.map(({ position }) => position));
    const platforms = stations.map(({ position }) => plane.toMeters(position));
    const groups = groupPlatforms(platforms);
    if (groups.length < 4) return null;

    const points = groups.map((group): Point => [
        mean(group.map((index) => platforms[index]![0])), mean(group.map((index) => platforms[index]![1])),
    ]);
    const diagram = Delaunay.from(points);
    const hull = [...diagram.hull].map((index) => points[index]!);
    const area = signedArea(hull);
    // An outline thinner than a street.
    if (Math.abs(area) < WALK_LIMIT_METERS * 10) return null;
    const network = area > 0 ? hull : hull.reverse();

    const cells = voronoi(diagram, points);
    const zones = cells.map((cell) => clip(cell, network));
    const degrees = (shape: Shape): LatLon[] => shape.map(plane.toDegrees);
    const places = groups.map((group, index): Place => {
        const members = group.map((member) => stations[member]!);
        return {
            name: placeName(members.map(({ name }) => name)),
            lines: [...new Set(members.flatMap(({ directions }) => directions.map(({ line }) => line)))]
                .sort((a, b) => a.localeCompare(b, 'en', { numeric: true })),
            at: plane.toDegrees(points[index]!),
            stations: members.map(({ id, name }) => ({ id, name })),
            wait: placeWait(members),
            zone: degrees(zones[index]!),
            reach: degrees(clip(cells[index]!, circle(points[index]!, WALK_LIMIT_METERS))),
        };
    });

    return {
        places,
        spots: farthestCorners(zones, points).map(({ corner, meters, owner }) => ({
            at: plane.toDegrees(corner), meters, nearest: places[owner]!,
        })),
        closest(at) {
            const point = plane.toMeters(at);
            const index = diagram.find(...point);
            return { place: places[index]!, meters: distance(point, points[index]!) };
        },
    };
}
