import { MongoClient, type Collection } from 'mongodb';
import { config } from '../config.js';
import type { FleetLines, FleetSnapshot, FleetStations } from './types.js';

export const FLEET_COLLECTION = 'fleet_snapshots';
const SERVER_SELECTION_TIMEOUT_MS = 5_000;

/** One document per agency and kind, always replaced: no history is kept. */
export type FleetDocument = { _id: string } & (FleetSnapshot | FleetLines | FleetStations);

export const snapshotId = (agencyId: string): string => `${agencyId}:vehicles`;
export const stationsId = (agencyId: string): string => `${agencyId}:stations`;
export const linesId = (agencyId: string): string => `${agencyId}:lines`;

export interface FleetStore {
    saveSnapshot(snapshot: FleetSnapshot): Promise<void>;
    saveLines(lines: FleetLines): Promise<void>;
    saveStations(stations: FleetStations): Promise<void>;
}

/** Connects on the first write, so a database problem only fails that feed. */
export function createFleetStore(): FleetStore {
    let collection: Collection<FleetDocument> | null = null;

    async function save(id: string, content: FleetSnapshot | FleetLines | FleetStations): Promise<void> {
        const { uri, database } = config.mongo;
        collection ??= new MongoClient(uri, { serverSelectionTimeoutMS: SERVER_SELECTION_TIMEOUT_MS })
            .db(database)
            .collection<FleetDocument>(FLEET_COLLECTION);
        await collection.replaceOne({ _id: id }, content, { upsert: true });
    }

    return {
        saveSnapshot: (snapshot) => save(snapshotId(snapshot.agency_id), snapshot),
        saveLines: (lines) => save(linesId(lines.agency_id), lines),
        saveStations: (stations) => save(stationsId(stations.agency_id), stations),
    };
}
