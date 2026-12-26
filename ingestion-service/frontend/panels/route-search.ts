/**
 * Route view: search, live figures for one route and its punctuality history.
 *
 * WHAT THIS FILE OWNS:
 *   - the search form and its messages
 *   - switching the sidebar between the overview and one route
 *   - the history section (range buttons, chart, summary)
 *
 * The open route and the map filter are one state: opening a route dims the
 * others, going back restores them.
 */

import type { RouteHistoryResponse, RoutePerformanceResponse } from '../../src/api/types.js';
import { drawChart } from '../charts/history-chart.js';
import { ApiError, fetchRouteHistory, fetchRoutePerformance } from '../lib/api.js';
import { mustGetElement } from '../lib/dom.js';
import { escapeHtml, formatPct, formatSeconds } from '../lib/format.js';
import { locale, t } from '../lib/i18n.js';
import { summarizeHistory, type HistorySummary } from '../lib/history-summary.js';
import { filterByRoute } from '../map-logic.js';

/** Route IDs the API accepts. */
const VALID_ROUTE = /^[A-Za-z0-9-]+$/;

const DEFAULT_HISTORY_DAYS = 7;

export interface RouteView {
    open(routeId: string): Promise<void>;
    close(): void;
    /** Reload the live figures of the open route, if any. */
    refresh(): Promise<void>;
}

interface RouteViewOptions {
    /** Called with the canonical ID once a route is on screen. */
    onOpen(routeId: string): void;
    onClose(): void;
}

function row(label: string, value: string): string {
    return `<div><dt>${label}</dt><dd>${escapeHtml(value)}</dd></div>`;
}

export function searchErrorMessage(err: unknown): string {
    if (!(err instanceof ApiError)) return t('Could not reach the server. Check your connection and try again.');
    if (err.status === 400) return t('Route IDs use only letters, numbers and hyphens, like 28 or Green-D.');
    if (err.status === 404) return t('No route has that ID. Try 1, 28, Red or Green-D. Vehicle numbers do not work here.');
    if (err.status === 429) return t('Too many requests. Wait a minute and try again.');
    return t('The server failed to answer (HTTP {status}). Try again in a moment.', { status: err.status });
}

export function liveFiguresHtml(data: RoutePerformanceResponse): string {
    const { deviation, bunching } = data;
    if (deviation.count === 0 && bunching.active_events === 0) {
        return `<p class="empty-note">${t('No vehicle on this route reached a stop in the last 3 minutes.')}</p>`;
    }
    // The API measures stop events and absolute deviations: a bus that makes
    // three stops counts three times, and early counts the same as late.
    const punctuality = deviation.count === 0 ? '' : [
        row(t('Stops on time'), t('{percent}% of {count}', { percent: formatPct(deviation.vehicles_on_time_pct), count: deviation.count })),
        row(t('Average gap'), formatSeconds(deviation.avg_seconds)),
        row(t('95% are within'), formatSeconds(deviation.p95_seconds)),
        row(t('Largest gap'), formatSeconds(deviation.max_seconds)),
    ].join('');
    const count = bunching.active_events;
    const pairs = row(t('Bunched pairs'), bunching.worst_distance_meters === null
        ? String(count)
        : t('{count}, closest {distance} m', { count, distance: Math.round(bunching.worst_distance_meters) }));
    return `<dl class="facts">${punctuality}${pairs}</dl>`;
}

/** "Mon 21, 2 AM" in the viewer's time zone, like the chart's axis. */
function hourLabel(isoTime: string): string {
    const time = new Date(isoTime);
    const weekday = time.toLocaleString(locale(), { weekday: 'short' });
    const hour = time.toLocaleString(locale(), { hour: 'numeric' });
    return `${weekday} ${time.getDate()}, ${hour}`;
}

/** Hours from before the timetable was used only have the count of close pairs. */
function bunchingRows({ headway, bunchingEvents }: HistorySummary): string {
    if (!headway) return row(t('Bunching events'), bunchingEvents.toLocaleString(locale()));
    return row(t('Bunched at stops'), `${formatPct(headway.bunchedPct)}%`)
        + row(t('After a long gap'), `${formatPct(headway.gappedPct)}%`);
}

export function historySummaryHtml(data: RouteHistoryResponse): string {
    const summary = summarizeHistory(data.data_points);
    if (!summary) return `<p class="empty-note">${t('This route had no service in this range.')}</p>`;
    return `<dl class="facts">
        ${row(t('Stops on time'), `${formatPct(summary.onTimePct)}%`)}
        ${row(t('Average gap'), formatSeconds(summary.avgDeviationSeconds))}
        ${row(t('Worst hour'), t('{percent}% on {time}', { percent: formatPct(summary.worstHour.on_time_pct), time: hourLabel(summary.worstHour.hour) }))}
        ${bunchingRows(summary)}
    </dl>`;
}

