import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { hashText } from '../src/util.js';
import { splitForSpeech } from '../src/audio-cache.js';
import { initSettings } from '../src/settings.js';
import { getCast, setRoleChoice, voiceForRole } from '../src/cast.js';
import { buildLines, cancelAll, ensureAnalysis, getRecord, isCurrent, setOverride, snapshot } from '../src/analysis/engine.js';
import { isReading, readMessage, stopReading } from '../src/reader.js';

const db = new Map();
let beforeWrite;
let reply;
let chatId = 'Test chat';
const c = {
    extensionSettings: {},
    name1: '用户',
    characters: [{ name: '主角', avatar: 'test.png' }],
    characterId: '0',
    chat: [{ name: '用户', is_user: true, mes: '上文。' }],
    getCurrentChatId: () => chatId,
    saveSettingsDebounced() {},
    ChatCompletionService: { processRequest: (...args) => reply(...args) },
};
globalThis.SillyTavern = {
    getContext: () => c,
    libs: { localforage: { createInstance: () => ({
        getItem: async key => structuredClone(db.get(key) ?? null),
        setItem: async (key, value) => { await beforeWrite?.(key); db.set(key, structuredClone(value)); },
        removeItem: async key => { db.delete(key); },
    }) } },
};
const settings = initSettings();
Object.assign(settings.analysis, { url: 'https://example.invalid/v1', model: 'unit-test' });
const putReply = (text, swipe = 0) => c.chat[1] = { name: '主角', mes: text, swipe_id: swipe, send_date: 'test' };

function delayed() {
    let started;
    let respond;
    const waiting = new Promise(resolve => { started = resolve; });
    reply = () => new Promise(resolve => { respond = () => resolve({ content: '1|D|过期角色|-\n@过期角色|?|-' }); started(); });
    return { waiting, respond: () => respond() };
}

test('SHA-256 matches Node, including Unicode and padding boundaries', () => {
    for (const src of ['', 'abc', '你好😀', ...[54, 55, 56, 63, 64, 65, 300].map(n => 'x'.repeat(n))]) {
        assert.equal(hashText(src), createHash('sha256').update(src).digest('hex'));
    }
});

test('speech chunks preserve every space, punctuation mark and emoji', () => {
    const src = 'Hello?! Keep these spaces. 你好！🙂'.repeat(35);
    const parts = splitForSpeech(src);
    assert.equal(parts.join(''), src);
    for (const part of parts) {
        assert.ok(part.length <= 300);
        assert.doesNotMatch(part, /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u);
    }
});

test('manual edits beat labels and survive forced analysis, not changed replies', async () => {
    const message = putReply('雨停了。“你好。”');
    const baseline = structuredClone(c.chat);
    reply = async (payload, opts) => {
        assert.equal(payload.secret_id, 'st-audiobook-no-secret');
        assert.deepEqual(opts, {});
        assert.deepEqual(payload.messages.map(m => m.role), ['system', 'user']);
        assert.match(payload.messages[1].content, /你好/);
        return { content: '1|N|-|-\n2|D|主角|gentle' };
    };
    const snap = snapshot(1);
    const first = await ensureAnalysis(1);
    assert.equal(buildLines(snap, first)[1].type, 'D');
    await setOverride(snap, 2, ['T', '主角']);
    const rerun = await ensureAnalysis(1, { force: true });
    assert.equal(buildLines(snap, rerun)[1].from, 'user');
    assert.equal(buildLines(snap, rerun)[1].type, 'T');
    assert.deepEqual(c.chat, baseline);
    putReply(message.mes, 1);
    assert.equal(isCurrent(snap), false);
    assert.equal(await getRecord(snapshot(1)), null);
    assert.deepEqual(buildLines(snapshot(1), rerun).map(line => line.from), ['rules', 'rules']);
});

