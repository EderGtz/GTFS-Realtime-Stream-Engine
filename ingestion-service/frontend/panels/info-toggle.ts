/**
 * "What are you looking at?" dialog. The native modal <dialog> provides the
 * focus trap, Escape and focus return.
 */

import { mustGetElement } from '../lib/dom.js';

export function initInfoToggle(): void {
    const toggle = mustGetElement<HTMLButtonElement>('info-toggle');
    const panel = mustGetElement<HTMLDialogElement>('info-panel');
    const close = mustGetElement<HTMLButtonElement>('info-close');

    toggle.addEventListener('click', () => { panel.showModal(); });
    close.addEventListener('click', () => { panel.close(); });

    // The dialog's padding lives on its inner element, so a click whose
    // target is the dialog itself landed on the backdrop.
    panel.addEventListener('click', (event) => {
        if (event.target === panel) panel.close();
    });
}
