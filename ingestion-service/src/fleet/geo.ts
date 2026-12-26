import type { LatLon } from './types.js';

const METERS_PER_DEGREE = 111_320;

/** About one meter; more digits only make the answers longer. */
export function roundPosition([lat, lon]: LatLon): LatLon {
    return [Math.round(lat * 1e5) / 1e5, Math.round(lon * 1e5) / 1e5];
}

/** Equirectangular approximation: exact enough inside a city. */
export function distanceMeters([latA, lonA]: LatLon, [latB, lonB]: LatLon): number {
    const dx = (lonB - lonA) * METERS_PER_DEGREE * Math.cos(((latA + latB) / 2) * (Math.PI / 180));
    const dy = (latB - latA) * METERS_PER_DEGREE;
    return Math.hypot(dx, dy);
}

function distanceToSegment(point: LatLon, start: LatLon, end: LatLon): number {
    const scale = Math.cos(point[0] * (Math.PI / 180));
    const ax = (end[1] - start[1]) * scale;
    const ay = end[0] - start[0];
    const px = (point[1] - start[1]) * scale;
    const py = point[0] - start[0];
    const length = ax * ax + ay * ay;
    const t = length === 0 ? 0 : Math.min(1, Math.max(0, (px * ax + py * ay) / length));
    return Math.hypot(px - t * ax, py - t * ay) * METERS_PER_DEGREE;
}

/** Douglas-Peucker: drops points closer than the tolerance to the line without them. */
export function simplify(path: LatLon[], toleranceMeters: number): LatLon[] {
    const first = path[0];
    const last = path.at(-1);
    if (!first || !last || path.length < 3) return path;

    let farthest = 0;
    let index = 0;
    for (let i = 1; i < path.length - 1; i++) {
        const distance = distanceToSegment(path[i]!, first, last);
        if (distance > farthest) {
            farthest = distance;
            index = i;
        }
    }
    if (farthest <= toleranceMeters) return [first, last];
    return [
        ...simplify(path.slice(0, index + 1), toleranceMeters).slice(0, -1),
        ...simplify(path.slice(index), toleranceMeters),
    ];
}
