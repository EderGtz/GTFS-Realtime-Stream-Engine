import { projectOnPath, type Projection } from './path.js';
import { localTime } from './service-day.js';
import type { RouteTrack, StationNetwork } from './stations.js';
import type { FleetDirection, FleetStation, FleetVehicle } from './types.js';

/** Buses farther than this from their route are on a detour or going to park. */
const MAX_BUS_OFFSET_METERS = 60;
/** With a longer silence, the time at each station would be a guess. */
const MAX_REPORT_GAP_MS = 180_000;
/** GPS jitter may move a stopped bus back a little. */
const BACKWARD_TOLERANCE_METERS = 100;
/** 90 km/h, above what these buses do, plus GPS error. */
const MAX_SPEED_METERS_PER_MS = 0.025;
const POSITION_ERROR_METERS = 150;
/** At its first stop a bus waits before leaving; count it once it leaves. */
const DEPARTURE_METERS = 60;
/** A bus first seen this close to the start of its route has just left it. */
const JUST_LEFT_METERS = 800;
const TYPICAL_SPEED_METERS_PER_MS = 0.006;
/** The same bus again so soon is a correction of its position, not a new bus. */
const SAME_BUS_MS = 10 * 60_000;
export const WINDOW_MS = 60 * 60_000;
/** Two gaps, the least that says something about regularity. */
const MIN_PASSAGES = 3;
/**
 * With fewer buses seen than this share of the timetable, most of them are
 * probably on a detour, where they are not counted: riders wait less than the
 * gaps between the few that were seen.
 */
const MIN_SEEN_SHARE = 0.5;
const NO_FIGURES = { every_seconds: null, longest_seconds: null, wait_seconds: null };

interface Passage {
    vehicleId: string;
    atMs: number;
}

interface BusState {
    routeId: string;
    progress: number;
    atMs: number;
}

export interface HeadwayTracker {
    observe(vehicles: FleetVehicle[], network: StationNetwork, nowMs: number): void;
    report(network: StationNetwork, timezone: string, nowMs: number): FleetStation[];
    /** When the first position arrived. */
    measuredSince(): number | null;
}

/** The place that fits where the bus was; several fit where a route repeats a street. */
function chooseProjection(options: Projection[], previous: BusState | null, atMs: number): Projection | null {
    const closest = (candidates: Projection[]): Projection | null => {
        return candidates.reduce<Projection | null>((best, option) => (!best || option.offset < best.offset ? option : best), null);
    };
    if (!previous) return closest(options);
    const farthest = previous.progress + (atMs - previous.atMs) * MAX_SPEED_METERS_PER_MS + POSITION_ERROR_METERS;
    return closest(options.filter(({ progress }) => {
        return progress >= previous.progress - BACKWARD_TOLERANCE_METERS && progress <= farthest;
    }));
}

function crossedStops(track: RouteTrack, from: BusState, to: BusState): { platformId: string; atMs: number }[] {
    return track.stops.flatMap(({ platformId, progress }, index) => {
        const mark = index === 0 && progress < DEPARTURE_METERS ? progress + DEPARTURE_METERS : progress;
        if (!(from.progress < mark && mark <= to.progress)) return [];
        const share = (mark - from.progress) / (to.progress - from.progress);
        return [{ platformId, atMs: from.atMs + share * (to.atMs - from.atMs) }];
    });
}

/** Buses often send their first report when they have already left. */
function beforeFirstReport(state: BusState): BusState {
    return { ...state, progress: -1, atMs: state.atMs - state.progress / TYPICAL_SPEED_METERS_PER_MS };
}

/** Departures of the timetable in the last hour, from two partial hours. */
function scheduledInLastHour(scheduled: number[], hour: number, minute: number): number {
    const share = minute / 60;
    return (scheduled[hour + 1] ?? 0) * share + (scheduled[hour] ?? 0) * (1 - share);
}

/** `expected`: departures of the timetable in one hour. */
export function isMostlyUnseen(passages: number, expected: number, measuredMs: number): boolean {
    return passages < expected * Math.min(1, measuredMs / WINDOW_MS) * MIN_SEEN_SHARE;
}

/** `isServiceOver`: no more buses are due, so the time since the last one is not a gap. */
export function summarize(passages: number[], nowMs: number, isServiceOver = false): Pick<FleetDirection,
    'every_seconds' | 'longest_seconds' | 'wait_seconds' | 'last_passage_at' | 'passages'
