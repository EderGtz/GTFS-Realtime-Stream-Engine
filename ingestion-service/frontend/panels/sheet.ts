/**
 * On narrow screens the sidebar becomes a bottom sheet. Collapsed, it shows
 * the headline and the compact legend; expanded, everything else. On wide
 * screens map.css ignores the expanded state.
 */

import { mustGetElement } from '../lib/dom.js';
import { t } from '../lib/i18n.js';

export function setSheetExpanded(expanded: boolean): void {
    const sidebar = mustGetElement<HTMLElement>('sidebar');
    const toggle = mustGetElement<HTMLButtonElement>('sheet-toggle');
    sidebar.classList.toggle('is-expanded', expanded);
    toggle.setAttribute('aria-expanded', String(expanded));
    toggle.setAttribute('aria-label', expanded ? t('Show less') : t('Show details'));
    if (!expanded) sidebar.scrollTop = 0;
}

export function initSheet(): void {
    const sidebar = mustGetElement<HTMLElement>('sidebar');
    const toggle = mustGetElement<HTMLButtonElement>('sheet-toggle');

    toggle.addEventListener('click', () => {
        setSheetExpanded(!sidebar.classList.contains('is-expanded'));
    });
}
