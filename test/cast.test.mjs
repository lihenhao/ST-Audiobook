import assert from 'node:assert/strict';
import test from 'node:test';
import { addChar, findChar, getCast, learnNames, mergeChar, removeChar, resolveSpeaker, restoreChar, roleChoice, setRoleChoice, voiceForRole } from '../src/cast.js';
import { readMessage, stopReading } from '../src/reader.js';
import { initSettings } from '../src/settings.js';
import { buildCastView } from '../src/ui/cast-view.js';
import { buildReadingView } from '../src/ui/reading-view.js';
import { removeVoice } from '../src/voices.js';

let saves = 0;
let sequence = 0;
let analyze;
const stores = new Map();
const context = {
    extensionSettings: {}, name1: '玩家', characterId: '0', characters: [{ name: '主角', avatar: 'cast.png' }],
    chat: [], getCurrentChatId: () => `cast-${sequence}`, saveSettingsDebounced() { saves++; },
    ChatCompletionService: { processRequest: (...args) => analyze(...args) },
};
const savedHost = globalThis.SillyTavern;
globalThis.SillyTavern = {
    getContext: () => context,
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
test.after(() => { globalThis.SillyTavern = savedHost; });

function fixture() {
    sequence++;
    context.extensionSettings = {};
    context.groupId = null;
    context.chat = [];
    saves = 0;
    const settings = initSettings();
    settings.autoAssign = false;
    settings.voices = ['default', 'npc', 'spare'].map(id => ({ id, provider: 'openai', voice: id, alias: id }));
    settings.defaultVoice = 'default';
    return { settings, cast: getCast() };
}

test('hidden characters persist through learning and reload, retaining identity, aliases and voice until restored', () => {
    const { cast } = fixture();
    const npc = addChar(cast, { name: '路人', aliases: ['小路'] });
    const role = { kind: 'char', name: '路人' };
    setRoleChoice(cast, role, 'npc');
    const resolved = resolveSpeaker(cast, '小路');
    const voice = voiceForRole(cast, role);
    let before = saves;
    removeChar(cast, '小路');
    assert.equal(saves, before + 1);
    assert.equal(cast.chars.includes(npc), false);
    assert.deepEqual(cast.hiddenChars, [npc]);
    removeChar(cast, '路人');
    assert.equal(saves, before + 1, 'hiding twice is a no-op');

    // Simulate the persisted extension settings being loaded into a fresh context.
    context.extensionSettings = JSON.parse(JSON.stringify(context.extensionSettings));
    const loaded = getCast();
    const hidden = findChar(loaded, ' 小路 ');
    assert.deepEqual(hidden, npc);
    assert.deepEqual(learnNames(loaded, {
        speakers: ['路人', '小路', '老路'],
        newcomers: [{ name: '小路', gender: 'm', aliases: ['老路'] }, { name: '路人', gender: null, aliases: ['小路'] }],
    }), []);
    assert.deepEqual(loaded.chars.map(c => c.name), ['主角']);
    assert.equal(loaded.hiddenChars.length, 1);
    assert.equal(hidden.gender, 'm');
    for (const name of ['路人', '小路', '老路']) {
        assert.equal(findChar(loaded, name), hidden);
        assert.deepEqual(resolveSpeaker(loaded, name), resolved);
        assert.equal(roleChoice(loaded, { kind: 'char', name }), 'npc');
        assert.deepEqual(voiceForRole(loaded, { kind: 'char', name }), voice);
    }
    assert.equal(addChar(loaded, { name: '店主', aliases: ['老路'] }).aliases.length, 0, 'hidden aliases remain reserved');
    assert.deepEqual(learnNames(loaded, { speakers: ['新客人'], newcomers: [] }).map(c => c.name), ['新客人']);
    assert.equal(loaded.chars.includes(hidden), false);

    before = saves;
    restoreChar(loaded, '老路');
    assert.equal(saves, before + 1);
    assert.equal(loaded.chars.at(-1), hidden);
    assert.deepEqual(loaded.hiddenChars, []);
    assert.deepEqual(resolveSpeaker(loaded, '小路'), resolved);
    assert.deepEqual(voiceForRole(loaded, role), voice);
    restoreChar(loaded, '路人');
    assert.equal(saves, before + 1, 'restoring twice does not duplicate the character');
});

test('hiding retains skip and manual voice choices; hidden voices count during automatic assignment', () => {
    const { settings, cast } = fixture();
    const npc = addChar(cast, { name: '路人', aliases: ['小路'] });
    setRoleChoice(cast, { kind: 'char', name: '路人' }, 'npc');
    removeChar(cast, '路人');
    settings.autoAssign = true;
    const newcomer = addChar(cast, { name: '新客人' });
    assert.equal(newcomer.voice, 'spare');
    setRoleChoice(cast, { kind: 'char', name: '小路' }, '');
    assert.deepEqual(voiceForRole(cast, resolveSpeaker(cast, '小路')), { skip: true });
    restoreChar(cast, '路人');
    assert.equal(npc.voice, '');
    removeChar(cast, '路人');
    setRoleChoice(cast, { kind: 'char', name: '小路' }, undefined);
    assert.deepEqual(voiceForRole(cast, resolveSpeaker(cast, '小路')), { skip: false, voice: settings.voices[0], isDefault: true });
});

test('merging removes the source from either collection and keeps the target visibility and voice', () => {
    for (const hideSource of [true, false]) {
        const { cast } = fixture();
        const source = addChar(cast, { name: '来源', aliases: ['来源别名'] });
        const target = addChar(cast, { name: '目标' });
        target.voice = 'spare';
        removeChar(cast, hideSource ? source.name : target.name);
        mergeChar(cast, source.name, target.name);
        assert.equal(cast.chars.includes(source), false);
        assert.equal(cast.hiddenChars.includes(source), false);
        assert.equal(findChar(cast, '来源别名'), target);
        assert.equal(target.voice, 'spare');
        assert.equal(cast.chars.includes(target), hideSource);
        assert.equal(cast.hiddenChars.includes(target), !hideSource);
        assert.deepEqual(learnNames(cast, { speakers: ['来源', '来源别名'], newcomers: [] }), []);
    }
});

test('removing a saved voice clears hidden bindings and auto flags without clearing skip choices', () => {
    const { settings, cast } = fixture();
    const hidden = addChar(cast, { name: '路人' });
    const skipped = addChar(cast, { name: '静音角色' });
    Object.assign(hidden, { voice: 'npc', auto: true });
    cast.chars[0].voice = 'npc';
    skipped.voice = '';
    removeChar(cast, hidden.name);
    removeChar(cast, skipped.name);
    cast.narrator = cast.user = cast.unknown = 'npc';
    settings.defaultVoice = 'npc';
    removeVoice('npc');
    assert.equal(settings.voices.some(v => v.id === 'npc'), false);
    assert.equal(settings.defaultVoice, 'default');
    for (const char of [hidden, cast.chars[0]]) {
        assert.equal(Object.hasOwn(char, 'voice'), false);
        assert.equal(Object.hasOwn(char, 'auto'), false);
    }
    for (const slot of ['narrator', 'user', 'unknown']) assert.equal(Object.hasOwn(cast, slot), false);
    assert.deepEqual(voiceForRole(cast, resolveSpeaker(cast, hidden.name)), { skip: false, voice: settings.voices[0], isDefault: true });
    restoreChar(cast, hidden.name);
    assert.equal(hidden.voice, undefined);
    assert.equal(skipped.voice, '');
});

// Small DOM fixture for the actual view builders and their change/click handlers.
// It models native select/details state, not browser layout.
class DomNode extends EventTarget {
    constructor(tagName = '', data = '') {
        super();
        this.tagName = tagName;
        this.data = data;
        this.children = [];
        this.attrs = new Map();
        this.dataset = {};
        this.style = {};
        this.hidden = false;
        this.disabled = false;
    }
    append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
    remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); }
    get firstChild() { return this.children[0] ?? null; }
    get textContent() { return this.data + this.children.map(child => child.textContent).join(''); }
    set textContent(value) { this.data = String(value); this.children = []; }
    setAttribute(key, value) { this.attrs.set(key, String(value)); }
    getAttribute(key) { return this.attrs.get(key) ?? null; }
    get open() { return this.attrs.has('open'); }
    set open(value) { if (value) this.attrs.set('open', ''); else this.attrs.delete('open'); }
    get value() { return this._value ?? (this.tagName === 'select' ? (this.children.find(c => c.selected) ?? this.children[0])?.value ?? '' : ''); }
    set value(value) { this._value = String(value); }
}
const walk = el => [el, ...el.children.flatMap(walk)];
const namedControl = (el, label) => walk(el).find(node => node.getAttribute('aria-label') === label);
const section = (el, label) => walk(el).find(node => node.tagName === 'details' && node.firstChild.textContent === label);
const rowNames = el => el.children.filter(node => node.tagName === 'div' && node.className === 'stab-card stab-item' && node.firstChild?.className === 'stab-row').map(node => node.firstChild.firstChild.textContent);
function stubGlobal(t, key, value) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    t.after(() => { if (original) Object.defineProperty(globalThis, key, original); else delete globalThis[key]; });
}
function dom(t) {
    stubGlobal(t, 'Node', DomNode);
    stubGlobal(t, 'document', { createElement: tag => new DomNode(tag), createTextNode: text => new DomNode('', String(text)) });
}

