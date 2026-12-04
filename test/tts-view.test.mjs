import assert from 'node:assert/strict';
import test from 'node:test';
import { initSettings } from '../src/settings.js';
import { addVoice, defaultVoice } from '../src/voices.js';
import { buildTtsView, myVoicesView } from '../src/ui/tts-view.js';

// Exercise the real view, DOM helpers and voice/settings operations without a browser dependency.
class MockNode extends EventTarget {
    constructor(tag = '#text', text = '') {
        super();
        this.tagName = tag.toUpperCase();
        this.children = [];
        this.parentNode = null;
        this.attributes = {};
        this._text = text;
        this._value = '';
        this.className = '';
        this.style = {};
        this.classList = {
            add: (...names) => { this.className = [...new Set([...this.className.split(' ').filter(Boolean), ...names])].join(' '); },
            remove: (...names) => { this.className = this.className.split(' ').filter(name => !names.includes(name)).join(' '); },
            toggle: (name, force) => {
                const enabled = force ?? !this.className.split(' ').includes(name);
                this.classList[enabled ? 'add' : 'remove'](name);
                return enabled;
            },
        };
    }
    append(...nodes) {
        for (const node of nodes) {
            node.remove();
            if (this.tagName === 'SELECT' && node.selected) {
                for (const option of this.children) option.selected = false;
            }
            this.children.push(node);
            node.parentNode = this;
        }
    }
    remove() {
        if (this.parentNode) this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
        this.parentNode = null;
    }
    setAttribute(key, value) { this.attributes[key] = String(value); }
    getAttribute(key) { return this.attributes[key] ?? null; }
    get firstChild() { return this.children[0] ?? null; }
    get textContent() { return this._text + this.children.map(node => node.textContent).join(''); }
    set textContent(value) { for (const child of [...this.children]) child.remove(); this._text = String(value); }
    get value() {
        if (this.tagName === 'SELECT') return (this.children.find(node => node.selected) ?? this.children.find(node => !node.disabled))?.value ?? '';
        return this._value;
    }
    set value(value) {
        this._value = String(value);
        if (this.tagName === 'SELECT') for (const node of this.children) node.selected = node.value === String(value);
    }
    querySelector(tag) { return find(this, node => node !== this && node.tagName === tag.toUpperCase()); }
    focus() { document.activeElement = this; }
    click() { if (!this.disabled) this.dispatchEvent(new Event('click')); }
}

function all(root, predicate) {
    return [...(predicate(root) ? [root] : []), ...root.children.flatMap(child => all(child, predicate))];
}
function find(root, predicate) { return all(root, predicate)[0] ?? null; }
function labeled(root, label) { return find(root, node => node.getAttribute('aria-label') === label); }
function btn(root, text) {
    const node = find(root, node => node.tagName === 'BUTTON' && node.textContent === text);
    assert.ok(node, `Missing button: ${text}`);
    return node;
}
function fieldOf(root, label) {
    const node = find(root, node => node.className === 'stab-field' && node.firstChild?.textContent === label);
    assert.ok(node, `Missing field: ${label}`);
    return node;
}
function cardOf(root, title) { return find(root, node => node.tagName === 'DETAILS' && node.firstChild.textContent.startsWith(title)); }
function change(node, value) { node.value = value; node.dispatchEvent(new Event('change')); }
function keydown(node, props) { const event = new Event('keydown'); Object.assign(event, props); node.dispatchEvent(event); }
const settle = () => new Promise(resolve => setImmediate(resolve));
const context = { extensionSettings: {}, saveSettingsDebounced() {} };
let audioPlays = 0;
globalThis.SillyTavern = { getContext: () => context };
globalThis.Node = MockNode;
globalThis.Audio = class {
    play() { audioPlays++; return Promise.resolve(); }
    pause() {}
    load() {}
    removeAttribute() { this.src = ''; }
};

function setup(t, configure = () => {}) {
    context.extensionSettings = {};
    globalThis.document = {
        body: new MockNode('body'),
        activeElement: null,
        createElement: tag => new MockNode(tag),
        createTextNode: text => new MockNode('#text', String(text)),
    };
    t.mock.method(globalThis, 'fetch', async () => Response.json({ title: '温柔女声', languages: ['zh'] }));
    t.mock.method(globalThis, 'confirm', () => true);
    const settings = initSettings();
    configure(settings);
    const view = buildTtsView();
    document.body.append(view.el);
    t.after(() => view.onLeave());
    return { settings, view, root: view.el, defaults: labeled(view.el, '默认声音') };
}
// Node does not provide the browser confirmation dialog.
globalThis.confirm = () => true;

