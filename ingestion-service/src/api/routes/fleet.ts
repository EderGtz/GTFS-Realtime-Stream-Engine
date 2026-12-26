import { Router } from 'express';
import type { Collection } from 'mongodb';
import { linesId, snapshotId, stationsId, type FleetDocument } from '../../fleet/store.js';
import type { FleetAgency, FleetLines, FleetResponse, FleetSnapshot, FleetStations } from '../../fleet/types.js';

/** A feed that was turned off stops being served after this time. */
const MAX_SNAPSHOT_AGE_MS = 10 * 60_000;
export const AGENCY_ID_PATTERN = /^[a-z0-9-]{1,40}$/;
const NOT_FOUND = { error: 'No live fleet for that agency' };

/**
 * Feeds that only keep their latest state, see src/fleet/.
 *
 * Mounts:  GET /v1/fleet                   agencies with fresh data
 *          GET /v1/fleet/:agencyId         vehicles and bunched pairs
 *          GET /v1/fleet/:agencyId/lines   colors and shapes of the lines
 *          GET /v1/fleet/:agencyId/stations   how often a bus leaves each station
 */
export function createFleetRouter(fleet: Collection<FleetDocument>): Router {
    const router = Router();

    async function freshSnapshot(agencyId: string): Promise<FleetSnapshot | null> {
        if (!AGENCY_ID_PATTERN.test(agencyId)) return null;
        const updatedAfter = new Date(Date.now() - MAX_SNAPSHOT_AGE_MS).toISOString();
        return fleet.findOne<FleetSnapshot>(
            { _id: snapshotId(agencyId), updated_at: { $gte: updatedAfter } },
            { projection: { _id: 0 } },
        );
    }

    router.get('/fleet', async (_req, res, next) => {
        try {
            const updatedAfter = new Date(Date.now() - MAX_SNAPSHOT_AGE_MS).toISOString();
            const snapshots = await fleet
                .find<FleetSnapshot>({ updated_at: { $gte: updatedAfter } }, { projection: { _id: 0, agency_id: 1, name: 1, map: 1 } })
                .sort({ _id: 1 })
                .toArray();
            const agencies: FleetAgency[] = snapshots.map(({ agency_id, name, map }) => ({ agency_id, city: map?.city ?? name }));
            res.set('Cache-Control', 'public, max-age=60').json({ agencies });
        } catch (err) {
            next(err);
        }
    });

    router.get('/fleet/:agencyId', async (req, res, next) => {
        try {
            const snapshot = await freshSnapshot(req.params.agencyId);
            if (!snapshot) {
                res.status(404).json(NOT_FOUND);
                return;
            }
            const { positions_at: positionsAt } = snapshot;
            const response: FleetResponse = {
                ...snapshot,
                age_seconds: positionsAt ? Math.max(0, Math.round((Date.now() - Date.parse(positionsAt)) / 1000)) : null,
            };
            res.set('Cache-Control', 'public, max-age=10').json(response);
        } catch (err) {
            next(err);
        }
    });

    router.get('/fleet/:agencyId/lines', async (req, res, next) => {
        try {
            const { agencyId } = req.params;
            const lines = await freshSnapshot(agencyId)
                && await fleet.findOne<FleetLines>({ _id: linesId(agencyId) }, { projection: { _id: 0 } });
            if (!lines) {
                res.status(404).json(NOT_FOUND);
                return;
            }
            res.set('Cache-Control', 'public, max-age=3600').json(lines);
        } catch (err) {
            next(err);
        }
    });

    router.get('/fleet/:agencyId/stations', async (req, res, next) => {
        try {
            const { agencyId } = req.params;
            const stations = await freshSnapshot(agencyId)
                && await fleet.findOne<FleetStations>({ _id: stationsId(agencyId) }, { projection: { _id: 0 } });
            if (!stations) {
                res.status(404).json(NOT_FOUND);
                return;
            }
            res.set('Cache-Control', 'public, max-age=10').json(stations);
        } catch (err) {
            next(err);
        }
    });

    return router;
}
