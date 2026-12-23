/**
 * Base map tiles, muted once when each one loads.
 *
 * A CSS filter on the tile pane looks the same, but the browser recomputes it
 * for the whole pane on every frame of a zoom, which made zooming stutter.
 * Here each tile is a finished bitmap that the browser only has to move.
 */

import * as L from 'leaflet';
import type { Coords, DoneCallback, GridLayer, GridLayerOptions } from 'leaflet';

/** Share of the original contrast to keep, and brightness gain after it. */
const CONTRAST = 0.55;
const BRIGHTNESS = 1.36;

const MID_GREY = 127.5;

/** Turn RGBA pixels into pale, low-contrast greys, in place. */
export function mutePixels(pixels: Uint8ClampedArray): void {
    for (let i = 0; i < pixels.length; i += 4) {
        // Rec. 709 luminance, the same weights as the CSS grayscale filter.
        const luminance = 0.2126 * (pixels[i] ?? 0)
            + 0.7152 * (pixels[i + 1] ?? 0)
            + 0.0722 * (pixels[i + 2] ?? 0);
        const grey = ((luminance - MID_GREY) * CONTRAST + MID_GREY) * BRIGHTNESS;
        pixels[i] = grey;
        pixels[i + 1] = grey;
        pixels[i + 2] = grey;
    }
}

function drawMuted(canvas: HTMLCanvasElement, image: HTMLImageElement): void {
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return;
    context.drawImage(image, 0, 0);
    const data = context.getImageData(0, 0, canvas.width, canvas.height);
    mutePixels(data.data);
    context.putImageData(data, 0, 0);
}

export function mutedTileLayer(urlTemplate: string, options: GridLayerOptions): GridLayer {
    const MutedTiles = L.GridLayer.extend({
        createTile(coords: Coords, done: DoneCallback): HTMLCanvasElement {
            const canvas = document.createElement('canvas');
            const image = new Image();
            // Reading pixels needs a CORS request; the tile server allows any origin.
            image.crossOrigin = 'anonymous';
            image.onload = () => {
                drawMuted(canvas, image);
                done(undefined, canvas);
            };
            image.onerror = () => { done(new Error(`Tile failed to load: ${image.src}`), canvas); };
            image.src = L.Util.template(urlTemplate, coords);
            return canvas;
        },
    }) as unknown as new (options: GridLayerOptions) => GridLayer;
    return new MutedTiles(options);
}