function saved(provider, voice, alias) {
    return addVoice({ provider, voice, alias }).voice;
}

test('top-level default selector shows effective saved default and only enables service fallback for an empty library', t => {
    let first;
    let second;
    const { settings, defaults, root } = setup(t, s => {
        first = saved('openai', 'alloy', '第一声');
        second = saved('openai', 'nova', '第二声');
        s.defaultVoice = 'missing';
    });
    assert.equal(root.firstChild, fieldOf(root, '默认声音'));
    assert.equal(defaults.value, first.id);
    assert.equal(settings.defaultVoice, 'missing');
    assert.equal(defaults.children[0].disabled, true);
    change(defaults, second.id);
    assert.equal(settings.defaultVoice, second.id);
    assert.equal(defaultVoice().id, second.id);
    assert.doesNotMatch(fieldOf(root, '我的音色库').textContent, /设为默认|当前默认|加入我的音色库/);
    assert.doesNotMatch(root.textContent, /我的声音（保存和切换）/);
});

test('empty-library service fallback follows active service and its current voice', t => {
    const { settings, root, defaults } = setup(t);
    assert.equal(defaults.value, '');
    assert.ok(!defaults.children[0].disabled);
    assert.match(defaults.children[0].textContent, /Fish.*模型默认声音/);
    find(root, node => node.tagName === 'INPUT' && node.value === 'openai').dispatchEvent(new Event('change'));
    assert.equal(settings.tts.active, 'openai');
    const voice = find(fieldOf(cardOf(root, 'OpenAI 兼容'), '音色'), node => node.tagName === 'INPUT');
    change(voice, 'https://audio.latent.moe/voices/aria');
    assert.match(defaults.children[0].textContent, /Latent.*aria/);
    assert.equal(settings.defaultVoice, '');
    assert.equal(defaultVoice(), null);
});

test('both services save beside voice and preview, refresh inline library/default options, and deduplicate by provider and voice', async t => {
    const { settings, root, defaults } = setup(t);
    const fishField = fieldOf(cardOf(root, 'Fish Audio'), '音色');
    const fishInput = find(fishField, node => node.tagName === 'INPUT');
    btn(fishField, '加入我的音色库').click();
    assert.equal(settings.voices.length, 0);
    assert.match(fishField.textContent, /请先选择或填写有效音色/);
    const id = '0123456789abcdef0123456789abcdef';
    change(fishInput, `https://fish.audio/m/${id}/`);
    await settle();
    assert.equal(settings.tts.fish.voiceTitle, '温柔女声 · zh');
    labeled(fishField, 'Fish 音色别名').value = '  旁白  ';
    btn(fishField, '加入我的音色库').click();
    const first = settings.voices[0];
    assert.equal(first.voice, id);
    assert.equal(first.alias, '旁白');
    assert.equal(first.sourceTitle, '温柔女声');
    assert.equal(first.gender, 'f');
    assert.equal(defaults.value, first.id);
    assert.match(fieldOf(root, '我的音色库').textContent, /旁白/);
    assert.equal(labeled(fishField, 'Fish 音色别名').value, '');
    const aiField = fieldOf(cardOf(root, 'OpenAI 兼容'), '音色');
    const aiInput = find(aiField, node => node.tagName === 'INPUT');
    // Saving reads the visible field even before change/blur commits it.
    aiInput.value = `https://example.invalid/voices/${id}`;
    labeled(aiField, 'Latent 音色别名').value = '角色声';
    change(labeled(aiField, 'Latent 音色性别'), 'm');
    btn(aiField, '加入我的音色库').click();
    assert.equal(settings.voices.length, 2);
    const second = settings.voices[1];
    assert.equal(second.voice, id);
    assert.equal(second.provider, 'openai');
    assert.equal(second.gender, 'm');
    assert.notEqual(second.id, first.id);
    assert.equal(defaults.children.length, 3);
    assert.equal(defaults.value, first.id);
    assert.match(fieldOf(root, '我的音色库').textContent, /角色声/);
    labeled(aiField, 'Latent 音色别名').value = '不要覆盖';
    btn(aiField, '加入我的音色库').click();
    assert.equal(settings.voices.length, 2);
    assert.equal(second.alias, '角色声');
    assert.match(aiField.textContent, /这个声音已在音色库中/);
    assert.ok(btn(fishField, '试听'));
    assert.ok(btn(aiField, '试听'));
    // Invalid visible Fish text must not silently save the previously valid voice.
    fishInput.value = 'invalid';
    btn(fishField, '加入我的音色库').click();
    assert.equal(settings.voices.length, 2);
    assert.match(fishField.textContent, /请先选择或填写有效音色/);
});

