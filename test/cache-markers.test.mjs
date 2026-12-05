import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { initSettings } from '../src/settings.js';
import { hashText } from '../src/util.js';
import { getCast, addChar } from '../src/cast.js';
import { snapshot, analysisBus } from '../src/analysis/engine.js';
import { cacheBus, clearAudioCache, splitForSpeech } from '../src/audio-cache.js';
import { PROVIDERS } from '../src/tts/index.js';
import { mountCacheMarkers } from '../src/ui/cache-markers.js';

// A deliberately small DOM harness: real marker/cache/segment/locator code runs;
// layout, event delivery and Range endpoints are deterministic, not browser rendering.
class Element extends EventTarget {
    constructor(doc, tag, attrs = {}) {
        super();
        this.ownerDocument = doc;
        this.tagName = tag;
        this.nodeType = 1;
        this.attrs = { ...attrs };
        this.childNodes = [];
        this.hidden = false;
        this.rect = { top: 20, bottom: 120, left: 20, right: 700, width: 680, height: 100 };
        this.computed = { display: 'block', visibility: 'visible' };
        this.classList = { contains: name => (this.className ?? '').split(' ').includes(name) };
    }
    get className() { return this.attrs.class ?? ''; }
    set className(value) { this.attrs.class = value; }
    getAttribute(name) { return this.attrs[name] ?? null; }
    setAttribute(name, value) { this.attrs[name] = String(value); }
    get isConnected() { return this.ownerDocument.documentElement?.contains(this) ?? false; }
    appendChild(node) { node.parentElement = this; this.childNodes.push(node); return node; }
    remove() {
        if (this.parentElement) this.parentElement.childNodes = this.parentElement.childNodes.filter(node => node !== this);
        this.parentElement = null;
    }
    contains(node) { return node === this || this.childNodes.some(child => child === node || child.contains?.(node)); }
    matches(selector) {
        return selector.split(',').some(part => {
            const value = part.trim();
            return value.startsWith('.') ? this.classList.contains(value.slice(1)) : this.tagName === value;
        });
    }
    closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null; }
    querySelectorAll(selector) { return this.childNodes.flatMap(child => child.nodeType === 1 ? [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)] : []); }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
    getBoundingClientRect() { return this.rect; }
    getClientRects() { return this.computed.display === 'none' ? [] : [this.rect]; }
    set textContent(text) { this.childNodes = []; this.appendChild(this.ownerDocument.createTextNode(text)); }
    get textContent() { return this.childNodes.map(node => node.textContent).join(''); }
}
class TextNode {
    constructor(doc, data) { this.ownerDocument = doc; this.data = data; this.nodeType = 3; }
    get textContent() { return this.data; }
}
class Document extends EventTarget {
    constructor(native) {
        super();
        this.observers = [];
        const doc = this;
        this.defaultView = new EventTarget();
        Object.assign(this.defaultView, {
            innerWidth: 900, innerHeight: 800,
            CSS: native ? { highlights: new Map() } : {},
            Highlight: class extends Array { constructor(...ranges) { super(); this.push(...ranges); } },
            NodeFilter: { SHOW_TEXT: 4 },
            getComputedStyle: el => el.computed,
            MutationObserver: class {
                constructor(fn) { this.fn = fn; this.targets = []; doc.observers.push(this); }
                observe(target, options) { this.targets.push({ target, options }); }
                disconnect() { this.disconnected = true; }
            },
        });
        this.documentElement = new Element(this, 'html');
    }
    createElement(tag) { return new Element(this, tag); }
    createTextNode(text) { return new TextNode(this, String(text)); }
    createTreeWalker(root) {
        const nodes = [];
        const visit = node => node.nodeType === 3 ? nodes.push(node) : node.childNodes.forEach(visit);
        visit(root);
        let index = -1;
        return { nextNode() { this.currentNode = nodes[++index]; return !!this.currentNode; } };
    }
    createRange() {
        return {
            setStart(node, offset) { assert.ok(offset >= 0 && offset <= node.data.length); this.startContainer = node; this.startOffset = offset; },
            setEnd(node, offset) { assert.ok(offset >= 0 && offset <= node.data.length); this.endContainer = node; this.endOffset = offset; },
        };
    }
    querySelector(selector) { return this.documentElement.querySelector(selector); }
    mutate(target, extra = {}) {
        const record = { target, type: 'childList', addedNodes: [], removedNodes: [], ...extra };
        for (const observer of this.observers) {
            if (observer.disconnected) continue;
            const matches = observer.targets.some(({ target: root, options }) => {
                if (target !== root && !(options.subtree && root.contains(target))) return false;
                if (!options[record.type]) return false;
                return record.type !== 'attributes' || !options.attributeFilter || options.attributeFilter.includes(record.attributeName);
            });
            if (matches) observer.fn([record]);
        }
    }
}

