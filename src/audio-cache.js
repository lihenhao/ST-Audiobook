// Generated audio lives in its own IndexedDB store. Cache writes are best-effort.
import { getKey } from './keys.js';
import { getSettings } from './settings.js';
import { PROVIDERS } from './tts/index.js';
import { emitter, hashText } from './util.js';

const LIMIT = 100 * 1024 * 1024;
const MAX_TEXT = 300;
let db = null;
let sizeInit = null;
let totalSize = 0;
const memory = new Map();
const inFlight = new Map();
const entries = new Map();
let writes = Promise.resolve();
let clearing = Promise.resolve();
let generation = 0;

/** Plugin-local events: 'miss' starts synthesis; 'ready' makes audio available in memory.
 * Both carry only { provider }; 'invalidate' reports clear/eviction without exposing cache keys.
 * Inspect the caller's own exact text/voice with hasCachedAudio; events never prove a hit.
 */
export const cacheBus = emitter();

function store() {
    db ??= SillyTavern.libs.localforage.createInstance({ name: 'ST-Audiobook', storeName: 'audio' });
    return db;
}

function cacheKey(provider, text, voice, c) {
    return `${provider}.${hashText(JSON.stringify([provider, c.baseUrl ?? '', c.model, c.format ?? '', c.latency ?? '', c.speed, voice.voice, text]))}`;
}

/** Checks every exact speech chunk in memory/IndexedDB, without requesting audio. */
export async function hasCachedAudio(provider, text, voice) {
    const parts = splitForSpeech(text);
    if (!parts.length || !Object.hasOwn(PROVIDERS, provider)) return false;
    const cfg = { ...getSettings().tts[provider] };
    const version = generation;
    const keys = parts.map(part => cacheKey(provider, part, voice, cfg));
    const values = await Promise.all(keys.map(key => get(key, version)));
    return version === generation && values.every(Boolean);
}

function estimate(blob) {
    return Number(blob?.size) || 0;
}

async function initSizes() {
    if (sizeInit) return sizeInit;
    const version = generation;
    sizeInit = (async () => {
        await clearing;
        if (version !== generation) return;
        try {
            await store().iterate((blob, key) => {
                if (version !== generation) return;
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

async function trimCache(protectKey, version) {
    if (version !== generation) return;
    const size = entries.get(protectKey)?.size ?? 0;
    if (size > LIMIT) {
        try { await store().removeItem(protectKey); } catch { /* best effort */ }
        if (version !== generation) return;
        totalSize -= size;
        entries.delete(protectKey);
        cacheBus.emit('invalidate', { reason: 'evict' });
        return;
    }
    const ordered = [...entries.entries()].filter(([key]) => key !== protectKey).sort((a, b) => a[1].used - b[1].used);
    for (const [key, item] of ordered) {
        if (version !== generation || totalSize <= LIMIT) break;
        try { await store().removeItem(key); } catch { /* best effort */ }
        if (version !== generation) return;
        totalSize -= item.size;
        entries.delete(key);
        memory.delete(key);
        cacheBus.emit('invalidate', { reason: 'evict' });
    }
}

function touch(key, blob, version) {
    // Queue synchronously so clearAudioCache can order its clear after every older write.
    writes = writes.then(async () => {
        if (version !== generation) return;
        await initSizes();
        if (version !== generation) return;
        const prior = entries.get(key)?.size ?? 0;
        const size = estimate(blob);
        try {
            await store().setItem(key, blob);
            if (version !== generation) return;
            totalSize += size - prior;
            entries.set(key, { size, used: Date.now() });
            await trimCache(key, version);
        } catch {
            // The audio is already available in memory; persistence is optional.
        }
    }).catch(() => { /* A failed optional write must not block subsequent writes. */ });
}

async function get(key, version = generation) {
    if (version !== generation) return null;
    let blob = memory.get(key);
    if (!blob) {
        try {
            await clearing;
            if (version !== generation) return null;
            const stored = await store().getItem(key);
            if (version !== generation) return null;
            // Another request may have finished while IndexedDB was reading an older value.
            blob = memory.get(key) ?? (stored instanceof Blob ? stored : null);
        } catch {
            if (version !== generation) return null;
            blob = memory.get(key);
        }
    }
    if (!blob) return null;
    remember(key, blob);
    const item = entries.get(key);
    if (item) item.used = Date.now();
    return blob;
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

/** Coalesces concurrent synthesis for the same identity and AbortSignal. */
export async function audioFor(provider, text, voice, { signal, force = false } = {}) {
    if (!Object.hasOwn(PROVIDERS, provider)) throw new Error('未知的语音服务。');
    if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    // Snapshot both identity and request before any asynchronous cache reads.
    const cfg = { ...getSettings().tts[provider] };
    const choice = { voice: voice.voice };
    const key = cacheKey(provider, text, choice, cfg);
    const apiKey = getKey(provider);
    const synthesize = PROVIDERS[provider].mod.synthesize;
    const version = generation;
    const cached = force ? null : await get(key, version);
    if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    const available = !force && version === generation ? memory.get(key) ?? cached : null;
    if (available) return available;
    const shared = force ? null : inFlight.get(key);
    if (shared && shared.version === version && !shared.signal?.aborted && shared.signal === signal) return shared.request;
    const job = { signal, version, request: null };
    // Register before notifying listeners or calling a provider that may throw synchronously.
    job.request = Promise.resolve().then(() => {
        if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
        cacheBus.emit('miss', { provider });
        return synthesize(cfg, apiKey, { text, voice: choice.voice, speed: cfg.speed, signal });
    }).then(blob => {
        if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
        if (version === generation) {
            remember(key, blob);
            touch(key, blob, version);
            cacheBus.emit('ready', { provider });
        }
        return blob;
    }).finally(() => { if (inFlight.get(key) === job) inFlight.delete(key); });
    if (version === generation) inFlight.set(key, job);
    return job.request;
}

export async function clearAudioCache() {
    generation++;
    memory.clear();
    inFlight.clear();
    entries.clear();
    totalSize = 0;
    sizeInit = Promise.resolve();
    clearing = writes = writes.then(async () => {
        try { await store().clear(); } catch { /* The cache is optional. */ }
    });
    cacheBus.emit('invalidate', { reason: 'clear' });
    await clearing;
}

export async function cacheStats() {
    await initSizes();
    return { bytes: totalSize, entries: entries.size };
}
