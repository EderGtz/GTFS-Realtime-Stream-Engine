import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import compression from 'compression';
import { join } from 'node:path';
import type pg from 'pg';
import { rateLimiter } from './middleware/rateLimiter.js';
import { errorHandler } from './middleware/errorHandler.js';
import { createStatusRouter } from './routes/status.js';
import { createPipelineStatusRouter } from './routes/pipelineStatus.js';
import { createRoutePerformanceRouter } from './routes/routePerformance.js';
import { createRouteHistoryRouter } from './routes/routeHistory.js';
import { AGENCY_ID_PATTERN, createFleetRouter } from './routes/fleet.js';
import { createRouteShapesRouter } from './routes/routeShapes.js';
import { createRouteComparisonRouter } from './routes/routeComparison.js';
import { createRouteResolver } from './routeCatalog.js';
import { logger } from '../utils/logger.js';
import type { ApiCollections } from '../db/connection.js';

/** As a root, because Express refuses full paths with a hidden folder in them. */
const PUBLIC_DIR = join(import.meta.dirname, '../public');

/**
 * Create the Express application.
 * `collections` is optional so the app can be built without MongoDB
 * (e.g. health-check-only tests). When absent, the /v1 routes are
 * not mounted. `pgPool` is optional for the same reason, when
 * absent, the /v1/routes/:id/history route is not mounted.
 * `proxyHops` is how many proxies stand in front, to know the address of each
 * client: the rate limit would otherwise count all of them as one.
 */
export function createApp(collections?: ApiCollections, pgPool?: pg.Pool, proxyHops = 0): express.Express {
    const app = express();

    // Case-insensitive route-ID lookup shared by both /v1/routes/:id/...
    // endpoints; built once here so both see the same cached catalog.
    const resolveRoute = createRouteResolver({ collections, pgPool });

    app.set('trust proxy', proxyHops);
    app.use(compression());

    app.use(helmet({
        // Browsers ignore it for an IP address. FUTURE FIX: enable it with a domain.
        hsts: false,
        contentSecurityPolicy: {
            directives: {
                defaultSrc: ["'self'"],
                scriptSrc: ["'self'"],
                styleSrc: ["'self'"],
                imgSrc: [
                    "'self'",
                    "data:",
                    // Muted base tiles, produced by the page's own worker.
                    "blob:",
                    "https://tile.openstreetmap.org",
                ],
                connectSrc: ["'self'", "https://tile.openstreetmap.org"],
                workerSrc: ["'self'"],
                // Local runs have no TLS.
                upgradeInsecureRequests: null,
            },
        },
        referrerPolicy: {
            policy: 'strict-origin-when-cross-origin',
        },
    }));
    // The fleet belongs to other providers: this page may show it, but other
    // sites cannot read it from the browser.
    app.use(cors((req, callback) => {
        callback(null, { origin: !(req.url ?? '').toLowerCase().startsWith('/v1/fleet') });
    }));
    app.use(rateLimiter);

    app.use((req, _res, next) => {
        logger.info({ method: req.method, path: req.path }, 'incoming request');
        next();
    });

    app.get('/health', (_req, res) => {
        res.json({ status: 'ok' });
    });

    // Static files — map.html, map.js
    app.use(express.static(PUBLIC_DIR));

    app.get('/map', (_req, res) => {
        res.sendFile('map.html', { root: PUBLIC_DIR });
    });

    // One page for every feed in snapshot mode; it reads the agency from its URL.
    app.get('/map/:agencyId', (req, res, next) => {
        if (!AGENCY_ID_PATTERN.test(req.params.agencyId)) {
            next();
            return;
        }
        res.sendFile('fleet.html', { root: PUBLIC_DIR });
    });

    app.get('/', (_req, res) => {
        res.redirect('/map');
    });

    // Delays route — only when MongoDB collections are available
    if (collections) {
        app.use('/v1', createStatusRouter(collections));
        app.use('/v1', createPipelineStatusRouter(collections));
        app.use('/v1', createFleetRouter(collections.fleet));
        app.use('/v1', createRouteShapesRouter(collections.fleet));
        app.use('/v1', createRoutePerformanceRouter(collections, resolveRoute));
    }

    // History route — only when PostgreSQL pool is available
    if (pgPool) {
        app.use('/v1', createRouteHistoryRouter(pgPool, resolveRoute));
    }

    if (collections && pgPool) {
        app.use('/v1', createRouteComparisonRouter(collections, pgPool));
    }

    app.use('/v1', (_req, res) => {
        res.status(404).json({ error: 'Not found' });
    });

    app.use(errorHandler);

    return app;
}
