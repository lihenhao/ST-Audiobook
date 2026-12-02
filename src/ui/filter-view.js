import { cancelAll, segFor, snapshot } from '../analysis/engine.js';
import { latestReplyId, stopReading } from '../reader.js';
import { getSettings, saveSettings } from '../settings.js';
import { button, field, h } from './dom.js';

export function buildFilterView() {
    const r = getSettings().reading;
    const tags = h('input', { class: 'text_pole stab-input', value: r.skipTags, 'aria-label': '自动剔除的标签', placeholder: '例如：summary, side_story' });
    const start = h('input', { class: 'text_pole stab-input', value: r.skipStart, 'aria-label': '自动剔除开始标记', placeholder: '[小剧场]' });
    const end = h('input', { class: 'text_pole stab-input', value: r.skipEnd, 'aria-label': '自动剔除结束标记', placeholder: '[/小剧场]' });
    const thoughts = h('input', { type: 'checkbox', checked: r.thoughts });
    const status = h('small', { class: 'stab-status', 'aria-live': 'polite' });
    function save() {
        const names = [...new Set(tags.value.split(/[\s,，、;；]+/).filter(Boolean).map(v => v.replace(/^<\/?|>$/g, '').toLowerCase()))];
        if (names.some(name => !/^[a-z][\w:-]*$/i.test(name))) { status.textContent = '每项只填一个英文标签名，例如 summary、<summary> 或 </summary>。中文标签和其他标记请填在下面。'; return; }
        if (Boolean(start.value.trim()) !== Boolean(end.value.trim())) { status.textContent = '请把开始和结束标记都填上，或都留空。'; return; }
        Object.assign(r, { skipTags: names.join(', '), skipStart: start.value.trim(), skipEnd: end.value.trim(), thoughts: thoughts.checked });
        tags.value = r.skipTags;
        cancelAll();
        stopReading();
        saveSettings();
        const id = latestReplyId();
        const snap = id === null ? null : snapshot(id);
        status.textContent = snap ? `已保存。最新回复过滤后有 ${segFor(snap).units.length} 个可识别片段。` : '已保存。';
    }
    return { title: '正文过滤', el: h('div', { class: 'stab-view' },
        h('p', { class: 'stab-hint' }, '处理顺序：这里是插件先执行的自动预过滤，不是给副模型的提示。标签或成对标记包住的整块会在送副模型前直接剔除，朗读时也跳过；酒馆原文不会改。'),
        h('p', { class: 'stab-hint' }, '剩下的内容才交给副模型，判断旁白、对白、角色心声、非说话的引用或跳过内容。没有明确标记的思维链由副模型判断，可能误判；未配置副模型时，本地规则只能粗略识别。'),
        field('自动剔除的标签', tags, '尖括号不用加。原文若是 <summary>摘要内容</summary>，填 summary 就行；填 <summary> 或 </summary> 也可以，任选一种，不要粘贴正文。小剧场和摘要按原文实际标签填写，多个用逗号隔开。'),
        field('自动剔除开始标记（可选）', start, '例如原文用 [小剧场]…[/小剧场] 包住，就在这里填 [小剧场]，下一栏填 [/小剧场]。中文尖括号标签也可以这样填，括号要照抄。'),
        field('自动剔除结束标记（可选）', end, '这里只能填一对起止标记，两个都填或都留空。命中的内容不会送给副模型或语音服务。'),
        h('label', { class: 'stab-toggle-row' }, h('span', null, '全文朗读角色心声', h('small', null, '只指故事里的内心独白，不是模型思维链')), thoughts),
        button('保存过滤设置', { class: 'stab-listen-primary', onclick: save }), status) };
}
