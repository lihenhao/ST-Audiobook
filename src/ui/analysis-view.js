import { getSettings, saveSettings } from '../settings.js';
import { complete, describeSideError, listProfiles, listSideModels, normalizeUrl, sideReady } from '../analysis/side-model.js';
import { cancelAll } from '../analysis/engine.js';
import { stopReading } from '../reader.js';
import { buildKeyField } from './key-field.js';
import { button, field, h, icon } from './dom.js';

export function buildAnalysisView() {
    const a = getSettings().analysis;
    const status = h('small', { class: 'stab-status', 'aria-live': 'polite' });
    const dropdown = (label, value, options) => {
        const el = h('select', { class: 'text_pole stab-select', 'aria-label': label }, options.map(([v, text]) => h('option', { value: v }, text)));
        el.value = value;
        return el;
    };
    const url = h('input', { class: 'text_pole stab-input', value: a.url, placeholder: 'http://127.0.0.1:端口/v1', inputmode: 'url', 'aria-label': '副模型接口地址' });
    const key = buildKeyField('side', '不需要认证的接口请留空');
    const profile = dropdown('酒馆连接配置', a.profileId, [['', '请选择连接配置'], ...listProfiles().map(p => [p.id, p.name ?? p.id])]);
    const source = dropdown('副模型接口来源', a.source, [['custom', '自定义接口'], ['profile', '酒馆连接配置']]);
    const route = dropdown('连接方式', a.transport, [['direct', '浏览器直连'], ['st-proxy', '通过酒馆转发']]);
    const method = dropdown('识别方式', a.method, [['ai', '副模型自动识别'], ['rules', '只按引号粗分']]);
    const auto = h('input', { type: 'checkbox', checked: a.auto });
    const model = h('input', { class: 'text_pole stab-input', value: a.model, placeholder: '输入完整的模型名称', 'aria-label': '手动输入副模型名称' });
    const manual = h('div', null, model);
    const models = dropdown('选择副模型', '', []);
    let ids = [];
    let listReady = false;
    let pending = null;
    const manualOption = 'manual';
    function paintModels(useManual = true) {
        models.replaceChildren(h('option', { value: manualOption }, '手动输入模型'), ...ids.map((id, i) => h('option', { value: String(i) }, id)));
        models.value = useManual ? manualOption : String(ids.indexOf(model.value.trim()));
        if (!models.value) models.value = manualOption;
        manual.hidden = models.value !== manualOption;
    }
    function storeConfig() {
        const next = { url: normalizeUrl(url.value), model: model.value.trim(), profileId: profile.value, source: source.value, transport: route.value, method: method.value, auto: auto.checked };
        if (Object.entries(next).some(([name, value]) => a[name] !== value)) {
            Object.assign(a, next);
            cancelAll();
            stopReading();
            saveSettings();
        }
        custom.hidden = a.source !== 'custom';
        profiles.hidden = !custom.hidden;
    }
    const ctrl = new AbortController();
    let read, test;
    const action = (label, working, run, kind) => button(label, { onclick: async () => {
        if (pending) return;
        const btn = kind === 'list' ? read : test;
        const job = new AbortController();
        pending = job;
        const abort = () => job.abort();
        ctrl.signal.addEventListener('abort', abort, { once: true });
        read.disabled = test.disabled = true;
        btn.querySelector('span').textContent = working;
        status.className = 'stab-status';
        status.textContent = working;
        try {
            storeConfig();
            if (a.source === 'custom') await key.flush();
            if (job.signal.aborted) return;
            const text = await run(job.signal);
            if (!job.signal.aborted) status.textContent = text;
        } catch (err) {
            if (!job.signal.aborted) {
                status.className = 'stab-status stab-error';
                const prefix = kind === 'test' && a.source === 'custom' && listReady ? '模型列表已读取，但生成测试未通过：' : '';
                status.textContent = prefix + describeSideError(err);
            }
        } finally {
            ctrl.signal.removeEventListener('abort', abort);
            pending = null;
            read.disabled = test.disabled = false;
            btn.querySelector('span').textContent = label;
        }
    } });
    read = action('读取模型', '读取中…', async signal => {
        if (!a.url) return '请先填写接口地址。';
        const list = await listSideModels({ signal });
        if (signal.aborted) return '';
        ids = list;
        listReady = ids.length > 0;
        paintModels(!ids.includes(model.value.trim()));
        return ids.length ? `已读取 ${ids.length} 个模型，请从下拉框选择。` : '服务没有提供模型列表，请直接输入名称。';
    }, 'list');
    test = action('测试副模型', '测试中…', async signal => {
        if (!sideReady()) return '请启用副模型识别，并填好接口地址和模型，或选择连接配置。';
        const result = await complete([{ role: 'user', content: '请回复 OK。' }], { signal, maxTokens: 128, timeout: 30000 });
        return result.content.trim() ? '副模型连接成功。测试没有发送聊天内容。' : '副模型有回应，但没有返回正文。请检查模型。';
    }, 'test');
    const custom = h('div', { class: 'stab-view', hidden: a.source !== 'custom' }, field('接口地址', url),
        field('连接方式', route, '无 Key 的本地反代可以先试「浏览器直连」。直连失败时，检查反代是否允许跨域。'), key.el,
        field('模型', h('div', { class: 'stab-model-controls' }, models, read, manual)));
    const profiles = h('div', { hidden: a.source !== 'profile' }, field('连接配置', profile, '只列出酒馆已保存的聊天补全配置。'));
    models.addEventListener('change', () => {
        const selected = models.value;
        if (selected !== manualOption) model.value = ids[Number(selected)] ?? '';
        manual.hidden = selected !== manualOption;
        if (!manual.hidden) model.focus();
        pending?.abort();
        storeConfig();
    });
    for (const el of [url, model, profile, source, route, method, auto]) el.addEventListener('change', () => {
        pending?.abort();
        if (el === url || el === route) { ids = []; listReady = false; paintModels(); }
        status.textContent = '';
        storeConfig();
    });
    paintModels();
    return { title: '副模型', el: h('div', { class: 'stab-view' },
        h('div', { class: 'stab-side-intro' }, icon('fa-plug'), h('span', null, '可选：用于整条朗读时区分说话人。手动点读不需要它，也不会因点读额外请求它。')),
        h('details', { class: 'stab-card stab-item' }, h('summary', null, '内置识别规则'),
            h('small', { class: 'stab-hint' }, '区分对白、旁白、角色心声、引用和跳过内容。用上下文、称呼与角色别名判断说话人，不确定时标为未知。规则只发给副模型。')),
        field('识别方式', method), h('label', { class: 'stab-toggle-row' }, '新回复自动识别', auto),
        field('接口来源', source), custom, profiles, h('div', { class: 'stab-actions' }, test), status,
        h('small', { class: 'stab-hint' }, '台词识别会把过滤后的回复、少量上文和角色名发送给所选副模型。使用「检查输入框英语」时，只会额外发送你当前的草稿；检查不会自动发送消息，草稿不会由扩展保存。标注不会写进聊天或主模型提示词。')),
    onLeave: () => ctrl.abort() };
}
