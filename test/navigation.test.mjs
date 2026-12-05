import assert from 'node:assert/strict';
import test from 'node:test';
import { createOverlayNavigation } from '../src/ui/navigation.js';

// A fresh, asynchronous history per test; no globals or shared History monkeypatches.
function host(initialState = { route: 'chat', nested: { id: 7 } }) {
    const listeners = new Set();
    const entries = [{ state: structuredClone(initialState), url: 'https://host.invalid/chat?q=1#message-7' }];
    const traversals = [];
    const calls = [];
    let index = 0;
    const win = {
        location: { get href() { return entries[index].url; }, get hash() { return new URL(this.href).hash; } },
        addEventListener(type, fn) { if (type === 'popstate') listeners.add(fn); },
        removeEventListener(type, fn) { if (type === 'popstate') listeners.delete(fn); },
        history: {
            get state() { return structuredClone(entries[index].state); },
            get length() { return entries.length; },
            pushState(state, title, url) {
                calls.push(['push', url]);
                entries.splice(index + 1);
                entries.push({ state: structuredClone(state), url: url === undefined ? entries[index].url : new URL(url, win.location.href).href });
                index++;
            },
            replaceState(state, title, url) {
                calls.push(['replace', url]);
                entries[index] = { state: structuredClone(state), url: url === undefined ? entries[index].url : new URL(url, win.location.href).href };
            },
            go(delta) { calls.push(['go', delta]); traversals.push(delta); },
            back() { this.go(-1); },
            forward() { this.go(1); },
        },
    };
    function emit(state) {
        const event = { state, stopImmediatePropagation() { assert.fail('must not stop host listeners'); } };
        for (const fn of [...listeners]) fn(event);
    }
    async function flush() {
        // Both the controller's microtasks and browser traversal tasks must settle.
        for (let count = 0; count < 30; count++) {
            await Promise.resolve();
            if (!traversals.length) { await Promise.resolve(); if (!traversals.length) return; }
            const next = index + traversals.shift();
            if (next >= 0 && next < entries.length) { index = next; emit(win.history.state); }
        }
        assert.fail('history should settle without trapping the user');
    }
    return { win, entries, calls, listeners, traversals, emit, flush, get index() { return index; } };
}

function fixture(initialState) {
    const h = host(initialState);
    const backs = [];
    let closes = 0;
    const nav = createOverlayNavigation({ window: h.win, onBack: depth => backs.push(depth), onClose: () => closes++ });
    return { ...h, host: h, nav, backs, get closes() { return closes; } };
}

const goes = f => f.calls.filter(call => call[0] === 'go').map(call => call[1]);

test('enter pushes one same-URL sentinel, preserves host fields, and is idempotent', () => {
    const f = fixture();
    const original = f.win.history.state;
    const url = f.win.location.href;
    const methods = { ...f.win.history };
    assert.equal(f.nav.enter(), 1);
    assert.equal(f.nav.depth, 1);
    assert.equal(f.nav.enter(), 1);
    assert.equal(f.win.history.length, 2);
    assert.equal(f.win.location.href, url);
    assert.equal(f.win.location.hash, '#message-7');
    assert.equal(f.win.history.state.route, original.route);
    assert.deepEqual(f.win.history.state.nested, original.nested);
    assert.deepEqual(f.calls, [['replace', undefined], ['push', undefined]]);
    assert.equal(f.win.history.pushState, methods.pushState);
    assert.equal(f.win.history.go, methods.go);
});

test('nested hardware back reports absolute depths then closes at owned depth zero', async () => {
    const f = fixture();
    let hostEvents = 0;
    f.win.addEventListener('popstate', () => hostEvents++);
    f.nav.enter();
    assert.equal(f.nav.push(), 2);
    assert.equal(f.nav.push(), 3);
    for (const expected of [2, 1, 0]) {
        f.win.history.back();
        await f.flush();
        assert.equal(f.nav.depth, expected);
    }
    assert.deepEqual(f.backs, [2, 1]);
    assert.equal(f.closes, 1);
    assert.equal(hostEvents, 3);
    assert.deepEqual(f.win.history.state, { route: 'chat', nested: { id: 7 } });
});

test('buttons use real asynchronous history back and close at the root', async () => {
    const f = fixture();
    f.nav.enter();
    f.nav.push();
    assert.equal(f.nav.back(), 1);
    assert.equal(f.nav.depth, 1);
    assert.deepEqual(f.backs, []);
    await f.flush();
    assert.deepEqual(f.backs, [1]);
    assert.equal(f.nav.back(), 0);
    assert.equal(f.closes, 0);
    await f.flush();
    assert.equal(f.closes, 1);
    assert.equal(f.host.index, 0);
});

