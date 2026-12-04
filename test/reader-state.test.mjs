import assert from 'node:assert/strict';
import test from 'node:test';
import { readerBus, readMessage, readingState, isReading, stopReading, togglePause, clearRecentPlayback, recentPlayback } from '../src/reader.js';
import { initSettings } from '../src/settings.js';
import { PROVIDERS } from '../src/tts/index.js';
import { mountFloat, setFabStatus, setFabTapStatus, setFabVisible } from '../src/ui/float.js';

const stores = new Map();
const context = {
    extensionSettings: {}, name1: 'Player', characterId: '0', characters: [{ name: 'Hero', avatar: 'reader-state.png' }],
    chat: [], getCurrentChatId: () => 'reader-state', saveSettingsDebounced() {},
    ChatCompletionService: { processRequest: (...args) => analyze(...args) },
};
let analyze;
let cacheRead;
let sequence = 0;
globalThis.SillyTavern = {
    getContext: () => context,
    libs: { localforage: { createInstance({ storeName }) {
        if (!stores.has(storeName)) stores.set(storeName, new Map());
        const values = stores.get(storeName);
        return {
            async getItem(key) {
                if (storeName === 'audio' && cacheRead) await cacheRead();
                return structuredClone(values.get(key) ?? null);
            },
            async setItem(key, value) { values.set(key, structuredClone(value)); },
            async removeItem(key) { values.delete(key); },
            async clear() { values.clear(); },
            async iterate(visit) { for (const [key, value] of values) visit(value, key); },
        };
    } } },
};
const settings = initSettings();
const readingDefaults = structuredClone(settings.reading);
const playback = [];
class TestAudio {
    constructor() { this.paused = true; }
    play() {
        if (!this.onended) return Promise.resolve(); // Gesture unlock.
        const start = Promise.withResolvers();
        playback.push({ audio: this, start });
        return start.promise.then(() => { this.paused = false; });
    }
    pause() { this.paused = true; }
    load() {}
    removeAttribute() { this.src = ''; }
}
globalThis.Audio = TestAudio;
const flush = () => new Promise(resolve => setImmediate(resolve));
async function until(predicate) {
    for (let i = 0; i < 60 && !predicate(); i++) await flush();
    assert.ok(predicate(), 'expected state was reached');
}
function tap(sentence = 'First sentence.', extra = {}) {
    return { tapId: `tap-${++sequence}`, line: 1, sentence, sentenceStart: 0, sentenceEnd: sentence.length, unitIndex: 0, mode: 'audiobook', ...extra };
}
function fixture(t) {
    stopReading();
    clearRecentPlayback();
    cacheRead = null;
    playback.length = 0;
    Object.assign(settings.reading, structuredClone(readingDefaults), { mode: 'audiobook' });
    Object.assign(settings.analysis, { method: 'rules', url: 'https://example.invalid/v1', model: 'reader-state' });
    settings.tts.active = 'openai';
    settings.tts.openai.voice = `state-voice-${++sequence}`;
    context.chat = [{ name: 'Hero', mes: 'First sentence. Second sentence.', swipe_id: 0 }];
    const states = [], taps = [], requests = [], timers = [];
    let now = 10000;
    const off = [readerBus.on('state', value => states.push(value)), readerBus.on('tap', value => taps.push(value))];
    t.mock.method(Date, 'now', () => now);
    t.mock.method(globalThis, 'setInterval', fn => { const timer = { fn }; timers.push(timer); return timer; });
    t.mock.method(globalThis, 'clearInterval', timer => { if (timer) timer.cleared = true; });
    const prior = PROVIDERS.openai.mod;
    PROVIDERS.openai.mod = { ...prior, async synthesize(cfg, key, request) { requests.push(request); return new Blob(['audio']); } };
    t.after(() => { stopReading(); off.forEach(fn => fn()); PROVIDERS.openai.mod = prior; cacheRead = null; });
    return {
        states, taps, requests, timers,
        advance(ms) { now += ms; timers.filter(timer => !timer.cleared).forEach(timer => timer.fn()); },
        synthesize(fn) { PROVIDERS.openai.mod.synthesize = async (cfg, key, request) => { requests.push(request); return fn(request); }; },
    };
}

