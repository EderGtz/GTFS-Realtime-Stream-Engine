/**
 * Markers drawn as groups inside one shared SVG.
 *
 * Leaflet's HTML markers are separate elements that it repositions on every
 * frame of a pinch: with 250 vehicles that alone used up the frame budget on a
 * phone. Leaflet moves its SVG as a whole, however many symbols it holds.
 *
 * Leaflet has no public way to draw anything but a path there, so this class
 * overrides the internal hooks of L.CircleMarker (1.9.x), which provides the
 * position, events and popups. FUTURE FIX: revisit when moving to Leaflet 2.
 */

import * as L from 'leaflet';
import type { CircleMarker, LatLngExpression, Map as LeafletMap, Point, Renderer } from 'leaflet';

import { severityRank } from './severity.js';
import type { SeverityId } from './severity.js';

const PANE_NAME = 'symbols';
const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
/** Stacking levels: 0 for bunching rings, then one per severity rank. */
const LEVEL_COUNT = 6;
/** Transparent target around each vehicle, so small dots are easy to tap. */
const HIT_RADIUS_PX = 14;

export interface SymbolSpec {
    className: string;
    level: number;
    /** Trusted SVG markup, centered on 0,0. Never put feed values in it. */
    svg: string;
}

export interface SymbolMarker extends CircleMarker {
    setSymbol(spec: SymbolSpec): this;
}

export function vehicleSymbol(severity: SeverityId, minutes: string): SymbolSpec {
    const shape = severity === 'early'
        ? '<rect class="shape" transform="rotate(45)"/>'
        : '<circle class="shape"/>';
    const text = minutes ? `<text dy="0.35em">${minutes}</text>` : '';
    return {
        className: `vehicle vehicle--${severity}`,
        level: 1 + severityRank(severity),
        svg: `<circle class="hit" r="${HIT_RADIUS_PX}"/>${shape}${text}`,
    };
}

const LINE_ID_PATTERN = /^[A-Za-z0-9-]{1,4}$/;
const COLOR_PATTERN = /^[0-9A-Fa-f]{6}$/;

/** A bus drawn with the number and color of its line. */
export function busSymbol(line: string, color: string): SymbolSpec {
    const text = LINE_ID_PATTERN.test(line) ? line : '';
    const fill = COLOR_PATTERN.test(color) ? `#${color}` : 'currentColor';
    return {
        className: 'vehicle bus',
        level: 1,
        svg: `<circle class="hit" r="${HIT_RADIUS_PX}"/><circle class="shape" fill="${fill}"/><text dy="0.35em">${text}</text>`,
    };
}

/** A station: visible from close up, always drawn when it is the open one. */
export function stationSymbol(isOpen: boolean): SymbolSpec {
    return {
        className: isOpen ? 'station is-open' : 'station',
        level: 0,
        svg: `<circle class="hit" r="${HIT_RADIUS_PX}"/><circle class="shape"/>`,
    };
}

/**
 * The first ring of a pair carries a "2": from afar both rings overlap, and
 * when only one vehicle has a known position its ring stands for the pair.
 */
export function ringSymbol(isFirst: boolean): SymbolSpec {
    const count = isFirst
        ? '<g class="ring-count" transform="translate(16 -16)"><circle r="9"/><text dy="0.35em">2</text></g>'
        : '';
    return {
        className: 'bunching',
        level: 0,
        svg: `<circle class="ring-halo" r="13"/><circle class="ring" r="12"/><circle class="ring" r="9"/>${count}`,
    };
}

interface SvgRenderer extends Renderer {
    _rootGroup: SVGGElement;
    _initPath(layer: unknown): void;
    _addPath(layer: unknown): void;
}

interface SymbolInternals extends SymbolMarker {
    _path: SVGGElement;
    _point: Point;
    _renderer: SvgRenderer;
    _symbol: SymbolSpec;
    _reset(): void;
}

function drawSymbol(marker: SymbolInternals): void {
    const { _path: group, _symbol: symbol } = marker;
    group.setAttribute('class', `leaflet-interactive ${symbol.className}`);
    group.innerHTML = symbol.svg;
    levelGroup(marker._renderer._rootGroup, symbol.level).appendChild(group);
}

/**
 * SVG has no z-index: what is appended to a later group is drawn on top. The
 * groups are kept here because Leaflet also appends to the same root.
 */
const levelGroups = new WeakMap<SVGGElement, SVGGElement[]>();

function levelGroup(root: SVGGElement, level: number): SVGGElement {
    let groups = levelGroups.get(root);
    if (!groups) {
        groups = Array.from({ length: LEVEL_COUNT }, () => {
            return root.appendChild(document.createElementNS(SVG_NAMESPACE, 'g'));
        });
        levelGroups.set(root, groups);
    }
    return groups[level] ?? root;
}

const symbolMethods = {
    onAdd(this: SymbolInternals): void {
        this._renderer._initPath(this);
        this._path = document.createElementNS(SVG_NAMESPACE, 'g');
        this._reset();
        this._renderer._addPath(this);
        drawSymbol(this);
    },
    _updatePath(this: SymbolInternals): void {
        this._path.setAttribute('transform', `translate(${this._point.x} ${this._point.y})`);
    },
    setSymbol(this: SymbolInternals, spec: SymbolSpec): SymbolInternals {
        this._symbol = spec;
        if (this._path) drawSymbol(this);
        return this;
    },
};

type SymbolMarkerClass = new (position: LatLngExpression, options: object) => SymbolMarker;
let markerClass: SymbolMarkerClass | null = null;
let renderer: Renderer | null = null;

/** Creates the shared SVG, above the links and below the popups. */
export function initSymbols(map: LeafletMap): void {
    map.createPane(PANE_NAME).classList.add('symbols-pane');
    renderer = L.svg({ pane: PANE_NAME });
}

export function createSymbolMarker(position: LatLngExpression, spec: SymbolSpec): SymbolMarker {
    markerClass ??= L.CircleMarker.extend(symbolMethods) as unknown as SymbolMarkerClass;
    return new markerClass(position, { pane: PANE_NAME, renderer }).setSymbol(spec);
}
