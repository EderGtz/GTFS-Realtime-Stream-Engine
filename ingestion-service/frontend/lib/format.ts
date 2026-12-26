/** Display formatters shared across the frontend. */

import { t } from './i18n.js';

/**
 * Human-readable duration from seconds: "0s", "45s", "2m", "1m 30s".
 * The absolute value is formatted. Rounding happens before the split into
 * minutes, otherwise 119.6 reads as "1m 60s".
 */
export function formatSeconds(seconds: number): string {
    const total = Math.round(Math.abs(seconds));
    if (total < 60) return `${total}s`;
    const min = Math.floor(total / 60);
    const sec = total % 60;
    return sec > 0 ? `${min}m ${sec}s` : `${min}m`;
}

/** Trim the trailing '.0' from whole-number percentages ("82.5" / "82"). */
export function formatPct(value: number): string {
    return String(Math.round(value * 10) / 10);
}

/** Age label for the data-freshness indicator: "just now", "45s", "1m 30s". */
export function formatAge(ms: number): string {
    if (ms < 1000) return t('just now');

    const totalSec = Math.floor(ms / 1000);
    if (totalSec < 60) return `${totalSec}s`;

    const min = Math.floor(totalSec / 60);
    if (min < 60) return `${min}m ${totalSec % 60}s`;
    return `${Math.floor(min / 60)}h ${min % 60}m`;
}

const HTML_ENTITIES: Record<string, string> = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
};

/**
 * Escape a value for interpolation into HTML text or a quoted attribute.
 * Route names, IDs and error messages come from the feed, the API or the user.
 */
export function escapeHtml(value: string): string {
    return value.replace(/[&<>"']/g, (char) => HTML_ENTITIES[char] ?? char);
}