test('late analysis after editing, swipe, replacement or chat switch is discarded', async () => {
    for (const [name, mutate] of Object.entries({
        edit: () => { Object.assign(c.chat[1], { mes: '已编辑的正文。' }); },
        swipe: () => { c.chat[1].swipe_id++; },
        regenerate: () => { c.chat[1] = { ...c.chat[1] }; },
        otherChat: () => { chatId = 'Other chat'; },
        cancel: () => { cancelAll(); },
    })) {
        chatId = 'Test chat';
        putReply(`原始内容 ${name}。`);
        const snap = snapshot(1);
        const gate = delayed();
        const done = ensureAnalysis(1);
        const rejected = assert.rejects(done, { kind: 'abort' });
        await gate.waiting;
        mutate();
        gate.respond();
        await rejected;
        assert.equal(await getRecord(snap), null);
        assert.ok(!getCast().chars.some(ch => ch.name === '过期角色'));
    }
});

test('an analysis invalidated during storage never replaces the previous record', async () => {
    putReply('“原来的回答。”');
    reply = async () => ({ content: '1|D|主角|-' });
    const saved = await ensureAnalysis(1);
    const fp = snapshot(1).fp;
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    beforeWrite = key => {
        if (key !== fp) return;
        beforeWrite = null;
        entered.resolve();
        return release.promise;
    };
    reply = async () => ({ content: '1|N|-|-' });
    const rerun = assert.rejects(ensureAnalysis(1, { force: true }), { kind: 'abort' });
    await entered.promise;
    putReply('“原来的回答。”');
    const replacement = getRecord(snapshot(1));
    release.resolve();
    await rerun;
    assert.deepEqual(await replacement, saved);
    assert.deepEqual(db.get(fp).labels, saved.labels);
});

test('late TTS never plays after a reply changes or playback is stopped', async t => {
    const media = [];
    t.mock.method(globalThis, 'fetch', (url, options) => speech(url, options));
    const originalAudio = globalThis.Audio;
    globalThis.Audio = class {
        play() { media.push(this.src); return Promise.resolve(); }
        pause() {}
        load() {}
        removeAttribute() { this.src = ''; }
    };
    t.after(() => { stopReading(); globalThis.Audio = originalAudio; });
    settings.analysis.method = 'rules';
    settings.tts.active = 'openai';
    Object.assign(settings.tts.openai, { baseUrl: 'https://example.invalid/v1', voice: 'alloy' });
    let speech;
    for (const [name, mutate] of Object.entries({
        edit: () => Object.assign(c.chat[1], { mes: '已经编辑。' }),
        swipe: () => { c.chat[1].swipe_id++; },
        replace: () => { c.chat[1] = { ...c.chat[1] }; },
        chat: () => { chatId = 'Other chat'; },
        stop: stopReading,
    })) {
        media.length = 0;
        chatId = 'Test chat';
        putReply(`这句音频稍后返回 ${name}。`);
        const entered = Promise.withResolvers();
        const release = Promise.withResolvers();
        speech = (url, options) => {
            assert.equal(url, 'https://example.invalid/v1/audio/speech');
            entered.resolve(options.signal);
            return release.promise;
        };
        const reading = readMessage(1);
        const signal = await entered.promise;
        mutate();
        if (name === 'stop') assert.equal(signal.aborted, true);
        release.resolve(new Response('test audio', { headers: { 'Content-Type': 'audio/wav' } }));
        assert.equal(await reading, false, name);
        assert.equal(media.length, 1, `only the silent unlock should play (${name})`);
        assert.equal(isReading(), false);
    }
    chatId = 'Test chat';
});

test('roles distinguish default, explicitly skipped, and a specified voice', () => {
    const cast = getCast();
    const role = { kind: 'char', name: '主角' };
    settings.voices = [{ id: 'first', provider: 'fish', voice: 'foo' }, { id: 'second', provider: 'openai', voice: 'bar' }];
    settings.defaultVoice = 'first';
    setRoleChoice(cast, role, undefined);
    assert.equal(voiceForRole(cast, role).voice.id, 'first');
    setRoleChoice(cast, role, '');
    assert.deepEqual(voiceForRole(cast, role), { skip: true });
    setRoleChoice(cast, role, 'second');
    assert.equal(voiceForRole(cast, role).voice.id, 'second');
});
