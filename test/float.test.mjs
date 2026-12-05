import assert from 'node:assert/strict';
import test from 'node:test';
import { mountFloat, setFabStatus, setFabTapStatus, setFabVisible, pushView, closePanel } from '../src/ui/float.js';
import { initSettings } from '../src/settings.js';
import { readerBus } from '../src/reader.js';

class Element {
    constructor(tag, text = '') {
        this.tagName = tag; this.data = text; this.children = []; this.style = { setProperty(name, value) { this[name] = value; } }; this.dataset = {};
        this.attributes = {}; this.listeners = new Map(); this.hidden = false; this.className = ''; this.scrollTop = 0;
        this.classList = {
            add: (...names) => { this.className = [...new Set([...this.className.split(' ').filter(Boolean), ...names])].join(' '); },
            remove: (...names) => { this.className = this.className.split(' ').filter(name => !names.includes(name)).join(' '); },
            toggle: (name, enabled) => enabled ? this.classList.add(name) : this.classList.remove(name),
        };
    }
    append(node) { node.parent = this; this.children.push(node); }
    remove() { this.parent.children = this.parent.children.filter(node => node !== this); }
    contains(node) { return node === this || this.children.some(child => child.contains(node)); }
    get firstChild() { return this.children[0] ?? null; }
    get firstElementChild() { return this.children[0] ?? null; }
    setAttribute(name, value) { this.attributes[name] = String(value); if (name === 'hidden') this.hidden = true; }
    getAttribute(name) { return this.attributes[name] ?? null; }
    addEventListener(name, fn) { this.listeners.set(name, [...(this.listeners.get(name) ?? []), fn]); }
    fire(name, values = {}) { for (const fn of this.listeners.get(name) ?? []) fn({ type: name, target: this, detail: 1, ...values }); }
    set textContent(value) { this.data = String(value); this.children = []; }
    get textContent() { return this.data + this.children.map(node => node.textContent).join(''); }
    getBoundingClientRect() { return { left: 360, top: 558, width: 44, height: 44 }; }
    setPointerCapture() {}
}
const walk = element => [element, ...element.children.flatMap(walk)];

