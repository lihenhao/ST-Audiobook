import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test from 'node:test';
import { initSettings } from '../src/settings.js';
import { PROVIDERS } from '../src/tts/index.js';

const deferred = () => Promise.withResolvers();
let moduleId = 0;

async function fixture(t) {
    const savedHost = globalThis.SillyTavern;
    const originalMods = Object.fromEntries(Object.entries(PROVIDERS).map(([id, p]) => [id, p.mod]));
    const context = { extensionSettings: {}, saveSettingsDebounced() {} };
    const data = new Map();
    const calls = [];
    const hooks = {};
    const operations = { get: 0, set: 0, iterate: 0, clear: 0 };
    const storage = {
        async getItem(key) {
            operations.get++;
            const value = data.get(key) ?? null;
            await hooks.get?.(key);
            return value;
        },
        async setItem(key, value) {
            operations.set++;
            await hooks.set?.(key, value);
            data.set(key, value);
            return value;
        },
        async iterate(fn) {
            operations.iterate++;
            const snapshot = [...data];
            await hooks.iterate?.();
            for (const [key, value] of snapshot) fn(value, key);
        },
        async removeItem(key) { data.delete(key); },
        async clear() {
            operations.clear++;
            await hooks.clear?.();
            data.clear();
        },
    };
    globalThis.SillyTavern = {
        getContext: () => context,
        libs: { localforage: { createInstance: options => {
            assert.deepEqual(options, { name: 'ST-Audiobook', storeName: 'audio' });
            return storage;
        } } },
    };
    t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected network request'); });
    const settings = initSettings();
    const implementation = { synthesize: async () => new Blob(['audio'], { type: 'audio/mpeg' }) };
    for (const [provider, p] of Object.entries(PROVIDERS)) {
        p.mod = { synthesize: (cfg, apiKey, req) => {
            calls.push({ provider, cfg, apiKey, req });
            return implementation.synthesize(cfg, apiKey, req);
        } };
    }
    const cache = await import(`../src/audio-cache.js?test=${++moduleId}`);
    t.after(() => {
        globalThis.SillyTavern = savedHost;
        for (const [id, mod] of Object.entries(originalMods)) PROVIDERS[id].mod = mod;
    });
    const voice = { voice: 'test-voice' };
    const events = [];
    const unsubscribe = ['miss', 'ready'].map(type => cache.cacheBus.on(type, detail => events.push({ type, detail })));
    t.after(() => unsubscribe.forEach(off => off()));
    return { cache, settings, voice, calls, events, data, storage, operations, hooks, implementation };
}

// Timers are only a failure bound; progress/order comes from explicit deferred gates.
const options = { timeout: 5000 };

test('inspection requires every exact split chunk and never synthesizes or emits', options, async t => {
    const { cache, voice, calls, events, data, operations } = await fixture(t);
    const text = 'Hello!  你好🙂。'.repeat(40);
    const parts = cache.splitForSpeech(text);
    assert.ok(parts.length > 1);
    assert.equal(parts.join(''), text);
    assert.equal(await cache.hasCachedAudio('openai', text, voice), false);
    for (const part of parts.slice(0, -1)) await cache.audioFor('openai', part, voice);
    assert.equal(await cache.hasCachedAudio('openai', text, voice), false);
    await cache.audioFor('openai', parts.at(-1), voice);
    // A cached whole string is not a substitute for exact per-chunk entries.
    const unsplit = 'z'.repeat(700);
    await cache.audioFor('openai', unsplit, voice);
    assert.equal(await cache.hasCachedAudio('openai', unsplit, voice), false);
    const priorCalls = calls.length;
    events.length = 0;
    assert.equal(await cache.hasCachedAudio('openai', text, voice), true);
    assert.equal(await cache.hasCachedAudio('openai', ` ${text}`, voice), false);
    assert.equal(calls.length, priorCalls);
    assert.deepEqual(events, []);
    assert.equal(await cache.hasCachedAudio('openai', '', voice), false);
    assert.equal(await cache.hasCachedAudio('openai', ' \n\t', voice), false);
    assert.equal(await cache.hasCachedAudio('unknown', text, voice), false);
    assert.equal(await cache.hasCachedAudio('toString', text, voice), false);
    await cache.clearAudioCache();
    assert.equal(data.size, 0);
    assert.ok(operations.get > 0);
});