test('cast view promotes current scope members and the selected alias, folds NPCs and restores hidden settings', t => {
    dom(t);
    const { settings, cast } = fixture();
    context.groupId = 'group';
    context.characters.push({ name: '同伴', avatar: 'companion.png' });
    t.after(() => context.characters.pop());
    context.groups = [{ id: 'group', name: '队伍', members: ['cast.png', 'companion.png'] }];
    settings.casts['g:group'] = cast;
    getCast();
    addChar(cast, { name: '路人', aliases: ['小路'] });
    addChar(cast, { name: '店主' });
    addChar(cast, { name: '旅客' });
    settings.reading.mode = 'dialogue';
    settings.reading.dialogueSpeakers['g:group'] = '小路';
    const { el } = buildCastView();
    assert.deepEqual(rowNames(el), ['主角', '同伴', '路人']);
    assert.equal(namedControl(el, '隐藏设置：主角'), undefined);
    assert.equal(namedControl(el, '隐藏设置：同伴'), undefined);
    const others = section(el, '其他识别角色(2)');
    assert.ok(others);
    assert.equal(others.open, false);
    assert.deepEqual(rowNames(others), ['店主', '旅客']);
    assert.match(el.textContent, /当前播放范围：仅「路人」的对白/);
    assert.match(el.textContent, /不会扩大播放范围/);
    assert.match(el.textContent, /不等于禁止朗读/);
    assert.match(el.textContent, /不受整条朗读偏好限制/);
    assert.equal(walk(el).some(node => node.tagName === 'button' && node.textContent === '移除'), false);

    namedControl(el, '隐藏设置：路人').dispatchEvent(new Event('click'));
    assert.deepEqual(rowNames(el), ['主角', '同伴']);
    assert.equal(settings.reading.dialogueSpeakers['g:group'], '小路');
    assert.equal(section(el, '已隐藏角色(1)').open, false);
    assert.equal(namedControl(el, '路人的声音'), undefined);
    assert.match(el.textContent, /当前播放范围：仅「路人」的对白/);
    namedControl(el, '恢复设置：路人').dispatchEvent(new Event('click'));
    assert.deepEqual(rowNames(el), ['主角', '同伴', '路人']);
    assert.equal(section(el, '已隐藏角色(1)'), undefined);
    namedControl(el, '隐藏设置：店主').dispatchEvent(new Event('click'));
    namedControl(el, '恢复设置：店主').dispatchEvent(new Event('click'));
    assert.equal(section(el, '其他识别角色(2)').open, true, 'restored NPC settings are immediately reachable');

    settings.reading.dialogueSpeakers['g:group'] = '玩家';
    assert.match(buildCastView().el.textContent, /当前播放范围：仅「你（用户角色）」的对白/);
    settings.reading.dialogueSpeakers['g:group'] = '';
    assert.match(buildCastView().el.textContent, /当前播放范围：所有角色对白/);
    settings.reading.mode = 'audiobook';
    assert.match(buildCastView().el.textContent, /当前播放范围：整条回复/);
});

