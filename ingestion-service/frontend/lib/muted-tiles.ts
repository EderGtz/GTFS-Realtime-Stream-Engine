/**
 * Base map tiles, muted once in a worker and shown as ordinary images.
 *
 * Images are the cheapest thing a browser can move during a zoom. A CSS filter
 * is recomputed on every frame, and one canvas per tile costs a texture upload
 * each: both made zooming stutter on phones.
 */

import * as L from 'leaflet';
import type { Coords, DoneCallback, GridLayer, GridLayerOptions, TileEvent } from 'leaflet';

import type { TileRequest, TileResponse } from '../workers/tile-worker.js';

const WORKER_URL = '/dist/tile-worker.js';

type BlobCallback = (blob: Blob | null) => void;

/** Returns a loader backed by one worker, or null where it cannot run. */
function createTileLoader(): ((url: string, callback: BlobCallback) => void) | null {
    if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') return null;

    const worker = new Worker(WORKER_URL, { type: 'module' });
    const pending = new Map<number, BlobCallback>();
    let nextId = 0;
    worker.onmessage = ({ data }: MessageEvent<TileResponse>) => {
        pending.get(data.id)?.(data.blob);
        pending.delete(data.id);
    };
    return (url, callback) => {
        const request: TileRequest = { id: nextId++, url };
        pending.set(request.id, callback);
        worker.postMessage(request);
    };
}

export function mutedTileLayer(urlTemplate: string, options: GridLayerOptions): GridLayer {
    const loadMuted = createTileLoader();
    // Without the worker, old browsers show the tiles in their own colors.
    if (!loadMuted) return L.tileLayer(urlTemplate, options);

    const MutedTiles = L.GridLayer.extend({
        createTile(coords: Coords, done: DoneCallback): HTMLImageElement {
            const tile = document.createElement('img');
            tile.alt = '';
            const url = L.Util.template(urlTemplate, coords);
            loadMuted(url, (blob) => {
                if (!blob) {
                    done(new Error(`Tile failed to load: ${url}`), tile);
                    return;
                }
                tile.onload = () => { done(undefined, tile); };
                tile.src = URL.createObjectURL(blob);
            });
            return tile;
        },
    }) as unknown as new (options: GridLayerOptions) => GridLayer;

    const layer = new MutedTiles(options);
    layer.on('tileunload', (event) => {
        const { src } = (event as TileEvent).tile;
        if (src) URL.revokeObjectURL(src);
    });
    return layer;
}
