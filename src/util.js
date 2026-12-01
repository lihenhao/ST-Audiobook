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

// Synchronous SHA-256 keeps message fingerprints stable even when Web Crypto is unavailable.
function sha256(text) {
    const bytes = new TextEncoder().encode(text);
    const words = [];
    for (let i = 0; i < bytes.length; i++) words[i >>> 2] = (words[i >>> 2] ?? 0) | bytes[i] << (24 - (i % 4) * 8);
    words[bytes.length >>> 2] = (words[bytes.length >>> 2] ?? 0) | 0x80 << (24 - (bytes.length % 4) * 8);
    const bitLength = bytes.length * 8;
    const end = (((bytes.length + 9 + 63) >>> 6) << 4) - 1;
    words[end - 1] = Math.floor(bitLength / 0x100000000);
    words[end] = bitLength >>> 0;
    const k = [0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
    let h = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
    const rotr = (x, n) => x >>> n | x << (32 - n);
    for (let base = 0; base <= end; base += 16) {
        const w = new Array(64);
        for (let i = 0; i < 16; i++) w[i] = words[base + i] ?? 0;
        for (let i = 16; i < 64; i++) {
            const a = w[i - 15], b = w[i - 2];
            const s0 = rotr(a, 7) ^ rotr(a, 18) ^ (a >>> 3);
            const s1 = rotr(b, 17) ^ rotr(b, 19) ^ (b >>> 10);
            w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
        }
        let [a,b,c,d,e,f,g,hh] = h;
        for (let i = 0; i < 64; i++) {
            const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
            const ch = (e & f) ^ (~e & g);
            const t1 = (hh + s1 + ch + k[i] + w[i]) >>> 0;
            const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const t2 = (s0 + maj) >>> 0;
            hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
        }
        h = h.map((v, i) => (v + [a,b,c,d,e,f,g,hh][i]) >>> 0);
    }
    return h.map(v => v.toString(16).padStart(8, '0')).join('');
}

/** Stable cryptographic fingerprint for text identity, not for authenticating secrets. */
export function hashText(str) {
    return sha256(String(str ?? ''));
}

/** Tiny event hub for the plugin's own events; SillyTavern's eventSource is only listened to. */
export function emitter() {
    const target = new EventTarget();
    return {
        on(type, fn) {
            const listener = e => fn(e.detail);
            target.addEventListener(type, listener);
            return () => target.removeEventListener(type, listener);
        },
        emit(type, detail) {
            target.dispatchEvent(new CustomEvent(type, { detail }));
        },
    };
}

/** "a, b，c" -> ['a', 'b', 'c'] */
export function splitList(value) {
    return String(value ?? '').split(/[,，、\s]+/).map(s => s.trim()).filter(Boolean);
}
