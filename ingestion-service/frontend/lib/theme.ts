/**
 * Reads design tokens from map.css, so canvas drawing (the history chart)
 * shares the palette with the stylesheet instead of repeating hex values.
 */
export function cssToken(name: string): string {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

export function prefersReducedMotion(): boolean {
    return typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}
