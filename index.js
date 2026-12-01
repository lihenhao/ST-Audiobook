// ST-Audiobook: reads chat replies aloud with Fish Audio or an OpenAI-compatible TTS service.
// The plugin only reads the chat. It never edits messages and never adds anything to prompts.
import { loadKeys } from './src/keys.js';
import { getSettings, initSettings, saveSettings } from './src/settings.js';
import { migrateVoices } from './src/voices.js';
import { buildAnalysisView } from './src/ui/analysis-view.js';
import { buildCastView } from './src/ui/cast-view.js';
import { buildLinesView, playbackControls } from './src/ui/lines-view.js';
import { analyzeInBackground, cancelAll, pruneStore, snapshot } from './src/analysis/engine.js';
import { isReading, readChat, readMessage, stopReading } from './src/reader.js';
import { button, h } from './src/ui/dom.js';
import { closePanel, mountFloat, openPanel, pushView, resetFabPosition, setFabVisible } from './src/ui/float.js';
import { buildTtsView } from './src/ui/tts-view.js';
import { ctx, toast } from './src/util.js';

const VERSION = '0.2.0';

function buildHome() {
    const voice = buildTtsView();
    const controls = playbackControls();
    const reading = getSettings().reading;
    const mode = h('select', { class: 'text_pole stab-select', 'aria-label': '朗读模式' },
        h('option', { value: 'audiobook', selected: reading.mode === 'audiobook' }, '有声书：旁白、对白和心声'),
        h('option', { value: 'dialogue', selected: reading.mode === 'dialogue' }, '对话：只读对白'));
    mode.addEventListener('change', () => { reading.mode = mode.value; saveSettings(); stopReading(); });
    const autoplay = h('input', { type: 'checkbox', checked: reading.autoplay });
    autoplay.addEventListener('change', () => { reading.autoplay = autoplay.checked; saveSettings(); });
    const openView = factory => () => { const view = factory(); pushView(view.title, view.el, view.onLeave); };
    const recent = () => {
        for (let id = (ctx().chat?.length ?? 0) - 1; id >= 0; id--) if (snapshot(id)) return buildLinesView(id);
        return { title: '台词表', el: h('p', null, '当前没有可朗读的角色回复。') };
    };
    voice.el.prepend(h('div', { class: 'stab-view' },
        h('div', { class: 'stab-actions' }, button('最新回复台词', { onclick: openView(recent) }), button('朗读整个聊天', { onclick: readChat })),
        h('div', { class: 'stab-actions' }, button('副模型设置', { onclick: openView(buildAnalysisView) }), button('角色声音', { onclick: openView(buildCastView) })),
        mode, h('label', { class: 'stab-seg' }, autoplay, '有声书模式下自动播放新回复'), controls.el));
    return { ...voice, title: '有声书', onLeave: () => { voice.onLeave?.(); controls.onLeave(); } };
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
}

async function init() {
    initSettings();
    migrateVoices();
    await loadKeys();
    mountFloat(buildHome);
    void pruneStore();
    mountSettingsDrawer();
    const { eventSource, eventTypes } = ctx();
    const stopStaleWork = () => {
        cancelAll();
        stopReading();
    };
    eventSource.on(eventTypes.CHAT_CHANGED, () => { stopStaleWork(); closePanel(); });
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
        if (settings.autoplay && settings.mode === 'audiobook' && !isReading()) void readMessage(id);
    });
    eventSource.on(eventTypes.APP_READY, mountWandItem);
    mountWandItem();
    installMessageButtons();
}

function installMessageButtons() {
    const chat = document.getElementById('chat');
    if (!chat) return;
    const attach = mes => {
        if (!mes?.matches?.('.mes') || mes.classList.contains('stab-has-lines')) return;
        const mesId = Number(mes.getAttribute('mesid'));
        if (!Number.isInteger(mesId) || mes.getAttribute('is_user') === 'true' || mes.getAttribute('is_system') === 'true') return;
        const bar = mes.querySelector('.mes_buttons');
        if (!bar) return;
        mes.classList.add('stab-has-lines');
        const btn = h('div', { class: 'mes_button stab-lines-button', title: '打开这条回复的台词表', role: 'button', tabindex: '0', 'aria-label': '台词表' }, h('i', { class: 'fa-solid fa-list-ol', 'aria-hidden': 'true' }));
        const openLines = () => {
            const currentId = Number(mes.getAttribute('mesid'));
            if (!snapshot(currentId)) return;
            const view = buildLinesView(currentId);
            openPanel();
            pushView(view.title, view.el, view.onLeave);
        };
        btn.addEventListener('click', openLines);
        btn.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openLines(); } });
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
