/**
 * Which routes are doing worse than they usually do: the list of the overview,
 * and the sentence of the open route.
 */

import type { RouteComparison, RouteComparisonResponse } from '../../src/api/types.js';
import { mustGetElement, updateHtml } from '../lib/dom.js';
import { escapeHtml, formatSeconds } from '../lib/format.js';
import { t } from '../lib/i18n.js';

const LIST_LENGTH = 6;

export interface ComparisonPanel {
    /** Null when the answer did not arrive: an old one would be misleading. */
    update(comparison: RouteComparisonResponse | null): void;
    showRoute(routeId: string | null): void;
}

export function worseListHtml(routes: RouteComparison[]): string {
    return routes.filter(({ is_worse: isWorse }) => isWorse).slice(0, LIST_LENGTH).map((route) => `
        <li><button type="button" class="list-button" data-open-route="${escapeHtml(route.route_id)}">
            <span class="route-id">${escapeHtml(route.route_id)}</span>
            <span class="list-name">${escapeHtml(route.route_long_name ?? t('Unknown route'))}</span>
            <span class="list-value">${t('{now} min, usual {usual}', { now: Math.round(route.now_seconds / 60), usual: Math.round(route.usual_seconds / 60) })}</span>
        </button></li>`).join('');
}

export function routeComparisonHtml(route: RouteComparison, isWeekend: boolean): string {
    const values = { now: formatSeconds(route.now_seconds), usual: formatSeconds(route.usual_seconds) };
    return `
        <p class="comparison">${route.is_worse ? t('Worse than usual') : t('As usual, or better')}</p>
        <p>${isWeekend
        ? t('Off the timetable by {now} on average. On a weekend at this hour, {usual} is usual.', values)
        : t('Off the timetable by {now} on average. On a weekday at this hour, {usual} is usual.', values)}</p>`;
}

export function initComparison(): ComparisonPanel {
    const worseSection = mustGetElement<HTMLElement>('worse-section');
    const worseList = mustGetElement<HTMLElement>('worse-list');
    const routeSection = mustGetElement<HTMLElement>('route-usual-section');
    const routeText = mustGetElement<HTMLElement>('route-usual');
    let latest: RouteComparisonResponse | null = null;
    let openRouteId: string | null = null;

    function renderRoute(): void {
        const route = latest?.routes.find(({ route_id: id }) => id === openRouteId);
        routeSection.hidden = !route;
        routeText.innerHTML = latest && route ? routeComparisonHtml(route, latest.is_weekend) : '';
    }

    return {
        update(comparison) {
            latest = comparison;
            const html = worseListHtml(comparison?.routes ?? []);
            worseSection.hidden = html === '';
            updateHtml(worseList, html);
            renderRoute();
        },
        showRoute(routeId) {
            openRouteId = routeId;
            renderRoute();
        },
    };
}
