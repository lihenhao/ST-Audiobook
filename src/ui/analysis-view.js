import { getSettings, saveSettings } from '../settings.js';
import { complete, describeSideError, listProfiles, listSideModels, normalizeUrl, sideReady } from '../analysis/side-model.js';
import { buildKeyField } from './key-field.js';
import { button, field, h } from './dom.js';
import { uuid } from '../util.js';

export function buildAnalysisView() {
    const a = getSettings().analysis;
    const status = h('small', { class: 'stab-status', 'aria-live': 'polite' });
    const models = h('datalist', { id: `stab-side-${uuid()}` });
    const model = h('input', { class: 'text_pole stab-input', value: a.model, list: models.id, placeholder: '例如：gpt-4o-mini', 'aria-label': '副模型名称' });
    const url = h('input', { class: 'text_pole stab-input', value: a.url, placeholder: 'https://接口地址/v1', inputmode: 'url', 'aria-label': '副模型接口地址' });
    const key = buildKeyField('side', '粘贴副模型 API Key');
    const profile = h('select', { class: 'text_pole stab-select', 'aria-label': '酒馆连接配置' }, h('option', { value: '' }, '请选择连接配置'));
    for (const p of listProfiles()) profile.append(h('option', { value: p.id }, p.name ?? p.id));
    profile.value = a.profileId;
    const source = h('select', { class: 'text_pole stab-select', 'aria-label': '副模型接口来源' },
        h('option', { value: 'custom' }, '自定义接口'), h('option', { value: 'profile' }, '酒馆连接配置'));
    source.value = a.source;
    const method = h('select', { class: 'text_pole stab-select', 'aria-label': '识别方式' },
        h('option', { value: 'ai' }, '副模型自动识别'), h('option', { value: 'rules' }, '只按引号规则识别'));
    method.value = a.method;
    const auto = h('input', { type: 'checkbox', checked: a.auto });
    function storeConfig() {
        a.url = normalizeUrl(url.value);
        a.model = model.value.trim();
        a.profileId = profile.value;
        a.source = source.value;
        a.method = method.value;
        a.auto = auto.checked;
        saveSettings();
        custom.hidden = a.source !== 'custom';
        profiles.hidden = !custom.hidden;
    }
    const ctrl = new AbortController();
    const action = (label, working, run) => {
        const btn = button(label, { onclick: async () => {
            btn.disabled = true;
            btn.querySelector('span').textContent = working;
            status.className = 'stab-status';
            status.textContent = working;
            try {
                storeConfig();
                if (a.source === 'custom') await key.flush();
                status.textContent = await run();
            } catch (err) {
                status.className = 'stab-status stab-error';
                status.textContent = describeSideError(err);
            } finally {
                btn.disabled = false;
                btn.querySelector('span').textContent = label;
            }
        } });
        return btn;
    };
    const read = action('读取模型', '读取中…', async () => {
        if (!a.url) return '请先填写接口地址。';
        const list = await listSideModels({ signal: ctrl.signal });
        models.replaceChildren(...list.map(id => h('option', { value: id })));
        return list.length ? `已读取 ${list.length} 个模型，点模型输入框可选。` : '没有读到模型，请手填模型名称。';
    });
    const test = action('测试副模型', '测试中…', async () => {
        if (!sideReady()) return '请选用副模型识别，并填好接口地址和模型，或选择连接配置。';
        const result = await complete([{ role: 'user', content: '请回复 OK。' }], { signal: ctrl.signal, maxTokens: 128, timeout: 30000 });
        return result.content.trim() ? '副模型连接成功。测试没有发送聊天内容。' : '副模型已连接，但没有返回文字，请检查模型。';
    });
    const custom = h('div', { class: 'stab-view', hidden: a.source !== 'custom' }, field('接口地址', url), key.el,
        field('模型名称', h('div', { class: 'stab-row' }, model, read)), models);
    const profiles = h('div', { hidden: a.source !== 'profile' }, field('连接配置', profile, '只列出酒馆已保存的聊天补全配置。'));
    for (const el of [url, model, profile, source, method, auto]) el.addEventListener('change', storeConfig);
    return { title: '副模型与自动识别', el: h('div', { class: 'stab-view' },
        field('识别方式', method), h('label', { class: 'stab-seg' }, auto, '新回复自动分析'),
        field('接口来源', source), custom, profiles, h('div', { class: 'stab-actions' }, test), status,
        h('small', { class: 'stab-hint' }, '启用副模型后，酒馆会把要识别的回复、少量上文和角色名发给选定的副模型。标注不会写入聊天或发给主模型。')),
    onLeave: () => ctrl.abort() };
}
