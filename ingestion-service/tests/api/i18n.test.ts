// @vitest-environment jsdom
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { deviationLabel } from '../../frontend/lib/severity.js';
import { initLanguage, normalizeText, setLanguage, t, translateElement } from '../../frontend/lib/i18n.js';
import { SPANISH } from '../../frontend/lib/spanish.js';

const FRONTEND = join(import.meta.dirname, '../../frontend');
const PUBLIC = join(import.meta.dirname, '../../src/public');
/** Same in both languages: names, symbols and examples. */
const SAME = new Set(['12', '7', '–', '1d', '3d', '7d', '14d', 'Español', '28, Red, Green-D']);

function page(name: string): Document {
    return new DOMParser().parseFromString(readFileSync(join(PUBLIC, name), 'utf8'), 'text/html');
}

/** Texts that the page would leave in English. */
function untranslated(element: Element): string[] {
    const missing = ['aria-label', 'placeholder'].flatMap((name) => element.getAttribute(name) ?? []);
    if (element.getAttribute('name') === 'description') missing.push(element.getAttribute('content')!);
    if (!['SCRIPT', 'STYLE'].includes(element.tagName) && !(normalizeText(element.innerHTML) in SPANISH)) {
        for (const node of element.childNodes) {
            if (node.nodeType === Node.TEXT_NODE) missing.push(normalizeText(node.nodeValue ?? ''));
        }
        for (const child of element.children) missing.push(...untranslated(child));
    }
    return missing.filter((text) => text !== '' && !SAME.has(text) && !(text in SPANISH));
}

beforeEach(() => { localStorage.clear(); });
afterEach(() => { setLanguage('en'); });

describe('Spanish', () => {
    test.each(['map.html', 'fleet.html'])('%s has no text without translation', (name) => {
        expect(untranslated(page(name).documentElement)).toEqual([]);
    });

    test('every text in the code has its translation', () => {
        const files = readdirSync(FRONTEND, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.ts'));
        const used = files.flatMap((name) => {
            const source = readFileSync(join(FRONTEND, name), 'utf8');
            return [...source.matchAll(/\bt\((?:\w+ \? )?'([^']+)'(?: : '([^']+)')?/g)].flatMap(([, first, second]) => [first!, ...(second ? [second] : [])]);
        });
        expect(used.length).toBeGreaterThan(80);
        expect(used.filter((text) => !(text in SPANISH))).toEqual([]);
    });

    test('keeps the values and links of every text', () => {
        const parts = (text: string): string[] => (text.match(/\{\w+\}|<[^>]+>/g) ?? []).sort();
        for (const [english, spanish] of Object.entries(SPANISH)) expect(parts(spanish), english).toEqual(parts(english));
    });
});

describe('language', () => {
    test('fills in the values in both languages', () => {
        expect(t('A bus every {time}', { time: '4 min' })).toBe('A bus every 4 min');
        setLanguage('es');
        expect(t('A bus every {time}', { time: '4 min' })).toBe('Un autobús cada 4 min');
        expect(deviationLabel(-240)).toBe('4 min antes');
    });

    test('does not read a value as another placeholder', () => {
        expect(t('Route {route}', { route: '{name}' })).toBe('Route {name}');
    });

    test('translates a page and keeps its elements', () => {
        const { body } = page('fleet.html');
        setLanguage('es');
        translateElement(body);
        expect(body.querySelector('#station-back')?.textContent?.trim()).toBe('Todas las estaciones');
        expect(body.querySelector('#station-back svg')).not.toBeNull();
        expect(body.querySelector('#station-input')?.getAttribute('placeholder')).toBe('Escribe una estación');
        expect(body.querySelector('#show-route-lines')).not.toBeNull();
    });

    test('uses the stored choice, and offers the other language', () => {
        document.body.innerHTML = '<h2>Bunched pairs</h2><button id="language-switch"></button>';
        localStorage.setItem('language', 'es');
        initLanguage();
        expect(document.documentElement.lang).toBe('es');
        expect(document.querySelector('h2')?.textContent).toBe('Pares pegados');
        expect(document.querySelector('button')?.textContent).toBe('English');
    });

    test('ignores a stored value that is not a language', () => {
        document.body.innerHTML = '';
        localStorage.setItem('language', 'xx');
        initLanguage();
        expect(['en', 'es']).toContain(document.documentElement.lang);
    });
});
