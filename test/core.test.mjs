import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { hashText } from '../src/util.js';
import { splitForSpeech } from '../src/audio-cache.js';
import { initSettings } from '../src/settings.js';
import { getCast, setRoleChoice, voiceForRole } from '../src/cast.js';
import { buildLines, cancelAll, ensureAnalysis, getRecord, isCurrent, setOverride, snapshot } from '../src/analysis/engine.js';
import { filterCorrectableLines } from '../src/ui/lines-view.js';
import { isReading, latestReplyId, readMessage, stopReading } from '../src/reader.js';
import { segmentMessage } from '../src/text/segment.js';
import { locateReading } from '../src/text/tap-position.js';
import { complete, describeSideError, listSideModels, sideConfigured, sideReady } from '../src/analysis/side-model.js';
import { setKey } from '../src/keys.js';
import { addVoice, migrateVoices, updateVoice, voiceLabelFor } from '../src/voices.js';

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

test('correction candidates keep AI skip lines and allow edits without an AI record', async () => {
    putReply('“需要纠正的句子。”');
    const snap = snapshot(1);
    const lines = [
        { n: 1, type: 'S', from: 'ai' },
        { n: 2, type: 'S', from: 'rules' },
        { n: 3, type: 'D', from: 'ai' },
    ];
    assert.deepEqual(filterCorrectableLines(lines, 'all'), [lines[0], lines[2]]);
    assert.deepEqual(filterCorrectableLines(lines, 'dialogue'), [lines[2]]);
    await setOverride(snap, 1, ['D', '主角', null]);
    const record = await getRecord(snap);
    assert.deepEqual(buildLines(snap, record)[0], {
        n: 1,
        unit: buildLines(snap, record)[0].unit,
        type: 'D',
        speaker: '主角',
        tone: null,
        from: 'user',
        pending: false,
    });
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


test('reasoning is excluded before labels while character dialogue stays intact', async () => {
    const raw = `<THINK note="a > b">藏起来<Think>里层</Think>也跳过</THINK>
<my-draft>不许识别</my-draft>
[思考]额外标记[思考]嵌套[/思考]还有[/思考]
“我回来了。”
<analysis>未闭合的推理`;
    const options = { skipTags: ['my-draft'], skipStart: '[思考]', skipEnd: '[/思考]' };
    assert.deepEqual(segmentMessage(raw, options).units.map(u => u.text), ['我回来了。']);
    assert.equal(segmentMessage(['```', '<think>代码里的标签', '```', '可读正文。'].join(String.fromCharCode(10))).units[0].text, '可读正文。');
    settings.reading.skipTags = 'my-draft';
    settings.reading.skipStart = '[思考]';
    settings.reading.skipEnd = '[/思考]';
    settings.analysis.method = 'ai';
    putReply(raw);
    reply = async payload => {
        assert.match(payload.messages[1].content, /我回来了/);
        assert.doesNotMatch(payload.messages[1].content, /藏起来|里层|也跳过|不许识别|额外标记|未闭合/);
        return { content: '1|D|主角|-' };
    };
    await ensureAnalysis(1);
    Object.assign(settings.reading, { skipTags: 'status, state, details', skipStart: '', skipEnd: '' });
});

test('summary tags and exact non-English markers are left out of analysis', async () => {
    const raw = `开头。
<summary>摘要里不读的内容。</summary>
[小剧场]剧场里不读的内容。[/小剧场]
结尾。`;
    for (const [start, end] of [['[小剧场]', '[/小剧场]'], ['<小剧场>', '</小剧场>']]) {
        const text = raw.replace('[小剧场]', start).replace('[/小剧场]', end);
        assert.deepEqual(segmentMessage(text, { skipTags: ['summary'], skipStart: start, skipEnd: end }).units.map(u => u.text), ['开头。', '结尾。']);
    }
    const { skipTags, skipStart, skipEnd } = settings.reading;
    Object.assign(settings.reading, { skipTags: 'summary', skipStart: '[小剧场]', skipEnd: '[/小剧场]' });
    settings.analysis.method = 'ai';
    putReply(raw);
    reply = async payload => {
        const input = payload.messages[1].content;
        assert.match(input, /开头。/);
        assert.match(input, /结尾。/);
        assert.doesNotMatch(input, /摘要里不读|剧场里不读/);
        return { content: '1|N|-|-\n2|N|-|-' };
    };
    try {
        const record = await ensureAnalysis(1);
        assert.equal(record.by, 'ai');
        assert.equal(c.chat[1].mes, raw);
    } finally {
        Object.assign(settings.reading, { skipTags, skipStart, skipEnd });
    }
});

test('only content inside configured tags is sent for labeling', async () => {
    const previous = {
        method: settings.analysis.method,
        filterMode: settings.reading.filterMode,
        onlyTags: settings.reading.onlyTags,
        skipTags: settings.reading.skipTags,
        skipStart: settings.reading.skipStart,
        skipEnd: settings.reading.skipEnd,
    };
    Object.assign(settings.reading, { filterMode: 'include', onlyTags: 'content', skipTags: 'status', skipStart: '', skipEnd: '' });
    settings.analysis.method = 'ai';
    const raw = '<status>外部状态。</status>\n<content>“只发送这句。”<status>范围内也剔除。</status></content>\n<details>外部详情。</details>';
    putReply(raw);
    reply = async payload => {
        const input = payload.messages[1].content;
        assert.match(input, /只发送这句/);
        assert.doesNotMatch(input, /外部状态|范围内也剔除|外部详情/);
        return { content: '1|D|主角|-' };
    };
    try {
        const record = await ensureAnalysis(1);
        assert.equal(record.by, 'ai');
    } finally {
        Object.assign(settings.reading, {
            filterMode: previous.filterMode,
            onlyTags: previous.onlyTags,
            skipTags: previous.skipTags,
            skipStart: previous.skipStart,
            skipEnd: previous.skipEnd,
        });
        settings.analysis.method = previous.method;
    }
});

test('inline playback resolves exact sentences and repeated visible text safely', () => {
    const raw = `**第一句。** 第二句。
“重复。”
“重复。”`;
    const units = segmentMessage(raw).units;
    const full = '第一句。 第二句。“重复。”“重复。”';
    assert.deepEqual(locateReading(raw, {}, units, { block: '第一句。 第二句。', at: 6, full, fullAt: 6 }), { line: 1, sentence: '第二句。' });
    const block = '“重复。”';
    assert.deepEqual(locateReading(raw, {}, units, { block, at: 1, full, fullAt: full.lastIndexOf('重复') }), { line: 3, sentence: '重复。' });
    assert.equal(locateReading(raw, {}, units, { block, at: 1, full: '改过的正文“重复。”' }), null);
    const masked = '<private>不可播放</private>可以播放。';
    const opts = { skipTags: ['private'] };
    assert.equal(locateReading(masked, opts, segmentMessage(masked, opts).units, { block: '不可播放可以播放。', at: 1, full: '不可播放可以播放。', fullAt: 1 }), null);
    const scoped = '<status>状态内容。</status><content>正文内容。</content>';
    const onlyContent = { filterMode: 'include', onlyTags: ['content'] };
    const scopedUnits = segmentMessage(scoped, onlyContent).units;
    assert.equal(locateReading(scoped, onlyContent, scopedUnits, { block: '状态内容。', at: 1, full: '状态内容。正文内容。', fullAt: 1 }), null);
    assert.deepEqual(locateReading(scoped, onlyContent, scopedUnits, { block: '正文内容。', at: 1, full: '状态内容。正文内容。', fullAt: 8 }), { line: 1, sentence: '正文内容。' });
    const allowedTargetOnly = locateReading(scoped, onlyContent, scopedUnits, { block: '状态内容。', at: 1, full: '状态内容。', fullAt: 1 });
    assert.equal(allowedTargetOnly, null);
});

test('latest reply does not fall back to history while a new reply is streaming', () => {
    putReply('老回复');
    c.chat.push({ name: '主角', mes: '正在生成' });
    c.streamingProcessor = { messageId: 2, isFinished: false };
    assert.equal(latestReplyId(), null);
    c.streamingProcessor.isFinished = true;
    assert.equal(latestReplyId(), 2);
    c.chat.pop();
    c.streamingProcessor = null;
    assert.equal(latestReplyId(), 1);
});

test('side-model setup remains available for grammar checks when reply labeling is disabled', () => {
    const method = settings.analysis.method;
    settings.analysis.method = 'rules';
    assert.equal(sideConfigured(), true);
    assert.equal(sideReady(), false);
    settings.analysis.method = method;
});

test('direct and forwarded side model calls are separate and direct omits empty auth', async t => {
    Object.assign(settings.analysis, { transport: 'direct', model: 'mock', url: 'http://127.0.0.1:5057/v1' });
    const messages = [{ role: 'user', content: 'test only' }];
    let calls = [];
    t.mock.method(globalThis, 'fetch', async (url, opts) => {
        calls.push({ url, auth: new Headers(opts.headers).get('Authorization'), body: opts.body && JSON.parse(opts.body) });
        if (url === '/api/backends/chat-completions/status') return Response.json({ data: [{ id: 'mock' }] });
        if (url.endsWith('/models')) return Response.json({ data: [{ id: 'mock' }, { id: 'mock' }] });
        return Response.json({ choices: [{ message: { content: 'OK', reasoning_content: 'must not be returned' } }] });
    });
    await setKey('side', '');
    assert.deepEqual(await listSideModels(), ['mock']);
    assert.equal((await complete(messages)).content, 'OK');
    assert.deepEqual(calls.map(x => [x.url, x.auth]), [['http://127.0.0.1:5057/v1/models', null], ['http://127.0.0.1:5057/v1/chat/completions', null]]);
    assert.deepEqual(calls[1].body.messages, messages);
    await setKey('side', 'unit-test-demo');
    await complete(messages);
    assert.equal(calls.at(-1).auth, 'Bearer unit-test-demo');
    await setKey('side', '');
    calls = [];
    settings.analysis.transport = 'st-proxy';
    c.getRequestHeaders = () => ({ 'Content-Type': 'application/json' });
    reply = async payload => { assert.equal(payload.secret_id, 'st-audiobook-no-secret'); throw new Error('Unauthorized'); };
    assert.deepEqual(await listSideModels(), ['mock']);
    assert.equal(calls[0].url, '/api/backends/chat-completions/status');
    await assert.rejects(complete(messages), err => /浏览器直连/.test(describeSideError(err)));
    assert.equal(calls.length, 1);
});

test('aliases can be cleared without changing the assigned voice', () => {
    const voice = { id: 'legacy', name: '我的自定义名称', voice: 'fish-id', provider: 'fish' };
    settings.voices = [voice];
    settings.voicesMigrated = true;
    Object.assign(settings.tts.fish, { voice: 'fish-id', voiceTitle: '服务原名 · 中文' });
    const cast = getCast();
    setRoleChoice(cast, { kind: 'narrator' }, voice.id);
    migrateVoices();
    assert.equal(voiceLabelFor(voice), '我的自定义名称');
    assert.equal(voice.sourceTitle, '服务原名');
    updateVoice('legacy', { alias: '' });
    assert.equal(voiceLabelFor(voice), 'Fish · 服务原名');
    assert.equal(voiceForRole(cast, { kind: 'narrator' }).voice.id, 'legacy');
    const added = addVoice({ provider: 'fish', voice: 'fish-new', sourceTitle: '另一个服务原名' }).voice;
    assert.equal(added.alias, '');
    assert.equal(voiceLabelFor(added), 'Fish · 另一个服务原名');
});
