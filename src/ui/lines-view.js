import { aiAvailable, buildLines, describeError, ensureAnalysis, getRecord, isCurrent, setOverride, snapshot } from '../analysis/engine.js';
import { getCast, isUserName, resolveSpeaker } from '../cast.js';
import { readerBus, readingState, stepReading, stopReading, togglePause } from '../reader.js';
import { button, h } from './dom.js';

const TYPES = { N: '旁白', D: '对白', T: '角色心声', Q: '引用', S: '跳过' };

export function playbackControls() {
    const status = h('small', { class: 'stab-status', 'aria-live': 'polite' });
    const previous = button('上一句', { onclick: () => stepReading(-1) });
    const next = button('下一句', { onclick: () => stepReading(1) });
    const pause = button('暂停', { onclick: togglePause });
    const stop = button('停止', { onclick: stopReading });
    const el = h('div', null, h('div', { class: 'stab-actions' }, previous, pause, next, stop), status);
    function paint(state) {
        const labels = { analyzing: '准备台词…', synthesizing: '正在合成', playing: '正在朗读', paused: '已暂停' };
        el.hidden = state.state === 'idle';
        status.textContent = `${labels[state.state] ?? ''}${state.total ? ` · ${state.current}/${state.total}` : ''}`;
        pause.querySelector('span').textContent = state.state === 'paused' ? '继续' : '暂停';
        pause.disabled = state.state === 'analyzing';
        previous.disabled = !state.current;
        next.disabled = !state.current || state.current >= state.total;
    }
    paint(readingState());
    return { el, onLeave: readerBus.on('state', paint) };
}

export function filterCorrectableLines(lines, mode) {
    return lines.filter(line => (line.type !== 'S' || line.from !== 'rules') && (mode === 'all' || line.type === 'D'));
}

