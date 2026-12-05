// Floating controls and detail views share one anchor and one navigation session.
import { readerBus } from '../reader.js';
import { getSettings, saveSettings } from '../settings.js';
import { clamp } from '../util.js';
import { clear, h, icon } from './dom.js';
import { createOverlayNavigation } from './navigation.js';

const FAB_SIZE = 44;
const EDGE = 8;
const ACTIVE = new Set(['analyzing', 'checking-cache', 'cached', 'synthesizing', 'starting', 'playing', 'paused']);
let anchor, fab, fabStatus, tapStatus, tapLabel, tapPause, tapStop, petals;
let panel, titleEl, bodyEl, backBtn, navigation;
let tapState = null;
let fabState = { state: 'idle' };
let fabVisible = true;
let menuOpen = false;
let dragging = false;
let feedbackTimer;
let homeFactory;
let actions = [];
const views = [];

function limits() {
    const bar = document.getElementById('top-settings-holder') ?? document.getElementById('top-bar');
    const form = document.getElementById('send_form');
    const formTop = form?.getBoundingClientRect().top;
    const minimum = Math.max(0, bar?.getBoundingClientRect().bottom ?? 0) + EDGE;
    const bottom = formTop && formTop > window.innerHeight * 0.4 ? formTop : window.innerHeight - 80;
    return { minimum, maximum: Math.max(minimum, bottom - FAB_SIZE - EDGE) };
}

function placeFab() {
    if (!anchor || dragging) return;
    const settings = getSettings().floatButton;
    const { minimum, maximum } = limits();
    const top = clamp(settings.y * window.innerHeight, minimum, maximum);
    anchor.style.top = `${Math.round(top)}px`;
    anchor.style.left = `${settings.side === 'left' ? EDGE : window.innerWidth - FAB_SIZE - EDGE}px`;
    anchor.style.transform = '';
    anchor.classList.toggle('stab-left', settings.side === 'left');
    panel?.classList.toggle('stab-left', settings.side === 'left');
    const center = clamp(top + FAB_SIZE / 2, 170, Math.max(170, window.innerHeight - 170));
    if (petals) petals.style.top = `${center - top}px`;
}

function updateFab() {
    if (!fab) return;
    const current = tapState ?? fabState;
    const glyph = current.state === 'playing' ? 'fa-volume-high' : current.state === 'paused' ? 'fa-pause' : 'fa-headphones';
    fab.firstElementChild.className = `fa-solid ${glyph}`;
    fab.classList.toggle('stab-active', menuOpen || panel?.hidden === false);
    fab.classList.toggle('stab-working', ['analyzing', 'checking-cache', 'cached', 'synthesizing', 'starting'].includes(current.state));
    fab.setAttribute('aria-expanded', String(menuOpen));
    fab.setAttribute('aria-label', menuOpen ? '收起有声书快捷菜单' : '打开有声书快捷菜单');
}

function paintVisibility() {
    if (anchor) anchor.hidden = !fabVisible;
    if (fabStatus) fabStatus.hidden = !fabVisible || !!tapState || dragging || menuOpen || panel?.hidden === false || !fabStatus.textContent;
    if (tapStatus) tapStatus.hidden = !fabVisible || !tapState || dragging || menuOpen || panel?.hidden === false;
    if (petals) petals.hidden = !fabVisible || !menuOpen;
    updateFab();
}

function renderPetals() {
    clear(petals);
    actions.forEach((action, index) => {
        const angle = (actions.length === 1 ? 0 : -84 + index * 168 / (actions.length - 1)) * Math.PI / 180;
        const control = h('button', {
            type: 'button', class: 'stab-petal', title: action.label, 'aria-label': action.label,
            onclick: () => {
                if (action.view) {
                    const view = action.view();
                    pushView(view.title, view.el, view.onLeave, view.onShow);
                } else {
                    closePanel();
                    action.run?.();
                }
            },
        }, icon(action.icon));
        control.style.setProperty('--petal-x', `${Math.round(Math.cos(angle) * 112)}px`);
        control.style.setProperty('--petal-y', `${Math.round(Math.sin(angle) * 140)}px`);
        petals.append(control);
    });
}

function hideViews() {
    while (views.length) views.pop()?.onLeave?.();
    if (bodyEl) clear(bodyEl);
    if (panel) panel.hidden = true;
}

function hideAll() {
    menuOpen = false;
    hideViews();
    paintVisibility();
}

