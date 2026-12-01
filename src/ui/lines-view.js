import { aiAvailable, analysisBus, buildLines, describeError, ensureAnalysis, getRecord, isCurrent, setOverride, snapshot } from '../analysis/engine.js';
import { getCast, resolveSpeaker } from '../cast.js';
import { readMessage, readerBus, readingState, stepReading, stopReading, togglePause } from '../reader.js';
import { button, h } from './dom.js';

const TYPES = { N: '旁白', D: '对白', T: '心理', Q: '引用', S: '跳过' };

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

export function buildLinesView(mesId) {
    const snap = snapshot(mesId);
    const status = h('small', { class: 'stab-status', 'aria-live': 'polite' });
    const list = h('div', { class: 'stab-view' });
    const controls = playbackControls();
    let closed = false;
    function valid() {
        if (closed) return false;
        if (isCurrent(snap)) return true;
        status.textContent = '回复已改变，请重新打开台词表。';
        list.replaceChildren();
        return false;
    }
    function render(record) {
        if (!valid()) return;
        const cast = getCast(snap.scope);
        const lines = buildLines(snap, record, null);
        list.replaceChildren(...lines.map(line => {
            const source = h('small', { class: 'stab-hint' }, `第 ${line.n} 句 · ${line.from === 'user' ? '人工' : line.from === 'ai' ? '副模型' : '规则'}`);
            const type = h('select', { class: 'text_pole stab-select', 'aria-label': `第 ${line.n} 句类型` },
                Object.entries(TYPES).map(([value, label]) => h('option', { value, selected: line.type === value }, label)));
            const speaker = h('input', { class: 'text_pole stab-input', value: line.speaker ?? '', placeholder: '说话人', 'aria-label': `第 ${line.n} 句说话人`, maxlength: '40' });
            const undo = button('撤销纠正', { hidden: line.from !== 'user', onclick: async () => {
                if (!valid()) return;
                try { await setOverride(snap, line.n, null); render(await getRecord(snap)); }
                catch { status.textContent = '未能写入纠正，请检查浏览器存储。'; }
            } });
            let savedSpeaker = line.speaker;
            const save = async () => {
                if (!valid()) return;
                const name = speaker.value.trim() || null;
                try {
                    await setOverride(snap, line.n, [type.value, name, line.tone]);
                    savedSpeaker = name;
                    playRole.hidden = !savedSpeaker || !['D', 'T'].includes(type.value);
                    source.textContent = `第 ${line.n} 句 · 人工`;
                    undo.hidden = false;
                } catch { status.textContent = '未能写入纠正，请检查浏览器存储。'; }
            };
            speaker.addEventListener('keydown', e => {
                if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); void save(); }
            });
            const playRole = button('只播这个角色', { hidden: !line.speaker, onclick: () => {
                if (valid() && savedSpeaker) void readMessage(mesId, { speaker: resolveSpeaker(cast, savedSpeaker).label });
            } });
            return h('div', { class: 'stab-card stab-item' }, source, h('div', null, line.unit.text),
                line.unit.tr && h('small', { class: 'stab-hint' }, `译文：${line.unit.tr.text}`),
                h('div', { class: 'stab-row' }, type, speaker), h('div', { class: 'stab-actions' },
                    button('保存纠正', { onclick: save }),
                    button('播放本句', { onclick: () => { if (valid()) void readMessage(mesId, { line: line.n }); } }),
                    playRole, undo));
        }));
    }
    const rerun = button('重新识别', { onclick: () => void refresh(true) });
    async function refresh(force = false) {
        if (!valid()) return;
        rerun.disabled = true;
        try {
            render(await getRecord(snap));
            if (!valid()) return;
            if (aiAvailable()) status.textContent = '正在识别…';
            const record = await ensureAnalysis(mesId, { priority: true, force });
            if (!valid()) return;
            render(record);
            status.textContent = record?.by === 'ai' ? (record.missing ? `识别完成，${record.missing} 句按规则补全。` : '识别完成，人工纠正优先。') : '目前按引号粗分，可手动纠正。';
        } catch (err) {
            if (valid()) status.textContent = describeError(err);
        } finally { rerun.disabled = !aiAvailable(); }
    }
    const off = analysisBus.on('progress', e => {
        if (snap?.fp === e.fp && valid()) status.textContent = `已识别 ${e.labeled}/${e.total} 句…`;
    });
    const el = h('div', { class: 'stab-view' }, h('div', { class: 'stab-actions' }, rerun,
        button('播放整条', { onclick: () => { if (valid()) void readMessage(mesId); } }, 'fa-play')), controls.el, status, list);
    void refresh();
    return { title: '台词表', el, onLeave: () => { closed = true; off(); controls.onLeave(); } };
}
