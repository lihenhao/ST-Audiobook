// Floating button and the panel it opens. The panel holds a stack of views (home, voice picker, …).
import { getSettings, saveSettings } from '../settings.js';
import { clamp } from '../util.js';
import { clear, h, icon } from './dom.js';

const FAB_SIZE = 44;
const EDGE = 6;
const DRAG_THRESHOLD = 6;

let fab = null;
let panel = null;
let titleEl = null;
let backBtn = null;
let bodyEl = null;
/** @type {{ title: string, el: HTMLElement, onLeave?: () => void }[]} */
const views = [];
let homeFactory = null;

function topLimit() {
    const bar = document.getElementById('top-settings-holder') ?? document.getElementById('top-bar');
    const bottom = bar?.getBoundingClientRect().bottom ?? 0;
    return Math.max(bottom, 0) + EDGE;
}

function bottomLimit() {
    const form = document.getElementById('send_form');
    const top = form?.getBoundingClientRect().top;
    const vh = window.innerHeight;
    const limit = top && top > vh * 0.4 ? top : vh - 120;
    return limit - FAB_SIZE - EDGE;
}

function placeFab() {
    if (!fab) return;
    const s = getSettings().floatButton;
    const top = clamp(s.y * window.innerHeight, topLimit(), Math.max(topLimit(), bottomLimit()));
    fab.style.top = `${Math.round(top)}px`;
    fab.style.left = s.side === 'left' ? `${EDGE}px` : 'auto';
    fab.style.right = s.side === 'left' ? 'auto' : `${EDGE}px`;
    fab.classList.toggle('stab-left', s.side === 'left');
    panel?.classList.toggle('stab-left', s.side === 'left');
}

function makeFab() {
    fab = h('button', { type: 'button', id: 'stab-fab', class: 'stab-fab', title: '有声书', 'aria-label': '打开有声书面板' }, icon('fa-headphones'));
    let start = null;
    let dragging = false;
    let dragged = false;

    fab.addEventListener('pointerdown', e => {
        if (e.button !== 0) return;
        start = { x: e.clientX, y: e.clientY, id: e.pointerId };
        dragging = false;
        dragged = false;
        fab.setPointerCapture(e.pointerId);
    });
    fab.addEventListener('pointermove', e => {
        if (!start || e.pointerId !== start.id) return;
        if (!dragging && Math.hypot(e.clientX - start.x, e.clientY - start.y) < DRAG_THRESHOLD) return;
        dragging = true;
        fab.classList.add('stab-dragging');
        fab.style.left = `${clamp(e.clientX - FAB_SIZE / 2, 0, window.innerWidth - FAB_SIZE)}px`;
        fab.style.right = 'auto';
        fab.style.top = `${clamp(e.clientY - FAB_SIZE / 2, 0, window.innerHeight - FAB_SIZE)}px`;
    });
    const end = e => {
        if (!start || e.pointerId !== start.id) return;
        start = null;
        fab.classList.remove('stab-dragging');
        if (!dragging) return;
        dragged = true;
        const s = getSettings().floatButton;
        s.side = e.clientX < window.innerWidth / 2 ? 'left' : 'right';
        s.y = clamp((e.clientY - FAB_SIZE / 2) / window.innerHeight, 0, 1);
        saveSettings();
        placeFab();
    };
    fab.addEventListener('pointerup', end);
    fab.addEventListener('pointercancel', end);
    // Toggle on click, not pointerup: a tap's click arrives after pointerup and would land on
    // whatever the panel just put under the finger.
    fab.addEventListener('click', () => {
        if (dragged) {
            dragged = false;
            return;
        }
        togglePanel();
    });
    document.body.append(fab);
}

function makePanel() {
    backBtn = h('button', { type: 'button', class: 'stab-icon-btn stab-back', title: '返回', 'aria-label': '返回', onclick: () => popView() }, icon('fa-arrow-left'));
    titleEl = h('div', { class: 'stab-title' });
    bodyEl = h('div', { class: 'stab-body' });
    panel = h('section', { id: 'stab-panel', class: 'stab-panel', role: 'dialog', 'aria-label': '有声书', hidden: true },
        h('header', { class: 'stab-head' },
            backBtn,
            titleEl,
            h('button', { type: 'button', class: 'stab-icon-btn', title: '收起', 'aria-label': '收起', onclick: () => closePanel() }, icon('fa-xmark')),
        ),
        bodyEl,
    );
    panel.addEventListener('keydown', e => {
        if (e.key === 'Escape') {
            e.stopPropagation();
            if (views.length > 1) popView();
            else closePanel();
        }
    });
    document.body.append(panel);
}

function render() {
    const top = views.at(-1);
    clear(bodyEl);
    if (!top) return;
    titleEl.textContent = top.title;
    backBtn.hidden = views.length <= 1;
    bodyEl.append(top.el);
    bodyEl.scrollTop = 0;
}

export function pushView(title, el, onLeave) {
    views.push({ title, el, onLeave });
    render();
}

export function popView() {
    if (views.length <= 1) return;
    views.pop()?.onLeave?.();
    render();
}

export function openPanel() {
    if (!panel) return;
    if (!views.length && homeFactory) {
        const home = homeFactory();
        views.push({ title: home.title, el: home.el, onLeave: home.onLeave });
        render();
    }
    panel.hidden = false;
    fab?.classList.add('stab-active');
    placeFab();
}

export function closePanel() {
    if (!panel || panel.hidden) return;
    panel.hidden = true;
    fab?.classList.remove('stab-active');
    while (views.length) views.pop()?.onLeave?.();
    clear(bodyEl);
}

export function togglePanel() {
    if (panel?.hidden === false) closePanel();
    else openPanel();
}

export function setFabVisible(show) {
    if (fab) fab.hidden = !show;
}

export function resetFabPosition() {
    const s = getSettings().floatButton;
    s.side = 'right';
    s.y = 0.62;
    saveSettings();
    placeFab();
}

/**
 * @param {() => { title: string, el: HTMLElement, onLeave?: () => void }} buildHome
 */
export function mountFloat(buildHome) {
    homeFactory = buildHome;
    makeFab();
    makePanel();
    setFabVisible(getSettings().floatButton.show);
    placeFab();
    window.addEventListener('resize', placeFab);
    window.visualViewport?.addEventListener('resize', placeFab);
    window.addEventListener('orientationchange', placeFab);
}