test('same pending sentence reuses one task; playback starts only after play resolves; playing re-tap stops', async t => {
    const f = fixture(t);
    const pending = Promise.withResolvers();
    f.synthesize(() => pending.promise);
    const options = tap();
    const first = readMessage(0, options);
    await until(() => f.requests.length === 1);
    const startedAt = readingState().startedAt;
    f.advance(2300);
    const repeated = readMessage(0, { ...options, tapId: 'new-gesture', tapX: 80 });
    assert.equal(repeated, first);
    assert.equal(readingState().taskId, options.tapId);
    assert.equal(readingState().startedAt, startedAt);
    assert.equal(readingState().waitMs, 2300);
    assert.equal(readingState().retrying, null);
    assert.equal(readingState().attempt, 1);
    assert.equal(f.requests.length, 1);
    pending.resolve(new Blob(['audio']));
    await until(() => playback.length === 1);
    assert.equal(readingState().state, 'starting');
    assert.equal(recentPlayback(), null);
    f.advance(700);
    playback[0].start.resolve();
    await until(() => readingState().state === 'playing');
    assert.equal(readingState().waitMs, 3000);
    assert.equal(recentPlayback().sample, options.sentence);
    assert.equal(readMessage(0, { ...options, tapId: 'stop-gesture' }), first);
    assert.equal(isReading(), false);
    assert.equal(f.taps.at(-1).state, 'stopped');
    await first;
    assert.ok(f.timers[0].cleared);
});

test('changing sentence during cache lookup prevents old synthesis and stale status', async t => {
    const f = fixture(t);
    const gate = Promise.withResolvers();
    cacheRead = () => { cacheRead = null; return gate.promise; };
    const first = readMessage(0, tap());
    await until(() => readingState().state === 'checking-cache');
    const secondOptions = tap('Second sentence.', { sentenceStart: 16, sentenceEnd: 32 });
    const second = readMessage(0, secondOptions);
    await until(() => playback.length === 1);
    const boundary = f.states.length;
    gate.resolve();
    await first;
    await flush();
    assert.deepEqual(f.requests.map(request => request.text), ['Second sentence.']);
    assert.ok(f.states.slice(boundary).every(value => !value.tapId || value.tapId === secondOptions.tapId));
    stopReading();
    await second;
});

test('changing message aborts pending synthesis; its late error cannot replace the new task', async t => {
    const f = fixture(t);
    const old = Promise.withResolvers();
    f.synthesize(request => request.text === 'First sentence.' ? old.promise : new Blob(['new']));
    const first = readMessage(0, tap());
    await until(() => f.requests.length === 1);
    context.chat.push({ name: 'Hero', mes: 'Other message.', swipe_id: 0 });
    const options = tap('Other message.');
    const second = readMessage(1, options);
    await until(() => playback.length === 1);
    assert.equal(f.requests[0].signal.aborted, true);
    const boundary = f.states.length;
    old.reject(new Error('obsolete provider failure'));
    await first;
    assert.equal(readingState().taskId, options.tapId);
    assert.ok(f.states.slice(boundary).every(value => value.state !== 'failed'));
    stopReading();
    await second;
});

test('message mutation cancels active playback and clears its timer without a host event', async t => {
    const f = fixture(t);
    const task = readMessage(0, tap());
    await until(() => playback.length === 1);
    playback[0].start.resolve();
    await until(() => readingState().state === 'playing');
    context.chat[0].swipe_id++;
    f.advance(1000);
    await task;
    assert.equal(isReading(), false);
    assert.equal(readingState().state, 'idle');
    assert.equal(f.taps.at(-1).state, 'cancelled');
    assert.equal(playback[0].audio.paused, true);
    assert.equal(recentPlayback(), null);
    assert.ok(f.timers[0].cleared);
});

test('pause during synthesis persists across awaits; resume releases playback; controls are task guarded', async t => {
    const f = fixture(t);
    const pending = Promise.withResolvers();
    f.synthesize(() => pending.promise);
    const options = tap();
    const task = readMessage(0, options);
    await until(() => f.requests.length === 1);
    f.advance(2000);
    readerBus.emit('control', { taskId: options.tapId, action: 'pause' });
    assert.equal(readingState().state, 'paused');
    f.advance(4000);
    assert.equal(readingState().waitMs, 2000);
    pending.resolve(new Blob(['audio']));
    await flush();
    assert.equal(playback.length, 0);
    assert.equal(readingState().state, 'paused');
    readerBus.emit('control', { taskId: 'obsolete', action: 'stop' });
    assert.equal(isReading(), true);
    readerBus.emit('control', { taskId: options.tapId, action: 'pause' });
    await until(() => playback.length === 1);
    playback[0].start.resolve();
    await until(() => readingState().state === 'playing');
    togglePause();
    assert.equal(readingState().state, 'paused');
    assert.equal(playback[0].audio.paused, true);
    readerBus.emit('control', { taskId: options.tapId, action: 'stop' });
    await task;
    assert.equal(f.taps.at(-1).state, 'stopped');
});

test('pause while play is unresolved remains paused when the start callback arrives', async t => {
    fixture(t);
    const task = readMessage(0, tap());
    await until(() => playback.length === 1);
    togglePause();
    playback[0].start.resolve();
    await flush();
    assert.equal(readingState().state, 'paused');
    assert.equal(playback[0].audio.paused, true);
    stopReading();
    await task;
});

