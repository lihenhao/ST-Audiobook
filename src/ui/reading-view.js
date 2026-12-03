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
    const names = ['你', ...(cast?.chars ?? []).map(c => c.name).filter(name => !isUserName(name))];
    const mode = h('select', { class: 'text_pole stab-select', 'aria-label': '默认朗读方式' },
        h('option', { value: 'audiobook' }, '朗读整条回复'), h('option', { value: 'dialogue' }, '只听对白'));
    mode.value = r.mode === 'dialogue' ? 'dialogue' : 'audiobook';
    const speaker = h('select', { class: 'text_pole stab-select', 'aria-label': '只听哪个角色', disabled: !scope },
        h('option', { value: '' }, '所有角色'),
        names.map(name => h('option', { value: name }, name === '你' ? '你（用户角色）' : name)),
        selectedRole && !names.includes(selectedRole) && h('option', { value: selectedRole }, `${selectedRole}（不在当前名单）`));
    speaker.value = selectedRole || '';
    const choice = field('对白角色', speaker, scope ? `角色选择只用于「${scope.title}」。说话人不明确的句子不会算给指定角色。` : '打开角色聊天后可以指定角色。');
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
    function toggle(key, title, detail) {
        const input = h('input', { type: 'checkbox', checked: r[key] });
        input.addEventListener('change', () => { r[key] = input.checked; saveSettings(); });
        return h('label', { class: 'stab-toggle-row' }, h('span', null, title, h('small', null, detail)), input);
    }
    return { title: '朗读偏好', el: h('div', { class: 'stab-view' },
        field('回复旁的耳机', mode, '选择会自动保存；开启新回复自动朗读时，也会沿用这个偏好。'), choice,
        toggle('tapToRead', '点原文听', '收起面板后轻点正文，只读那一句，不受全条朗读偏好限制。'),
        toggle('ignorePunctuation', '忽略标点和格式', '英语检查默认跳过标点、大小写及格式建议；保留影响语法的撇号和缩写修正。'),
        toggle('showCachedMarkers', '显示就绪标记', '显示已就绪内容的被动标记；不影响播放或缓存。'),
        toggle('autoplay', '新回复自动朗读', '打开后，之后收到的新回复按以上偏好播放。')) };
}
