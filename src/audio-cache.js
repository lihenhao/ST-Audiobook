// Generated audio lives in its own IndexedDB store. Cache writes are best-effort.
import { getKey } from './keys.js';
import { getSettings } from './settings.js';
import { PROVIDERS } from './tts/index.js';
import { hashText } from './util.js';

const LIMIT = 100 * 1024 * 1024;
const MAX_TEXT = 300;
let db = null;
let sizeInit = null;
let totalSize = 0;
const memory = new Map();
const inFlight = new Map();
const entries = new Map();
let writes = Promise.resolve();

function store() {
    db ??= SillyTavern.libs.localforage.createInstance({ name: 'ST-Audiobook', storeName: 'audio' });
    return db;
}

function cacheKey(provider, text, voice) {
    const c = getSettings().tts[provider];
    return `${provider}.${hashText(JSON.stringify([provider, c.baseUrl ?? '', c.model, c.format ?? '', c.latency ?? '', c.speed, voice.voice, text]))}`;
}

function estimate(blob) {
    return Number(blob?.size) || 0;
}

async function initSizes() {
    if (sizeInit) return sizeInit;
    sizeInit = (async () => {
        try {
            await store().iterate((blob, key) => {
                const size = estimate(blob);
                entries.set(key, { size, used: Date.now() });
                totalSize += size;
            });
        } catch {
            // Playback does not depend on IndexedDB being available.
        }
    })();
    return sizeInit;
}

function remember(key, blob) {
    memory.delete(key);
    memory.set(key, blob);
    if (memory.size > 12) memory.delete(memory.keys().next().value);
}

async function trimCache(protectKey) {
    await initSizes();
    const size = entries.get(protectKey)?.size ?? 0;
    if (size > LIMIT) {
        try { await store().removeItem(protectKey); } catch { /* best effort */ }
        totalSize -= size;
        entries.delete(protectKey);
        return;
    }
    const ordered = [...entries.entries()].filter(([key]) => key !== protectKey).sort((a, b) => a[1].used - b[1].used);
    for (const [key, item] of ordered) {
        if (totalSize <= LIMIT) break;
        try { await store().removeItem(key); } catch { /* best effort */ }
        totalSize -= item.size;
        entries.delete(key);
        memory.delete(key);
    }
}

async function touch(key, blob) {
    await initSizes();
    writes = writes.then(async () => {
        const prior = entries.get(key)?.size ?? 0;
        const size = estimate(blob);
        try {
            await store().setItem(key, blob);
            totalSize += size - prior;
            entries.set(key, { size, used: Date.now() });
            await trimCache(key);
        } catch {
            // The audio is already available in memory; persistence is optional.
        }
    });
    await writes;
}

async function get(key) {
    if (memory.has(key)) {
        const blob = memory.get(key);
        remember(key, blob);
        const item = entries.get(key);
        if (item) item.used = Date.now();
        return blob;
    }
    try {
        const blob = await store().getItem(key);
        if (blob instanceof Blob) {
            remember(key, blob);
            await initSizes();
            const item = entries.get(key);
            if (item) item.used = Date.now();
            return blob;
        }
    } catch {
        // Cache miss.
    }
    return null;
}

function graphemes(text) {
    if (globalThis.Intl?.Segmenter) {
        return [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)].map(x => x.segment);
    }
    return Array.from(text);
}

/** Splits text without dropping whitespace or punctuation; chunks stay within the limit. */
export function splitForSpeech(text, limit = MAX_TEXT) {
    const src = String(text ?? '');
    if (!src.trim()) return [];
    const max = Math.max(1, Math.floor(Number(limit) || MAX_TEXT));
    const parts = graphemes(src);
    const chunks = [];
    let from = 0;
    while (from < parts.length) {
        let end = from;
        let length = 0;
        let sentenceEnd = -1;
        let spaceEnd = -1;
        while (end < parts.length && length + parts[end].length <= max) {
            length += parts[end].length;
            const g = parts[end];
            if (/[。！？.!?\n]/u.test(g)) sentenceEnd = end + 1;
            if (/\s/u.test(g)) spaceEnd = end + 1;
            end++;
        }
        if (end === from) end++;
        if (end < parts.length && sentenceEnd > from) end = sentenceEnd;
        else if (end < parts.length && spaceEnd > from) end = spaceEnd;
        chunks.push(parts.slice(from, end).join(''));
        from = end;
    }
    return chunks;
}

/** Coalesces concurrent synthesis for the same provider, voice and exact text. */
export async function audioFor(provider, text, voice, { signal } = {}) {
    if (!PROVIDERS[provider]) throw new Error('未知的语音服务。');
    if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    const key = cacheKey(provider, text, voice);
    const cached = await get(key);
    if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    if (cached) return cached;
    const shared = inFlight.get(key);
    if (shared && !shared.signal?.aborted && shared.signal === signal) return shared.request;
    const cfg = { ...getSettings().tts[provider] };
    const job = { signal, request: null };
    job.request = PROVIDERS[provider].mod.synthesize(cfg, getKey(provider), {
        text,
        voice: voice.voice,
        speed: cfg.speed,
        signal,
    }).then(async blob => {
        if (signal?.aborted) throw signal.reason;
        remember(key, blob);
        await touch(key, blob);
        return blob;
    }).finally(() => { if (inFlight.get(key) === job) inFlight.delete(key); });
    inFlight.set(key, job);
    return job.request;
}

export async function clearAudioCache() {
    memory.clear();
    entries.clear();
    totalSize = 0;
    sizeInit = Promise.resolve();
    try { await store().clear(); } catch { /* The cache is optional. */ }
}

export async function cacheStats() {
    await initSizes();
    return { bytes: totalSize, entries: entries.size };
}