function render() {
    clear(bodyEl);
    const view = views.at(-1);
    if (!view) {
        panel.hidden = true;
        menuOpen = true;
    } else {
        titleEl.textContent = view.title;
        bodyEl.append(view.el);
        bodyEl.scrollTop = view.scrollTop ?? 0;
        view.onShow?.();
        backBtn.textContent = views.length > 1 ? '返回上一页' : '返回快捷菜单';
        panel.hidden = false;
        menuOpen = false;
    }
    paintVisibility();
}

export function pushView(title, el, onLeave, onShow) {
    if (!menuOpen && panel.hidden) openPanel();
    if (views.length) views.at(-1).scrollTop = bodyEl.scrollTop;
    views.push({ title, el, onLeave, onShow });
    navigation?.push();
    render();
}

export function popView() {
    if (!views.length) { closePanel(); return; }
    navigation?.back();
}

export function openPanel() {
    if (!anchor || menuOpen || panel.hidden === false) return;
    if (!actions.length && homeFactory) {
        navigation?.enter();
        menuOpen = true;
        const view = homeFactory();
        pushView(view.title, view.el, view.onLeave, view.onShow);
        return;
    }
    navigation?.enter();
    menuOpen = true;
    renderPetals();
    placeFab();
    paintVisibility();
}

export function closePanel() {
    if (!menuOpen && panel?.hidden !== false) return;
    navigation?.close();
    hideAll();
}

export function togglePanel() {
    if (menuOpen || panel?.hidden === false) closePanel();
    else openPanel();
}

function makeFab() {
    fabStatus = h('span', { class: 'stab-fab-status', role: 'status', hidden: true });
    tapLabel = h('span', { class: 'stab-tap-label', role: 'status', 'aria-live': 'polite' });
    const control = action => {
        if (tapState?.taskId) readerBus.emit('control', { taskId: tapState.taskId, action });
    };
    tapPause = h('button', { type: 'button', class: 'stab-icon-btn', title: '暂停', 'aria-label': '暂停语音', onclick: () => control('pause') }, icon('fa-pause'));
    tapStop = h('button', { type: 'button', class: 'stab-icon-btn', title: '停止', 'aria-label': '停止语音', onclick: () => control('stop') }, icon('fa-stop'));
    tapStatus = h('div', { class: 'stab-fab-tap-status', hidden: true }, tapLabel, tapPause, tapStop);
    petals = h('nav', { class: 'stab-petals', 'aria-label': '有声书快捷菜单', hidden: true });
    fab = h('button', { type: 'button', id: 'stab-fab', class: 'stab-fab', title: '有声书', 'aria-label': '打开有声书快捷菜单', 'aria-expanded': 'false' }, icon('fa-headphones'));
    anchor = h('div', { class: 'stab-float-anchor' }, fab, fabStatus, tapStatus, petals);
    let start = null, frame = 0, dx = 0, dy = 0, suppressClick = false;
    fab.addEventListener('pointerdown', event => {
        if (!event.isPrimary || event.button !== 0) return;
        const rect = anchor.getBoundingClientRect();
        const bounds = limits();
        start = { x: event.clientX, y: event.clientY, id: event.pointerId, left: rect.left, top: rect.top, ...bounds };
        dx = dy = 0;
        suppressClick = false;
        fab.setPointerCapture(event.pointerId);
    });
    const move = event => {
        if (!start || start.id !== event.pointerId) return;
        const x = event.clientX - start.x, y = event.clientY - start.y;
        if (!dragging && x * x + y * y < 36) return;
        if (!dragging) {
            dragging = true;
            if (menuOpen || panel.hidden === false) closePanel();
            anchor.classList.add('stab-dragging');
            anchor.dataset.dragging = 'true';
            paintVisibility();
        }
        dx = clamp(start.left + x, 0, window.innerWidth - FAB_SIZE) - start.left;
        dy = clamp(start.top + y, start.minimum, start.maximum) - start.top;
        if (!frame) frame = requestAnimationFrame(() => {
            frame = 0;
            anchor.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
        });
    };
    const end = event => {
        if (!start || start.id !== event.pointerId) return;
        if (event.type === 'pointerup') move(event);
        const origin = start;
        start = null;
        if (frame) cancelAnimationFrame(frame);
        frame = 0;
        if (!dragging) return;
        dragging = false;
        suppressClick = true;
        anchor.classList.remove('stab-dragging');
        delete anchor.dataset.dragging;
        if (event.type === 'pointerup') {
            const settings = getSettings().floatButton;
            settings.side = origin.left + dx + FAB_SIZE / 2 < window.innerWidth / 2 ? 'left' : 'right';
            settings.y = clamp((origin.top + dy) / window.innerHeight, 0, 1);
            saveSettings();
        }
        placeFab();
        paintVisibility();
    };
    fab.addEventListener('pointermove', move);
    for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) fab.addEventListener(event, end);
    fab.addEventListener('click', event => {
        if (suppressClick && event.detail) { suppressClick = false; return; }
        togglePanel();
    });
    document.body.append(anchor);
}

