/**
 * Downloads base map tiles and mutes them off the main thread, so decoding a
 * screenful of tiles never delays a zoom or pan gesture.
 */

import { mutePixels } from '../lib/mute-pixels.js';

export interface TileRequest {
    id: number;
    url: string;
}

export interface TileResponse {
    id: number;
    /** Null when the tile could not be loaded. */
    blob: Blob | null;
}

/** The part of the worker scope used here; the DOM lib only types windows. */
interface WorkerScope {
    onmessage: ((event: MessageEvent<TileRequest>) => void) | null;
    postMessage(message: TileResponse): void;
}

const scope = self as unknown as WorkerScope;

async function loadMuted(url: string): Promise<Blob> {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const bitmap = await createImageBitmap(await response.blob());
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('No 2d context');
    context.drawImage(bitmap, 0, 0);
    bitmap.close();
    const image = context.getImageData(0, 0, canvas.width, canvas.height);
    mutePixels(image.data);
    context.putImageData(image, 0, 0);
    return canvas.convertToBlob({ type: 'image/png' });
}

scope.onmessage = ({ data: { id, url } }) => {
    loadMuted(url).then(
        (blob) => { scope.postMessage({ id, blob }); },
        () => { scope.postMessage({ id, blob: null }); },
    );
};