test('manual close immediately hides UI and asynchronously unwinds every owned layer', async () => {
    const f = fixture();
    const original = f.win.history.state;
    const url = f.win.location.href;
    f.nav.enter(); f.nav.push(); f.nav.push(); f.nav.push();
    assert.equal(f.nav.close(), 0);
    assert.equal(f.nav.depth, 0);
    assert.equal(f.closes, 1);
    assert.deepEqual(goes(f), []);
    await f.flush();
    assert.deepEqual(goes(f), [-4]);
    assert.equal(f.host.index, 0);
    assert.equal(f.win.location.href, url);
    assert.deepEqual(f.win.history.state, original);
    assert.deepEqual(f.backs, []);
});

test('duplicate close and close while already closed are inert', async () => {
    const f = fixture();
    f.nav.close();
    assert.equal(f.closes, 0);
    f.nav.enter(); f.nav.push();
    f.nav.close(); f.nav.close();
    await f.flush();
    f.nav.close();
    assert.equal(f.closes, 1);
    assert.deepEqual(goes(f), [-2]);
});

test('close followed immediately by enter/push cannot close the new UI', async () => {
    const f = fixture();
    f.nav.enter(); f.nav.push(); f.nav.push();
    f.nav.close();
    assert.equal(f.nav.enter(), 1);
    assert.equal(f.nav.push(), 2);
    assert.equal(f.nav.depth, 2);
    await f.flush();
    assert.equal(f.closes, 1);
    assert.equal(f.nav.depth, 2);
    assert.equal(f.host.index, 2);
    assert.deepEqual(goes(f), [-3]);
    assert.deepEqual(f.backs, []);
    f.win.history.back(); await f.flush();
    assert.deepEqual(f.backs, [1]);
    f.win.history.back(); await f.flush();
    assert.equal(f.closes, 2);
});

test('reenter after fully closed starts a fresh session and drops retired forward entries', async () => {
    const f = fixture();
    f.nav.enter(); f.nav.push(); f.nav.close();
    await f.flush();
    assert.equal(f.nav.enter(), 1);
    assert.equal(f.win.history.length, 2);
    f.win.history.back(); await f.flush();
    assert.equal(f.closes, 2);
    assert.equal(f.nav.depth, 0);
});

test('close during pending back unwinds the remaining owned depth before reenter', async () => {
    const f = fixture();
    f.nav.enter(); f.nav.push(); f.nav.push();
    f.nav.back();
    f.nav.close();
    f.nav.enter();
    await f.flush();
    assert.deepEqual(goes(f), [-1, -2]);
    assert.equal(f.nav.depth, 1);
    assert.equal(f.closes, 1);
    assert.deepEqual(f.backs, []);
    assert.equal(f.host.index, 1);
});

test('rapid back requests serialize and only the latest target updates UI', async () => {
    const f = fixture();
    f.nav.enter(); f.nav.push(); f.nav.push();
    assert.equal(f.nav.back(), 2);
    assert.equal(f.nav.back(), 1);
    await f.flush();
    assert.deepEqual(f.backs, [1]);
    assert.equal(f.host.index, 1);
    f.nav.back(); await f.flush();
    assert.equal(f.closes, 1);
});

test('push during pending back reserves synchronous depth and waits for traversal', async () => {
    const f = fixture();
    f.nav.enter(); f.nav.push(); f.nav.push();
    f.nav.back();
    assert.equal(f.nav.push(), 3);
    await f.flush();
    assert.deepEqual(f.backs, []);
    assert.equal(f.nav.depth, 3);
    assert.equal(f.host.index, 3);
    f.nav.close(); await f.flush();
    assert.equal(f.host.index, 0);
});

test('forward through closed sessions strips only own marks without navigation or UI revival', async () => {
    const f = fixture();
    f.nav.enter(); f.nav.push(); f.nav.close(); await f.flush();
    const before = goes(f).length;
    for (let i = 0; i < 2; i++) {
        f.win.history.forward(); await f.flush();
        assert.equal(f.nav.depth, 0);
        assert.equal(f.closes, 1);
        assert.deepEqual(f.win.history.state, { route: 'chat', nested: { id: 7 } });
    }
    assert.equal(goes(f).length, before + 2);
    assert.equal(f.host.index, 2);
    assert.deepEqual(f.backs, []);
    f.win.history.pushState({ outside: true }, '', '/other#host');
    f.win.history.back(); await f.flush();
    assert.equal(f.closes, 1);
    assert.deepEqual(f.win.history.state, { route: 'chat', nested: { id: 7 } });
});

