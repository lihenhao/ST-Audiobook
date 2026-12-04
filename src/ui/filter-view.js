import { cancelAll, previewSegments, snapshot } from '../analysis/engine.js';
import { latestReplyId, stopReading } from '../reader.js';
import { getSettings, saveSettings } from '../settings.js';
import { button, field, h } from './dom.js';

function tagNames(value) {
    return [...new Set(String(value ?? '').split(/[\s,，、;；]+/).filter(Boolean)
        .map(v => v.trim().replace(/^<\/?([^<>]+)>$/, '$1').toLowerCase()))];
}

function filterKey(reading) {
    return JSON.stringify([
        reading.filterMode,
        tagNames(reading.skipTags).sort(),
        tagNames(reading.onlyTags).sort(),
        reading.skipStart.trim(), reading.skipEnd.trim(), reading.thoughts,
    ]);
}

function preview(r) {
    const id = latestReplyId();
    const snap = id === null ? null : snapshot(id);
    if (!snap) return { message: '当前没有可预览的角色回复。', text: '' };
    const units = previewSegments(snap, r).units;
    const text = [
        ...units.map((unit, index) => `【片段 ${index + 1} 开始】\n${unit.text}${unit.tr ? `（${unit.tr.text}）` : ''}\n【片段 ${index + 1} 结束】`),
        `【预览结束：共 ${units.length} 个片段】`,
    ].join('\n\n');
    return {
        message: !units.length && r.filterMode === 'include'
            ? `未找到「${tagNames(r.onlyTags).join('、')}」标签内可读的正文；范围外文字不会发送或朗读。`
            : `最新回复过滤后有 ${units.length} 个可识别片段。`,
        text,
    };
}

export function buildFilterView() {
    const r = getSettings().reading;
    const mode = h('select', { class: 'text_pole stab-select', 'aria-label': '正文过滤方式' },
        h('option', { value: 'exclude' }, '排除指定标签'),
        h('option', { value: 'include' }, '只看指定标签内'));
    mode.value = r.filterMode === 'include' ? 'include' : 'exclude';
    const tags = h('input', { class: 'text_pole stab-input', value: r.skipTags, 'aria-label': '自动剔除的标签', placeholder: '例如：summary, side_story' });
    const only = h('input', { class: 'text_pole stab-input', value: r.onlyTags, 'aria-label': '只看这些标签', placeholder: '例如：content' });
    const start = h('input', { class: 'text_pole stab-input', value: r.skipStart, 'aria-label': '自动剔除开始标记', placeholder: '[小剧场]' });
    const end = h('input', { class: 'text_pole stab-input', value: r.skipEnd, 'aria-label': '自动剔除结束标记', placeholder: '[/小剧场]' });
    const thoughts = h('input', { type: 'checkbox', checked: r.thoughts });
    const status = h('small', { class: 'stab-status', 'aria-live': 'polite' });
    const previewStatus = h('small', { class: 'stab-hint', 'aria-live': 'polite' });
    const previewText = h('pre', { class: 'stab-filter-preview', hidden: true });
    const onlyField = field('只看这些标签里的正文', only, '例如填 content。只有完整的 <content>…</content> 区块会进入识别和朗读；找不到时不会退回整条回复。多个标签用逗号分隔。');
    const skipTagsField = field('自动剔除的标签（可选）', tags, '例如 summary、status、details。尖括号可省略，多个用逗号分隔。');
    const excludeHint = h('p', { class: 'stab-hint' });
    const excludeFields = h('div', null,
        excludeHint,
        skipTagsField,
        field('自动剔除开始标记（可选）', start, '例如 [小剧场]；下一栏填对应的结束标记。'),
        field('自动剔除结束标记（可选）', end, '成对标记包住的内容不会送给副模型或语音服务。'),
    );
    function paintMode() {
        const include = mode.value === 'include';
        onlyField.hidden = !include;
        skipTagsField.querySelector('.stab-field-label').textContent = include ? '范围内再剔除的标签（可选）' : '自动剔除的标签（可选）';
        tags.setAttribute('aria-label', include ? '范围内再剔除的标签' : '自动剔除的标签');
        excludeHint.textContent = include ? '以下均为可选项，只在已选标签范围内再排除内容。留空即可读取范围内全部正文；思维链、代码、脚本和样式仍会自动剔除。' : '以下均为可选项，用来排除回复中不想朗读的内容。思维链、代码、脚本和样式始终会自动剔除。';
    }
    function invalid(message) {
        status.textContent = `尚未生效，沿用上次有效设置。${message}`;
        return null;
    }
    function draft() {
        const names = tagNames(tags.value);
        const onlyNames = tagNames(only.value);
        const activeNames = mode.value === 'include' ? [...names, ...onlyNames] : names;
        if (activeNames.some(name => !/^[a-z][\w:-]*$/i.test(name))) {
            return invalid('标签名只填英文名称，例如 summary、content 或 details；中文标记请填成对标记。');
        }
        if (mode.value === 'include' && !onlyNames.length) {
            return invalid('请填写要读取的标签名，例如 content。');
        }
        if (Boolean(start.value.trim()) !== Boolean(end.value.trim())) {
            return invalid('请把开始和结束标记都填上，或都留空。');
        }
        return {
            filterMode: mode.value,
            skipTags: names.join(', '),
            onlyTags: mode.value === 'include' ? onlyNames.join(', ') : r.onlyTags,
            skipStart: start.value.trim(),
            skipEnd: end.value.trim(),
            thoughts: thoughts.checked,
        };
    }
    function showPreview() {
        const result = preview(r);
        previewStatus.textContent = result.message;
        previewText.textContent = result.text;
        previewText.hidden = !result.text;
    }
    function apply(refresh = false) {
        const reading = draft();
        if (!reading) {
            if (refresh) showPreview();
            return;
        }
        const changed = filterKey(reading) !== filterKey(r);
        if (changed) {
            Object.assign(r, reading);
            cancelAll();
            stopReading();
            saveSettings();
        }
        status.textContent = '已自动保存，当前设置已生效。';
        if (changed || refresh) showPreview();
    }
    for (const control of [mode, tags, only, start, end, thoughts]) {
        const update = () => { paintMode(); apply(); };
        control.addEventListener('input', update);
        control.addEventListener('change', update);
    }
    paintMode();
    apply(true);
    return { title: '正文过滤', el: h('div', { class: 'stab-view' },
        status,
        button('刷新预览', { class: 'stab-listen-primary', onclick: () => apply(true) }),
        h('p', { class: 'stab-hint' }, '先选一种范围：排除模式适合大多数回复；如果预设把正文包在 <content> 里，可以改成“只看指定标签内”，这样状态栏、时间、摘要等范围外内容不会送给副模型或语音。'),
        field('过滤方式', mode),
        onlyField,
        excludeFields,
        h('label', { class: 'stab-toggle-row' }, h('span', null, '全文朗读角色心声', h('small', null, '只指故事里的内心独白，不是模型思维链')), thoughts),
        previewStatus,
        previewText,
    ) };
}
