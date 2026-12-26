/**
 * Links to the cities that are live right now. Boston has its own page; the
 * rest come from the API, so a new city needs no change here. Hidden while
 * Boston is the only one.
 */

import type { FleetAgency } from '../../src/fleet/types.js';
import { fetchFleetAgencies } from '../lib/api.js';
import { escapeHtml } from '../lib/format.js';
import { t } from '../lib/i18n.js';

export function citySwitchHtml(agencies: FleetAgency[], currentPath: string): string {
    const pages = [
        { path: '/map', city: 'Boston' },
        ...agencies.map(({ agency_id, city }) => ({ path: `/map/${encodeURIComponent(agency_id)}`, city })),
    ];
    return pages.map(({ path, city }) => {
        const current = path === currentPath ? ' aria-current="page"' : '';
        return `<a href="${path}"${current}>${escapeHtml(t(city))}</a>`;
    }).join('');
}

export async function initCitySwitch(currentPath: string): Promise<void> {
    const nav = document.getElementById('city-switch');
    if (!nav) return;
    const { agencies } = await fetchFleetAgencies().catch(() => ({ agencies: [] }));
    nav.innerHTML = citySwitchHtml(agencies, currentPath);
    nav.hidden = agencies.length === 0 && currentPath === '/map';
}