test('forward to an already removed child does not restore its UI', async () => {
    const f = fixture();
    f.nav.enter(); f.nav.push();
    f.win.history.back(); await f.flush();
    f.win.history.forward(); await f.flush();
    assert.equal(f.nav.depth, 1);
    assert.deepEqual(f.backs, [1]);
    assert.deepEqual(f.win.history.state, { route: 'chat', nested: { id: 7 } });
    f.nav.back(); await f.flush();
    assert.equal(f.closes, 1);
});

test('external replaceState preserves its fields/URL and makes buttons fall back locally', async () => {
    const f = fixture();
    f.nav.enter(); f.nav.push();
    const external = { route: 'settings', something: [1, 2] };
    f.win.history.replaceState(external, '', '/settings#privacy');
    f.emit(external);
    assert.equal(f.nav.depth, 2);
    assert.deepEqual(f.backs, []);
    assert.equal(f.nav.back(), 1);
    assert.deepEqual(f.backs, [1]);
    f.nav.close(); await f.flush();
    assert.deepEqual(goes(f), []);
    assert.deepEqual(f.win.history.state, external);
    assert.equal(f.win.location.href, 'https://host.invalid/settings#privacy');
});

test('external pushState must not be crossed by close or push', async () => {
    const f = fixture();
    f.nav.enter(); f.nav.push();
    f.win.history.pushState({ foreign: true }, '', '/elsewhere#host');
    const length = f.win.history.length;
    assert.equal(f.nav.push(), 3);
    assert.equal(f.win.history.length, length);
    f.nav.close(); await f.flush();
    assert.deepEqual(goes(f), []);
    assert.deepEqual(f.win.history.state, { foreign: true });
    assert.equal(f.win.location.href, 'https://host.invalid/elsewhere#host');
});

test('unknown tokens and malformed depths are ignored without preventing host events', () => {
    const f = fixture();
    f.nav.enter(); f.nav.push();
    const own = f.win.history.state;
    const key = Object.keys(own).find(key => !['route', 'nested'].includes(key));
    for (const state of [null, {}, { [key]: { token: 'foreign', depth: 0 } },
        { [key]: { ...own[key], depth: -1 } }, { [key]: { ...own[key], depth: 1.5 } },
        { [key]: { ...own[key], depth: 99 } }]) f.emit(state);
    assert.equal(f.nav.depth, 2);
    assert.equal(f.closes, 0);
    assert.deepEqual(f.backs, []);
});

test('unknown host fields added while open survive push, pop, and retired-state cleanup', async () => {
    const f = fixture();
    f.nav.enter();
    f.win.history.replaceState({ ...f.win.history.state, extra: { host: true } }, '', '/chat?new=1#new');
    f.nav.push();
    assert.deepEqual(f.win.history.state.extra, { host: true });
    assert.equal(f.win.location.href, 'https://host.invalid/chat?new=1#new');
    f.nav.close(); await f.flush();
    f.win.history.go(2); await f.flush();
    assert.deepEqual(f.win.history.state, { route: 'chat', nested: { id: 7 }, extra: { host: true } });
    assert.equal(f.win.location.href, 'https://host.invalid/chat?new=1#new');
});

for (const state of [null, 'host-string', 42, [1, { host: true }], { __stAudiobookOverlayNavigation: { host: 'reserved-field-collision' }, extra: true }]) {
    test(`original state is restored exactly: ${JSON.stringify(state)}`, async () => {
        const f = fixture(state);
        f.nav.enter(); f.nav.push(); f.nav.close();
        await f.flush();
        assert.deepEqual(f.win.history.state, state);
        f.win.history.forward(); await f.flush();
        assert.deepEqual(f.win.history.state, state);
    });
}

test('missing or partial history hosts retain synchronous button navigation', () => {
    for (const window of [undefined, {}, { history: {} }, { history: { pushState() {} } }]) {
        const backs = [];
        let closes = 0;
        const nav = createOverlayNavigation({ window, onBack: depth => backs.push(depth), onClose: () => closes++ });
        assert.equal(nav.push(), 0);
        assert.equal(nav.back(), 0);
        assert.equal(nav.enter(), 1);
        assert.equal(nav.push(), 2);
        assert.equal(nav.back(), 1);
        assert.deepEqual(backs, [1]);
        assert.equal(nav.back(), 0);
        assert.equal(closes, 1);
        nav.enter(); nav.close(); nav.close();
        assert.equal(closes, 2);
        nav.dispose();
        assert.equal(nav.enter(), 0);
    }
});