test('inspection finds IndexedDB blobs, rejects invalid records, and treats storage errors as misses', options, async t => {
    const { cache, voice, data, hooks, calls, events, operations } = await fixture(t);
    await cache.audioFor('openai', 'disk only', voice);
    await nextTurn();
    const [key, blob] = [...data][0];
    assert.ok(blob instanceof Blob);
    await cache.clearAudioCache();
    data.set(key, 'not audio');
    const priorCalls = calls.length;
    events.length = 0;
    assert.equal(await cache.hasCachedAudio('openai', 'disk only', voice), false);
    data.set(key, blob);
    assert.equal(await cache.hasCachedAudio('openai', 'disk only', voice), true);
    const reads = operations.get;
    assert.equal(await cache.hasCachedAudio('openai', 'disk only', voice), true);
    assert.equal(operations.get, reads, 'memory hits do not need IndexedDB');
    assert.equal(operations.iterate, 1, 'inspection does not initialize size accounting');
    await cache.clearAudioCache();
    hooks.get = () => { throw new Error('IndexedDB unavailable'); };
    assert.equal(await cache.hasCachedAudio('openai', 'disk only', voice), false);
    assert.equal(calls.length, priorCalls);
    assert.deepEqual(events, []);
});

test('identity retains provider, endpoint, model, format, latency, speed, voice and exact text', options, async t => {
    const { cache, voice, settings, calls } = await fixture(t);
    const text = ' Exact text。 ';
    await cache.audioFor('openai', text, voice);
    for (const [field, value] of Object.entries({
        baseUrl: 'https://different.invalid/v1', model: 'different-model', format: 'wav', latency: 'balanced', speed: 1.5,
    })) {
        const prior = settings.tts.openai[field];
        settings.tts.openai[field] = value;
        assert.equal(await cache.hasCachedAudio('openai', text, voice), false, field);
        settings.tts.openai[field] = prior;
    }
    assert.equal(await cache.hasCachedAudio('fish', text, voice), false);
    assert.equal(await cache.hasCachedAudio('openai', text, { voice: 'different-voice' }), false);
    assert.equal(await cache.hasCachedAudio('openai', text.trim(), voice), false);
    assert.equal(await cache.hasCachedAudio('openai', text, { ...voice, alias: 'display only', id: 'saved-voice' }), true);
    settings.tts.openai.transport = 'st-proxy';
    assert.equal(await cache.hasCachedAudio('openai', text, voice), true);
    assert.equal(calls.length, 1);
    await cache.clearAudioCache();
});

test('request and identity use one snapshot despite settings and voice edits during a read', options, async t => {
    const { cache, voice, settings, hooks, calls } = await fixture(t);
    const entered = deferred();
    const release = deferred();
    hooks.get = () => { entered.resolve(); return release.promise; };
    const originalConfig = { ...settings.tts.openai };
    const originalVoice = { ...voice };
    const result = cache.audioFor('openai', 'snapshot', voice);
    await entered.promise;
    Object.assign(settings.tts.openai, { model: 'new model', speed: 2 });
    voice.voice = 'new voice';
    release.resolve();
    await result;
    assert.deepEqual(calls[0].cfg, originalConfig);
    assert.equal(calls[0].req.voice, originalVoice.voice);
    assert.equal(calls[0].req.speed, originalConfig.speed);
    hooks.get = undefined;
    assert.equal(await cache.hasCachedAudio('openai', 'snapshot', voice), false);
    Object.assign(settings.tts.openai, originalConfig);
    assert.equal(await cache.hasCachedAudio('openai', 'snapshot', originalVoice), true);
    await cache.clearAudioCache();
});