test('cancel during analysis reuses the pending task and never synthesizes after completion', async t => {
    const f = fixture(t);
    settings.analysis.method = 'ai';
    const response = Promise.withResolvers();
    let entered = false;
    analyze = () => { entered = true; return response.promise; };
    const options = tap();
    const task = readMessage(0, options);
    await until(() => entered);
    assert.equal(readMessage(0, { ...options, tapId: 'again' }), task);
    togglePause();
    assert.equal(readingState().state, 'paused');
    readerBus.emit('control', { taskId: options.tapId, action: 'stop' });
    response.resolve({ content: '1|N|-|-' });
    await task;
    assert.equal(f.requests.length, 0);
    assert.equal(f.taps.at(-1).state, 'cancelled');
    assert.equal(readingState().state, 'idle');
});

test('blocked playback fails without announcing playing, and explicit retry increments attempt', async t => {
    const f = fixture(t);
    const options = tap();
    const task = readMessage(0, options);
    await until(() => playback.length === 1);
    playback[0].start.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
    assert.equal(await task, false);
    assert.equal(f.states.some(value => value.state === 'playing'), false);
    assert.equal(f.taps.at(-1).state, 'failed');
    assert.match(f.taps.at(-1).message, /自动播放/);
    assert.equal(recentPlayback(), null);
    const retry = readMessage(0, { ...options, tapId: 'retry' });
    assert.equal(readingState().attempt, 2);
    await until(() => playback.length === 2);
    assert.ok(f.states.some(value => value.state === 'cached' && value.attempt === 2));
    stopReading();
    await retry;
});

test('provider failure is reported, and an ended sentence emits finished with idle cleanup', async t => {
    const f = fixture(t);
    f.synthesize(() => { throw new Error('provider unavailable'); });
    assert.equal(await readMessage(0, tap()), false);
    assert.equal(f.taps.at(-1).state, 'failed');
    assert.match(f.taps.at(-1).message, /provider unavailable/);
    f.synthesize(() => new Blob(['audio']));
    const task = readMessage(0, tap());
    await until(() => playback.length === 1);
    playback[0].start.resolve();
    await until(() => readingState().state === 'playing');
    playback[0].audio.onended();
    assert.equal(await task, true);
    assert.equal(f.taps.at(-1).state, 'finished');
    assert.equal(readingState().state, 'idle');
    assert.equal(isReading(), false);
    assert.ok(f.timers.every(timer => timer.cleared));
});

test('replay and regenerate controls restart an active sentence without leaving old audio running', async t => {
    const f = fixture(t);
    const first = readMessage(0, tap());
    await until(() => playback.length === 1);
    playback[0].start.resolve();
    await until(() => readingState().state === 'playing');

    const playing = readingState();
    readerBus.emit('control', { ...playing, action: 'replay' });
    await until(() => playback.length === 2);
    assert.equal(playback[0].audio.paused, true);
    assert.equal(f.requests.length, 1);
    assert.notEqual(readingState().taskId, playing.taskId);
    playback[1].start.resolve();
    await until(() => readingState().state === 'playing');

    const replaying = readingState();
    readerBus.emit('control', { ...replaying, action: 'regenerate' });
    await until(() => playback.length === 3);
    assert.equal(playback[1].audio.paused, true);
    assert.equal(f.requests.length, 2);
    assert.notEqual(readingState().taskId, replaying.taskId);
    playback[2].start.resolve();
    await until(() => readingState().state === 'playing');
    stopReading();
    await first;
    await flush();
});

test('sentence terminal controls replay cached audio and regenerate it on demand', async t => {
    const f = fixture(t);
    const first = readMessage(0, tap());
    await until(() => playback.length === 1);
    playback[0].start.resolve();
    await until(() => readingState().state === 'playing');
    playback[0].audio.onended();
    await first;
    const finished = f.taps.at(-1);
    assert.equal(finished.state, 'finished');
    assert.ok(finished.identity);
    assert.equal(finished.chatId, 'reader-state');

    readerBus.emit('control', { ...finished, action: 'replay' });
    await until(() => playback.length === 2);
    assert.equal(f.requests.length, 1);
    playback[1].start.resolve();
    await until(() => readingState().state === 'playing');
    playback[1].audio.onended();
    await until(() => !isReading());

    const replayed = f.taps.at(-1);
    readerBus.emit('control', { ...replayed, action: 'regenerate' });
    await until(() => playback.length === 3);
    assert.equal(f.requests.length, 2);
    playback[2].start.resolve();
    await until(() => readingState().state === 'playing');
    playback[2].audio.onended();
    await until(() => !isReading());
    assert.equal(f.taps.at(-1).state, 'finished');
});

