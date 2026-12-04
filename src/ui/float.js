// Floating button and the panel it opens. The panel holds a stack of views (home, voice picker, …).
import { readerBus } from '../reader.js';
import { getSettings, saveSettings } from '../settings.js';
import { clamp } from '../util.js';
import { clear, h, icon } from './dom.js';

const FAB_SIZE = 44;
const EDGE = 6;
const DRAG_THRESHOLD = 6;

let fab = null;
let fabStatus = null;
let tapStatus = null;
let tapLabel = null;
let tapElapsed = null;
let tapPause = null;
let tapStop = null;
let tapReplay = null;
let tapRegenerate = null;
let tapState = null;
let tapCleanup;
let fabState = { state: 'idle' };
let fabVisible = true;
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
    if (fabStatus) {
        fabStatus.style.top = `${Math.round(top + FAB_SIZE / 2)}px`;
        fabStatus.style.left = s.side === 'left' ? `${EDGE + FAB_SIZE + 8}px` : 'auto';
        fabStatus.style.right = s.side === 'left' ? 'auto' : `${EDGE + FAB_SIZE + 8}px`;
        fabStatus.style.transform = 'translateY(-50%)';
    }
    if (tapStatus) {
        tapStatus.style.top = `${Math.round(top + FAB_SIZE / 2)}px`;
        tapStatus.style.left = s.side === 'left' ? `${EDGE + FAB_SIZE + 8}px` : 'auto';
        tapStatus.style.right = s.side === 'left' ? 'auto' : `${EDGE + FAB_SIZE + 8}px`;
        tapStatus.style.transform = 'translateY(calc(-50% + 38px))';
    }
    fab.classList.toggle('stab-left', s.side === 'left');
    panel?.classList.toggle('stab-left', s.side === 'left');
}

