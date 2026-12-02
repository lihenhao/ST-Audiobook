import { currentScope, getCast, setRoleChoice, roleChoice, updateChar, addChar, findChar, isUserName, mergeChar, removeChar } from '../cast.js';
import { listVoices, defaultVoice, getVoiceById, voiceLabelFor } from '../voices.js';
import { getSettings, saveSettings } from '../settings.js';
import { button, field, h } from './dom.js';
import { pushView } from './float.js';
import { myVoicesView } from './tts-view.js';

const DEFAULT = '__default__';
const SKIP = '__skip__';

function voiceSelect(cast, role, onChange) {
    const value = roleChoice(cast, role);
    const label = { narrator: '旁白', user: '用户角色', unknown: '未知角色' }[role.kind] ?? role.name;
    const el = h('select', { class: 'text_pole stab-select', 'aria-label': `${label}的声音` },
        h('option', { value: DEFAULT, selected: value === undefined }, `使用默认声音${defaultVoice() ? `（${voiceLabelFor(defaultVoice())}）` : ''}`),
        h('option', { value: SKIP, selected: value === '' }, '跳过，不朗读'),
        ...listVoices().map(v => h('option', { value: v.id, selected: value === v.id }, voiceLabelFor(v))),
    );
    el.addEventListener('change', () => {
        setRoleChoice(cast, role, el.value === DEFAULT ? undefined : el.value === SKIP ? '' : el.value);
        onChange?.();
    });
    const chosen = value === '' ? null : value === undefined ? defaultVoice() : getVoiceById(value);
    return h('div', { class: 'stab-role-voice' }, el, chosen && button('改名', { class: 'stab-quiet', 'aria-label': `改名：${label}的声音`, onclick: () => {
        const view = myVoicesView(chosen.id);
        pushView(view.title, view.el, () => { view.onLeave(); onChange?.(); });
    } }));
}

function charRow(cast, char, refresh) {
    const gender = h('select', { class: 'text_pole stab-select' },
        h('option', { value: '', selected: !char.gender }, '性别未知'),
        h('option', { value: 'f', selected: char.gender === 'f' }, '女'),
        h('option', { value: 'm', selected: char.gender === 'm' }, '男'),
    );
    gender.addEventListener('change', () => updateChar(cast, char.name, { gender: gender.value }));
    const aliases = h('input', { class: 'text_pole stab-input', value: (char.aliases ?? []).join('、'), placeholder: '别名，用、分隔' });
    aliases.addEventListener('change', () => updateChar(cast, char.name, { aliases: aliases.value.split(/[,，、]/).map(s => s.trim()).filter(Boolean) }));
    const target = h('select', { class: 'text_pole stab-select', 'aria-label': `将 ${char.name} 合并到` },
        h('option', { value: '' }, '合并到其他角色…'),
        cast.chars.filter(c => c !== char).map(c => h('option', { value: c.name }, c.name)));
    const merge = button('合并', { disabled: true, onclick: () => {
        if (target.value && confirm(`将「${char.name}」并入「${target.value}」，并使用目标角色的声音？`)) {
            mergeChar(cast, char.name, target.value);
            refresh();
        }
    } });
    target.addEventListener('change', () => { merge.disabled = !target.value; });
    return h('div', { class: 'stab-card stab-item' },
        h('div', { class: 'stab-row' }, h('strong', null, char.name), gender,
            button('移除', { class: 'stab-quiet', onclick: () => {
                if (confirm(`移除「${char.name}」的声音设置和别名？`)) { removeChar(cast, char.name); refresh(); }
            } })),
        field('别名', aliases),
        field('声音', voiceSelect(cast, { kind: 'char', name: char.name }, refresh)),
        cast.chars.length > 1 && h('div', { class: 'stab-row' }, target, merge),
    );
}

export function buildCastView() {
    const scope = currentScope();
    if (!scope) return { title: '角色声音', el: h('div', { class: 'stab-view' }, h('small', null, '请先打开一个角色聊天。')) };
    const cast = getCast(scope);
    const body = h('div', { class: 'stab-view' });
    const render = () => {
        while (body.firstChild) body.firstChild.remove();
        body.append(h('small', { class: 'stab-hint' }, '声音选择只保存在这个角色卡或群聊里。未指定使用默认，选择“跳过”则该角色不朗读。'));
        body.append(field('旁白', voiceSelect(cast, { kind: 'narrator' }, render)));
        body.append(field('你（用户角色）', voiceSelect(cast, { kind: 'user' }, render)));
        body.append(field('识别不到说话人', voiceSelect(cast, { kind: 'unknown' }, render)));
        for (const char of cast.chars) body.append(charRow(cast, char, render));
        const auto = h('input', { type: 'checkbox', checked: getSettings().autoAssign });
        auto.addEventListener('change', () => { getSettings().autoAssign = auto.checked; saveSettings(); });
        body.append(h('label', { class: 'stab-seg' }, auto, '为新角色自动分配声音'));
        const name = h('input', { class: 'text_pole stab-input', placeholder: '角色名' });
        const aliases = h('input', { class: 'text_pole stab-input', placeholder: '别名（可选）' });
        const add = button('添加', { onclick: () => {
            const label = name.value.trim();
            if (!label || isUserName(label) || label === '?' || findChar(cast, label)) {
                name.setCustomValidity('请填写不与已有角色或别名重复的名称。');
                name.reportValidity();
                return;
            }
            addChar(cast, { name: label, aliases: aliases.value.split(/[,，、]/).map(s => s.trim()).filter(Boolean) });
            render();
        } });
        name.addEventListener('input', () => name.setCustomValidity(''));
        body.append(h('div', { class: 'stab-card stab-item' }, h('strong', null, '手动添加角色'), h('div', { class: 'stab-row' }, name, aliases, add)));
    };
    render();
    return { title: `角色声音 · ${scope.title}`, el: body };
}