test('reading view uses a single dialogue scope choice including hidden characters and canonicalizes saved aliases', t => {
    dom(t);
    const { settings, cast } = fixture();
    addChar(cast, { name: '路人', aliases: ['小路'] });
    removeChar(cast, '路人');
    settings.reading.mode = 'dialogue';
    settings.reading.dialogueSpeakers['c:cast.png'] = '小路';
    const { el } = buildReadingView();
    const tapScope = namedControl(el, '点读范围');
    assert.equal(tapScope.value, 'quotes');
    assert.deepEqual(tapScope.children.map(option => option.value), ['quotes', 'all']);
    tapScope.value = 'all';
    tapScope.dispatchEvent(new Event('change'));
    assert.equal(settings.reading.tapScope, 'all');
    const speaker = namedControl(el, '对白范围');
    assert.equal(speaker.tagName, 'select');
    assert.equal(speaker.getAttribute('multiple'), null);
    assert.deepEqual(speaker.children.map(option => option.value), ['', '你', '主角', '路人']);
    assert.equal(speaker.value, '路人');
    assert.match(el.textContent, /只选一人或所有角色/);
    assert.doesNotMatch(el.textContent, /不在当前名单/);
    speaker.dispatchEvent(new Event('change'));
    assert.equal(settings.reading.dialogueSpeakers['c:cast.png'], '路人');
    speaker.value = '';
    speaker.dispatchEvent(new Event('change'));
    assert.equal(Object.hasOwn(settings.reading.dialogueSpeakers, 'c:cast.png'), false);
    const mode = namedControl(el, '默认朗读方式');
    mode.value = 'audiobook';
    mode.dispatchEvent(new Event('change'));
    assert.equal(speaker.parent.hidden, true);
    mode.value = 'dialogue';
    mode.dispatchEvent(new Event('change'));
    assert.equal(speaker.parent.hidden, false);
});

