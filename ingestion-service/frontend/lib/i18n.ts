/**
 * Interface language.
 *
 * The English text is the key, so the code and the pages read normally and a
 * missing translation shows English instead of a code. The tests check that
 * every text has its Spanish version (tests/api/i18n.test.ts).
 */

import { SPANISH } from './spanish.js';

export type Language = 'en' | 'es';

const STORAGE_KEY = 'language';
const LOCALES: Record<Language, string> = { en: 'en-US', es: 'es-MX' };
/** Attributes with text for people. */
const TEXT_ATTRIBUTES = ['aria-label', 'placeholder', 'content'];

let language: Language = 'en';

export function setLanguage(next: Language): void {
    language = next;
}

/** For dates and numbers. */
export function locale(): string {
    return LOCALES[language];
}

function translate(text: string): string {
    return language === 'es' ? SPANISH[text] ?? text : text;
}

/** `{name}` in the text is replaced by the parameter with that name. */
export function t(text: string, params: Record<string, string | number> = {}): string {
    return translate(text).replace(/\{(\w+)\}/g, (match, name: string) => String(params[name] ?? match));
}

/** One line, as the keys are written. */
export function normalizeText(text: string): string {
    return text.replace(/\s+/g, ' ').trim();
}

/** Translates the static text of a page, whole elements first. */
export function translateElement(element: Element): void {
    for (const attribute of TEXT_ATTRIBUTES) {
        const value = element.getAttribute(attribute);
        if (value) element.setAttribute(attribute, translate(value));
    }
    const whole = SPANISH[normalizeText(element.innerHTML)];
    if (whole !== undefined) {
        // Written by us, like the page itself.
        if (language === 'es') element.innerHTML = whole;
        return;
    }
    for (const node of element.childNodes) {
        if (node.nodeType !== Node.TEXT_NODE || !node.nodeValue?.trim()) continue;
        const text = normalizeText(node.nodeValue);
        node.nodeValue = node.nodeValue.replace(node.nodeValue.trim(), () => translate(text));
    }
    for (const child of element.children) translateElement(child);
}

function storedLanguage(): Language | null {
    try {
        const stored = localStorage.getItem(STORAGE_KEY);
        return stored === 'en' || stored === 'es' ? stored : null;
    } catch {
        return null; // Storage can be blocked. The browser's language decides.
    }
}

function remember(next: Language): void {
    try {
        localStorage.setItem(STORAGE_KEY, next);
    } catch {
        // Without storage the choice cannot survive the reload.
    }
}

/** Call before anything draws text: the chosen language, or the browser's. */
export function initLanguage(): void {
    setLanguage(storedLanguage() ?? (navigator.language.toLowerCase().startsWith('es') ? 'es' : 'en'));
    document.documentElement.lang = language;
    translateElement(document.head);
    translateElement(document.body);

    const button = document.getElementById('language-switch');
    if (!button) return;
    const other: Language = language === 'en' ? 'es' : 'en';
    button.textContent = other === 'es' ? 'Español' : 'English';
    button.lang = other;
    button.addEventListener('click', () => {
        remember(other);
        // Every text on the page was drawn in the other language.
        location.reload();
    });
}