/** Wire up the route view. All elements are static markup in map.html. */
export function initRouteSearch(options: RouteViewOptions): RouteView {
    const form = mustGetElement<HTMLFormElement>('route-search-form');
    const input = mustGetElement<HTMLInputElement>('route-search-input');
    const message = mustGetElement<HTMLElement>('route-search-message');
    const overview = mustGetElement<HTMLElement>('overview');
    const view = mustGetElement<HTMLElement>('route-view');
    const back = mustGetElement<HTMLButtonElement>('route-back');
    const idBadge = mustGetElement<HTMLElement>('route-id');
    const title = mustGetElement<HTMLElement>('route-title');
    const live = mustGetElement<HTMLElement>('route-live');
    const chartWrap = mustGetElement<HTMLElement>('history-chart-wrap');
    const historyMessage = mustGetElement<HTMLElement>('history-message');
    const historySummary = mustGetElement<HTMLElement>('history-summary');
    const chip = mustGetElement<HTMLButtonElement>('route-chip');
    const chipId = mustGetElement<HTMLElement>('route-chip-id');
    const dayButtons = [...view.querySelectorAll<HTMLButtonElement>('[data-days]')];

    let openRouteId: string | null = null;
    let openRouteName: string | null = null;
    let historyDays = DEFAULT_HISTORY_DAYS;
    // Each request takes a number; an answer that is no longer the newest is
    // dropped, so a slow response cannot overwrite the route or range on screen.
    let searchRequest = 0;
    let historyRequest = 0;

    function showMessage(text: string, isError: boolean): void {
        message.textContent = text;
        message.classList.toggle('is-error', isError);
        input.setAttribute('aria-invalid', String(isError));
    }

    function renderRoute(data: RoutePerformanceResponse): void {
        idBadge.textContent = data.route_id;
        // The API only knows the name while the route has recent stops.
        openRouteName = data.route_long_name ?? openRouteName;
        title.textContent = openRouteName ?? t('Route {route}', { route: data.route_id });
        live.innerHTML = liveFiguresHtml(data);
    }

    async function loadHistory(routeId: string): Promise<void> {
        const request = ++historyRequest;
        for (const button of dayButtons) {
            button.setAttribute('aria-pressed', String(Number(button.dataset['days']) === historyDays));
        }
        historyMessage.textContent = t('Loading history');
        historySummary.innerHTML = '';
        chartWrap.hidden = true;

        try {
            const data = await fetchRouteHistory(routeId, historyDays);
            if (request !== historyRequest) return;
            renderHistory(data);
        } catch (err) {
            if (request !== historyRequest) return;
            historyMessage.textContent = err instanceof ApiError
                ? t('History did not load (HTTP {status}). Pick a range to try again.', { status: err.status })
                : t('History did not load. Pick a range to try again.');
        }
    }

    function renderHistory(data: RouteHistoryResponse): void {
        if (data.data_points.length === 0) {
            historyMessage.textContent = t('No history for this range yet. The pipeline adds one point per hour.');
            return;
        }
        historyMessage.textContent = '';
        historySummary.innerHTML = historySummaryHtml(data);
        chartWrap.hidden = false;
        drawChart('history-chart', data.data_points, historyDays);
    }

    async function open(query: string): Promise<void> {
        const routeId = query.trim();
        if (!routeId) return;
        if (!VALID_ROUTE.test(routeId)) {
            showMessage(searchErrorMessage(new ApiError(400)), true);
            return;
        }

        const request = ++searchRequest;
        showMessage(t('Searching'), false);
        try {
            const data = await fetchRoutePerformance(routeId);
            if (request !== searchRequest) return;
            showMessage('', false);
            show(data);
        } catch (err) {
            if (request !== searchRequest) return;
            showMessage(searchErrorMessage(err), true);
            message.scrollIntoView({ block: 'nearest' });
        }
    }

    function show(data: RoutePerformanceResponse): void {
        openRouteId = data.route_id;
        openRouteName = null;
        renderRoute(data);
        overview.hidden = true;
        view.hidden = false;
        chipId.textContent = data.route_id;
        chip.hidden = false;
        input.value = '';
        filterByRoute(data.route_id);
        options.onOpen(data.route_id);
        title.focus({ preventScroll: true });
        view.scrollIntoView({ block: 'start' });
        void loadHistory(data.route_id);
    }

    function close(): void {
        if (openRouteId === null) return;
        openRouteId = null;
        searchRequest++;
        historyRequest++;
        view.hidden = true;
        overview.hidden = false;
        chip.hidden = true;
        filterByRoute(null);
        options.onClose();
        mustGetElement<HTMLElement>('sidebar').scrollTop = 0;
        showMessage('', false);
        // In a collapsed sheet the input is hidden and cannot take focus.
        const isInputHidden = getComputedStyle(input).visibility === 'hidden';
        (isInputHidden ? mustGetElement<HTMLElement>('sheet-toggle') : input).focus({ preventScroll: true });
    }

    async function refresh(): Promise<void> {
        const routeId = openRouteId;
        if (routeId === null) return;
        try {
            const data = await fetchRoutePerformance(routeId);
            if (openRouteId === routeId) renderRoute(data);
        } catch {
            // The freshness line already reports connection problems. Keeping
            // the last figures is better than replacing them with an error.
        }
    }

    form.addEventListener('submit', (event) => {
        event.preventDefault();
        void open(input.value);
    });
    back.addEventListener('click', close);
    chip.addEventListener('click', close);
    view.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') close();
    });
    for (const button of dayButtons) {
        button.addEventListener('click', () => {
            historyDays = Number(button.dataset['days']);
            if (openRouteId !== null) void loadHistory(openRouteId);
        });
    }

    return { open, close, refresh };
}