test('numeric line diagnosis targets the requested line and fails instead of reporting finished', async t => {
    const f = fixture(t);
    assert.equal(await readMessage(0, tap('Missing.', { line: 99 })), false);
    assert.match(f.taps.at(-1).message, /这句可能已被正文过滤/);
    assert.equal(f.taps.at(-1).state, 'failed');
    assert.equal(f.requests.length, 0);
});

class FixtureNode {
    constructor(tagName, text = '') {
        this.tagName = tagName; this._text = text; this.children = []; this.style = {}; this.dataset = {};
        this.attributes = {}; this.listeners = new Map(); this.hidden = false; this.className = '';
        this.classList = {
            add: (...names) => { this.className = [...new Set([...this.className.split(' ').filter(Boolean), ...names])].join(' '); },
            remove: (...names) => { this.className = this.className.split(' ').filter(name => !names.includes(name)).join(' '); },
            toggle: (name, enabled) => enabled ? this.classList.add(name) : this.classList.remove(name),
        };
    }
    append(node) { node.parent = this; this.children.push(node); }
    setAttribute(name, value) { this.attributes[name] = String(value); if (name === 'hidden') this.hidden = true; }
    getAttribute(name) { return this.attributes[name]; }
    addEventListener(name, fn) { this.listeners.set(name, fn); }
    set textContent(value) { this._text = String(value); this.children = []; }
    get textContent() { return this._text + this.children.map(node => node.textContent).join(''); }
    get firstElementChild() { return this.children[0]; }
}

test('floating sentence status persists across scroll, shows wait and controls, and cleans terminal output', async t => {
    const f = fixture(t);
    const body = new FixtureNode('body');
    const events = new Map();
    const globals = ['Node', 'document', 'window'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
    globalThis.Node = FixtureNode;
    globalThis.document = { body, createElement: tag => new FixtureNode(tag), createTextNode: text => new FixtureNode('', text), getElementById: () => null };
    globalThis.window = { innerHeight: 900, innerWidth: 500, addEventListener: (name, fn) => events.set(name, fn) };
    t.after(() => globals.forEach(([name, descriptor]) => {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else delete globalThis[name];
    }));
    const timeouts = [];
    t.mock.method(globalThis, 'setTimeout', fn => { const timer = { fn }; timeouts.push(timer); return timer; });
    t.mock.method(globalThis, 'clearTimeout', timer => { if (timer) timer.cleared = true; });
    mountFloat(() => ({ title: 'Home', el: new FixtureNode('div') }));
    const off = [readerBus.on('state', value => { setFabStatus(value); if (value.tapId) setFabTapStatus(value); }), readerBus.on('tap', setFabTapStatus)];
    t.after(() => off.forEach(fn => fn()));
    const pending = Promise.withResolvers();
    f.synthesize(() => pending.promise);
    const options = tap();
    const task = readMessage(0, options);
    await until(() => f.requests.length === 1);
    const status = body.children.find(node => node.className.includes('stab-fab-tap-status'));
    const [label, elapsed, pause, stop, replay, regenerate] = status.children;
    assert.equal(status.hidden, false);
    assert.match(label.textContent, /First sentence/);
    assert.equal(status.style.pointerEvents, 'auto');
    assert.equal(status.style.display, 'flex');
    assert.equal(events.has('scroll'), false);
    f.advance(12000);
    assert.equal(elapsed.textContent, '已等待 12 秒');
    setFabTapStatus({ tapId: 'missed', state: 'not-found' });
    assert.match(label.textContent, /First sentence/);
    pause.listeners.get('click')();
    assert.match(label.textContent, /暂停/);
    assert.equal(pause.textContent, '继续');
    setFabVisible(false);
    assert.equal(status.style.display, 'none');
    setFabVisible(true);
    assert.equal(status.hidden, false);
    assert.equal(status.style.display, 'flex');
    stop.listeners.get('click')();
    assert.match(label.textContent, /取消/);
    assert.equal(stop.hidden, true);
    assert.equal(pause.hidden, true);
    pending.resolve(new Blob(['obsolete']));
    await task;
    timeouts.filter(timer => !timer.cleared).forEach(timer => timer.fn());
    assert.equal(status.hidden, true);
    assert.equal(status.style.display, 'none');
    assert.equal(label.textContent, '');
    assert.equal(elapsed.textContent, '');
    setFabTapStatus({ taskId: 'playing-task', state: 'playing', mesId: 0, sentence: 'First sentence.' });
    assert.equal(replay.hidden, false);
    assert.equal(regenerate.hidden, false);
    assert.equal(elapsed.hidden, true);
    setFabStatus({ state: 'synthesizing', mesId: 0 });
    assert.equal(status.hidden, true);
    assert.equal(body.children.find(node => node.className.includes('stab-fab-status')).hidden, false);
});