test('denied history access and writes degrade without throwing', async () => {
    const denied = createOverlayNavigation({ window: { get history() { throw new Error('denied'); } } });
    assert.equal(denied.enter(), 1);
    assert.equal(denied.push(), 2);
    assert.equal(denied.back(), 1);
    const f = fixture();
    f.win.history.pushState = () => { throw new Error('restricted'); };
    f.nav.enter();
    assert.deepEqual(f.win.history.state, { route: 'chat', nested: { id: 7 } });
    f.nav.push(); f.nav.back();
    assert.deepEqual(f.backs, [1]);
    f.nav.close(); await f.flush();
    assert.deepEqual(goes(f), []);
});

test('onClose may synchronously reopen while the previous history cleanup is pending', async () => {
    const h = host();
    let closes = 0;
    const nav = createOverlayNavigation({ window: h.win, onClose() {
        closes++;
        if (closes === 1) { assert.equal(nav.enter(), 1); assert.equal(nav.push(), 2); }
    } });
    nav.enter(); nav.push(); nav.push();
    nav.close();
    await h.flush();
    assert.equal(closes, 1);
    assert.equal(nav.depth, 2);
    assert.equal(h.index, 2);
    nav.close(); await h.flush();
    assert.equal(closes, 2);
    assert.equal(h.index, 0);
});

test('a host popstate listener can replace state before our listener without losing its changes', async () => {
    const h = host();
    h.win.addEventListener('popstate', () => {
        h.win.history.replaceState({ hostNavigation: true }, '', '/host#changed');
    });
    const backs = [];
    let closes = 0;
    const nav = createOverlayNavigation({ window: h.win, onBack: depth => backs.push(depth), onClose: () => closes++ });
    nav.enter(); nav.push();
    nav.back(); await h.flush();
    assert.deepEqual(backs, [1]);
    assert.deepEqual(h.win.history.state, { hostNavigation: true });
    assert.equal(h.win.location.href, 'https://host.invalid/host#changed');
    nav.close(); await h.flush();
    assert.equal(closes, 1);
    assert.deepEqual(h.calls.filter(call => call[0] === 'go'), [['go', -1]]);
});

test('close followed by external host push before cleanup never traverses the host entry', async () => {
    const f = fixture();
    f.nav.enter(); f.nav.push();
    f.nav.close();
    f.win.history.pushState({ outside: 'during-close' }, '', '/new#route');
    await f.flush();
    assert.deepEqual(goes(f), []);
    assert.deepEqual(f.win.history.state, { outside: 'during-close' });
    assert.equal(f.win.location.href, 'https://host.invalid/new#route');
});

test('a fresh document instance strips versioned old marks before enter without nesting old tokens', async () => {
    const h = host();
    const original = h.win.history.state;
    const old = createOverlayNavigation({ window: h.win });
    old.enter(); old.push();
    const oldState = h.win.history.state;
    const key = Object.keys(oldState).find(key => !['route', 'nested'].includes(key));
    h.listeners.clear(); // Browser discarded the old document and its handlers on reload.
    let closes = 0;
    const nav = createOverlayNavigation({ window: h.win, onClose: () => closes++ });
    assert.equal(nav.enter(), 1);
    assert.notEqual(h.win.history.state[key].token, oldState[key].token);
    assert.equal(h.win.history.state[key].hadPrevious, undefined);
    nav.close(); await h.flush();
    assert.equal(closes, 1);
    assert.deepEqual(h.win.history.state, original);
    assert.equal(h.index, 2); // Old depth cannot safely be inferred as a traversal distance.
});

test('new instance encountering old marks strips metadata without callbacks or automatic traversal', async () => {
    const h = host();
    const original = h.win.history.state;
    const old = createOverlayNavigation({ window: h.win });
    old.enter(); old.push();
    h.listeners.clear();
    const backs = [];
    let closes = 0;
    const nav = createOverlayNavigation({ window: h.win, onBack: depth => backs.push(depth), onClose: () => closes++ });
    h.win.history.back(); await h.flush();
    assert.deepEqual(h.win.history.state, original);
    assert.deepEqual(backs, []);
    assert.equal(closes, 0);
    assert.equal(nav.depth, 0);
    assert.deepEqual(h.calls.filter(call => call[0] === 'go'), [['go', -1]]);
});

test('dispose closes once, finishes history cleanup, removes listener and makes methods inert', async () => {
    const f = fixture();
    f.nav.enter(); f.nav.push();
    f.nav.dispose(); f.nav.dispose();
    assert.equal(f.closes, 1);
    assert.equal(f.nav.enter(), 0);
    assert.equal(f.nav.push(), 0);
    assert.equal(f.nav.back(), 0);
    f.nav.close();
    await f.flush();
    assert.equal(f.closes, 1);
    assert.equal(f.host.index, 0);
    assert.equal(f.listeners.size, 0);
    assert.deepEqual(goes(f), [-2]);
});
