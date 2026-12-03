import assert from 'node:assert/strict';
import test from 'node:test';
import { ensureAnalysis } from '../src/analysis/engine.js';
import { addChar, getCast, updateChar } from '../src/cast.js';
import { clearRecentPlayback, describeNoClips, discardStalePlayback, isReading, readMessage, recentPlayback, stopReading, toggleReplyReading } from '../src/reader.js';
import { initSettings } from '../src/settings.js';

const stores = new Map();
let chatId = 'fixture';
let analyze;
const c = {
    extensionSettings: {}, name1: '玩家', characterId: '0', characters: [{ name: '主角', avatar: 'fixture.png' }],
    chat: [], getCurrentChatId: () => chatId, saveSettingsDebounced() {},
    ChatCompletionService: { processRequest: (...args) => analyze(...args) },
};
globalThis.SillyTavern = {
    getContext: () => c,
    libs: { localforage: { createInstance({ storeName }) {
        if (!stores.has(storeName)) stores.set(storeName, new Map());
        const values = stores.get(storeName);
        return {
            async getItem(key) { return structuredClone(values.get(key) ?? null); },
            async setItem(key, value) { values.set(key, structuredClone(value)); },
            async iterate(visit) { for (const [key, value] of values) visit(value, key); },
        };
    } } },
};
const s = initSettings();
Object.assign(s.analysis, { url: 'https://example.invalid/v1', model: 'analysis-fixture' });
Object.assign(s.tts.openai, { baseUrl: 'https://example.invalid/v1', voice: 'voice-fixture' });
s.tts.active = 'openai';
const message = mes => ({ name: '主角', mes, swipe_id: 0 });

let playing;
globalThis.Audio = class {
    play() {
        const ended = this.onended;
        if (ended) {
            playing?.resolve();
            setImmediate(ended);
        }
        return Promise.resolve();
    }
    pause() {}
    load() {}
    removeAttribute() { this.src = ''; }
};

test('single-role preference filters unknown and fallback speech, and tracks the reply actually played', async t => {
    const sent = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(url, 'https://example.invalid/v1/audio/speech');
        sent.push(JSON.parse(options.body).input);
        return new Response('fixture', { headers: { 'Content-Type': 'audio/wav' } });
    });
    s.reading.mode = 'dialogue';
    s.reading.dialogueSpeakers['c:fixture.png'] = '主角';
    const cast = getCast();
    updateChar(cast, '主角', { aliases: ['小主角'] });
    addChar(cast, { name: '路人' });
    c.chat.push(message('旁白。\n“可听的对白。”\n“路人的对白。”\n“说话人不明。”\n“漏标的对白。”'));
    c.chat.push(message('“这是更新的回复。”'));
    analyze = async () => ({ content: '1|N|-|-\n2|D|小主角|-\n3|D|路人|-\n4|D|?|-'});
    playing = Promise.withResolvers();
    toggleReplyReading(0);
    assert.equal(isReading(), true);
    assert.equal(recentPlayback(), null);
    await playing.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(sent, ['可听的对白。']);
    assert.deepEqual(recentPlayback(), { mesId: 0, sample: '可听的对白。' });

    s.analysis.method = 'rules';
    assert.equal(await readMessage(1), false);
    assert.deepEqual(sent, ['可听的对白。']);
    assert.equal(recentPlayback()?.mesId, 0);
    assert.equal(await readMessage(1, { line: 1, mode: 'audiobook' }), true);
    assert.deepEqual(sent, ['可听的对白。', '这是更新的回复。']);
    assert.equal(recentPlayback()?.mesId, 1);
    c.chat[1].swipe_id++;
    discardStalePlayback();
    assert.equal(recentPlayback(), null);
    await readMessage(0, { line: 2, mode: 'audiobook' });
    chatId = 'other-fixture';
    assert.equal(recentPlayback(), null);
    clearRecentPlayback();
    chatId = 'fixture';
    assert.equal(recentPlayback(), null);
});

test('include filtering synthesizes only text from the configured content scope', async t => {
    const sent = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        sent.push(JSON.parse(options.body).input);
        return new Response('fixture', { headers: { 'Content-Type': 'audio/wav' } });
    });
    Object.assign(s.reading, { mode: 'audiobook', filterMode: 'include', onlyTags: 'content', skipTags: 'status', skipStart: '', skipEnd: '' });
    s.analysis.method = 'rules';
    c.chat[0] = message('<status>外部状态。</status>\n<content>内部正文。</content>\n<details>外部详情。</details>');
    assert.equal(await readMessage(0), true);
    assert.deepEqual(sent, ['内部正文。']);
    Object.assign(s.reading, { filterMode: 'exclude', onlyTags: '', skipTags: 'status, state, details' });
});

test('tapping again stops preparation before a clip plays', async () => {
    c.chat[0] = message('“正在准备的台词。”');
    s.analysis.method = 'ai';
    const entered = Promise.withResolvers();
    const response = Promise.withResolvers();
    analyze = () => { entered.resolve(); return response.promise; };
    toggleReplyReading(0);
    await entered.promise;
    toggleReplyReading(0);
    assert.equal(isReading(), false);
    assert.equal(recentPlayback(), null);
    response.resolve({ content: '1|D|主角|-' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(recentPlayback(), null);
    stopReading();
});

test('diagnoses empty playback with a correction path', () => {
    const cast = getCast();
    const reading = { mode: 'dialogue', thoughts: true };
    const narration = [{ n: 1, type: 'N', speaker: null, from: 'ai' }];
    const lines = [
        ...narration,
        { n: 2, type: 'D', speaker: '主角', from: 'ai' },
    ];
    assert.match(describeNoClips({ lines: narration, reading, cast }), /没有识别到对白/);
    assert.match(describeNoClips({ lines, reading, cast, speaker: '路人' }), /长按回复旁的耳机/);
    assert.match(describeNoClips({ lines: [], reading, cast }), /正文过滤/);
    assert.match(describeNoClips({ lines, reading: { mode: 'dialogue', thoughts: true }, cast, lineNumber: 1 }), /旁白/);
});

test('review requests a fresh judgment even while initial labeling is active', async () => {
    c.chat[0] = message('“复核测试。”');
    const entered = Promise.withResolvers();
    const response = Promise.withResolvers();
    const requests = [];
    analyze = payload => {
        requests.push(payload);
        if (requests.length === 1) { entered.resolve(); return response.promise; }
        return Promise.resolve({ content: '1|D|路人|-' });
    };
    const initial = ensureAnalysis(0);
    await entered.promise;
    const review = ensureAnalysis(0, { force: true });
    response.resolve({ content: '1|D|主角|-' });
    await initial;
    assert.equal((await review).labels[0][1], '路人');
    assert.equal(requests.length, 2);
    assert.match(requests[1].messages[1].content, /【复核】/);
});
