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