let sequence = 0;
let stores = new Map();
let reads = [];
let readHook;
const context = {
    extensionSettings: {}, name1: 'Player', characterId: '0', characters: [{ name: 'Hero', avatar: 'markers.png' }],
    chat: [], getCurrentChatId: () => `cache-markers-${sequence}`, saveSettingsDebounced() {},
    ChatCompletionService: { processRequest() { throw new Error('Markers must not call a model'); } },
};
const savedHost = globalThis.SillyTavern;
globalThis.SillyTavern = {
    getContext: () => context,
    libs: { localforage: { createInstance({ storeName }) {
        const values = () => {
            if (!stores.has(storeName)) stores.set(storeName, new Map());
            return stores.get(storeName);
        };
        return {
            async getItem(key) {
                reads.push({ storeName, key });
                const value = values().get(key) ?? null;
                await readHook?.(storeName, key);
                return value;
            },
            async setItem(key, value) { values().set(key, value); },
            async removeItem(key) { values().delete(key); },
            async clear() { values().clear(); },
            async iterate(fn) { for (const [key, value] of values()) fn(value, key); },
        };
    } } },
};
test.after(() => { globalThis.SillyTavern = savedHost; });
const flush = () => new Promise(resolve => setImmediate(resolve));

async function fixture(t, { native = true, raw = 'First sentence. Second sentence.', visible = raw } = {}) {
    sequence++;
    readHook = null;
    await clearAudioCache();
    stores = new Map();
    reads = [];
    context.extensionSettings = {};
    context.chat = [{ name: 'Hero', mes: raw, swipe_id: 0 }];
    const settings = initSettings();
    settings.analysis.method = 'rules';
    settings.tts.active = 'openai';
    settings.tts.openai.voice = 'markers-default';
    const cast = getCast();
    const doc = new Document(native);
    const chat = doc.documentElement.appendChild(new Element(doc, 'div', { id: 'chat' }));
    chat.rect = { top: 0, bottom: 800, left: 0, right: 900, width: 900, height: 800 };
    const mes = chat.appendChild(new Element(doc, 'div', { class: 'mes', mesid: '0', is_user: 'false', is_system: 'false' }));
    const body = mes.appendChild(new Element(doc, 'div', { class: 'mes_text' }));
    const node = body.appendChild(doc.createTextNode(visible));
    const timers = new Set(), intervals = new Set(), disposers = [];
    t.mock.method(globalThis, 'setTimeout', fn => { const timer = { fn }; timers.add(timer); return timer; });
    t.mock.method(globalThis, 'clearTimeout', timer => timers.delete(timer));
    t.mock.method(globalThis, 'setInterval', (fn, delay) => { const timer = { fn, delay }; intervals.add(timer); return timer; });
    t.mock.method(globalThis, 'clearInterval', timer => intervals.delete(timer));
    t.mock.method(globalThis, 'fetch', () => { throw new Error('Markers must not request network'); });
    const originals = Object.fromEntries(Object.entries(PROVIDERS).map(([id, provider]) => [id, provider.mod]));
    for (const provider of Object.values(PROVIDERS)) provider.mod = { synthesize() { throw new Error('Markers must not synthesize'); } };
    t.after(() => {
        disposers.forEach(dispose => dispose());
        readHook = null;
        for (const [id, mod] of Object.entries(originals)) PROVIDERS[id].mod = mod;
        assert.equal(intervals.size, 0, 'unmount removes polling');
        assert.equal(timers.size, 0, 'unmount removes pending render timers');
    });
    function key(text, provider = 'openai', voice = settings.tts[provider].voice) {
        const c = settings.tts[provider];
        return `${provider}.${hashText(JSON.stringify([provider, c.baseUrl ?? '', c.model, c.format ?? '', c.latency ?? '', c.speed, voice, text]))}`;
    }
    function seed(text, provider = 'openai', voice = settings.tts[provider].voice) {
        if (!stores.has('audio')) stores.set('audio', new Map());
        const id = key(text, provider, voice);
        stores.get('audio').set(id, new Blob(['already cached']));
        return id;
    }
    function labels(values) {
        const snap = snapshot(0);
        if (!stores.has('analysis')) stores.set('analysis', new Map());
        stores.get('analysis').set(snap.fp, { v: 2, fp: snap.fp, by: 'ai', labels: values });
    }
    function mount() { const dispose = mountCacheMarkers(chat); disposers.push(dispose); return dispose; }
    async function run() {
        for (const timer of [...timers]) { timers.delete(timer); timer.fn(); }
        await flush();
        await flush();
    }
    const ranges = () => [...(doc.defaultView.CSS.highlights?.get('stab-cached') ?? [])];
    return { doc, chat, mes, body, node, settings, cast, key, seed, labels, mount, run, ranges, timers, intervals, poll: () => [...intervals].forEach(timer => timer.fn()) };
}

