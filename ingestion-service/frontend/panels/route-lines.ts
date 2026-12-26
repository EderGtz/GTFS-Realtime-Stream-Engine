/**
 * Lines of the routes under the vehicles, with a switch to hide them.
 *
 * They share one canvas: hundreds of SVG paths would slow down every pinch on
 * a phone, and nobody needs to click on them.
 */

import * as L from 'leaflet';
import type { Map as LeafletMap, Polyline } from 'leaflet';

import type { FleetLine } from '../../src/fleet/types.js';

const STORAGE_KEY = 'show-route-lines';
const PANE_NAME = 'route-lines';
/** Drops detail under 2 pixels, for the same reason. */
const SMOOTH_FACTOR = 2;

export interface RouteLines {
    /** Emphasizes one line; null shows them all the same. */
    highlight(id: string | null): void;
    /** Loads the lines if they are wanted and still missing. */
    load(): Promise<void>;
}

function wasHidden(): boolean {
    try {
        return localStorage.getItem(STORAGE_KEY) === 'no';
    } catch {
        return false; // Storage can be blocked. The switch still works.
    }
}

function remember(isVisible: boolean): void {
    try {
        localStorage.setItem(STORAGE_KEY, isVisible ? 'yes' : 'no');
    } catch {
        // Only this visit will know.
    }
}

export interface LineStyle {
    opacity: number;
    weight: number;
}

const MAIN: LineStyle = { opacity: 0.55, weight: 3.5 };
/** Next to trains, a hundred bus routes are context: they must not hide the vehicles. */
const BACKGROUND: LineStyle = { opacity: 0.35, weight: 1.5 };

/** Buses are the main lines only in a city without trains. */
export function baseStyle(line: Pick<FleetLine, 'rail'>, lines: Pick<FleetLine, 'rail'>[]): LineStyle {
    return line.rail || !lines.some(({ rail }) => rail) ? MAIN : BACKGROUND;
}

export function lineOpacity(id: string, normal: number, highlighted: string | null, isVisible: boolean): number {
    if (highlighted === null) return isVisible ? normal : 0;
    // A chosen line is worth seeing even with the rest hidden.
    if (id === highlighted) return 0.95;
    return isVisible ? 0.1 : 0;
}

export function initRouteLines(map: LeafletMap, fetchLines: () => Promise<FleetLine[]>): RouteLines {
    map.createPane(PANE_NAME).classList.add('route-lines-pane');
    const renderer = L.canvas({ pane: PANE_NAME, padding: 0.5 });
    const group = L.layerGroup().addTo(map);
    const toggle = document.querySelector<HTMLInputElement>('#show-route-lines');
    let drawn: { id: string; style: LineStyle; layer: Polyline }[] = [];
    let highlighted: string | null = null;
    let loading: Promise<void> | null = null;
    if (toggle) toggle.checked = !wasHidden();

    const isVisible = (): boolean => toggle?.checked ?? true;

    function update(): void {
        for (const { id, style, layer } of drawn) {
            layer.setStyle({
                opacity: lineOpacity(id, style.opacity, highlighted, isVisible()),
                weight: id === highlighted ? MAIN.weight : style.weight,
            });
        }
    }

    async function draw(): Promise<void> {
        // Trains last, so buses do not cover them.
        const lines = [...await fetchLines()].sort((a, b) => Number(a.rail) - Number(b.rail));
        drawn = lines.map((line) => ({
            id: line.id,
            style: baseStyle(line, lines),
            // One layer for all the paths: every layer adds work at the end of a zoom.
            layer: L.polyline(line.paths, {
                pane: PANE_NAME, renderer, interactive: false, color: `#${line.color}`, smoothFactor: SMOOTH_FACTOR,
            }).addTo(group),
        }));
        update();
    }

    async function load(): Promise<void> {
        if (drawn.length > 0 || (!isVisible() && highlighted === null)) return;
        loading ??= draw().finally(() => { loading = null; });
        await loading;
    }

    toggle?.addEventListener('change', () => {
        remember(toggle.checked);
        update();
        load().catch((err: unknown) => { console.error('Route lines did not load:', err); });
    });

    return {
        highlight(id) {
            highlighted = id;
            update();
            load().catch((err: unknown) => { console.error('Route lines did not load:', err); });
        },
        load,
    };
}
