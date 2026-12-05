// ST-Audiobook: reads chat replies aloud with Fish Audio or an OpenAI-compatible TTS service.
// The plugin only reads the chat. It never edits messages and never adds anything to prompts.
import { loadKeys } from './src/keys.js';
import { getSettings, initSettings, saveSettings } from './src/settings.js';
import { migrateVoices } from './src/voices.js';
import { buildAnalysisView } from './src/ui/analysis-view.js';
import { buildCastView } from './src/ui/cast-view.js';
import { buildLinesView, playbackControls } from './src/ui/lines-view.js';
import { analyzeInBackground, cancelAll, pruneStore } from './src/analysis/engine.js';
import { clearRecentPlayback, discardStalePlayback, isReading, latestReplyId, readMessage, readerBus, readingState, recentPlayback, stopReading, toggleReplyReading } from './src/reader.js';
import { button, h, icon } from './src/ui/dom.js';
import { closePanel, mountFloat, openPanel, pushView, resetFabPosition, setFabStatus, setFabTapStatus, setFabVisible } from './src/ui/float.js';
import { mountCacheMarkers } from './src/ui/cache-markers.js';
import { buildTtsView } from './src/ui/tts-view.js';
import { buildReadingView } from './src/ui/reading-view.js';
import { buildFilterView } from './src/ui/filter-view.js';
import { openGrammarReview } from './src/ui/grammar-view.js';
import { installTapReading } from './src/ui/tap-reading.js';
import { sideLabel, sideReady } from './src/analysis/side-model.js';
import { ctx, toast } from './src/util.js';

const VERSION = '0.4.3';

function openView(factory) {
    const view = factory();
    openPanel();
    pushView(view.title, view.el, view.onLeave);
}

function settingLink(kind, glyph, label, detail, factory) {
    return h('button', { type: 'button', class: `stab-setting stab-setting-${kind}`, onclick: () => openView(factory) },
        icon(glyph, 'stab-setting-icon'), h('span', null, h('strong', null, label), h('small', null, detail)), icon('fa-chevron-right'));
}

function buildHome() {
    const controls = playbackControls();
    const status = h('span', null);
    const recentHint = h('span', null);
    const side = settingLink('side', 'fa-plug', '副模型', status, buildAnalysisView);
    const correction = settingLink('correction', 'fa-pen', '纠正回复台词', recentHint, () => {
        const latest = recentPlayback();
        const id = latest?.mesId ?? latestReplyId();
        return id === null ? { title: '纠正台词', el: h('p', null, '当前没有可纠正的角色回复。') } : buildLinesView(id, latest?.sample);
    });
    function paint() {
        status.textContent = sideReady() ? `已配置 · ${sideLabel()}` : '未启用 AI 识别 · 点击配置';
        const recent = recentPlayback();
        const latestId = latestReplyId();
        correction.disabled = !recent && latestId === null;
        recentHint.textContent = recent ? `第 ${recent.mesId + 1} 条 · ${recent.sample} · 长按回复耳机纠正` : latestId === null ? '长按回复旁的耳机可直接纠正' : `第 ${latestId + 1} 条 · 未播放也可纠正；长按回复耳机`;
    }
    paint();
    const off = readerBus.on('state', state => { if (state.state === 'playing') paint(); });
    const offRecent = readerBus.on('recent', paint);
    const el = h('div', { class: 'stab-home' }, controls.el,
        h('section', { class: 'stab-setting-list', 'aria-label': '设置' },
            h('div', { class: 'stab-kicker' }, '设置'),
            side,
            settingLink('reading', 'fa-sliders', '朗读偏好', '整条、对白、指定角色与点原文听', buildReadingView),
            settingLink('voice', 'fa-wave-square', '语音服务与我的声音', 'Fish Audio、Latent、试听和自定义别名', buildTtsView),
            settingLink('cast', 'fa-users', '角色声音', '给旁白和角色分配声音', buildCastView),
            settingLink('filter', 'fa-filter', '正文过滤', '排除标签，或只看 content 等正文标签', buildFilterView)),
        h('section', { class: 'stab-setting-list', 'aria-label': '播放后操作' },
            h('div', { class: 'stab-kicker' }, '播放后操作'), correction),
        h('section', { class: 'stab-setting-list', 'aria-label': '发送前工具' },
            h('div', { class: 'stab-kicker' }, '发送前工具'),
            button('检查输入框英语', { onclick: () => void openGrammarReview() }, 'fa-spell-check')));
    return { title: '有声书', el, onLeave: () => { off(); offRecent(); controls.onLeave(); }, onShow: paint };
}

