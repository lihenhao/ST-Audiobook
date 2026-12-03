import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMask, segmentMessage, hasScopedTagContent } from '../src/text/segment.js';
import { analysisBus, buildLines, cancelAll, ensureAnalysis, isCurrent, jobFor, previewSegments, segFor, snapshot } from '../src/analysis/engine.js';
import { initSettings } from '../src/settings.js';
import { buildFilterView } from '../src/ui/filter-view.js';

const include = { filterMode: 'include', onlyTags: ['content'] };
const texts = (raw, options = include) => segmentMessage(raw, options).units.map(unit => unit.text);

test('include filtering preserves sibling boundaries and unions nested targets', () => {
    const raw = '状态栏。<content data-x="1">第一句。<content>第二句。</content></content>时间。<content>第三句。</content>';
    const seg = segmentMessage(raw, include);
    assert.deepEqual(seg.units.map(unit => unit.text), ['第一句。第二句。', '第三句。']);
    assert.deepEqual(seg.paragraphs.map(para => para.units), [[0], [1]]);
    assert.equal(seg.units[0].start, raw.indexOf('第一句'));
    assert.equal(seg.units[0].end, raw.indexOf('</content>'));
    assert.equal(seg.units[1].start, raw.indexOf('第三句'));
    assert.equal(seg.units[1].end, raw.lastIndexOf('</content>'));
    assert.equal(raw.slice(seg.units[1].start, seg.units[1].end), '第三句。');
});

test('adjacent allowed blocks remain separate without punctuation or whitespace', () => {
    const raw = '<content>first</content><content>second</content><content>third</content>';
    const seg = segmentMessage(raw, include);
    assert.deepEqual(seg.units.map(unit => unit.text), ['first', 'second', 'third']);
    assert.deepEqual(seg.units.map(unit => raw.slice(unit.start, unit.end)), ['first', 'second', 'third']);
    assert.deepEqual(seg.units.map(unit => unit.n), [1, 2, 3]);
});

test('attributes, case, namespaces and nested different targets preserve raw offsets', () => {
    const raw = `outside<CONTENT data-one="a > b" data-two='<fake>no</fake>'>🙂alpha <em title="c > d">beta</em><story:body> gamma</story:body></CONTENT><story:body id='x > y'>delta</story:body>outside`;
    const opts = { filterMode: 'include', onlyTags: ['CONTENT', 'story:body'] };
    const units = segmentMessage(raw, opts).units;
    assert.deepEqual(units.map(unit => unit.text), ['🙂alpha beta gamma', 'delta']);
    assert.equal(units[0].start, raw.indexOf('🙂'));
    assert.equal(units[1].start, raw.indexOf('delta'));
    assert.equal(units[1].end, raw.indexOf('</story:body>outside'));
    const mask = buildMask(raw, opts);
    assert.equal(mask.length, raw.length);
    assert.equal(mask[raw.indexOf('outside')], 1);
    assert.equal(mask[raw.indexOf('🙂')], 0);
    assert.equal(mask[raw.indexOf('data-one')], 1);
    assert.equal(mask[raw.indexOf('c > d')], 1);
    assert.deepEqual(texts('<content>first<span title="<br>">second</span><br data-x="a > b">third</content>'), ['firstsecond', 'third']);
});

test('missing, empty, self-closing and unclosed targets never fall back outside', () => {
    for (const raw of ['outside', '<content/>outside', '<content />outside', '<content>unfinished', '</content>outside', '<contents>wrong</contents>']) {
        assert.deepEqual(texts(raw), [], raw);
        assert.equal(hasScopedTagContent(raw, ['content']), false, raw);
    }
    assert.deepEqual(texts('outside<content></content>outside'), []);
    assert.deepEqual(texts('<content>complete</content>outside<content>unfinished'), ['complete']);
    assert.deepEqual(texts('<content>unfinished<content>complete</content>unfinished'), ['complete']);
    assert.deepEqual(texts('<content>unfinished<content/>unfinished'), []);
    assert.equal(hasScopedTagContent('<CONTENT data-x="a > b">ok</CONTENT>', ['content']), true);
    assert.deepEqual(texts('<content>hidden</content>', { filterMode: 'include', onlyTags: [] }), []);
});

