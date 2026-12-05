import { currentScope, findChar, getCast, isUserName } from '../cast.js';
import { getSettings, saveSettings } from '../settings.js';
import { stopReading } from '../reader.js';
import { field, h } from './dom.js';

export function buildReadingView() {
    const r = getSettings().reading;
    const scope = currentScope();
    const cast = scope && getCast(scope);
    const selected = scope ? r.dialogueSpeakers[scope.key] ?? '' : '';
    const selectedRole = selected && (isUserName(selected) ? '你' : findChar(cast, selected)?.name ?? selected);
    const names = ['你', ...[...(cast?.chars ?? []), ...(cast?.hiddenChars ?? [])].map(c => c.name).filter(name => !isUserName(name))];
    const mode = h('select', { class: 'text_pole stab-select', 'aria-label': '默认朗读方式' },
        h('option', { value: 'audiobook' }, '朗读整条回复'), h('option', { value: 'dialogue' }, '只听对白'));
    mode.value = r.mode === 'dialogue' ? 'dialogue' : 'audiobook';
    const speaker = h('select', { class: 'text_pole stab-select', 'aria-label': '对白范围', disabled: !scope },
        h('option', { value: '' }, '所有角色对白'),
        names.map(name => h('option', { value: name }, name === '你' ? '你（用户角色）' : name)),
        selectedRole && !names.includes(selectedRole) && h('option', { value: selectedRole }, `${selectedRole}（不在当前名单）`));
    speaker.value = selectedRole || '';
    const choice = field('对白范围', speaker, scope ? `只选一人或所有角色，选择只用于「${scope.title}」。说话人不明确的句子不会算给指定角色；隐藏角色设置不影响此处的选择。` : '打开角色聊天后可以选择只听一人或所有角色对白。');
    choice.hidden = mode.value !== 'dialogue';
    mode.addEventListener('change', () => {
        r.mode = mode.value;
        choice.hidden = r.mode !== 'dialogue';
        stopReading();
        saveSettings();
    });
    speaker.addEventListener('change', () => {
        if (!scope || currentScope()?.key !== scope.key) return;
        if (speaker.value) r.dialogueSpeakers[scope.key] = speaker.value;
        else delete r.dialogueSpeakers[scope.key];
        stopReading();
        saveSettings();
    });
    const tapScope = h('select', { class: 'text_pole stab-select', 'aria-label': '点读范围' },
        h('option', { value: 'quotes' }, '仅引号内台词'),
        h('option', { value: 'all' }, '全部正文'));
    tapScope.value = r.tapScope === 'all' ? 'all' : 'quotes';
    tapScope.addEventListener('change', () => { r.tapScope = tapScope.value; saveSettings(); });
    function toggle(key, title, detail) {
        const input = h('input', { type: 'checkbox', checked: r[key] });
        input.addEventListener('change', () => { r[key] = input.checked; saveSettings(); });
        return h('label', { class: 'stab-toggle-row' }, h('span', null, title, h('small', null, detail)), input);
    }
    return { title: '朗读偏好', el: h('div', { class: 'stab-view' },
        field('回复旁的耳机', mode, '选择会自动保存；开启新回复自动朗读时，也会沿用这个偏好。'), choice,
        h('small', { class: 'stab-hint' }, '角色声音只决定用什么声音，不会扩大这里的播放范围；点原文听只读所点的句子，不受整条朗读偏好限制。'),
        toggle('tapToRead', '点原文听', '点引号内任意一句，读完整段台词；双击、三连点不触发点读。'),
        field('点读范围', tapScope, '点引号内任意位置，读完整段台词，不按句号截断，也不额外请求 AI。单击约等 450 毫秒，连续点击让给其他插件。'),
        toggle('showCachedMarkers', '显示就绪标记', '显示已就绪内容的被动标记；不影响播放或缓存。'),
        toggle('autoplay', '新回复自动朗读', '打开后，之后收到的新回复按以上偏好播放。')) };
}