function mountSettingsDrawer() {
    const container = document.getElementById('extensions_settings2') ?? document.getElementById('extensions_settings');
    if (!container || document.getElementById('stab-drawer')) return;
    const s = getSettings();
    const show = h('input', { type: 'checkbox', checked: s.floatButton.show });
    show.addEventListener('change', () => {
        s.floatButton.show = show.checked;
        saveSettings();
        setFabVisible(show.checked);
    });
    container.append(h('div', { id: 'stab-drawer', class: 'inline-drawer' },
        h('div', { class: 'inline-drawer-toggle inline-drawer-header' },
            h('b', null, '有声书 ST-Audiobook'),
            h('div', { class: 'inline-drawer-icon fa-solid fa-circle-chevron-down down' }),
        ),
        h('div', { class: 'inline-drawer-content stab-drawer-content' },
            h('div', { class: 'stab-row' },
                button('打开有声书面板', { onclick: () => openPanel() }, 'fa-headphones'),
                button('台词与副模型设置', { onclick: () => {
                    const view = buildAnalysisView();
                    openPanel();
                    pushView(view.title, view.el, view.onLeave);
                } }, 'fa-wand-magic-sparkles'),
                button('当前角色声音', { onclick: () => {
                    const view = buildCastView();
                    openPanel();
                    pushView(view.title, view.el, view.onLeave);
                } }, 'fa-users'),
                button('悬浮按钮复位', { onclick: () => resetFabPosition() }, 'fa-location-crosshairs'),
            ),
            h('label', { class: 'checkbox_label' }, show, h('span', null, '显示悬浮按钮')),
            h('small', { class: 'stab-hint' }, `版本 ${VERSION}。悬浮按钮被隐藏时，也可以从输入框左边的魔法棒菜单打开面板。`),
        ),
    ));
}

function mountWandItem() {
    const menu = document.getElementById('extensionsMenu');
    if (!menu || document.getElementById('stab-wand')) return;
    const item = h('div', { id: 'stab-wand', class: 'list-group-item flex-container flexGap5', title: '打开有声书面板' },
        h('div', { class: 'fa-solid fa-headphones extensionsMenuExtensionButton' }),
        '有声书',
    );
    item.addEventListener('click', () => openPanel());
    menu.append(item);
    const grammar = h('div', { id: 'stab-wand-grammar', class: 'list-group-item flex-container flexGap5', title: '检查输入框英语' },
        h('div', { class: 'fa-solid fa-spell-check extensionsMenuExtensionButton' }),
        '检查输入框英语',
    );
    grammar.addEventListener('click', () => void openGrammarReview());
    menu.append(grammar);
}

async function init() {
    initSettings();
    migrateVoices();
    await loadKeys();
    mountFloat(buildHome, [
        { label: '播放控制', icon: 'fa-play', view: () => {
            const controls = playbackControls();
            const hint = h('small', { class: 'stab-hint' }, '点回复旁的耳机按顺序朗读，或点引号内台词单独听。');
            return { title: '播放控制', el: h('div', { class: 'stab-view' }, hint, controls.el), onLeave: controls.onLeave };
        } },
        { label: '朗读偏好', icon: 'fa-sliders', view: buildReadingView },
        { label: '语音设置', icon: 'fa-wave-square', view: buildTtsView },
        { label: '角色声音', icon: 'fa-users', view: buildCastView },
        { label: '正文过滤', icon: 'fa-filter', view: buildFilterView },
        { label: '副模型（可选）', icon: 'fa-plug', view: buildAnalysisView },
        { label: '检查输入框英语', icon: 'fa-spell-check', run: () => void openGrammarReview() },
    ]);
    void pruneStore();
    mountSettingsDrawer();
    const { eventSource, eventTypes } = ctx();
    const stopStaleWork = () => {
        cancelAll();
        stopReading();
        discardStalePlayback();
    };
    eventSource.on(eventTypes.CHAT_CHANGED, () => { clearRecentPlayback(); stopStaleWork(); closePanel(); });
    for (const type of [eventTypes.MESSAGE_EDITED, eventTypes.MESSAGE_UPDATED, eventTypes.MESSAGE_SWIPED, eventTypes.MESSAGE_DELETED]) {
        eventSource.on(type, stopStaleWork);
    }
    eventSource.on(eventTypes.GENERATION_STARTED, (type, _, dryRun) => {
        if (!dryRun && ['regenerate', 'swipe', 'continue'].includes(type)) stopStaleWork();
    });
    eventSource.on(eventTypes.CHARACTER_MESSAGE_RENDERED, (mesId, type) => {
        const id = Number(mesId);
        if (!Number.isInteger(id) || ['first_message', 'impersonate', 'extension', 'command'].includes(type)) return;
        analyzeInBackground(id);
        const settings = getSettings().reading;
        if (settings.autoplay && id === latestReplyId() && !isReading()) void readMessage(id);
    });
    eventSource.on(eventTypes.APP_READY, mountWandItem);
    mountWandItem();
    installMessageButtons();
}