> {
    const last = passages.at(-1);
    const base = {
        passages: passages.length,
        last_passage_at: last === undefined ? null : new Date(last).toISOString(),
    };
    if (last === undefined || passages.length < MIN_PASSAGES) {
        return { ...base, ...NO_FIGURES };
    }
    const gaps = passages.slice(1).map((atMs, index) => (atMs - passages[index]!) / 1000);
    const total = gaps.reduce((sum, gap) => sum + gap, 0);
    const squares = gaps.reduce((sum, gap) => sum + gap * gap, 0);
    return {
        ...base,
        every_seconds: Math.round(total / gaps.length),
        // The current gap is still growing: it counts once it is the longest.
        longest_seconds: Math.round(Math.max(...gaps, isServiceOver ? 0 : (nowMs - last) / 1000)),
        // Riders arrive at any moment, so more of them fall in the long gaps.
        wait_seconds: total === 0 ? 0 : Math.round(squares / (2 * total)),
    };
}

/**
 * Measures how often a bus really leaves each station. The feed never says
 * that a bus reached a stop, so the moment is taken from its progress along
 * the route between two reports.
 */
export function createHeadwayTracker(): HeadwayTracker {
    const buses = new Map<string, BusState>();
    const passages = new Map<string, Passage[]>();
    let since: number | null = null;

    function record(platformId: string, passage: Passage): void {
        const known = passages.get(platformId) ?? [];
        const isRepeated = known.some(({ vehicleId, atMs }) => {
            return vehicleId === passage.vehicleId && Math.abs(atMs - passage.atMs) < SAME_BUS_MS;
        });
        if (!isRepeated) passages.set(platformId, [...known, passage].sort((a, b) => a.atMs - b.atMs));
    }

    function advance(vehicle: FleetVehicle, track: RouteTrack): void {
        const atMs = Date.parse(vehicle.reported_at);
        const known = buses.get(vehicle.id);
        const isSameTrip = known?.routeId === vehicle.route_id && atMs - known.atMs <= MAX_REPORT_GAP_MS;
        if (isSameTrip && atMs <= known.atMs) return;

        const options = projectOnPath(track.path, vehicle.position, MAX_BUS_OFFSET_METERS);
        const place = chooseProjection(options, isSameTrip ? known : null, atMs);
        if (!place) {
            // Off its route, or somewhere it could not have reached: start over.
            const restart = chooseProjection(options, null, atMs);
            if (restart) buses.set(vehicle.id, { routeId: vehicle.route_id, progress: restart.progress, atMs });
            else buses.delete(vehicle.id);
            return;
        }
        const progress = isSameTrip ? Math.max(known.progress, place.progress) : place.progress;
        const state: BusState = { routeId: vehicle.route_id, progress, atMs };
        const hasJustLeft = !isSameTrip && known?.routeId !== vehicle.route_id && progress <= JUST_LEFT_METERS;
        const from = isSameTrip ? known : hasJustLeft ? beforeFirstReport(state) : null;
        for (const { platformId, atMs: crossedAt } of from ? crossedStops(track, from, state) : []) {
            record(platformId, { vehicleId: vehicle.id, atMs: crossedAt });
        }
        buses.set(vehicle.id, state);
    }

    function forgetOld(nowMs: number): void {
        for (const [id, { atMs }] of buses) {
            if (nowMs - atMs > MAX_REPORT_GAP_MS) buses.delete(id);
        }
        for (const [id, list] of passages) {
            const recent = list.filter(({ atMs }) => nowMs - atMs <= WINDOW_MS);
            if (recent.length > 0) passages.set(id, recent);
            else passages.delete(id);
        }
    }

    return {
        observe(vehicles, network, nowMs) {
            since ??= vehicles.length > 0 ? nowMs : null;
            for (const vehicle of vehicles) {
                const track = network.tracks.get(vehicle.route_id);
                if (track) advance(vehicle, track);
            }
            forgetOld(nowMs);
        },
        report(network, timezone, nowMs) {
            const { hour, minute } = localTime(timezone, nowMs);
            const directions = new Map<string, FleetDirection[]>();
            for (const { id, stationId, line, toward, heading, scheduled } of network.platforms.values()) {
                const expected = scheduledInLastHour(scheduled, hour, minute);
                // The timetable is known by hour, so the last hour of service
                // already counts as over.
                const isServiceOver = (scheduled[hour + 2] ?? 0) === 0;
                const seen = (passages.get(id) ?? []).map(({ atMs }) => atMs);
                const list = directions.get(stationId) ?? [];
                list.push({
                    line,
                    toward,
                    heading,
                    usual: null,
                    scheduled_seconds: expected >= 1 ? Math.round(3600 / expected) : null,
                    ...summarize(seen, nowMs, isServiceOver),
                    ...(isMostlyUnseen(seen.length, expected, nowMs - (since ?? nowMs)) ? NO_FIGURES : {}),
                });
                directions.set(stationId, list);
            }
            return network.stations.map((station) => ({
                ...station,
                directions: (directions.get(station.id) ?? []).sort((a, b) => {
                    return a.line.localeCompare(b.line, 'en', { numeric: true }) || a.toward.localeCompare(b.toward, 'es');
                }),
            }));
        },
        measuredSince: () => since,
    };
}
