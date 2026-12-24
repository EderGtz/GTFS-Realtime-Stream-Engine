import { hasValidPosition } from '../ingestion/validator.js';
import type { DecodedVehiclePosition } from '../ingestion/decoder.js';

export interface FeedSample {
    receivedAtMs: number;
    entities: DecodedVehiclePosition[];
}

export interface StaticIds {
    routes: ReadonlySet<string>;
    trips: ReadonlySet<string>;
}

export interface FeedReport {
    samples: number;
    vehiclesPerSample: number;
    /** Positions too old to use. Every figure below leaves them out. */
    stalePct: number;
    /** Percentage of vehicles that carry each field. */
    fields: Record<string, number>;
    /** Percentage of vehicles whose ID exists in the static feed. */
    knownRoutePct: number | null;
    knownTripPct: number | null;
    /** Median time between two different positions of the same vehicle. */
    cadenceSeconds: number | null;
    metrics: { scheduleDeviation: boolean; bunching: boolean; headway: boolean };
}

/** Below this share of usable vehicles, a metric would describe a minority. */
const MIN_USABLE_PCT = 60;

type Vehicle = NonNullable<DecodedVehiclePosition['vehicle']>;

const FIELD_CHECKS: Record<string, (vehicle: Vehicle) => boolean> = {
    position: (vehicle) => hasValidPosition(vehicle),
    timestamp: (vehicle) => vehicle.timestamp !== undefined,
    vehicle_id: (vehicle) => Boolean(vehicle.vehicle?.id),
    route_id: (vehicle) => Boolean(vehicle.trip?.routeId),
    direction_id: (vehicle) => vehicle.trip?.directionId !== undefined,
    trip_id: (vehicle) => Boolean(vehicle.trip?.tripId),
    stop_id: (vehicle) => Boolean(vehicle.stopId),
    current_stop_sequence: (vehicle) => vehicle.currentStopSequence !== undefined,
    current_status: (vehicle) => vehicle.currentStatus !== undefined,
};

function percentage(vehicles: Vehicle[], matches: (vehicle: Vehicle) => boolean): number {
    if (vehicles.length === 0) return 0;
    return Math.round((vehicles.filter(matches).length / vehicles.length) * 1000) / 10;
}

function median(values: number[]): number | null {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)] ?? null;
}

function measureCadence(samples: FeedSample[]): number | null {
    const lastSeen = new Map<string, number>();
    const gaps: number[] = [];
    for (const { entities } of samples) {
        for (const { vehicle } of entities) {
            const id = vehicle?.vehicle?.id;
            const time = Number(vehicle?.timestamp);
            if (!id || !Number.isFinite(time)) continue;
            const previous = lastSeen.get(id);
            if (previous !== undefined && time > previous) gaps.push(time - previous);
            lastSeen.set(id, time);
        }
    }
    return median(gaps);
}

/** Measures what a feed really contains, and which metrics that supports. */
export function reportFeed(
    samples: FeedSample[],
    staticIds: StaticIds | null,
    maxPositionAgeSeconds: number,
): FeedReport {
    const all = samples.flatMap(({ entities, receivedAtMs }) => entities.flatMap(({ vehicle }) => {
        return vehicle ? [{ vehicle, receivedAtMs }] : [];
    }));
    // Feeds keep listing parked vehicles for hours, without a route. They say
    // nothing about the quality of the vehicles in service.
    const vehicles = all
        .filter(({ vehicle, receivedAtMs }) => receivedAtMs / 1000 - Number(vehicle.timestamp) <= maxPositionAgeSeconds)
        .map(({ vehicle }) => vehicle);

    const fields = Object.fromEntries(
        Object.entries(FIELD_CHECKS).map(([name, isPresent]) => [name, percentage(vehicles, isPresent)]),
    );
    const knownRoutePct = staticIds
        && percentage(vehicles, (vehicle) => staticIds.routes.has(vehicle.trip?.routeId ?? ''));
    const knownTripPct = staticIds
        && percentage(vehicles, (vehicle) => staticIds.trips.has(vehicle.trip?.tripId ?? ''));

    const hasRoutes = (knownRoutePct ?? 0) >= MIN_USABLE_PCT && (fields['direction_id'] ?? 0) >= MIN_USABLE_PCT;
    return {
        samples: samples.length,
        vehiclesPerSample: samples.length === 0 ? 0 : Math.round(all.length / samples.length),
        stalePct: all.length === 0 ? 0 : Math.round((1 - vehicles.length / all.length) * 1000) / 10,
        fields,
        knownRoutePct,
        knownTripPct,
        cadenceSeconds: measureCadence(samples),
        metrics: {
            // Vehicles only report a stop while they are at one, so stop fields
            // are required to exist, not to be present on most vehicles.
            scheduleDeviation: (knownTripPct ?? 0) >= MIN_USABLE_PCT
                && (fields['stop_id'] ?? 0) > 0
                && (fields['current_stop_sequence'] ?? 0) > 0
                && (fields['current_status'] ?? 0) > 0,
            bunching: hasRoutes,
            headway: hasRoutes,
        },
    };
}