test('reply inspection uses exact reader chunks; standalone sentence cache is not a combined-unit hit', async t => {
    const f = await fixture(t);
    f.seed('First sentence.');
    f.seed('Second sentence.');
    f.mount();
    await f.run();
    assert.equal(f.ranges().length, 0);
    assert.deepEqual(reads.filter(read => read.storeName === 'audio').map(read => read.key), [f.key(context.chat[0].mes)]);
    f.seed(context.chat[0].mes);
    cacheBus.emit('ready', { provider: 'openai' });
    await f.run();
    assert.equal(f.ranges().length, 1);
    assert.equal(f.ranges()[0].endOffset, f.node.data.length);
});

test('tap candidates use the real sentence locator and exact trimmed requests', async t => {
    const f = await fixture(t);
    f.settings.reading.tapToRead = true;
    f.seed('Second sentence.');
    f.mount();
    await f.run();
    assert.equal(f.ranges().length, 1);
    const range = f.ranges()[0];
    assert.equal(range.startOffset, 16);
    assert.equal(range.endOffset, 32);
    assert.ok(reads.some(read => read.key === f.key('Second sentence.')));
    assert.ok(!reads.some(read => read.key === f.key(' Second sentence.')));
});

test('UTF-16 ranges survive emoji, nested formatted text and NFC across text nodes', async t => {
    const raw = '“🙂 **Cafe\u0301** <em>👩‍💻 hello</em>.”';
    const f = await fixture(t, { raw, visible: '' });
    f.body.childNodes = [];
    const start = f.body.appendChild(f.doc.createTextNode('“🙂 Caf'));
    const bold = f.body.appendChild(new Element(f.doc, 'strong'));
    bold.appendChild(f.doc.createTextNode('e'));
    const em = f.body.appendChild(new Element(f.doc, 'em'));
    em.appendChild(f.doc.createTextNode('\u0301 👩‍💻 hel'));
    const last = f.body.appendChild(f.doc.createTextNode('lo.”'));
    f.seed('🙂 Cafe\u0301 👩‍💻 hello.');
    f.mount();
    await f.run();
    assert.equal(f.ranges().length, 1);
    const range = f.ranges()[0];
    assert.equal(range.startContainer, start);
    assert.equal(range.startOffset, 1);
    assert.equal(range.endContainer, last);
    assert.equal(range.endOffset, 3);
    assert.equal(f.body.textContent, '“🙂 Cafe\u0301 👩‍💻 hello.”');
    assert.equal(bold.childNodes.length, 1, 'no wrapper nodes replace formatted content');
});

test('raw unit bounds distinguish repeated occurrences; mismatched rendering is never guessed', async t => {
    const f = await fixture(t, { raw: '“Same 🙂.”\n“Same 🙂.”' });
    f.seed('Same 🙂.');
    f.mount();
    await f.run();
    assert.deepEqual(f.ranges().map(range => [range.startOffset, range.endOffset]), [[1, 9], [12, 20]]);
    f.node.data = 'Same 🙂.';
    f.doc.mutate(f.node, { type: 'characterData' });
    assert.equal(f.ranges().length, 0);
    await f.run();
    assert.equal(f.ranges().length, 0, 'one repeated substring cannot identify an occurrence');
});