function makePanel() {
    titleEl = h('div', { class: 'stab-title' });
    bodyEl = h('div', { class: 'stab-body' });
    backBtn = h('button', { type: 'button', class: 'stab-nav-back', onclick: popView }, '返回快捷菜单');
    panel = h('section', { id: 'stab-panel', class: 'stab-panel', role: 'dialog', 'aria-label': '有声书', hidden: true },
        h('header', { class: 'stab-head' }, titleEl,
            h('button', { type: 'button', class: 'stab-icon-btn', title: '收起', 'aria-label': '收起', onclick: closePanel }, icon('fa-xmark'))),
        bodyEl,
        h('footer', { class: 'stab-panel-nav' }, backBtn));
    panel.addEventListener('keydown', event => {
        if (event.key !== 'Escape') return;
        event.stopPropagation();
        popView();
    });
    document.body.append(panel);
    document.addEventListener('pointerdown', event => {
        if (!menuOpen || anchor.contains(event.target) || panel.contains(event.target)) return;
        closePanel();
    }, { passive: true });
}

export function setFabStatus(detail) {
    fabState = detail ?? { state: 'idle' };
    if (!fabStatus) return;
    if (detail?.tapId) { fabStatus.textContent = ''; paintVisibility(); return; }
    if (ACTIVE.has(fabState.state) || fabState.state === 'error') setFabTapStatus(null);
    const labels = {
        analyzing: getSettings().analysis.method === 'rules' ? '准备中' : '识别整条回复',
        'checking-cache': '准备中', cached: '准备中', synthesizing: '合成中',
        starting: '准备播放', playing: '播放中', paused: '已暂停', error: '播放失败',
    };
    fabStatus.textContent = labels[fabState.state] ?? '';
    fabStatus.title = fabState.message ?? '';
    paintVisibility();
}

export function setFabTapStatus(detail) {
    if (!tapStatus) return;
    if (['locating', 'ready', 'not-found'].includes(detail?.state)) return;
    if (detail?.taskId && tapState?.taskId && detail.taskId !== tapState.taskId
        && ['finished', 'stopped', 'cancelled', 'failed'].includes(detail.state)) return;
    clearTimeout(feedbackTimer);
    const failed = detail?.state === 'failed';
    tapState = detail && (ACTIVE.has(detail.state) || failed) ? detail : null;
    const labels = { analyzing: '准备中', 'checking-cache': '准备中', cached: '准备中', synthesizing: '合成中', starting: '准备播放', playing: '播放中', paused: '已暂停', failed: '播放失败' };
    tapLabel.textContent = failed ? detail.message || '播放失败，请再点原文' : tapState ? labels[tapState.state] : '';
    tapStatus.title = failed ? detail.message ?? '语音播放失败' : '';
    tapPause.hidden = !tapState || !['playing', 'paused'].includes(tapState.state);
    tapStop.hidden = !tapState || failed;
    const paused = tapState?.state === 'paused';
    tapPause.firstElementChild.className = `fa-solid ${paused ? 'fa-play' : 'fa-pause'}`;
    tapPause.title = paused ? '继续' : '暂停';
    tapPause.setAttribute('aria-label', paused ? '继续语音' : '暂停语音');
    if (tapState) fabStatus.textContent = '';
    paintVisibility();
    if (failed) feedbackTimer = setTimeout(() => setFabTapStatus(null), 2500);
}

export function setFabVisible(show) {
    fabVisible = Boolean(show);
    if (!fabVisible) closePanel();
    paintVisibility();
}

export function resetFabPosition() {
    const settings = getSettings().floatButton;
    settings.side = 'right';
    settings.y = 0.62;
    saveSettings();
    placeFab();
}

export function mountFloat(buildHome, shortcuts = []) {
    homeFactory = buildHome;
    actions = shortcuts;
    makeFab();
    makePanel();
    navigation = createOverlayNavigation({ window,
        onBack: depth => {
            const count = Math.max(0, depth - 1);
            while (views.length > count) views.pop()?.onLeave?.();
            render();
        },
        onClose: hideAll,
    });
    setFabVisible(getSettings().floatButton.show);
    placeFab();
    window.addEventListener('resize', placeFab);
    window.visualViewport?.addEventListener('resize', placeFab);
    window.addEventListener('orientationchange', placeFab);
}