test('hard exclusions override includes and cannot supply target delimiters', () => {
    const raw = `<think><content>reasoning</content></think>
<!-- <content>comment</content> -->
\`\`\`html
<content>code</content>
\`\`\`
<script data-x="a > b"><content>script</content></script>
<style data-x='c > d'><content>style</content></style>
<content>safe<analysis>inner reasoning</analysis><script>inner script</script><style>inner style</style>end</content>`;
    assert.deepEqual(texts(raw), ['safe', 'end']);
    for (const tag of ['think', 'thinking', 'reasoning', 'analysis', 'thought', 'chain-of-thought', 'chain_of_thought', 'reflection', 'script', 'style']) {
        assert.deepEqual(texts(`<${tag}><content>hidden</content></${tag}>`, { filterMode: 'include', onlyTags: [tag, 'content'] }), [], tag);
        assert.equal(hasScopedTagContent(`<${tag}><content>hidden</content></${tag}>`, ['content']), false, tag);
        assert.deepEqual(texts(`<content>safe<${tag}>unfinished</content>`), [], tag);
    }
    assert.deepEqual(texts('<content>safe<!-- </content> -->still safe</content>outside'), ['safe', 'still safe']);
});

test('custom nested tag and marker exclusions remain barriers inside include scope', () => {
    const raw = '<content>first<status title="a > b">hide<status>nested</status>hide</status>second[skip]hide[skip]nested[/skip]hide[/skip]third[reason]private[/reason]fourth</content>outside';
    const opts = { ...include, skipTags: ['STATUS'], skipStart: '[skip]', skipEnd: '[/skip]', skipPairs: [['[reason]', '[/reason]']] };
    const units = segmentMessage(raw, opts).units;
    assert.deepEqual(units.map(unit => unit.text), ['first', 'second', 'third', 'fourth']);
    assert.deepEqual(units.map(unit => raw.slice(unit.start, unit.end)), ['first', 'second', 'third', 'fourth']);
    assert.deepEqual(texts('<content>safe<status>unclosed</content>', opts), []);
    assert.deepEqual(texts('<content>safe[skip]unclosed</content>', opts), []);
    assert.deepEqual(texts('<status><content>hidden</content></status>', opts), []);
    assert.deepEqual(texts('<content>safe</content><status>unclosed', opts), ['safe']);
});

test('quotes, actions and translations cannot consume a separate scope or excluded block', () => {
    const raw = '<content>“first</content><content>second”</content>';
    const units = segmentMessage(raw, include).units;
    assert.deepEqual(units.map(unit => unit.text), ['first', 'second”']);
    assert.equal(units[0].end, raw.indexOf('</content>'));
    assert.deepEqual(texts('<content>*first</content><content>second*</content>'), ['first', 'second']);
    for (const source of [
        '<content>“Hello.”</content><content>(你好。)</content>',
        '<content>“Hello.”\n<status>excluded</status>\n(你好。)</content>',
    ]) {
        const seg = segmentMessage(source, { ...include, skipTags: ['status'] });
        assert.equal(seg.units.length, 2);
        assert.equal(seg.units[0].tr, undefined);
    }
    const sameScope = segmentMessage('<content>“Hello.”\n(你好。)</content>', include);
    assert.equal(sameScope.units.length, 1);
    assert.equal(sameScope.units[0].tr.text, '你好。');
});

test('exclude mode and ordinary inline formatting retain their behavior', () => {
    assert.deepEqual(texts('正文。\n<status>不读。</status>\n结尾。', { filterMode: 'exclude', skipTags: ['status'] }), ['正文。', '结尾。']);
    assert.deepEqual(texts('first<status>hidden</status>second', { filterMode: 'exclude', skipTags: ['status'] }), ['first', 'second']);
    assert.deepEqual(texts('outside<content>inside</content>', { filterMode: 'exclude', onlyTags: ['content'] }), ['outsideinside']);
    assert.deepEqual(texts('first <em title="a > b">second</em> **third**', {}), ['first second third']);
});

const records = new Map();
let request;
let saves = 0;
const c = {
    extensionSettings: {}, name1: '玩家', characterId: '0', characters: [{ name: '主角', avatar: 'filter-fixture.png' }],
    chat: [], getCurrentChatId: () => 'filter-fixture', saveSettingsDebounced() { saves++; },
    ChatCompletionService: { processRequest: (...args) => request(...args) },
};

globalThis.SillyTavern = {
    getContext: () => c,
    libs: { localforage: { createInstance: () => ({
        async getItem(key) { return structuredClone(records.get(key) ?? null); },
        async setItem(key, value) { records.set(key, structuredClone(value)); },
        async removeItem(key) { records.delete(key); },
    }) } },
};
const settings = initSettings();
Object.assign(settings.analysis, { url: 'https://example.invalid/v1', model: 'filter-fixture' });
const message = (mes, extra = {}) => ({ name: '主角', mes, swipe_id: 0, ...extra });