test('long-unit partial hits check individual exact splitForSpeech chunks including whitespace', async t => {
    const raw = Array.from({ length: 90 }, (_, i) => `Hello 🙂 ${i}. `).join('');
    const f = await fixture(t, { raw });
    const text = raw.trim();
    const parts = splitForSpeech(text);
    assert.ok(parts.length > 2);
    f.seed(parts[1]);
    f.mount();
    await f.run();
    const start = parts[0].length + parts[1].length - parts[1].trimStart().length;
    const end = parts[0].length + parts[1].trimEnd().length;
    assert.ok(f.ranges().some(range => range.startOffset === start && range.endOffset === end));
    assert.ok(reads.some(read => read.key === f.key(parts[1])));
    assert.ok(!reads.some(read => read.key === f.key(parts[1].trim())), 'do not trim reply chunks');
});

test('line types, dialogue speaker aliases, fallback labels and skipped roles match reader filters', async t => {
    const f = await fixture(t, { raw: 'Narration.\n“Hero line.”\n“Other line.”\n“Thought line.”\n“Skipped line.”\n“Rule line.”' });
    addChar(f.cast, { name: 'Other' });
    f.cast.chars[0].aliases = ['Alias'];
    f.labels([['N'], ['D', 'Alias'], ['D', 'Other'], ['T', 'Hero'], ['S'], null]);
    for (const text of ['Narration.', 'Hero line.', 'Other line.', 'Thought line.', 'Skipped line.', 'Rule line.']) f.seed(text);
    Object.assign(f.settings.reading, { mode: 'dialogue', dialogueSpeakers: { 'c:markers.png': 'Hero' } });
    f.mount();
    await f.run();
    assert.equal(f.ranges().length, 1);
    assert.equal(f.node.data.slice(f.ranges()[0].startOffset, f.ranges()[0].endOffset), 'Hero line.');
    f.cast.chars[0].voice = '';
    f.poll();
    await f.run();
    assert.equal(f.ranges().length, 0);
    delete f.cast.chars[0].voice;
    Object.assign(f.settings.reading, { mode: 'audiobook', thoughts: false });
    f.poll();
    await f.run();
    assert.equal(f.ranges().length, 4, 'narration, both dialogues and rules, but not thought/skip');
});

test('translation-only requests exclude original text and obey include filters with visible outside content', async t => {
    const f = await fixture(t, { raw: '<status>Outside.</status><content>“Hello world.”（你好世界。）</content>', visible: 'Outside.“Hello world.”（你好世界。）' });
    Object.assign(f.settings.reading, { translation: 'translation', filterMode: 'include', onlyTags: 'content', skipTags: 'status' });
    f.seed('Hello world.');
    f.seed('你好世界。');
    f.mount();
    await f.run();
    assert.equal(f.ranges().length, 1);
    const range = f.ranges()[0];
    assert.equal(f.node.data.slice(range.startOffset, range.endOffset), '你好世界。');
    assert.deepEqual(reads.filter(read => read.storeName === 'audio').map(read => read.key), [f.key('你好世界。')]);
});

test('provider, saved voice and cache configuration identities are rechecked', async t => {
    const f = await fixture(t, { raw: '“Voice identity.”' });
    f.settings.voices.push({ id: 'saved', provider: 'fish', voice: 'fish-role' });
    f.cast.chars[0].voice = 'saved';
    f.seed('Voice identity.', 'openai');
    f.seed('Voice identity.', 'fish', 'wrong-voice');
    f.mount();
    await f.run();
    assert.equal(f.ranges().length, 0);
    f.seed('Voice identity.', 'fish', 'fish-role');
    cacheBus.emit('ready', { provider: 'fish' });
    await f.run();
    assert.equal(f.ranges().length, 1);
    f.settings.tts.fish.speed = 1.4;
    f.poll();
    assert.equal(f.ranges().length, 0);
    await f.run();
    assert.equal(f.ranges().length, 0);
});

