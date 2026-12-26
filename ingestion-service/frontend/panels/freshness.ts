/**
 * Data-freshness line: says how old the vehicle positions are, not how long
 * ago the browser polled. A stopped pipeline still answers every poll, so
 * timing the poll would keep showing "live" over an empty map.
 */

import type { LiveResponse, PipelineStatusResponse } from '../../src/api/types.js';
import { formatAge } from '../lib/format.js';
import { t } from '../lib/i18n.js';

// Positions reach the map in 60 s analytics windows and are polled every 30 s,
// so up to about 2 minutes of age is normal.
export const DELAYED_AFTER_MS = 150_000;
export const STALE_AFTER_MS = 300_000;

export type FreshnessState = 'loading' | 'live' | 'delayed' | 'stale' | 'offline';

export interface Freshness {
    state: FreshnessState;
    text: string;
}

let dataTimeMs: number | null = null;
let isOffline = false;
let timer: ReturnType<typeof setInterval> | null = null;

/**
 * Age of the newest vehicle position when the server answered. Both ends come
 * from the server's clock, so a wrong clock in the browser cannot distort it.
 */
export function dataAgeMs(live: LiveResponse, pipeline: PipelineStatusResponse | null): number | null {
    if (pipeline && pipeline.last_message_age_seconds !== null) {
        return pipeline.last_message_age_seconds * 1000;
    }
    if (live.delays.length === 0) return null;
    const newest = Math.max(...live.delays.map((delay) => new Date(delay.actual_at).getTime()));
    return Math.max(0, new Date(live.meta.generated_at).getTime() - newest);
}

export function describeFreshness(ageMs: number | null, offline: boolean): Freshness {
    if (offline) {
        return {
            state: 'offline',
            text: ageMs === null
                ? t('Offline, retrying')
                : t('Offline, data {age} old', { age: formatAge(ageMs) }),
        };
    }
    if (ageMs === null) return { state: 'loading', text: t('Waiting for vehicle positions') };
    if (ageMs >= STALE_AFTER_MS) return { state: 'stale', text: t('Feed stopped {age} ago', { age: formatAge(ageMs) }) };
    if (ageMs >= DELAYED_AFTER_MS) return { state: 'delayed', text: t('Delayed, {age} old', { age: formatAge(ageMs) }) };
    return { state: 'live', text: t('Live, {age} old', { age: formatAge(ageMs) }) };
}

export function currentFreshness(): Freshness {
    const ageMs = dataTimeMs === null ? null : Date.now() - dataTimeMs;
    return describeFreshness(ageMs, isOffline);
}

export function markDataReceived(ageMs: number | null): void {
    isOffline = false;
    dataTimeMs = ageMs === null ? null : Date.now() - ageMs;
    renderFreshness();
}

export function markOffline(): void {
    isOffline = true;
    renderFreshness();
}

export function renderFreshness(): void {
    const el = document.getElementById('freshness');
    if (!el) return;
    const { state, text } = currentFreshness();
    el.textContent = text;
    if (el.dataset['state'] === state) return;

    el.dataset['state'] = state;
    // The visible text ticks every second. Only a change of state is announced.
    const announcer = document.getElementById('freshness-announcer');
    if (announcer) announcer.textContent = text;
}

export function startFreshnessTimer(): void {
    timer ??= setInterval(renderFreshness, 1000);
}

/** Reset module state between tests. */
export function resetFreshness(): void {
    dataTimeMs = null;
    isOffline = false;
    if (timer) clearInterval(timer);
    timer = null;
}