function installMessageButtons() {
    const chat = document.getElementById('chat');
    if (!chat) return;
    installTapReading(chat);
    mountCacheMarkers(chat);
    const buttons = new WeakMap();
    let lastActive;
    function paint(btn, state, id) {
        const busy = state.mesId === id && state.state !== 'idle';
        const title = busy ? '停止朗读这条回复' : '点按朗读；长按纠正这条回复的台词';
        btn.title = title;
        btn.setAttribute('aria-label', title);
        btn.setAttribute('aria-pressed', String(busy));
        btn.firstElementChild.className = `fa-solid ${busy ? 'fa-stop' : 'fa-headphones'}`;
        btn.classList.toggle('stab-reply-reading', busy);
    }
    let fabErrorTimer;
    let fabErrorActive = false;
    readerBus.on('tap', detail => setFabTapStatus(detail));
    readerBus.on('state', state => {
        setFabStatus(state);
        if (state.tapId) setFabTapStatus({ ...state, state: state.state === 'analyzing' ? 'analyzing' : state.state === 'synthesizing' ? 'synthesizing' : state.state === 'playing' ? 'playing' : state.state });
        if (lastActive) paint(lastActive, { state: 'idle' });
        lastActive = state.mesId == null ? null : buttons.get(ctx().chat?.[state.mesId]);
        if (lastActive) paint(lastActive, state, state.mesId);
    });
    readerBus.on('error', message => {
        clearTimeout(fabErrorTimer);
        fabErrorActive = true;
        setFabStatus({ state: 'error', message });
        fabErrorTimer = setTimeout(() => {
            fabErrorActive = false;
            setFabStatus(readingState());
        }, 4500);
    });
    setFabStatus(readingState());
    const attach = mes => {
        if (!mes?.matches?.('.mes') || mes.classList.contains('stab-has-lines')) return;
        const mesId = Number(mes.getAttribute('mesid'));
        if (!Number.isInteger(mesId) || mes.getAttribute('is_user') === 'true' || mes.getAttribute('is_system') === 'true') return;
        const bar = mes.querySelector('.mes_buttons');
        if (!bar) return;
        mes.classList.add('stab-has-lines');
        const btn = h('button', { type: 'button', class: 'mes_button stab-lines-button', 'aria-label': '点按朗读；长按纠正这条回复的台词' }, icon('fa-headphones'));
        let pressTimer;
        let longPressed = false;
        let correctionOpened = false;
        let pressPoint;
        const cancelPress = () => {
            clearTimeout(pressTimer);
            pressTimer = undefined;
        };
        const openCorrection = () => {
            if (correctionOpened) return;
            correctionOpened = true;
            longPressed = true;
            cancelPress();
            const id = Number(mes.getAttribute('mesid'));
            if (Number.isInteger(id)) openView(() => buildLinesView(id));
        };
        btn.addEventListener('pointerdown', event => {
            if (event.button !== 0) return;
            longPressed = false;
            correctionOpened = false;
            pressPoint = { x: event.clientX, y: event.clientY };
            pressTimer = setTimeout(openCorrection, 550);
        });
        btn.addEventListener('pointermove', event => {
            if (pressPoint && Math.hypot(event.clientX - pressPoint.x, event.clientY - pressPoint.y) > 12) cancelPress();
        });
        btn.addEventListener('pointerup', () => { cancelPress(); pressPoint = undefined; });
        btn.addEventListener('pointercancel', () => { cancelPress(); pressPoint = undefined; });
        btn.addEventListener('contextmenu', event => {
            event.preventDefault();
            openCorrection();
        });
        btn.addEventListener('click', event => {
            if (longPressed) {
                longPressed = false;
                correctionOpened = false;
                event.preventDefault();
                return;
            }
            const id = Number(mes.getAttribute('mesid'));
            const entry = ctx().chat?.[id];
            if (entry) buttons.set(entry, btn);
            toggleReplyReading(id);
        });
        const entry = ctx().chat?.[mesId];
        if (entry) buttons.set(entry, btn);
        paint(btn, readingState(), mesId);
        bar.append(btn);
    };
    const scan = root => {
        if (root.matches?.('.mes')) attach(root);
        root.querySelectorAll?.('.mes').forEach(attach);
    };
    scan(chat);
    new MutationObserver(records => records.forEach(r => r.addedNodes.forEach(n => { if (n.nodeType === 1) scan(n); }))).observe(chat, { childList: true, subtree: true });
}

init().catch(err => {
    console.error('[ST-Audiobook] failed to start', err);
    toast('error', `有声书插件启动失败：${err?.message ?? err}`);
});