test('floating menu, detail navigation, compact status and drag lifecycle', t => {
    let saves = 0;
    const context = { extensionSettings: {}, saveSettingsDebounced() { saves++; } };
    const body = new Element('body');
    const events = new Map(), frames = new Map(), timers = new Map();
    for (const [name, value] of Object.entries({
        Node: Element,
        SillyTavern: { getContext: () => context },
        document: { body, createElement: tag => new Element(tag), createTextNode: text => new Element('', text),
            getElementById: () => null, addEventListener: (name, fn) => events.set(name, fn) },
        window: { innerHeight: 915, innerWidth: 412, addEventListener: (name, fn) => events.set(name, fn) },
        requestAnimationFrame: fn => { const id = {}; frames.set(id, fn); return id; },
        cancelAnimationFrame: id => frames.delete(id),
        setTimeout: fn => { const id = {}; timers.set(id, fn); return id; },
        clearTimeout: id => timers.delete(id),
    })) {
        const prior = Object.getOwnPropertyDescriptor(globalThis, name);
        Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
        t.after(() => { if (prior) Object.defineProperty(globalThis, name, prior); else delete globalThis[name]; });
    }
    const settings = initSettings();
    let leaves = 0;
    mountFloat(() => { throw new Error('Opening the ear must show shortcuts, not the old home panel'); }, [
        { label: '朗读偏好', icon: 'fa-sliders', view: () => ({ title: '朗读偏好', el: new Element('div', '偏好设置'), onLeave: () => leaves++ }) },
        { label: '语音设置', icon: 'fa-wave-square', view: () => ({ title: '语音设置', el: new Element('div') }) },
        ...['播放控制', '角色声音', '正文过滤', '副模型', '英语检查'].map(label => ({ label, icon: 'fa-circle', view: () => ({ title: label, el: new Element('div') }) })),
    ]);
    const named = label => walk(body).find(node => node.getAttribute('aria-label') === label);
    const anchor = body.children.find(node => node.className === 'stab-float-anchor');
    const panel = body.children.find(node => node.getAttribute('id') === 'stab-panel');
    const ear = named('打开有声书快捷菜单');
    ear.fire('click');
    assert.equal(panel.hidden, true);
    assert.equal(named('有声书快捷菜单').hidden, false);
    const positions = named('有声书快捷菜单').children.map(node => ({ x: Number.parseFloat(node.style['--petal-x']), y: Number.parseFloat(node.style['--petal-y']) }));
    assert.equal(positions.length, 7);
    assert.ok(positions.every((point, i) => positions.every((other, j) => i === j || Math.abs(point.x - other.x) >= 48 || Math.abs(point.y - other.y) >= 48)), '44px controls have at least a 4px gap');
    named('朗读偏好').fire('click');
    assert.equal(panel.hidden, false);
    assert.equal(named('有声书快捷菜单').hidden, true);
    const footer = panel.children.find(node => node.tagName === 'footer');
    assert.equal(footer.firstChild.textContent, '返回快捷菜单');
    footer.firstChild.fire('click');
    assert.equal(panel.hidden, true);
    assert.equal(leaves, 1);
    named('朗读偏好').fire('click');
    pushView('子页', new Element('div'));
    assert.equal(footer.firstChild.textContent, '返回上一页');
    footer.firstChild.fire('click');
    assert.equal(panel.textContent.includes('偏好设置'), true);
    closePanel();
    assert.equal(panel.hidden, true);

    const status = walk(anchor).find(node => node.className === 'stab-fab-tap-status');
    const [label, pause, stop] = status.children;
    setFabTapStatus({ taskId: 'task', state: 'synthesizing', sentence: 'Do not repeat this sentence.', waitMs: 30000 });
    assert.equal(status.hidden, false);
    assert.equal(label.textContent, '合成中');
    assert.doesNotMatch(status.textContent, /sentence|秒|重播|重新合成/);
    assert.equal(pause.hidden, true);
    const controls = [];
    const off = readerBus.on('control', detail => controls.push(detail));
    t.after(off);
    setFabTapStatus({ taskId: 'task', state: 'playing', sentence: 'Do not repeat this sentence.' });
    assert.equal(pause.hidden, false);
    pause.fire('click');
    assert.deepEqual(controls.at(-1), { taskId: 'task', action: 'pause' });
    setFabTapStatus({ taskId: 'task', state: 'paused' });
    assert.equal(pause.getAttribute('aria-label'), '继续语音');
    stop.fire('click');
    assert.deepEqual(controls.at(-1), { taskId: 'task', action: 'stop' });
    for (const state of ['finished', 'stopped', 'cancelled']) {
        setFabTapStatus({ taskId: 'task', state });
        assert.equal(status.hidden, true);
        assert.equal(label.textContent, '');
        assert.equal(timers.size, 0);
    }
    setFabTapStatus({ taskId: 'old', state: 'playing' });
    setFabTapStatus({ taskId: 'new', state: 'playing' });
    setFabTapStatus({ taskId: 'old', state: 'finished' });
    assert.equal(status.hidden, false);
    setFabStatus({ state: 'idle' });
    setFabVisible(false);
    assert.equal(anchor.hidden, true);
    setFabVisible(true);
    assert.equal(anchor.hidden, false);

    const baseline = saves;
    ear.fire('pointerdown', { isPrimary: true, button: 0, pointerId: 1, clientX: 380, clientY: 580 });
    for (let i = 0; i < 100; i++) ear.fire('pointermove', { pointerId: 1, clientX: 200 + i, clientY: 400 + i });
    assert.equal(frames.size, 1, 'coalesces pointer moves into one frame');
    assert.equal(saves, baseline, 'does not save while moving');
    for (const [id, fn] of [...frames]) { frames.delete(id); fn(); }
    assert.match(anchor.style.transform, /translate3d/);
    assert.equal(status.hidden, true, 'status never competes with drag');
    ear.fire('pointerup', { pointerId: 1, clientX: 100, clientY: 400 });
    assert.equal(saves, baseline + 1);
    assert.equal(settings.floatButton.side, 'left');
    assert.equal(anchor.style.transform, '');
    ear.fire('click');
    assert.equal(panel.hidden, true, 'release after dragging does not open a view');
    assert.equal(named('有声书快捷菜单').hidden, true);
});