function setupAnalysis() {
    cancelAll();
    records.clear();
    c.chat = [];
    c.powerUserSettings = {};
    Object.assign(settings.analysis, { method: 'ai' });
    Object.assign(settings.reading, { filterMode: 'include', onlyTags: 'content', skipTags: 'status', skipStart: '', skipEnd: '', thoughts: true });
    request = async () => ({ content: '1|N|-|-' });
}

test('analysis applies include scope to previous assistant context without raw fallback', async () => {
    setupAnalysis();
    c.chat = [message('previous-outside<content>previous-safe<status>previous-hidden</status></content>outside-end'), message('current-outside<content>current-safe</content>outside-end')];
    request = async payload => {
        const prompt = payload.messages[1].content;
        assert.match(prompt, /previous-safe/);
        assert.match(prompt, /current-safe/);
        assert.doesNotMatch(prompt, /previous-outside|previous-hidden|outside-end|current-outside/);
        return { content: '1|N|-|-' };
    };
    assert.equal((await ensureAnalysis(1)).by, 'ai');
    c.chat[0] = message('previous-unscoped');
    request = async payload => {
        assert.doesNotMatch(payload.messages[1].content, /previous-unscoped|【上文结尾】/);
        return { content: '1|N|-|-' };
    };
    await ensureAnalysis(1, { force: true });
    c.chat[0] = message('<content>system-hidden</content>', { is_system: true });
    request = async payload => {
        assert.doesNotMatch(payload.messages[1].content, /system-hidden|【上文结尾】/);
        return { content: '1|N|-|-' };
    };
    await ensureAnalysis(1, { force: true });
});

test('included user previous context respects scope and all hard and configured exclusions', async () => {
    setupAnalysis();
    Object.assign(settings.reading, { skipStart: '[private]', skipEnd: '[/private]' });
    c.powerUserSettings.reasoning = { prefix: '[reason]', suffix: '[/reason]' };
    c.chat = [message('user-outside<content>user-safe<think>user-reasoning</think><status>user-status</status>[private]user-private[/private][reason]user-custom-reason[/reason]<script>user-script</script></content>user-end', { name: '玩家', is_user: true }), message('<content>current-safe</content>current-outside')];
    request = async payload => {
        const prompt = payload.messages[1].content;
        assert.match(prompt, /你：user-safe/);
        assert.doesNotMatch(prompt, /user-outside|user-end|user-reasoning|user-status|user-private|user-custom-reason|user-script|current-outside/);
        return { content: '1|N|-|-' };
    };
    await ensureAnalysis(1);
});

test('user context honors include scope and omits missing or unclosed wrappers', async () => {
    setupAnalysis();
    for (const [raw, expected] of [
        ['user-outside<content>user-inside</content>user-end', 'user-inside'],
        ['user-unwrapped-outside', ''],
        ['user-outside<content>unclosed-user', ''],
        ['user-outside<content/>user-end', ''],
        ['user-outside<content><status>user-hidden</status></content>user-end', ''],
    ]) {
        c.chat = [message(raw, { name: '玩家', is_user: true }), message('<content>current-safe</content>')];
        request = async payload => {
            const prompt = payload.messages[1].content;
            assert.doesNotMatch(prompt, /user-outside|user-end|user-unwrapped-outside|unclosed-user|user-hidden/);
            if (expected) assert.ok(prompt.includes(expected));
            else assert.doesNotMatch(prompt, /【上文结尾】/);
            return { content: '1|N|-|-' };
        };
        await ensureAnalysis(1, { force: true });
    }
});

test('exclude mode retains unwrapped user and assistant context with hard and custom exclusions', async () => {
    setupAnalysis();
    Object.assign(settings.reading, { filterMode: 'exclude', skipStart: '[private]', skipEnd: '[/private]' });
    c.powerUserSettings.reasoning = { prefix: '[reason]', suffix: '[/reason]' };
    for (const isUser of [true, false]) {
        c.chat = [message('previous-safe<think>previous-reasoning</think><status>previous-status</status>[private]previous-private[/private][reason]previous-custom-reason[/reason]<script>previous-script</script>previous-end', { name: isUser ? '玩家' : '主角', is_user: isUser }), message('current-safe')];
        request = async payload => {
            const prompt = payload.messages[1].content;
            assert.match(prompt, /【上文结尾】/);
            assert.ok(prompt.includes(`${isUser ? '你' : '主角'}：previous-safe`));
            assert.match(prompt, /previous-end/);
            assert.doesNotMatch(prompt, /previous-reasoning|previous-status|previous-private|previous-custom-reason|previous-script/);
            return { content: '1|N|-|-' };
        };
        await ensureAnalysis(1, { force: true });
    }
});

