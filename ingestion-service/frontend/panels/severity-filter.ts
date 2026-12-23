/**
 * Legend rows as toggle buttons: pressing one highlights its vehicles on the
 * map, pressing it again shows every vehicle.
 */

import { filterBySeverity, getActiveSeverityFilter } from '../map-logic.js';
import type { SeverityFilter } from '../map-logic.js';

function legendButtons(): HTMLButtonElement[] {
    return [...document.querySelectorAll<HTMLButtonElement>('.legend button[data-severity]')];
}

export function setSeverityFilter(filter: SeverityFilter | null): void {
    filterBySeverity(filter);
    for (const button of legendButtons()) {
        button.setAttribute('aria-pressed', String(button.dataset['severity'] === filter));
    }
}

export function initSeverityFilter(): void {
    for (const button of legendButtons()) {
        button.addEventListener('click', () => {
            // The markup and SEVERITIES are kept equal by map-panels.test.ts.
            const filter = button.dataset['severity'] as SeverityFilter;
            setSeverityFilter(getActiveSeverityFilter() === filter ? null : filter);
        });
    }
}