test('only visible assistant messages are inspected, without arbitrary last-message truncation', async t => {
    const f = await fixture(t, { raw: 'Visible.' });
    for (let i = 1; i < 17; i++) {
        context.chat.push({ name: 'Hero', mes: `Reply ${i}.`, swipe_id: 0, is_user: i === 1, is_system: i === 2 });
        const mes = f.chat.appendChild(new Element(f.doc, 'div', { class: 'mes', mesid: String(i), is_user: String(i === 1), is_system: String(i === 2) }));
        mes.appendChild(new Element(f.doc, 'div', { class: 'mes_text' })).textContent = `Reply ${i}.`;
        if (i === 3) mes.hidden = true;
        if (i === 4) Object.assign(mes.rect, { top: 850, bottom: 950 });
        if (i === 5) mes.computed.visibility = 'hidden';
        f.seed(`Reply ${i}.`);
    }
    f.seed('Visible.');
    f.mount();
    await f.run();
    assert.equal(f.ranges().length, 12);
    for (let i = 1; i <= 5; i++) assert.ok(!reads.some(read => read.key === f.key(`Reply ${i}.`)));
    assert.ok(reads.some(read => read.key === f.key('Visible.')), 'old visible messages are not dropped by a last-12 slice');
});

test('toggle events clear immediately after settings handler and invalidate reads during debounce', async t => {
    const f = await fixture(t, { raw: 'Cached.' });
    f.seed('Cached.');
    f.mount();
    await f.run();
    assert.equal(f.ranges().length, 1);
    f.settings.reading.showCachedMarkers = false; // Target checkbox handler precedes bubbling.
    f.doc.dispatchEvent(new Event('change'));
    await Promise.resolve();
    assert.equal(f.ranges().length, 0);
    assert.equal(f.timers.size, 0);
    await clearAudioCache(); // Force the next check through the gated disk read, not memory.
    f.seed('Cached.');
    f.settings.reading.showCachedMarkers = true;
    f.poll(); // Programmatic settings changes are independent of unrelated DOM.
    const gate = Promise.withResolvers(), entered = Promise.withResolvers();
    readHook = (name) => { if (name === 'audio') { entered.resolve(); return gate.promise; } };
    const running = f.run();
    await entered.promise;
    f.settings.reading.showCachedMarkers = false;
    f.doc.dispatchEvent(new Event('input'));
    await Promise.resolve();
    gate.resolve();
    await running;
    assert.equal(f.ranges().length, 0, 'obsolete async hit cannot repaint');
});

test('clear, analysis changes, DOM mutation and silent swipe invalidate pending generations', async t => {
    const f = await fixture(t, { raw: 'Cached.' });
    f.seed('Cached.');
    const gate = Promise.withResolvers(), entered = Promise.withResolvers();
    readHook = name => { if (name === 'audio') { entered.resolve(); return gate.promise; } };
    f.mount();
    const running = f.run();
    await entered.promise;
    cacheBus.emit('ready', { provider: 'openai' });
    gate.resolve();
    await running;
    assert.equal(f.ranges().length, 0, 'schedule invalidates before the next render starts');
    readHook = null;
    await f.run();
    assert.equal(f.ranges().length, 1);
    await clearAudioCache();
    assert.equal(f.ranges().length, 0);
    await f.run();
    assert.equal(f.ranges().length, 0);
    f.seed('Cached.');
    analysisBus.emit('override', { mesId: 0 });
    await f.run();
    assert.equal(f.ranges().length, 1);
    context.chat[0].swipe_id++;
    f.poll();
    assert.equal(f.ranges().length, 0);
    await f.run();
    assert.equal(f.ranges().length, 1, 'same exact audio may safely serve a new swipe');
    f.node.data = 'Edited.';
    f.doc.mutate(f.node, { type: 'characterData' });
    assert.equal(f.ranges().length, 0);
    await f.run();
    assert.equal(f.ranges().length, 0);
});

test('fallback badges attach outside text, ignore their own mutations, and remount/dispose cleanly', async t => {
    const f = await fixture(t, { native: false, raw: 'Cached.' });
    f.seed('Cached.');
    const first = f.mount();
    await f.run();
    const badge = f.mes.querySelector('.stab-cache-marker');
    assert.ok(badge);
    assert.equal(badge.parentElement, f.mes);
    assert.equal(f.body.childNodes[0], f.node);
    assert.equal(f.body.textContent, 'Cached.');
    assert.equal(badge.textContent, '已缓存 1 处');
    f.doc.mutate(f.mes, { addedNodes: [badge] });
    assert.equal(f.timers.size, 0, 'badge insertions do not create observer render loops');
    const second = f.mount();
    assert.equal(badge.isConnected, false);
    assert.equal(f.intervals.size, 1);
    await f.run();
    assert.equal(f.mes.querySelectorAll('.stab-cache-marker').length, 1);
    first(); // A stale disposer must not clear a newer mount.
    assert.equal(f.mes.querySelectorAll('.stab-cache-marker').length, 1);
    second();
    assert.equal(f.mes.querySelectorAll('.stab-cache-marker').length, 0);
    assert.ok(f.doc.observers.every(observer => observer.disconnected));
    assert.equal(f.intervals.size, 0);
    cacheBus.emit('ready', { provider: 'openai' });
    assert.equal(f.timers.size, 0);
});