test('miss/ready fire once per shared request; readiness and playback do not wait for persistence', options, async t => {
    const { cache, voice, calls, events, hooks, data, implementation } = await fixture(t);
    const synth = deferred();
    const started = deferred();
    const writeStarted = deferred();
    const persist = deferred();
    implementation.synthesize = () => { started.resolve(); return synth.promise; };
    hooks.set = () => { writeStarted.resolve(); return persist.promise; };
    const status = [];
    const off = cache.cacheBus.on('ready', () => status.push(cache.hasCachedAudio('openai', 'pending', voice)));
    t.after(off);
    const first = cache.audioFor('openai', 'pending', voice);
    const second = cache.audioFor('openai', 'pending', voice);
    await started.promise;
    assert.equal(calls.length, 1);
    assert.deepEqual(events, [{ type: 'miss', detail: { provider: 'openai' } }]);
    assert.equal(await cache.hasCachedAudio('openai', 'pending', voice), false);
    const blob = new Blob(['ready']);
    synth.resolve(blob);
    assert.equal(await first, blob);
    assert.equal(await second, blob);
    await writeStarted.promise;
    assert.equal(data.size, 0);
    assert.deepEqual(await Promise.all(status), [true]);
    assert.deepEqual(events, [
        { type: 'miss', detail: { provider: 'openai' } },
        { type: 'ready', detail: { provider: 'openai' } },
    ]);
    assert.equal(await cache.audioFor('openai', 'pending', voice), blob);
    assert.equal(events.length, 2);
    let unsubscribedCalls = 0;
    const stop = cache.cacheBus.on('ready', () => { unsubscribedCalls++; });
    stop();
    cache.cacheBus.emit('ready', { provider: 'openai' });
    assert.equal(unsubscribedCalls, 0);
    persist.resolve();
    await cache.clearAudioCache();
});

test('failed persistence leaves memory ready and does not poison later writes', options, async t => {
    const { cache, voice, hooks, events, data, operations } = await fixture(t);
    hooks.set = () => { throw new Error('quota exceeded'); };
    await cache.audioFor('openai', 'quota', voice);
    await nextTurn();
    assert.equal(data.size, 0);
    assert.equal(await cache.hasCachedAudio('openai', 'quota', voice), true);
    assert.equal(events.at(-1).type, 'ready');
    hooks.set = undefined;
    await cache.audioFor('openai', 'next write', voice);
    await nextTurn();
    assert.equal(operations.set, 2);
    assert.equal(data.size, 1);
    await cache.clearAudioCache();
});

test('failed and aborted synthesis never becomes ready and can be retried', options, async t => {
    const { cache, voice, implementation, events, calls } = await fixture(t);
    const failure = new Error('synthesis failed');
    implementation.synthesize = () => { throw failure; };
    await assert.rejects(cache.audioFor('openai', 'failure', voice), failure);
    assert.equal(await cache.hasCachedAudio('openai', 'failure', voice), false);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(cache.audioFor('openai', 'already aborted', voice, { signal: controller.signal }), { name: 'AbortError' });
    assert.equal(calls.length, 1);
    const started = deferred();
    const synth = deferred();
    const active = new AbortController();
    implementation.synthesize = () => { started.resolve(); return synth.promise; };
    const result = cache.audioFor('openai', 'late abort', voice, { signal: active.signal });
    await started.promise;
    active.abort();
    synth.resolve(new Blob(['late']));
    await assert.rejects(result, { name: 'AbortError' });
    assert.equal(await cache.hasCachedAudio('openai', 'late abort', voice), false);
    assert.deepEqual(events.map(e => e.type), ['miss', 'miss']);
    implementation.synthesize = async () => new Blob(['retry']);
    await cache.audioFor('openai', 'failure', voice);
    assert.deepEqual(events.map(e => e.type), ['miss', 'miss', 'miss', 'ready']);
    await cache.clearAudioCache();
});

