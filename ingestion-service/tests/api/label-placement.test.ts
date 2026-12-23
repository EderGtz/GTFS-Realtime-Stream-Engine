import { describe, expect, test } from 'vitest';

import { chooseLabels } from '../../frontend/lib/label-placement.js';

const at = (id: string, x: number, weight: number) => ({ id, x, y: 0, weight });

describe('chooseLabels', () => {
    test('keeps the worst of two that would touch', () => {
        expect(chooseLabels([at('mild', 0, 6), at('worst', 10, 20)], 40)).toEqual(new Set(['worst']));
    });

    test('keeps both when there is room, up to the exact limit', () => {
        expect(chooseLabels([at('a', 0, 6), at('b', 40, 20)], 40).size).toBe(2);
    });

    test('a skipped label does not block its neighbours', () => {
        const chosen = chooseLabels([at('worst', 0, 30), at('skipped', 30, 20), at('free', 60, 10)], 40);
        expect(chosen).toEqual(new Set(['worst', 'free']));
    });

    test('accepts an empty map and leaves the input order alone', () => {
        expect(chooseLabels([], 40).size).toBe(0);
        const input = [at('a', 0, 1), at('b', 100, 2)];
        chooseLabels(input, 40);
        expect(input.map((candidate) => candidate.id)).toEqual(['a', 'b']);
    });
});