test('snapshot fingerprint depends on effective context and filtering rather than excluded previous text', () => {
    setupAnalysis();
    c.chat = [message('outside<content>before-safe</content>'), message('<content>current-safe</content>')];
    const original = snapshot(1);
    c.chat[0].mes = 'changed-outside<content>before-safe</content>';
    assert.equal(snapshot(1).fp, original.fp);
    assert.equal(isCurrent(original), true);
    c.chat[0].mes = 'changed-outside<content>changed-safe</content>';
    assert.notEqual(snapshot(1).fp, original.fp);
    assert.equal(isCurrent(original), false);
    const beforeOptions = snapshot(1);
    settings.reading.skipTags = '<STATUS>, status';
    assert.equal(snapshot(1).fp, beforeOptions.fp);
    settings.reading.onlyTags = 'other';
    assert.notEqual(snapshot(1).fp, beforeOptions.fp);
});

test('empty include scope never queues or calls a model, even when forced', async () => {
    setupAnalysis();
    let calls = 0;
    const events = [];
    const off = analysisBus.on('state', value => events.push(value));
    request = async () => { calls++; throw new Error('must not call'); };
    try {
        for (const raw of ['outside', '<content>unclosed', '<content><think>hidden</think></content>', '<content></content>', '<content><status>hidden</status></content>']) {
            c.chat = [message(raw)];
            const snap = snapshot(0);
            assert.equal(await ensureAnalysis(0, { force: true }), null);
            assert.equal(jobFor(snap.fp), null);
            assert.deepEqual(buildLines(snap, null), []);
        }
        assert.equal(calls, 0);
        assert.deepEqual(events, []);
    } finally { off(); }
});

test('batch context and numbered units only contain allowed source text', async () => {
    setupAnalysis();
    c.chat = [message(Array.from({ length: 65 }, (_, i) => `outside-${i}<content>safe-${i}</content>`).join(''))];
    let calls = 0;
    request = async payload => {
        calls++;
        const prompt = payload.messages[1].content;
        assert.doesNotMatch(prompt, /outside-/);
        const count = Number(prompt.match(/【正文】共 (\d+) 个片段/)[1]);
        assert.equal(count, calls === 1 ? 60 : 5);
        if (calls === 2) assert.match(prompt, /【上文结尾】[\s\S]*safe-56\nsafe-57\nsafe-58\nsafe-59/);
        return { content: Array.from({ length: count }, (_, i) => `${i + 1}|N|-|-`).join('\n') };
    };
    assert.equal((await ensureAnalysis(0)).count, 65);
    assert.equal(calls, 2);
});

test('draft preview cache uses effective options and matches subsequently saved segmentation', () => {
    setupAnalysis();
    c.chat = [message('outside<content>inside<status>hidden</status>[reason]private[/reason]</content><other>other-safe</other>')];
    c.powerUserSettings.reasoning = { prefix: '[reason]', suffix: '[/reason]' };
    const snap = snapshot(0);
    const original = segFor(snap);
    const draft = { ...settings.reading, onlyTags: '<OTHER>' };
    const preview = previewSegments(snap, draft);
    assert.deepEqual(preview.units.map(unit => unit.text), ['other-safe']);
    assert.equal(segFor(snap), original);
    assert.deepEqual(original.units.map(unit => unit.text), ['inside']);
    Object.assign(settings.reading, draft);
    assert.equal(segFor(snapshot(0)), preview);
    const excludeDraft = { ...draft, filterMode: 'exclude' };
    assert.deepEqual(previewSegments(snap, excludeDraft).units.map(unit => unit.text), ['outsideinside', 'other-safe']);
});

