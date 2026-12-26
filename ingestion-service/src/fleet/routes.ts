import AdmZip from 'adm-zip';
import { roundPosition, simplify } from './geo.js';
import { readStationNetwork, type StationNetwork } from './stations.js';
import type { FleetLine, LatLon } from './types.js';
import { readRows, visitRows, type Row } from './zip.js';

export interface FleetRoute {
    line: string;
    name: string;
    /** First and last point of its shape. Buses wait there on purpose. */
    terminals: LatLon[];
}

export interface FleetRoutes {
    routes: ReadonlyMap<string, FleetRoute>;
    lines: FleetLine[];
    network: StationNetwork;
}

const DEFAULT_COLOR = '52616D';
const SHAPE_TOLERANCE_METERS = 8;

/** "L03d03-1 tenayuca - la raza" is an internal code followed by the name. */
function routeName(row: Row): string {
    const name = row['route_long_name'] || row['route_short_name'] || row['route_id'] || '';
    return name.replace(/^L\d{2}[a-z]\d{2}-\d\s+/, '');
}

/** The page draws with this value, so nothing but a color gets through. */
export function routeColor(row: Row): string {
    const color = row['route_color'] ?? '';
    return /^[0-9a-f]{6}$/i.test(color) ? color : DEFAULT_COLOR;
}

/** Tram, subway and train in GTFS. */
export function isRail(row: Row): boolean {
    return ['0', '1', '2'].includes(row['route_type'] ?? '');
}

export function mostCommon(values: string[]): string | undefined {
    const count = (value: string): number => values.filter((other) => other === value).length;
    return [...new Set(values)].sort((a, b) => count(b) - count(a))[0];
}

/** Shapes by ID, or only the wanted ones. */
export function readShapes(zip: AdmZip, wanted?: ReadonlySet<string>): Map<string, LatLon[]> {
    const points = new Map<string, { sequence: number; position: LatLon }[]>();
    const columns = ['shape_id', 'shape_pt_lat', 'shape_pt_lon', 'shape_pt_sequence'];
    visitRows(zip, 'shapes.txt', columns, ([id, lat, lon, sequence]) => {
        const position: LatLon = [Number.parseFloat(lat!), Number.parseFloat(lon!)];
        if (!position.every(Number.isFinite) || (wanted && !wanted.has(id!))) return;
        const shape = points.get(id!) ?? [];
        shape.push({ sequence: Number(sequence), position });
        points.set(id!, shape);
    });
    return new Map([...points].map(([id, shape]) => [
        id,
        shape.sort((a, b) => a.sequence - b.sequence).map(({ position }) => position),
    ]));
}

/** `date` is the local day whose timetable is wanted, as YYYY-MM-DD. */
export function readFleetRoutes(staticFeed: Buffer, date: string, addedReplaces = false): FleetRoutes {
    const zip = new AdmZip(staticFeed);
    const shapes = readShapes(zip);
    const shapeOfRoute = new Map<string, string>();
    for (const row of readRows(zip, 'trips.txt')) {
        if (row['route_id'] && row['shape_id']) shapeOfRoute.set(row['route_id'], row['shape_id']);
    }

    const routes = new Map<string, FleetRoute>();
    const lines = new Map<string, FleetLine>();
    const colors = new Map<string, string[]>();
    for (const row of readRows(zip, 'routes.txt')) {
        const id = row['route_id'];
        if (!id) continue;
        const line = row['route_short_name'] || id;
        const color = routeColor(row);
        colors.set(line, [...(colors.get(line) ?? []), color]);
        const path = shapes.get(shapeOfRoute.get(id) ?? '') ?? [];
        routes.set(id, { line, name: routeName(row), terminals: path.length > 1 ? [path[0]!, path.at(-1)!] : [] });

        const entry = lines.get(line) ?? { id: line, color, rail: isRail(row), paths: [] };
        if (path.length > 1) entry.paths.push(simplify(path, SHAPE_TOLERANCE_METERS).map(roundPosition));
        lines.set(line, entry);
    }
    // A few routes of a line may carry a wrong color; the majority is right.
    for (const line of lines.values()) line.color = mostCommon(colors.get(line.id) ?? []) ?? line.color;
    const lineOfRoute = new Map([...routes].map(([id, { line }]) => [id, line]));
    const pathOfRoute = new Map([...shapeOfRoute].map(([id, shapeId]) => [id, shapes.get(shapeId) ?? []]));
    return {
        routes,
        network: readStationNetwork(zip, lineOfRoute, pathOfRoute, date, addedReplaces),
        lines: [...lines.values()].sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true })),
    };
}
