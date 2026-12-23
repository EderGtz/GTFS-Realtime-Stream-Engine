import { describe, expect, test, vi } from 'vitest';

vi.mock('leaflet', () => ({}));

import { mutePixels } from '../../frontend/lib/muted-tiles.js';

describe('mutePixels', () => {
    test('removes hue and keeps transparency', () => {
        const pixels = new Uint8ClampedArray([200, 40, 90, 128]);
        mutePixels(pixels);
        const [red, green, blue, alpha] = pixels;
        expect(green).toBe(red);
        expect(blue).toBe(red);
        expect(alpha).toBe(128);
    });

    test('keeps dark lines darker than light ground, with less contrast', () => {
        const pixels = new Uint8ClampedArray([0, 0, 0, 255, 160, 160, 160, 255]);
        mutePixels(pixels);
        const [dark = 0, , , , light = 0] = pixels;
        expect(dark).toBeGreaterThan(0);
        expect(light).toBeGreaterThan(dark);
        expect(light - dark).toBeLessThan(160);
    });

    test('clamps white instead of wrapping around', () => {
        const pixels = new Uint8ClampedArray([255, 255, 255, 255]);
        mutePixels(pixels);
        expect(pixels[0]).toBe(255);
    });
});
