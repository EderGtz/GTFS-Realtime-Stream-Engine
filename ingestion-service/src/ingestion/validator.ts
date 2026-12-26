import type { IVehicleTelemetry } from "../config.js";
import type { DecodedVehiclePosition } from "./decoder.js";

/**
 * Decoder's toObject() call omits absent optional fields entirely: 
 * they come through as undefined, so if position exists, 
 * latitude/longitude should always be present numbers. 
 * Malformed entries are more likely to have position 
 * be entirely missing rather than present-but-null coordinates.
 */
type VehicleWithPosition = NonNullable<DecodedVehiclePosition["vehicle"]> & {
    position: { 
        latitude: number; 
        longitude: number;
        bearing?: number;
        speed?: number; 
    }
};

/** Number.isFinite() is false for undefined, null, and NaN */
export function hasValidPosition(
    vehicle: DecodedVehiclePosition["vehicle"]
):  vehicle is VehicleWithPosition {

    if (!vehicle || !vehicle.position ) return false;

    const lat = vehicle.position.latitude;
    const lon = vehicle.position.longitude;

    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
        return false;
    }

    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) {
        return false;
    }

    return true;
}

/** Clocks may differ a little. Beyond this, the timestamp is wrong. */
const MAX_FUTURE_MS = 5 * 60_000;
/** Parked vehicles keep an old report, but none is from another week. */
const MAX_PAST_MS = 7 * 24 * 60 * 60_000;

/**
 * One absurd time does more harm than a lost position: the analysis takes the
 * newest one of each window as its clock.
 */
function isPlausibleTime(timestampMs: number, nowMs: number): boolean {
    return timestampMs <= nowMs + MAX_FUTURE_MS && timestampMs >= nowMs - MAX_PAST_MS;
}

export function vehiclesWithValidTelemetries(
    entities: Array<DecodedVehiclePosition>,
    nowMs: number = Date.now()
): { 
    validTelemetries: Array<IVehicleTelemetry>, 
    skippedVehicles: number 
} {
    const validTelemetries: Array<IVehicleTelemetry> = []; 
    let skippedVehicles = 0;

    for (const entity of entities) {
        const vehicle = entity.vehicle;

        if (!hasValidPosition(vehicle)) {
            skippedVehicles++;
            continue;
        }

        const vehicleId = vehicle.vehicle?.id;
        if (!vehicleId) {
            skippedVehicles++;
            continue;
        }

        const validTimestamp = Number(vehicle.timestamp);
        if (!Number.isFinite(validTimestamp) || !isPlausibleTime(validTimestamp * 1000, nowMs)) {
            skippedVehicles++;
            continue;
        }

        validTelemetries.push({
            vehicle_id: vehicleId,
            trip_id: vehicle.trip?.tripId ?? null,
            route_id: vehicle.trip?.routeId ?? null,
            timestamp: new Date(Number(vehicle.timestamp) *  1000),
            direction_id: vehicle.trip?.directionId ?? null,

            location: {
                type: "Point",
                coordinates: [
                    vehicle.position.longitude,
                    vehicle.position.latitude
                ],
            },

            bearing: vehicle.position.bearing ?? null,
            speed: vehicle.position.speed ?? null,

            current_stop_sequence: vehicle.currentStopSequence ?? null,
            stop_id: vehicle.stopId ?? null,
            current_status: vehicle.currentStatus ?? null,
        });
    }
    return { validTelemetries, skippedVehicles };
}