test('inline rename keeps IDs and role bindings, and delete refreshes default and finally restores service fallback', async t => {
    let first;
    let second;
    const { settings, root, defaults } = setup(t, s => {
        first = saved('openai', 'alloy', '旁白');
        second = saved('openai', 'nova', '角色');
        s.casts.test = { narrator: first.id, chars: [{ name: '主角', voice: first.id }] };
    });
    const library = fieldOf(root, '我的音色库');
    const row = name => find(library, node => node.className === 'stab-card stab-item' && node.textContent.includes(name));
    btn(row('旁白'), '改名').click();
    await settle();
    const alias = labeled(library, '声音自定义别名');
    assert.equal(document.activeElement, alias);
    alias.value = '新旁白';
    btn(library, '保存别名').click();
    assert.equal(first.alias, '新旁白');
    assert.equal(settings.casts.test.narrator, first.id);
    assert.equal(settings.casts.test.chars[0].voice, first.id);
    assert.equal(defaults.children.find(option => option.value === first.id).textContent, '新旁白');
    assert.equal(defaults.value, first.id);
    btn(row('新旁白'), '删除').click();
    assert.equal(defaults.value, second.id);
    assert.equal(settings.defaultVoice, second.id);
    assert.equal(settings.casts.test.narrator, undefined);
    assert.equal(settings.casts.test.chars[0].voice, undefined);
    btn(row('角色'), '删除').click();
    assert.equal(settings.voices.length, 0);
    assert.equal(settings.defaultVoice, '');
    assert.equal(defaults.value, '');
    assert.ok(!defaults.children[0].disabled);
    assert.match(library.textContent, /还没有保存声音/);
});

test('myVoicesView(focusId) is management-only and focuses the requested voice while clearing an alias preserves identity', async t => {
    let first;
    let second;
    const { settings } = setup(t, s => {
        first = saved('openai', 'alloy', '第一声');
        second = saved('openai', 'nova', '第二声');
        s.casts.test = { narrator: second.id, chars: [] };
    });
    const management = myVoicesView(second.id);
    document.body.append(management.el);
    t.after(() => management.onLeave());
    await settle();
    assert.doesNotMatch(management.el.textContent, /加入我的音色库|添加当前音色|设为默认|当前默认/);
    assert.equal(labeled(management.el, '默认声音'), null);
    const alias = labeled(management.el, '声音自定义别名');
    assert.equal(alias.value, second.alias);
    assert.equal(document.activeElement, alias);
    alias.value = '';
    keydown(alias, { key: 'Enter', isComposing: true });
    assert.equal(second.alias, '第二声');
    keydown(alias, { key: 'Enter', isComposing: false });
    assert.equal(second.alias, '');
    assert.equal(second.voice, 'nova');
    assert.equal(settings.casts.test.narrator, second.id);
    assert.equal(settings.defaultVoice, first.id);
    assert.match(management.el.textContent, /Latent · nova/);
    assert.equal(all(management.el, node => node.tagName === 'BUTTON' && node.textContent === '试听').length, 2);
});

test('leaving settings aborts an inline library preview and preview sends stored voice ID rather than alias or current service voice', async t => {
    let entry;
    const { view, root } = setup(t, s => {
        s.tts.openai.baseUrl = 'https://example.invalid/v1';
        s.tts.openai.voice = 'current-service-voice';
        entry = saved('openai', 'stored-voice', '自定义别名');
    });
    const entered = Promise.withResolvers();
    const completed = Promise.withResolvers();
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(url, 'https://example.invalid/v1/audio/speech');
        assert.equal(JSON.parse(options.body).voice, entry.voice);
        assert.notEqual(JSON.parse(options.body).voice, entry.alias);
        entered.resolve(options.signal);
        return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => {
            reject(new DOMException('aborted', 'AbortError'));
            completed.resolve();
        }, { once: true }));
    });
    const playsBefore = audioPlays;
    btn(fieldOf(root, '我的音色库'), '试听').click();
    const signal = await entered.promise;
    assert.equal(signal.aborted, false);
    view.onLeave();
    await completed.promise;
    await settle();
    assert.equal(signal.aborted, true);
    assert.equal(audioPlays, playsBefore + 1, 'only the synchronous audio unlock should play');
    assert.equal(find(fieldOf(root, '我的音色库'), node => node.tagName === 'BUTTON').textContent, '改名');
    assert.ok(btn(fieldOf(root, '我的音色库'), '试听'));
});