test('pending results cannot paint after unmount, silent settings changes, or disconnected messages', async t => {
    const f = await fixture(t, { raw: 'Cached.' });
    f.seed('Cached.');
    const gate = Promise.withResolvers(), entered = Promise.withResolvers();
    readHook = name => { if (name === 'audio') { entered.resolve(); return gate.promise; } };
    const dispose = f.mount();
    const running = f.run();
    await entered.promise;
    dispose();
    gate.resolve();
    await running;
    assert.equal(f.ranges().length, 0);
    readHook = null;
    f.mount();
    await f.run();
    assert.equal(f.ranges().length, 1);
    f.settings.reading.showCachedMarkers = false;
    f.poll();
    assert.equal(f.ranges().length, 0);
    f.settings.reading.showCachedMarkers = true;
    f.poll();
    f.mes.remove();
    await f.run();
    assert.equal(f.ranges().length, 0);
});

test('floating style storms do not serialize settings, snapshot messages or scan chat; dragging pauses layout fallback', async t => {
    const f = await fixture(t, { raw: 'Cached.' });
    const anchor = f.doc.documentElement.appendChild(new Element(f.doc, 'div', { class: 'stab-float-anchor', 'data-dragging': 'true' }));
    for (let i = 1; i <= 300; i++) {
        context.chat.push({ name: 'Hero', mes: `Offscreen ${i}.`, swipe_id: 0 });
        const mes = f.chat.appendChild(new Element(f.doc, 'div', { class: 'mes', mesid: String(i) }));
        Object.assign(mes.rect, { top: 1000, bottom: 1100 });
        mes.appendChild(new Element(f.doc, 'div', { class: 'mes_text' })).textContent = `Offscreen ${i}.`;
    }
    f.seed('Cached.');
    f.mount();
    await f.run();
    const stringify = t.mock.method(JSON, 'stringify');
    const query = t.mock.method(f.chat, 'querySelectorAll');
    const offscreen = f.chat.childNodes[300];
    const geometry = t.mock.method(offscreen, 'getBoundingClientRect');
    const message = t.mock.method(context, 'getCurrentChatId'); // Called by every snapshot.
    const diskReads = reads.length;
    for (let i = 0; i < 1000; i++) {
        anchor.setAttribute('style', `transform: translate(${i}px, 0)`);
        f.doc.mutate(anchor, { type: 'attributes', attributeName: 'style' });
    }
    assert.equal(stringify.mock.callCount(), 0, 'unrelated style mutations never enter checkSettings');
    assert.equal(message.mock.callCount(), 0, 'unrelated mutations take no snapshots');
    assert.equal(query.mock.callCount(), 0);
    assert.equal(f.timers.size, 0);
    assert.equal([...f.intervals][0].delay, 1000, 'no 250ms full-chat poll');
    for (let i = 0; i < 8; i++) f.poll();
    assert.equal(query.mock.calls.filter(call => call.arguments[0] === '.mes').length, 0, 'poll reuses known messages');
    assert.equal(geometry.mock.callCount(), 0, 'dragging skips offscreen layout discovery');
    assert.equal(message.mock.callCount(), 8, 'one snapshot per known visible message per tick');
    assert.equal(reads.length, diskReads, 'stable polling does not access storage');
    anchor.setAttribute('data-dragging', 'false');
    for (let i = 0; i < 4; i++) f.poll();
    assert.equal(geometry.mock.callCount(), 1, 'layout fallback resumes once per four ticks');
    assert.equal(f.ranges().length, 1);
});

