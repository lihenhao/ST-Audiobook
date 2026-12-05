import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { segmentMessage } from '../src/text/segment.js';
import { locateReadingResult } from '../src/text/tap-position.js';

async function fixture(t, raw = 'Narration. “Hello there.”', opts = {}) {
    const timers = new Map();
    const listeners = new Map();
    const otherClicks = [];
    listeners.set('click', [event => otherClicks.push(event.detail)]);
    const reading = { tapToRead: true, tapScope: 'quotes' };
    const calls = [], statuses = [];
    const snap = { text: raw, opts };
    let current = true, collapsed = true, hit = true, unlocks = 0;
    const node = { nodeType: 3, data: raw };
    const mes = { getAttribute: () => '0' };
    const body = {
        isConnected: true,
        closest: () => mes,
        contains: value => value === node,
    };
    node.parentElement = { closest: () => body };
    const target = { closest: selector => selector === '.mes_text' ? body : null, contains: value => value === node };
    const chat = {
        addEventListener(type, fn) { listeners.set(type, [...(listeners.get(type) ?? []), fn]); },
        removeEventListener(type, fn) { listeners.set(type, (listeners.get(type) ?? []).filter(listener => listener !== fn)); },
    };
    const doc = {
        getSelection: () => ({ isCollapsed: collapsed }),
        caretPositionFromPoint: eventX => hit ? { offsetNode: node, offset: eventX } : null,
        createRange: () => ({
            setStart(_node, offset) { this.offset = offset; },
            setEnd() {},
            getClientRects() { return [{ top: 0, bottom: 20, left: this.offset, right: this.offset + 1 }]; },
        }),
        createTreeWalker: () => {
            let seen = false;
            return { currentNode: node, nextNode() { if (seen) return false; seen = true; return true; } };
        },
    };
    const previous = Object.getOwnPropertyDescriptor(globalThis, '__tapReadingDeps');
    globalThis.__tapReadingDeps = {
        readerBus: { emit: (_type, detail) => statuses.push(detail) },
        readMessage: (...args) => { calls.push(args); },
        getSettings: () => ({ reading }),
        snapshot: () => current ? snap : null,
        isCurrent: () => current,
        segFor: () => segmentMessage(raw, opts),
        locateReadingResult,
        uuid: () => 'test-tap',
        unlock: () => { unlocks++; },
        document: doc, Node: { TEXT_NODE: 3 }, NodeFilter: { SHOW_TEXT: 4 },
        setTimeout: (fn, delay) => { const id = {}; timers.set(id, { fn, delay }); return id; },
        clearTimeout: id => timers.delete(id),
    };
    t.after(() => {
        if (previous) Object.defineProperty(globalThis, '__tapReadingDeps', previous);
        else delete globalThis.__tapReadingDeps;
    });
    const source = (await readFile(new URL('../src/ui/tap-reading.js', import.meta.url), 'utf8')).replace(/^import .*;\r?\n/gm, '');
    const prelude = 'const { readerBus, readMessage, getSettings, snapshot, isCurrent, segFor, locateReadingResult, uuid, unlock, document, Node, NodeFilter, setTimeout, clearTimeout } = globalThis.__tapReadingDeps;\n';
    const { installTapReading } = await import(`data:text/javascript;base64,${Buffer.from(prelude + source).toString('base64')}#${Math.random()}`);
    const dispose = installTapReading(chat);
    t.after(dispose);
    const fire = (type, options = {}) => {
        const event = { target, button: 0, clientX: raw.indexOf('Hello') >= 0 ? raw.indexOf('Hello') : raw.indexOf('First'), clientY: 10, timeStamp: 1000, detail: 1,
            preventDefault() { throw new Error('must not consume the click'); },
            stopPropagation() { throw new Error('must not stop propagation'); },
            stopImmediatePropagation() { throw new Error('must not stop other listeners'); }, ...options };
        for (const listener of listeners.get(type) ?? []) listener(event);
        return event;
    };
    return {
        calls, statuses, timers, reading, body, node, fire, dispose, otherClicks,
        tap(options = {}) { fire('pointerdown', options); return fire('click', { ...options, timeStamp: (options.timeStamp ?? 1000) + 30 }); },
        flush() { for (const [id, timer] of [...timers]) { timers.delete(id); assert.equal(timer.delay, 450); timer.fn(); } },
        setCurrent(value) { current = value; }, setSelection(value) { collapsed = value; }, setHit(value) { hit = value; },
        get unlocks() { return unlocks; },
    };
}

