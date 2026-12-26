/** Latest state of a feed, as stored in MongoDB and served by /v1/fleet. */

/** [latitude, longitude] */
export type LatLon = [number, number];

export interface FleetLine {
    id: string;
    /** Six hexadecimal digits, checked when the static feed is read. */
    color: string;
    /** Simplified shapes of the line's routes. */
    paths: LatLon[][];
}

export interface FleetVehicle {
    id: string;
    /** Number painted on the bus. */
    label: string;
    line: string;
    route_id: string;
    route_name: string;
    position: LatLon;
    speed_kmh: number | null;
    reported_at: string;
}

export interface FleetPair {
    line: string;
    vehicle_a: string;
    vehicle_b: string;
    distance_meters: number;
    since: string;
}

/** An entry of the city switch. */
export interface FleetAgency {
    agency_id: string;
    city: string;
}

export interface FleetSnapshot {
    agency_id: string;
    name: string;
    attribution: string | null;
    map: { city: string; center: LatLon; zoom: number } | null;
    updated_at: string;
    vehicles: FleetVehicle[];
    pairs: FleetPair[];
}

export interface FleetLines {
    agency_id: string;
    lines: FleetLine[];
}