test('single-role playback still filters other and unknown speakers while hidden aliases use the saved voice; sentence playback bypasses reply scope', async t => {
    const { settings, cast } = fixture();
    Object.assign(settings.analysis, { url: 'https://example.invalid/v1', model: 'cast-fixture' });
    Object.assign(settings.tts.openai, { baseUrl: 'https://example.invalid/v1', voice: 'default' });
    settings.tts.active = 'openai';
    settings.reading.mode = 'dialogue';
    settings.reading.dialogueSpeakers['c:cast.png'] = '小路';
    addChar(cast, { name: '路人', aliases: ['小路'] });
    setRoleChoice(cast, { kind: 'char', name: '路人' }, 'npc');
    removeChar(cast, '路人');
    context.chat = [{ name: '主角', mes: '旁白。\n“隐藏角色的对白。”\n“主角的对白。”\n“说话人不明。”\n“漏标的对白。”', swipe_id: 0 }];
    analyze = async () => ({ content: '1|N|-|-\n2|D|小路|-\n3|D|主角|-\n4|D|?|-\n@路人|m|小路' });
    const sent = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(url, 'https://example.invalid/v1/audio/speech');
        const { input, voice } = JSON.parse(options.body);
        sent.push({ input, voice });
        return new Response('fixture', { headers: { 'Content-Type': 'audio/wav' } });
    });
    stubGlobal(t, 'Audio', class {
        play() { const ended = this.onended; if (ended) setImmediate(ended); return Promise.resolve(); }
        pause() {}
        load() {}
        removeAttribute() { this.src = ''; }
    });
    t.after(stopReading);
    assert.equal(await readMessage(0), true);
    assert.deepEqual(sent, [{ input: '隐藏角色的对白。', voice: 'npc' }]);
    assert.deepEqual(cast.chars.map(c => c.name), ['主角']);
    assert.deepEqual(cast.hiddenChars.map(c => c.name), ['路人']);
    assert.deepEqual(resolveSpeaker(cast, '小路'), { kind: 'char', name: '路人', label: '路人' });
    assert.equal(await readMessage(0, { line: 3, mode: 'audiobook' }), true);
    assert.deepEqual(sent.at(-1), { input: '主角的对白。', voice: 'default' });
    setRoleChoice(cast, { kind: 'char', name: '小路' }, '');
    assert.equal(await readMessage(0), false, 'skip, rather than hiding, prevents reading');
    assert.equal(sent.length, 2);
    restoreChar(cast, '小路');
    setRoleChoice(cast, { kind: 'char', name: '路人' }, 'npc');
    assert.equal(await readMessage(0), true);
    assert.equal(cast.chars.some(c => c.name === '路人'), true);
});