test('hidden settings still invalidate while dragging, including while markers are disabled', async t => {
    const f = await fixture(t, { raw: 'Cached.' });
    const panel = f.doc.documentElement.appendChild(new Element(f.doc, 'div'));
    panel.hidden = true;
    f.doc.documentElement.appendChild(new Element(f.doc, 'div', { class: 'stab-float-anchor', 'data-dragging': 'true' }));
    f.seed('Cached.');
    f.mount();
    await f.run();
    f.settings.tts.openai.speed = 1.7;
    f.poll();
    assert.equal(f.ranges().length, 0);
    await f.run();
    assert.equal(f.ranges().length, 0, 'old exact cache identity cannot serve changed hidden settings');
    f.settings.reading.showCachedMarkers = false;
    f.doc.dispatchEvent(new Event('input'));
    await Promise.resolve();
    f.settings.tts.openai.speed = 1;
    f.settings.reading.showCachedMarkers = true;
    f.poll();
    await f.run();
    assert.equal(f.ranges().length, 1, 'poll detects settings even after disabled state');
});

test('ancestor visibility clears immediately and silent layout changes have a low frequency fallback', async t => {
    const f = await fixture(t, { raw: 'Cached.' });
    f.seed('Cached.');
    f.mount();
    await f.run();
    f.doc.documentElement.hidden = true;
    f.doc.mutate(f.doc.documentElement, { type: 'attributes', attributeName: 'hidden' });
    assert.equal(f.ranges().length, 0);
    await f.run();
    f.doc.documentElement.hidden = false; // No mutation or resize event.
    for (let i = 0; i < 4; i++) f.poll();
    await f.run();
    assert.equal(f.ranges().length, 1);
    f.body.computed.visibility = 'hidden';
    f.doc.mutate(f.body, { type: 'attributes', attributeName: 'class' });
    assert.equal(f.ranges().length, 0);
    await f.run();
    assert.equal(f.ranges().length, 0);
});

test('quote tap markers require exact whole-unit chunks rather than sentence cache hits', async t => {
    const f = await fixture(t, { raw: '“First sentence. Second sentence.”' });
    f.settings.reading.tapToRead = true;
    f.seed('First sentence.');
    f.seed('Second sentence.');
    f.mount();
    await f.run();
    assert.equal(f.ranges().length, 0);
    assert.deepEqual(reads.filter(read => read.storeName === 'audio').map(read => read.key), [f.key('First sentence. Second sentence.')]);
    f.seed('First sentence. Second sentence.');
    cacheBus.emit('ready', { provider: 'openai' });
    await f.run();
    assert.deepEqual(f.ranges().map(range => [range.startOffset, range.endOffset]), [[1, 33]]);
});

test('cache batch validates silent pending settings edits without per-chunk signature scans', async t => {
    const raw = Array.from({ length: 90 }, (_, i) => `Hello ${i}. `).join('');
    const f = await fixture(t, { raw });
    for (const part of splitForSpeech(raw.trim())) f.seed(part);
    const stringify = t.mock.method(JSON, 'stringify');
    f.mount();
    await f.run();
    const signatures = stringify.mock.calls.filter(call => Array.isArray(call.arguments[0]) && call.arguments[0][0] === f.settings.reading);
    assert.ok(signatures.length <= 5, 'settings signatures are bounded per render, not per cache request');
    assert.ok(f.ranges().length > 1);
    await clearAudioCache();
    for (const part of splitForSpeech(raw.trim())) f.seed(part);
    const gate = Promise.withResolvers(), entered = Promise.withResolvers();
    readHook = name => { if (name === 'audio') { entered.resolve(); return gate.promise; } };
    const running = f.run();
    await entered.promise;
    f.settings.tts.openai.speed = 1.8; // No setting event and no poll before completion.
    gate.resolve();
    await running;
    assert.equal(f.ranges().length, 0, 'final exact settings check rejects obsolete async results');
});

test('status bubbles honor hidden without the removed synthesizing bar animation', async () => {
    const css = await readFile(new URL('../style.css', import.meta.url), 'utf8');
    assert.match(css, /\.stab-fab-status\[hidden\],[\s\S]*?display:\s*none\s*!important/);
    assert.match(css, /\.stab-fab-tap-status\[hidden\],[\s\S]*?display:\s*none\s*!important/);
    assert.equal((css.match(/\.stab-fab-status\.stab-fab-synthesizing \{ animation: stab-pulse/g) ?? []).length, 0);
    assert.match(css, /\.stab-cache-marker\s*\{/);
});
