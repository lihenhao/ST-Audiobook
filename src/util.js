export const EXT_NAME = 'ST-Audiobook';
export const SETTINGS_KEY = 'st_audiobook';

export function ctx() {
    return SillyTavern.getContext();
}

export function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason);
        const t = setTimeout(resolve, ms);
        signal?.addEventListener('abort', () => {
            clearTimeout(t);
            reject(signal.reason);
        }, { once: true });
    });
}

export function uuid() {
    if (globalThis.crypto?.randomUUID) {
        try {
            return crypto.randomUUID();
        } catch {
            // Not a secure context.
        }
    }
    const c = ctx();
    if (typeof c.uuidv4 === 'function') return c.uuidv4();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, ch => {
        const r = Math.random() * 16 | 0;
        return (ch === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
    });
}

/** Removes characters that commonly sneak in when a key is copied on a phone. */
export function cleanKey(value) {
    return String(value ?? '')
        .replace(/[\u200b-\u200f\u2028-\u202f\u2060\ufeff]/g, '')
        .trim()
        .replace(/^bearer\s+/i, '')
        .replace(/\s+/g, '');
}

export function maskKey(key) {
    return key ? `••••${key.slice(-4)}` : '';
}

/** Replaces every known key in a string so error text can be shown or logged safely. */
export function redact(text, keys) {
    let out = String(text ?? '');
    for (const k of keys) {
        if (k && k.length >= 6) out = out.split(k).join(maskKey(k));
    }
    return out;
}

export function clamp(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v));
}

export function isAbort(err) {
    return err?.kind === 'abort' || err?.name === 'AbortError';
}

export function toast(kind, message, title) {
    const fn = globalThis.toastr?.[kind];
    if (fn) fn(message, title ?? '有声书', { timeOut: kind === 'error' ? 8000 : 3500, escapeHtml: true });
}
