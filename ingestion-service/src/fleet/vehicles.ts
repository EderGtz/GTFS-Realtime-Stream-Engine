import type { DecodedVehiclePosition } from '../ingestion/decoder.js';
import { roundPosition } from './geo.js';
import { hasValidPosition } from '../ingestion/validator.js';
import type { FleetRoute } from './routes.js';
import type { FleetVehicle } from './types.js';

/** Clocks of the provider and this server may differ a little. */
const FUTURE_TOLERANCE_MS = 60_000;

/**
 * Buses in service: on a route of the static feed and seen recently. The plate
 * number that some feeds include is left out on purpose.
 */
export function vehiclesInService(
    entities: DecodedVehiclePosition[],
    routes: ReadonlyMap<string, FleetRoute>,
    maxAgeMs: number,
    nowMs: number,
): FleetVehicle[] {
    const vehicles = new Map<string, FleetVehicle>();
    for (const { vehicle } of entities) {
        if (!hasValidPosition(vehicle)) continue;
        const id = vehicle.vehicle?.id;
        const routeId = vehicle.trip?.routeId;
        const route = routes.get(routeId ?? '');
        const reportedMs = Number(vehicle.timestamp) * 1000;
        const ageMs = nowMs - reportedMs;
        if (!id || !routeId || !route || !(ageMs <= maxAgeMs && ageMs >= -FUTURE_TOLERANCE_MS)) continue;

        const { latitude, longitude, speed } = vehicle.position;
        vehicles.set(id, {
            id,
            label: vehicle.vehicle?.label || id,
            line: route.line,
            route_id: routeId,
            route_name: route.name,
            position: roundPosition([latitude, longitude]),
            speed_kmh: speed ?? null,
            reported_at: new Date(reportedMs).toISOString(),
        });
    }
    return [...vehicles.values()];
}