export function buildLinesView(mesId, sample) {
    const snap = snapshot(mesId);
    if (!snap) return { title: '纠正台词', el: h('p', { class: 'stab-hint' }, '这条回复已不可用，或暂时没有可纠正的正文。'), onLeave() {} };
    const status = h('small', { class: 'stab-status', 'aria-live': 'polite' });
    const list = h('div', { class: 'stab-corrections' });
    const filter = h('select', { class: 'text_pole stab-select', 'aria-label': '显示台词范围' },
        h('option', { value: 'dialogue' }, '只看对白'), h('option', { value: 'all' }, '全部正文'));
    let closed = false;
    let record;
    let editing;
    function valid() {
        if (closed) return false;
        if (isCurrent(snap)) return true;
        status.textContent = '回复已改变，请关闭后重新打开这条回复的纠正。';
        list.replaceChildren();
        rerun.disabled = true;
        return false;
    }
    async function change(line, label) {
        if (!valid()) return;
        try {
            await setOverride(snap, line.n, label);
            record = await getRecord(snap);
            editing = undefined;
            render();
        } catch { if (valid()) status.textContent = '未能写入纠正，请检查浏览器存储。'; }
    }
    function editor(line, names) {
        const type = h('select', { class: 'text_pole stab-select', 'aria-label': '这句的类型' },
            Object.entries(TYPES).map(([value, label]) => h('option', { value, selected: line.type === value }, label)));
        const choices = h('select', { class: 'text_pole stab-select', 'aria-label': '选择说话人' },
            h('option', { value: '?' }, '未知'), h('option', { value: '你' }, '你（用户角色）'),
            names.map(name => h('option', { value: name }, name)), h('option', { value: '' }, '其他…'));
        choices.value = isUserName(line.speaker) ? '你' : names.includes(line.speaker) ? line.speaker : line.speaker && line.speaker !== '?' ? '' : '?';
        const custom = h('input', { class: 'text_pole stab-input', 'aria-label': '其他说话人名称', placeholder: '填写名单里没有的角色', value: choices.value === '' ? line.speaker : '', maxlength: 40 });
        const people = h('div', { class: 'stab-view' }, choices, custom);
        const spoken = () => ['D', 'T'].includes(type.value);
        function paint() { people.hidden = !spoken(); custom.hidden = choices.value !== ''; }
        type.addEventListener('change', paint);
        choices.addEventListener('change', paint);
        paint();
        return h('div', { class: 'stab-correction-editor' }, h('div', { class: 'stab-row' }, type, people),
            h('div', { class: 'stab-actions' }, button('保存纠正', { onclick: () => {
                const name = spoken() ? (choices.value || custom.value.trim()) : null;
                if (spoken() && !name) { custom.focus(); return; }
                void change(line, [type.value, name, line.tone]);
            } }), line.from === 'user' && button('撤销纠正', { onclick: () => void change(line, null) })));
    }
    function render() {
        if (!valid()) return;
        const cast = getCast(snap.scope);
        const names = [...new Set([...snap.scope.members, ...cast.chars.map(c => c.name), snap.message.name])].filter(n => n && n !== '?' && !isUserName(n));
        const allLines = buildLines(snap, record, null);
        let lines = filterCorrectableLines(allLines, filter.value);
        if (filter.value === 'dialogue' && !lines.length) {
            const fallback = filterCorrectableLines(allLines, 'all');
            if (fallback.length) {
                filter.value = 'all';
                lines = fallback;
            }
        }
        list.replaceChildren();
        if (!lines.length) {
            const message = allLines.length
                ? filter.value === 'dialogue'
                    ? '这里没有识别到对白，已自动显示全部正文；点句子可纠正误判。'
                    : '没有可纠正的正文。被正文过滤剔除的内容不会送给副模型，也不能在这里恢复。'
                : '这条回复的正文都被正文过滤剔除了，请检查「正文过滤」设置。';
            list.append(h('p', { class: 'stab-hint' }, message));
        }
        for (const line of lines) {
            const expanded = editing === line.n;
            const label = line.speaker ? resolveSpeaker(cast, line.speaker).label : TYPES[line.type];
            const row = h('button', { type: 'button', class: 'stab-correction-row', 'aria-expanded': String(expanded), onclick: () => {
                editing = expanded ? undefined : line.n;
                render();
                if (!expanded) list.querySelector('[aria-expanded="true"]')?.focus({ preventScroll: true });
            } }, h('small', null, label), h('span', { class: expanded ? '' : 'stab-line-summary' }, line.unit.text));
            list.append(h('div', null, row, expanded && editor(line, names)));
        }
    }
    const rerun = button('让副模型重新判断', { class: 'stab-listen-primary', onclick: () => void refresh(true) }, 'fa-rotate');
    async function refresh(force = false) {
        if (!valid()) return;
        if (force && !aiAvailable()) return;
        rerun.disabled = true;
        if (force) editing = undefined;
        try {
            if (aiAvailable()) {
                status.textContent = force ? '副模型正在重新判断这条回复…' : '正在读取识别结果…';
                record = await ensureAnalysis(mesId, { priority: true, force });
            } else record = await getRecord(snap);
            if (!valid()) return;
            render();
            status.textContent = force ? '已重新判断，人工纠正仍然有效。可返回再听一次。' : record?.by === 'ai' && !record.missing ? '点需要纠正的句子即可。' : '未识别的部分按引号粗分。点需要纠正的句子即可。';
        } catch (err) {
            if (!valid()) return;
            status.textContent = describeError(err);
            record = await getRecord(snap);
            render();
        } finally { rerun.disabled = !valid() || !aiAvailable(); }
    }
    filter.addEventListener('change', () => { editing = undefined; render(); });
    const el = h('div', { class: 'stab-view' },
        h('section', { class: 'stab-listen-card' }, h('div', { class: 'stab-kicker' }, `第 ${mesId + 1} 条回复`),
            sample && h('p', null, sample), rerun,
            h('small', { class: 'stab-hint' }, aiAvailable() ? '重新检查类型和说话人。不会覆盖你手动改过的句子。' : '可手动纠正；如需重新判断，先在副模型设置里启用 AI 识别。')),
        status, h('div', { class: 'stab-correction-toolbar' }, h('strong', null, '手动纠正'), filter), list);
    void refresh();
    return { title: '纠正台词', el, onLeave: () => { closed = true; } };
}