function makeFab() {
    fabStatus = h('span', { class: 'stab-fab-status', 'aria-live': 'polite', hidden: true });
    const control = action => {
        const detail = { ...tapState, action };
        if (action === 'replay' || action === 'regenerate') readerBus.emit('control', detail);
        else if (tapState?.taskId) readerBus.emit('control', detail);
    };
    tapLabel = h('span', { 'aria-live': 'polite' });
    tapElapsed = h('span', { 'aria-live': 'off' });
    tapPause = h('button', { type: 'button', class: 'stab-icon-btn stab-tap-control', 'aria-label': '暂停这句话', onclick: () => control('pause') }, '暂停');
    tapStop = h('button', { type: 'button', class: 'stab-icon-btn stab-tap-control', 'aria-label': '停止这句话', onclick: () => control('stop') }, '停止');
    tapReplay = h('button', { type: 'button', class: 'stab-icon-btn stab-tap-control', 'aria-label': '重播这句话', onclick: () => control('replay') }, '重播');
    tapRegenerate = h('button', { type: 'button', class: 'stab-icon-btn stab-tap-control', 'aria-label': '重新合成这句话', onclick: () => control('regenerate') }, '重新合成');
    tapStatus = h('div', {
        class: 'stab-fab-tap-status', hidden: true,
        style: { pointerEvents: 'auto', display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' },
    }, tapLabel, tapElapsed, tapPause, tapStop, tapReplay, tapRegenerate);
    fab = h('button', { type: 'button', id: 'stab-fab', class: 'stab-fab', title: '有声书', 'aria-label': '打开有声书面板' }, icon('fa-headphones'));
    let start = null;
    let dragging = false;
    let suppressClick = false;
    let frame = 0;
    let dx = 0;
    let dy = 0;

    fab.addEventListener('pointerdown', e => {
        if (!e.isPrimary || e.button !== 0) return;
        const rect = fab.getBoundingClientRect();
        start = { x: e.clientX, y: e.clientY, id: e.pointerId, left: rect.left, top: rect.top };
        dragging = false;
        suppressClick = false;
        fab.setPointerCapture(e.pointerId);
    });
    const move = e => {
        if (!start || e.pointerId !== start.id) return;
        const x = e.clientX - start.x;
        const y = e.clientY - start.y;
        if (!dragging) {
            if (x * x + y * y < DRAG_THRESHOLD ** 2) return;
            dragging = true;
            fab.classList.add('stab-dragging');
        }
        dx = clamp(start.left + x, 0, window.innerWidth - FAB_SIZE) - start.left;
        dy = clamp(start.top + y, 0, window.innerHeight - FAB_SIZE) - start.top;
        if (!frame) frame = requestAnimationFrame(() => {
            frame = 0;
            fab.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
            if (fabStatus && !fabStatus.hidden) fabStatus.style.transform = `translate3d(${dx}px, ${dy}px, 0) translateY(-50%)`;
            if (tapStatus && !tapStatus.hidden) tapStatus.style.transform = `translate3d(${dx}px, ${dy}px, 0) translateY(calc(-50% + 38px))`;
        });
    };
    fab.addEventListener('pointermove', move);
    const end = e => {
        if (!start || e.pointerId !== start.id) return;
        if (e.type === 'pointerup') move(e);
        const origin = start;
        start = null;
        cancelAnimationFrame(frame);
        frame = 0;
        fab.style.transform = '';
        if (fabStatus) fabStatus.style.transform = 'translateY(-50%)';
        if (tapStatus) tapStatus.style.transform = 'translateY(calc(-50% + 38px))';
        fab.classList.remove('stab-dragging');
        if (!dragging) return;
        dragging = false;
        suppressClick = true;
        if (e.type === 'pointerup') {
            const s = getSettings().floatButton;
            s.side = origin.left + dx + FAB_SIZE / 2 < window.innerWidth / 2 ? 'left' : 'right';
            s.y = clamp((origin.top + dy) / window.innerHeight, 0, 1);
            saveSettings();
        }
        placeFab();
    };
    fab.addEventListener('pointerup', end);
    fab.addEventListener('pointercancel', end);
    fab.addEventListener('lostpointercapture', end);
    fab.addEventListener('click', e => {
        if (suppressClick && e.detail) {
            suppressClick = false;
            return;
        }
        togglePanel();
    });
    document.body.append(fab);
    document.body.append(fabStatus);
    document.body.append(tapStatus);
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
    top.onShow?.();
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
        views.push(home);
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

export function setFabStatus(state) {
    fabState = state ?? { state: 'idle' };
    if (!fab || !fabStatus) return;
    if (state?.tapId) {
        fabStatus.hidden = true;
        fabStatus.textContent = '';
        return;
    }
    if (state?.state && state.state !== 'idle') setFabTapStatus(null);
    const labels = {
        analyzing: ['正在准备', 'fa-magnifying-glass'],
        'checking-cache': ['正在检查缓存', 'fa-magnifying-glass'],
        cached: ['正在读取缓存', 'fa-headphones'],
        synthesizing: ['正在合成', 'fa-wave-square'],
        starting: ['正在启动播放', 'fa-headphones'],
        playing: ['正在播放', 'fa-volume-high'],
        paused: ['已暂停', 'fa-pause'],
        error: ['播放失败', 'fa-triangle-exclamation'],
    };
    const [label, glyph] = labels[state?.state] ?? ['', ''];
    fab.classList.remove(...Object.keys(labels).map(key => `stab-fab-${key}`));
    fab.classList.toggle(`stab-fab-${state?.state}`, !!labels[state?.state]);
    fabStatus.hidden = !label || !fabVisible;
    fabStatus.textContent = label ? `${label}${state.current && state.total ? ` · ${state.current}/${state.total}` : ''}${state.state === 'error' && state.message ? `：${state.message}` : ''}` : '';
    fabStatus.className = `stab-fab-status${label ? ` stab-fab-${state.state}` : ''}`;
    fab.classList.toggle('stab-fab-has-status', !!label);
    const iconEl = fab.firstElementChild;
    iconEl.className = `fa-solid ${glyph || 'fa-headphones'}`;
    fab.title = label ? `有声书：${fabStatus.textContent}` : '有声书';
    fab.setAttribute('aria-label', label ? `有声书，${fabStatus.textContent}；点击打开面板` : '打开有声书面板');
    placeFab();
}

export function setFabTapStatus(detail) {
    if (!tapStatus) return;
    // A locating/missed tap is not a replacement playback task. Keep the active
    // sentence visible until reader.js starts or terminates that task.
    const transient = ['locating', 'ready', 'not-found'].includes(detail?.state);
    const busy = ['analyzing', 'checking-cache', 'synthesizing', 'cached', 'starting', 'playing', 'paused'];
    if (transient && tapState?.taskId && busy.includes(tapState.state)) return;
    if (detail?.taskId && tapState?.taskId && detail.taskId !== tapState.taskId && ['stopped', 'cancelled', 'finished', 'failed'].includes(detail.state)) return;
    clearTimeout(tapCleanup);
    tapState = detail ?? null;
    const labels = {
        locating: '正在定位这句话…',
        analyzing: '正在识别这句话…',
        'checking-cache': '正在检查这句话的缓存…',
        synthesizing: '正在合成或等待语音服务…',
        starting: '正在启动这句话的播放…',
        playing: '正在播放这句话',
        paused: '这句话已暂停',
        ready: '这句话已就绪',
        cached: '正在读取缓存',
        failed: '这句话暂时无法播放',
        'not-found': '未能定位这句话',
        cancelled: '已取消这句话',
        stopped: '这句话已停止',
        finished: '这句话播放完毕',
    };
    const label = labels[detail?.state] ?? '';
    const sentence = detail?.sentence?.replace(/\s+/g, ' ').trim();
    const waiting = ['locating', 'analyzing', 'checking-cache', 'synthesizing', 'starting'].includes(detail?.state);
    const elapsed = waiting ? Math.floor((detail?.waitMs ?? 0) / 1000) : null;
    tapStatus.hidden = !label || !fabVisible;
    tapStatus.className = `stab-fab-tap-status${label ? ` stab-tap-${detail.state}` : ''}`;
    tapLabel.textContent = label ? `${label}${detail.attempt > 1 ? `（重试 ${detail.attempt - 1}）` : ''}${sentence ? ` · ${sentence.slice(0, 28)}` : ''}${detail?.message ? `：${detail.message}` : ''}` : '';
    tapElapsed.textContent = elapsed == null ? '' : `已等待 ${elapsed} 秒`;
    tapElapsed.hidden = elapsed == null;
    tapStatus.title = [sentence, detail?.message].filter(Boolean).join('\n');
    const controllable = !!detail?.taskId && ['analyzing', 'checking-cache', 'synthesizing', 'cached', 'starting', 'playing', 'paused'].includes(detail.state);
    tapPause.hidden = !controllable;
    tapStop.hidden = !controllable;
    const canRestart = ['playing', 'paused', 'finished', 'stopped', 'failed'].includes(detail?.state);
    tapReplay.hidden = !canRestart || detail?.mesId == null;
    tapRegenerate.hidden = tapReplay.hidden;
    tapPause.textContent = detail?.state === 'paused' ? '继续' : '暂停';
    tapPause.setAttribute('aria-label', detail?.state === 'paused' ? '继续这句话' : '暂停这句话');
    tapStop.textContent = ['playing', 'paused'].includes(detail?.state) ? '停止' : '取消';
    tapStop.setAttribute('aria-label', `${tapStop.textContent}这句话`);
    tapStatus.style.display = tapStatus.hidden ? 'none' : 'flex';
    fabStatus.hidden = true;
    fabStatus.textContent = '';
    if (label) {
        placeFab();
        clearTimeout(tapCleanup);
        if (!controllable && ['finished', 'stopped', 'failed', 'cancelled'].includes(detail.state)) tapCleanup = setTimeout(() => setFabTapStatus(null), 30000);
        else if (!controllable) tapCleanup = setTimeout(() => setFabTapStatus(null), 4500);
    }
}

export function setFabVisible(show) {
    fabVisible = Boolean(show);
    if (fab) fab.hidden = !fabVisible;
    if (fabStatus) fabStatus.hidden = !fabVisible || !['analyzing', 'checking-cache', 'cached', 'synthesizing', 'starting', 'playing', 'paused', 'error'].includes(fabState?.state);
    if (tapStatus) {
        tapStatus.hidden = !fabVisible || !tapState;
        tapStatus.style.display = tapStatus.hidden ? 'none' : 'flex';
    }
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