test('quoted sentence confirms after 450ms as the full quote unit, preserving mobile unlock before timer', async t => {
    const raw = 'Narration. “First? Second. Last!” (译文。) Tail.';
    const f = await fixture(t, raw);
    f.tap({ clientX: raw.indexOf('Second') });
    assert.equal(f.unlocks, 1);
    assert.equal(f.calls.length, 0);
    assert.deepEqual(f.statuses, []);
    f.flush();
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0][1].sentence, 'First? Second. Last!');
    assert.equal(f.calls[0][1].sentenceStart, raw.indexOf('“'));
    assert.equal(f.calls[0][1].sentenceEnd, raw.indexOf('”') + 1);
    assert.equal(f.calls[0][1].unitStart, raw.indexOf('“'));
    assert.equal(f.calls[0][1].unitEnd, raw.indexOf('”') + 1);
    assert.equal(f.statuses.length, 1);
});

test('nested quoted text reads one complete quote unit with its punctuation and excludes attached translation', () => {
    const raw = '“First? ‘Nested! Still nested.’ Second?” (附加译文。)';
    const units = segmentMessage(raw).units;
    for (const word of ['First', 'Nested', 'Still', 'Second']) {
        const at = raw.indexOf(word);
        const { hit } = locateReadingResult(raw, {}, units, { block: raw, at, full: raw, fullAt: at });
        assert.ok(hit, `${word} should locate inside the quote`);
        assert.equal(hit.sentence, 'First? ‘Nested! Still nested.’ Second?');
        assert.equal(raw.slice(hit.sentenceStart, hit.sentenceEnd), '“First? ‘Nested! Still nested.’ Second?”');
    }
});

test('triple click is delivered to another listener without audio requests or status overlays', async t => {
    const f = await fixture(t);
    for (let i = 0; i < 3; i++) {
        f.tap({ timeStamp: 1000 + i * 120, detail: i + 1 });
    }
    f.flush();
    assert.deepEqual(f.otherClicks, [1, 2, 3]);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.statuses, []);
    // A later independent single click still works.
    f.tap({ timeStamp: 2500 });
    f.flush();
    assert.equal(f.calls.length, 1);
});

test('repeated mobile clicks with detail=1 and a second pointerdown cancel the first pending tap', async t => {
    const f = await fixture(t);
    f.tap();
    f.tap({ timeStamp: 1200, detail: 1 });
    f.tap({ timeStamp: 1400, detail: 1 });
    f.flush();
    assert.equal(f.calls.length, 0);
    f.tap({ timeStamp: 3000 });
    f.fire('pointerdown', { timeStamp: 3200 });
    f.flush();
    assert.equal(f.calls.length, 0);
});

test('narration, filtered content and missed positions are silent; all-body scope permits narration', async t => {
    const f = await fixture(t);
    f.tap({ clientX: 2 });
    f.flush();
    assert.deepEqual(f.statuses, []);
    assert.equal(f.calls.length, 0);
    f.reading.tapScope = 'all';
    f.tap({ clientX: 2, timeStamp: 2000 });
    f.flush();
    assert.equal(f.calls[0][1].sentence, 'Narration.');
    f.setHit(false);
    f.tap({ timeStamp: 3000 });
    f.flush();
    assert.equal(f.calls.length, 1);
    assert.equal(f.statuses.length, 1);
});

test('filtered quotes and translations outside quotation marks are ignored silently', async t => {
    await t.test('filtered quote', async t => {
        const f = await fixture(t, '<status>“Hello there.”</status>', { skipTags: ['status'] });
        f.tap();
        f.flush();
        assert.deepEqual(f.calls, []);
        assert.deepEqual(f.statuses, []);
        assert.equal(f.unlocks, 0);
    });
    await t.test('translation outside quotes', async t => {
        const raw = '“Hello there.”\n（你好。）';
        const f = await fixture(t, raw);
        f.tap({ clientX: raw.indexOf('你好') });
        f.flush();
        assert.deepEqual(f.calls, []);
        assert.deepEqual(f.statuses, []);
    });
});

test('settings, selection, snapshot, DOM disconnect and disposal invalidate delayed taps', async t => {
    for (const change of [f => f.reading.tapToRead = false, f => f.reading.tapScope = 'all',
        f => f.setCurrent(false), f => f.setSelection(false), f => f.body.isConnected = false,
        f => f.dispose(), f => f.fire('pointercancel'), f => f.node.data = 'Replaced text']) {
        await t.test(String(change), async t => {
            const f = await fixture(t);
            f.tap();
            change(f);
            f.flush();
            assert.equal(f.calls.length, 0);
            assert.deepEqual(f.statuses, []);
        });
    }
});

test('clicks prevented by another plugin later in dispatch are not played', async t => {
    const f = await fixture(t);
    const e = f.tap();
    e.defaultPrevented = true;
    f.flush();
    assert.equal(f.calls.length, 0);
    assert.deepEqual(f.statuses, []);
});
