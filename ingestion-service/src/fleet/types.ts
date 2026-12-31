/** Latest state of a feed, as stored in MongoDB and served by /v1/fleet. */

/** [latitude, longitude] */
export type LatLon = [number, number];

export type Heading = 'N' | 'S' | 'E' | 'W';

export interface FleetLine {
    id: string;
    /** Six hexadecimal digits, checked when the static feed is read. */
    color: string;
    /** Trains are drawn thicker than buses. */
    rail: boolean;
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

/** What the API serves. The age comes from its clock, not the browser's. */
export interface FleetResponse extends FleetSnapshot {
    age_seconds: number | null;
}

export interface FleetSnapshot {
    agency_id: string;
    name: string;
    attribution: string | null;
    map: { city: string; center: LatLon; zoom: number } | null;
    updated_at: string;
    /** Newest report of any bus. A stopped feed still answers every poll. */
    positions_at: string | null;
    vehicles: FleetVehicle[];
    pairs: FleetPair[];
}

/** Service at a station, for one line in one direction, over the last hour. */
export interface FleetDirection {
    line: string;
    /** Final stops of the routes that leave from here. */
    toward: string;
    /** Direction of travel. Unlike the final stops, it does not change with the timetable. */
    heading: Heading;
    /** Buses seen leaving. The figures are null below 3, or below half of the timetable. */
    passages: number;
    every_seconds: number | null;
    longest_seconds: number | null;
    /** Average wait of a rider who arrives at any moment. */
    wait_seconds: number | null;
    /** From the timetable. Null when it has no service at this hour. */
    scheduled_seconds: number | null;
    /** The wait at this hour on other days. Null until there are enough of them. */
    usual: { wait_seconds: number; is_worse: boolean } | null;
    last_passage_at: string | null;
}

export interface FleetStation {
    id: string;
    name: string;
    position: LatLon;
    directions: FleetDirection[];
}

export interface FleetStations {
    agency_id: string;
    /** The figures cover from here to now, one hour at most. */
    measured_since: string | null;
    measured_at: string;
    stations: FleetStation[];
}

export interface FleetLines {
    agency_id: string;
    lines: FleetLine[];
}