test('different abort signals keep cancellation ownership separate', options, async t => {
    const { cache, voice, implementation, calls, events } = await fixture(t);
    const gates = [];
    implementation.synthesize = () => {
        const gate = deferred();
        gates.push(gate);
        return gate.promise;
    };
    const one = new AbortController();
    const two = new AbortController();
    const first = cache.audioFor('openai', 'ownership', voice, { signal: one.signal });
    const rejected = assert.rejects(first, { name: 'AbortError' });
    const second = cache.audioFor('openai', 'ownership', voice, { signal: two.signal });
    await nextTurn();
    assert.equal(calls.length, 2);
    one.abort();
    gates[0].resolve(new Blob(['aborted']));
    const blob = new Blob(['survives']);
    gates[1].resolve(blob);
    await rejected;
    assert.equal(await second, blob);
    assert.deepEqual(events.map(e => e.type), ['miss', 'miss', 'ready']);
    await cache.clearAudioCache();
});

test('late IndexedDB reads cannot erase a newer memory result or start duplicate synthesis', options, async t => {
    const { cache, voice, hooks, implementation, calls, data } = await fixture(t);
    const readStarted = deferred();
    const readRelease = deferred();
    const persist = deferred();
    let reads = 0;
    hooks.get = () => { if (++reads === 1) { readStarted.resolve(); return readRelease.promise; } };
    hooks.set = () => persist.promise;
    const stale = cache.audioFor('openai', 'read race', voice);
    await readStarted.promise;
    const blob = new Blob(['fresh']);
    implementation.synthesize = async () => blob;
    assert.equal(await cache.audioFor('openai', 'read race', voice), blob);
    assert.equal(data.size, 0);
    readRelease.resolve();
    assert.equal(await stale, blob);
    assert.equal(calls.length, 1);
    persist.resolve();
    await cache.clearAudioCache();
});

test('clear invalidates late synthesis and late read results without disrupting their callers', options, async t => {
    const { cache, voice, hooks, implementation, events, data, calls } = await fixture(t);
    const started = deferred();
    const release = deferred();
    implementation.synthesize = () => { started.resolve(); return release.promise; };
    const result = cache.audioFor('openai', 'clear synthesis', voice);
    await started.promise;
    await cache.clearAudioCache();
    const blob = new Blob(['old generation']);
    release.resolve(blob);
    assert.equal(await result, blob);
    assert.equal(await cache.hasCachedAudio('openai', 'clear synthesis', voice), false);
    assert.deepEqual(events.map(e => e.type), ['miss']);
    implementation.synthesize = async () => blob;
    await cache.audioFor('openai', 'clear read', voice);
    await nextTurn();
    const snapshot = [...data];
    await cache.clearAudioCache();
    for (const [key, value] of snapshot) data.set(key, value);
    const readStarted = deferred();
    const readRelease = deferred();
    hooks.get = () => { readStarted.resolve(); return readRelease.promise; };
    const inspection = cache.hasCachedAudio('openai', 'clear read', voice);
    await readStarted.promise;
    await cache.clearAudioCache();
    readRelease.resolve();
    assert.equal(await inspection, false);
    hooks.get = undefined;
    assert.equal(await cache.hasCachedAudio('openai', 'clear read', voice), false);
    assert.equal(calls.length, 2);
    assert.equal(data.size, 0);
});

test('clear waits behind old writes, then allows new-generation writes', options, async t => {
    const { cache, voice, hooks, data } = await fixture(t);
    const entered = deferred();
    const release = deferred();
    hooks.set = () => { entered.resolve(); return release.promise; };
    await cache.audioFor('openai', 'old write', voice);
    await entered.promise;
    const clear = cache.clearAudioCache();
    const fresh = cache.audioFor('openai', 'new write', voice);
    release.resolve();
    await clear;
    await fresh;
    await nextTurn();
    assert.equal(await cache.hasCachedAudio('openai', 'old write', voice), false);
    assert.equal(await cache.hasCachedAudio('openai', 'new write', voice), true);
    assert.equal(data.size, 1);
    assert.equal(await [...data.values()][0].text(), 'audio');
    await cache.clearAudioCache();
});
