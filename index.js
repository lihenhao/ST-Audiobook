// ST-Audiobook: reads chat replies aloud with Fish Audio or an OpenAI-compatible TTS service.
// The plugin only reads the chat. It never edits messages and never adds anything to prompts.
import { loadKeys } from './src/keys.js';
import { getSettings, initSettings, saveSettings } from './src/settings.js';
import { button, h } from './src/ui/dom.js';
import { mountFloat, openPanel, resetFabPosition, setFabVisible } from './src/ui/float.js';
import { buildTtsView } from './src/ui/tts-view.js';
import { ctx, toast } from './src/util.js';

const VERSION = '0.1.0';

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
    await loadKeys();
    mountFloat(buildTtsView);
    mountSettingsDrawer();
    const { eventSource, eventTypes } = ctx();
    eventSource.on(eventTypes.APP_READY, mountWandItem);
}

init().catch(err => {
    console.error('[ST-Audiobook] failed to start', err);
    toast('error', `有声书插件启动失败：${err?.message ?? err}`);
});