// Minimal DOM surface used by the real filter view. Browser rendering is owned
// by the main task; these tests exercise draft, validation and button handlers.
class FixtureNode {
    constructor(tag = '', text = '') {
        this.tagName = tag;
        this.children = [];
        this.attributes = {};
        this.listeners = new Map();
        this.value = '';
        this.checked = false;
        this.hidden = false;
        this._text = text;
    }
    append(child) { this.children.push(child); }
    setAttribute(key, value) { this.attributes[key] = String(value); if (key === 'hidden') this.hidden = true; }
    getAttribute(key) { return this.attributes[key]; }
    addEventListener(name, fn) {
        const handlers = this.listeners.get(name) ?? [];
        handlers.push(fn);
        this.listeners.set(name, handlers);
    }
    fire(name) { for (const fn of this.listeners.get(name) ?? []) fn({ target: this }); }
    set textContent(text) { this._text = String(text); this.children = []; }
    get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
    querySelector(selector) { return descendants(this).find(node => selector[0] === '.' ? node.className?.split(' ').includes(selector.slice(1)) : node.tagName === selector) ?? null; }
}
function descendants(root) { return root.children.flatMap(child => [child, ...descendants(child)]); }
function filterViewFixture(t) {
    const oldNode = globalThis.Node;
    const oldDocument = globalThis.document;
    globalThis.Node = FixtureNode;
    globalThis.document = { createElement: tag => new FixtureNode(tag), createTextNode: text => new FixtureNode('', text) };
    t.after(() => {
        if (oldNode === undefined) delete globalThis.Node; else globalThis.Node = oldNode;
        if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument;
    });
    const root = buildFilterView().el;
    const nodes = descendants(root);
    return {
        root,
        input: label => nodes.find(node => node.getAttribute('aria-label') === label),
        button: label => nodes.find(node => node.tagName === 'button' && node.textContent === label),
        status: root.querySelector('.stab-status'),
        output: root.querySelector('pre'),
    };
}

test('preview before save uses current controls, invalidates stale output, then matches saved analysis', t => {
    setupAnalysis();
    settings.reading.filterMode = 'exclude';
    c.chat = [message('outside<content>inside<status>hidden</status></content><other>other-safe</other>')];
    const ui = filterViewFixture(t);
    const mode = ui.input('正文过滤方式');
    const only = ui.input('只看这些标签');
    const baseline = structuredClone(settings.reading);
    const savedBefore = saves;
    mode.value = 'include';
    mode.fire('change');
    only.value = '<OTHER>';
    only.fire('input');
    ui.button('预览过滤结果').fire('click');
    assert.equal(ui.output.textContent, 'other-safe');
    assert.match(ui.status.textContent, /尚未保存/);
    assert.deepEqual(settings.reading, baseline);
    assert.equal(saves, savedBefore);
    only.value = 'content';
    only.fire('input');
    assert.equal(ui.output.hidden, true);
    assert.equal(ui.output.textContent, '');
    ui.button('预览过滤结果').fire('click');
    assert.equal(ui.output.textContent, 'inside');
    ui.button('保存过滤设置').fire('click');
    assert.match(ui.status.textContent, /已保存/);
    assert.equal(saves, savedBefore + 1);
    assert.equal(ui.output.textContent, segFor(snapshot(0)).units.map(unit => unit.text).join('\n'));
    assert.equal(ui.input('范围内再剔除的标签').value, 'status');
});

test('preview and save share validation and clear prior results on failure', t => {
    setupAnalysis();
    c.chat = [message('<content>safe</content>')];
    const ui = filterViewFixture(t);
    const only = ui.input('只看这些标签');
    const tags = ui.input('范围内再剔除的标签');
    const start = ui.input('自动剔除开始标记');
    const savedBefore = saves;
    const baseline = structuredClone(settings.reading);
    for (const [change, error] of [
        [() => { only.value = ''; }, /请填写要读取/],
        [() => { only.value = '中文'; }, /标签名只填英文/],
        [() => { only.value = 'content'; tags.value = 'status="bad"'; }, /标签名只填英文/],
        [() => { tags.value = ''; start.value = '[start]'; }, /开始和结束标记都填上/],
    ]) {
        for (const label of ['预览过滤结果', '保存过滤设置']) {
            only.value = 'content'; tags.value = 'status'; start.value = '';
            ui.button('预览过滤结果').fire('click');
            assert.equal(ui.output.hidden, false);
            change();
            ui.button(label).fire('click');
            assert.match(ui.status.textContent, error);
            assert.equal(ui.output.textContent, '');
            assert.equal(ui.output.hidden, true);
            assert.deepEqual(settings.reading, baseline);
            assert.equal(saves, savedBefore);
        }
    }
});

test('optional inner exclusions can be empty and inactive include names do not block exclude mode', t => {
    setupAnalysis();
    c.chat = [message('outside<content>inside<status>nested</status></content>')];
    const ui = filterViewFixture(t);
    ui.input('范围内再剔除的标签').value = '';
    ui.button('预览过滤结果').fire('click');
    assert.equal(ui.output.textContent, 'insidenested');
    assert.match(ui.root.textContent, /以下均为可选项/);
    ui.input('正文过滤方式').value = 'exclude';
    ui.input('正文过滤方式').fire('change');
    ui.input('只看这些标签').value = '中文';
    ui.button('预览过滤结果').fire('click');
    assert.equal(ui.output.textContent, 'outsideinsidenested');
    assert.doesNotMatch(ui.status.textContent, /标签名只填英文/);
});
