import { Router } from 'express';
import type { Collection } from 'mongodb';
import { linesId, type FleetDocument } from '../../fleet/store.js';
import type { FleetLines } from '../../fleet/types.js';
import { AGENCY_ID } from '../agency.js';

/** Mounts:  GET /v1/routes/shapes   lines to draw under the vehicles */
export function createRouteShapesRouter(fleet: Collection<FleetDocument>): Router {
    const router = Router();

    router.get('/routes/shapes', async (_req, res, next) => {
        try {
            const lines = await fleet.findOne<FleetLines>({ _id: linesId(AGENCY_ID) }, { projection: { _id: 0 } });
            if (!lines) {
                res.status(404).json({ error: 'Route shapes are not ready yet' });
                return;
            }
            res.set('Cache-Control', 'public, max-age=3600').json(lines);
        } catch (err) {
            next(err);
        }
    });

    return router;
}
