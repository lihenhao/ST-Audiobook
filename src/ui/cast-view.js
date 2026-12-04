import { currentScope, getCast, setRoleChoice, roleChoice, updateChar, addChar, findChar, isUserName, mergeChar, removeChar, restoreChar } from '../cast.js';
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

function charRow(cast, char, refresh, main = false) {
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
            !main && button('隐藏设置', { class: 'stab-quiet', 'aria-label': `隐藏设置：${char.name}`, title: '仅隐藏设置，保留角色身份、别名和声音；不想朗读请选择“跳过，不朗读”。', onclick: () => {
                removeChar(cast, char.name);
                refresh();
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
    let othersOpen = false;
    let hiddenOpen = false;
    const render = () => {
        while (body.firstChild) body.firstChild.remove();
        const reading = getSettings().reading;
        const selected = reading.dialogueSpeakers[scope.key] ?? '';
        const selectedChar = isUserName(selected) ? null : findChar(cast, selected);
        const selectedName = isUserName(selected) ? '你（用户角色）' : selectedChar?.name ?? selected;
        const range = reading.mode !== 'dialogue' ? '整条回复' : selected ? `仅「${selectedName}」的对白` : '所有角色对白';
        body.append(h('strong', null, `当前播放范围：${range}`));
        body.append(h('small', { class: 'stab-hint' }, '以上范围用于回复旁的耳机和新回复自动朗读。角色声音只决定用什么声音，不会扩大播放范围；点原文听只读所点的句子，不受整条朗读偏好限制。'));
        body.append(h('small', { class: 'stab-hint' }, '声音选择只保存在这个角色卡或群聊里。未指定使用默认；不想朗读某角色，请选择“跳过，不朗读”。“隐藏设置”仅收起角色设置，保留身份、别名和声音，不等于禁止朗读。'));
        body.append(field('旁白', voiceSelect(cast, { kind: 'narrator' }, render)));
        body.append(field('你（用户角色）', voiceSelect(cast, { kind: 'user' }, render)));
        body.append(field('识别不到说话人', voiceSelect(cast, { kind: 'unknown' }, render)));
        const mains = new Set(scope.members.map(name => findChar(cast, name)).filter(Boolean));
        const primary = cast.chars.filter(char => mains.has(char) || char === selectedChar);
        const others = cast.chars.filter(char => !primary.includes(char));
        for (const char of primary) body.append(charRow(cast, char, render, mains.has(char)));
        if (others.length) {
            const details = h('details', { class: 'stab-card stab-item', open: othersOpen },
                h('summary', null, `其他识别角色(${others.length})`),
                others.map(char => charRow(cast, char, render)));
            details.addEventListener('toggle', () => { othersOpen = details.open; });
            body.append(details);
        }
        if (cast.hiddenChars?.length) {
            const details = h('details', { class: 'stab-card stab-item', open: hiddenOpen },
                h('summary', null, `已隐藏角色(${cast.hiddenChars.length})`),
                h('small', { class: 'stab-hint' }, '隐藏不影响朗读和说话人识别。恢复设置后可修改声音或选择“跳过，不朗读”。'),
                cast.hiddenChars.map(char => h('div', { class: 'stab-row' }, h('strong', null, char.name),
                    button('恢复设置', { class: 'stab-quiet', 'aria-label': `恢复设置：${char.name}`, onclick: () => {
                        restoreChar(cast, char.name);
                        othersOpen = true;
                        render();
                    } }))));
            details.addEventListener('toggle', () => { hiddenOpen = details.open; });
            body.append(details);
        }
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
