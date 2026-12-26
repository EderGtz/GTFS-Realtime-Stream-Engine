import AdmZip from 'adm-zip';
import Papa from 'papaparse';
import { roundPosition, simplify } from './geo.js';
import type { FleetLine, LatLon } from './types.js';

export interface FleetRoute {
    line: string;
    name: string;
    /** First and last point of its shape. Buses wait there on purpose. */
    terminals: LatLon[];
}

export interface FleetRoutes {
    routes: ReadonlyMap<string, FleetRoute>;
    lines: FleetLine[];
}

const DEFAULT_COLOR = '52616D';
const SHAPE_TOLERANCE_METERS = 8;
/** Far above any known feed; an entry over this is not decompressed. */
const MAX_FILE_BYTES = 50 * 1024 * 1024;

function readRows(zip: AdmZip, file: string): Record<string, string>[] {
    const entry = zip.getEntry(file);
    if (!entry) throw new Error(`The static feed has no ${file}`);
    if (entry.header.size > MAX_FILE_BYTES) throw new Error(`${file} is too large`);
    const content = entry.getData().toString('utf8');
    return Papa.parse<Record<string, string>>(content, { header: true, skipEmptyLines: true }).data;
}

/** "L03d03-1 tenayuca - la raza" is an internal code followed by the name. */
function routeName(row: Record<string, string>): string {
    const name = row['route_long_name'] || row['route_short_name'] || row['route_id'] || '';
    return name.replace(/^L\d{2}[a-z]\d{2}-\d\s+/, '');
}

function mostCommon(values: string[]): string | undefined {
    const count = (value: string): number => values.filter((other) => other === value).length;
    return [...new Set(values)].sort((a, b) => count(b) - count(a))[0];
}

function readShapes(zip: AdmZip): Map<string, LatLon[]> {
    const points = new Map<string, { sequence: number; position: LatLon }[]>();
    for (const row of readRows(zip, 'shapes.txt')) {
        const position: LatLon = [Number(row['shape_pt_lat']), Number(row['shape_pt_lon'])];
        if (!position.every(Number.isFinite)) continue;
        const id = row['shape_id'] ?? '';
        const shape = points.get(id) ?? [];
        shape.push({ sequence: Number(row['shape_pt_sequence']), position });
        points.set(id, shape);
    }
    return new Map([...points].map(([id, shape]) => [
        id,
        shape.sort((a, b) => a.sequence - b.sequence).map(({ position }) => position),
    ]));
}

export function readFleetRoutes(staticFeed: Buffer): FleetRoutes {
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
        // The page draws with this value, so nothing but a color gets through.
        const color = /^[0-9a-f]{6}$/i.test(row['route_color'] ?? '') ? row['route_color']! : DEFAULT_COLOR;
        colors.set(line, [...(colors.get(line) ?? []), color]);
        const path = shapes.get(shapeOfRoute.get(id) ?? '') ?? [];
        routes.set(id, { line, name: routeName(row), terminals: path.length > 1 ? [path[0]!, path.at(-1)!] : [] });

        const entry = lines.get(line) ?? { id: line, color, paths: [] };
        if (path.length > 1) entry.paths.push(simplify(path, SHAPE_TOLERANCE_METERS).map(roundPosition));
        lines.set(line, entry);
    }
    // A few routes of a line may carry a wrong color; the majority is right.
    for (const line of lines.values()) line.color = mostCommon(colors.get(line.id) ?? []) ?? line.color;
    return {
        routes,
        lines: [...lines.values()].sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true })),
    };
}
