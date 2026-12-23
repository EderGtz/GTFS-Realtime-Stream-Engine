// @vitest-environment jsdom
/** Against the real Leaflet: the class relies on its internal drawing hooks. */
import * as L from 'leaflet';
import { beforeEach, describe, expect, test } from 'vitest';

import { createSymbolMarker, initSymbols, ringSymbol, vehicleSymbol } from '../../frontend/lib/symbol-marker.js';

let map: L.Map;

beforeEach(() => {
    document.body.innerHTML = '<div id="map"></div>';
    map = L.map('map').setView([42.36, -71.06], 12);
    initSymbols(map);
});

describe('createSymbolMarker', () => {
    test('draws every marker inside one svg', () => {
        createSymbolMarker([42.36, -71.06], vehicleSymbol('late', '7')).addTo(map);
        createSymbolMarker([42.37, -71.06], vehicleSymbol('on-time', '')).addTo(map);
        expect(document.querySelectorAll('.symbols-pane svg')).toHaveLength(1);
        expect(document.querySelectorAll('.symbols-pane .vehicle')).toHaveLength(2);
        expect(document.querySelector('.vehicle--late text')?.textContent).toBe('7');
    });

    test('draws many vehicles of every kind, none inside another', () => {
        const severities = ['very-late', 'late', 'slight', 'early', 'on-time'] as const;
        for (let i = 0; i < 40; i++) {
            const severity = severities[i % severities.length] ?? 'late';
            createSymbolMarker([42.36, -71.06], vehicleSymbol(severity, '')).addTo(map);
        }
        expect(document.querySelectorAll('.symbols-pane .vehicle')).toHaveLength(40);
        expect(document.querySelectorAll('.vehicle .vehicle')).toHaveLength(0);
    });

    test('keeps the worst vehicle on top whatever the order of arrival', () => {
        createSymbolMarker([42.36, -71.06], vehicleSymbol('very-late', '12')).addTo(map);
        createSymbolMarker([42.36, -71.06], vehicleSymbol('on-time', '')).addTo(map);
        createSymbolMarker([42.36, -71.06], ringSymbol(true)).addTo(map);
        const order = [...document.querySelectorAll('.vehicle, .bunching')].map((el) => el.getAttribute('class'));
        expect(order[0]).toContain('bunching');
        expect(order[1]).toContain('vehicle--on-time');
        expect(order[2]).toContain('vehicle--very-late');
    });

    test('redraws in place, moves and is removed with its layer', () => {
        const marker = createSymbolMarker([42.36, -71.06], vehicleSymbol('on-time', '')).addTo(map);
        const element = marker.getElement();
        const before = element?.getAttribute('transform');

        marker.setSymbol(vehicleSymbol('late', '6'));
        expect(marker.getElement()).toBe(element);
        expect(element?.getAttribute('class')).toContain('vehicle--late');

        marker.setLatLng([42.4, -71.1]);
        expect(element?.getAttribute('transform')).not.toBe(before);

        marker.remove();
        expect(document.querySelector('.vehicle')).toBeNull();
    });

    test('opens its popup', () => {
        const marker = createSymbolMarker([42.36, -71.06], vehicleSymbol('late', '6')).bindPopup('hello').addTo(map);
        marker.openPopup();
        expect(document.querySelector('.leaflet-popup-content')?.textContent).toBe('hello');
    });
});
