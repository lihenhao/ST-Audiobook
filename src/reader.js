import { findChar, getCast, isUserName, resolveSpeaker, voiceForRole } from './cast.js';
import { buildLines, describeError, ensureAnalysis, getRecord, isCurrent, snapshot } from './analysis/engine.js';
import { audioFor, splitForSpeech } from './audio-cache.js';
import * as player from './player.js';
import { getSettings } from './settings.js';
import { describeTtsError } from './tts/index.js';
import { ctx, emitter, isAbort, toast } from './util.js';

export const readerBus = emitter();
let active;
let lastPlayed;
let state = { state: 'idle' };

function report(update) {
    state = update;
    readerBus.emit('state', state);
}

export function readingState() {
    return state;
}

function textFor(unit, mode) {
    if (!unit.tr || mode === 'original') return [unit.text];
    return mode === 'translation' ? [unit.tr.text] : [unit.text, unit.tr.text];
}

function shouldRead(line, settings) {
    if (line.type === 'S') return false;
    if (settings.mode === 'dialogue') return line.type === 'D';
    return line.type !== 'T' || settings.thoughts;
}

function roleForLine(cast, item) {
    return ['N', 'Q'].includes(item.type) ? { kind: 'narrator', label: '旁白' } : resolveSpeaker(cast, item.speaker);
}

function matchesSpeaker(cast, item, speaker) {
    if (!speaker || item.from === 'rules') return !speaker;
    const role = roleForLine(cast, item);
    if (isUserName(speaker)) return role.kind === 'user';
    const selected = findChar(cast, speaker);
    return !!selected && role.kind === 'char' && role.name === selected.name;
}

/** Explains why a requested reply or line produced no audio, without changing speaker ownership. */
export function describeNoClips({ lines = [], reading, speaker = '', cast, lineNumber = null } = {}) {
    if (!lines.length) return '这条回复没有可读正文，可能整段被“正文过滤”剔除了。请打开“正文过滤”检查标签或标记。';
    const target = lineNumber == null ? null : lines.find(item => item.n === lineNumber);
    if (lineNumber != null && !target) return '这句可能已被正文过滤，无法安全朗读。请长按这条回复旁的耳机打开台词纠正。';
    if (target && !shouldRead(target, reading)) {
        const kind = target.type === 'T' ? '角色心声' : target.type === 'S' ? '跳过内容' : '旁白或引用';
        return `这句被识别为“${kind}”，当前朗读偏好不会播放它。请长按回复旁的耳机改成可朗读类型。`;
    }
    const candidates = lines.filter(item => shouldRead(item, reading));
    if (!candidates.length) {
        return reading.mode === 'dialogue'
            ? '当前模式只读对白，但这条回复没有识别到对白。请长按回复旁的耳机重判，或手动把句子改成对白。'
            : '这条回复中的台词都被当前朗读偏好排除了。请检查“角色心声”设置或长按回复旁的耳机打开纠正。';
    }
    const selected = candidates.filter(item => matchesSpeaker(cast, item, speaker));
    if (speaker && !selected.length) {
        return `副模型没有确认可播放的“${speaker}”对白。请长按回复旁的耳机手动指定说话人，或让副模型重新判断。`;
    }
    const audible = selected.filter(item => !voiceForRole(cast, roleForLine(cast, item)).skip);
    if (!audible.length) {
        const who = speaker ? `“${speaker}”` : '相关角色';
        return `${who}的声音被设为“跳过，不朗读”。请到“角色声音”里换一个声音后再试。`;
    }
    return '当前没有可播放的台词。请长按回复旁的耳机重判或手动纠正，再试一次。';
}

function current(task, snap) {
    return active === task && !task.ctrl.signal.aborted && isCurrent(snap);
}

export function readMessage(mesId, options = {}) {
    return start(snapshot(mesId), options);
}

export function toggleReplyReading(mesId) {
    if (active?.snap.mesId === mesId && isCurrent(active.snap)) stopReading();
    else void readMessage(mesId);
}

export function recentPlayback() {
    const prior = lastPlayed;
    if (!prior) return null;
    const now = snapshot(prior.snap.mesId);
    if (!now || now.message !== prior.snap.message || now.identity !== prior.snap.identity) return null;
    return { mesId: now.mesId, sample: prior.sample };
}

export function clearRecentPlayback() {
    if (!lastPlayed) return;
    lastPlayed = undefined;
    readerBus.emit('recent');
}

export function discardStalePlayback() {
    if (lastPlayed && !recentPlayback()) clearRecentPlayback();
}

export function latestReplyId() {
    const chat = ctx().chat ?? [];
    for (let id = chat.length - 1; id >= 0; id--) {
        const entry = chat[id];
        if (entry && !entry.is_user && !entry.is_system) return snapshot(id) ? id : null;
    }
    return null;
}

function start(snap, options = {}) {
    stopReading();
    if (!snap) {
        toast('info', '当前没有可朗读的角色回复。');
        return Promise.resolve(false);
    }
    player.stop();
    player.unlock();
    const task = { snap, ctrl: new AbortController(), paused: false, wake: null, clips: [], index: 0, jump: 0, options };
    active = task;
    return run(task, snap).catch(err => {
        if (!isAbort(err) && !task.ctrl.signal.aborted) {
            readerBus.emit('error', err.message);
            toast('error', err.message);
        }
        return false;
    }).finally(() => { if (active === task) stopReading(); });
}

async function run(task, snap) {
    const { line } = task.options;
    const settings = getSettings();
    const reading = { ...settings.reading, mode: task.options.mode ?? settings.reading.mode };
    const speaker = line == null && reading.mode === 'dialogue' ? reading.dialogueSpeakers[snap.scope.key] : '';
    let played = false;
    if (!current(task, snap)) return false;
    report({ state: 'analyzing', mesId: snap.mesId });
    let record;
    try {
        record = await ensureAnalysis(snap.mesId, { priority: true });
    } catch (err) {
        if (isAbort(err)) return false;
        if (reading.mode === 'dialogue') throw new Error(describeError(err));
        toast('warning', `${describeError(err)} 本条按引号规则朗读。`);
        record = await getRecord(snap);
    }
    if (!current(task, snap)) return false;
    const cast = getCast(snap.scope);
    const lines = buildLines(snap, record, null);
    task.clips = lines.flatMap(item => {
        if (!shouldRead(item, reading) || (line != null && line !== item.n)) return [];
        if (speaker && !matchesSpeaker(cast, item, speaker)) return [];
        const role = roleForLine(cast, item);
        const choice = voiceForRole(cast, role);
        if (choice.skip) return [];
        const voice = choice.voice ?? { provider: settings.tts.active, voice: settings.tts[settings.tts.active].voice };
        return [{ item, voice, parts: (task.options.sentence ? [task.options.sentence] : textFor(item.unit, reading.translation)).flatMap(text => splitForSpeech(text)).filter(part => part.trim()) }];
    });
    for (task.index = 0; task.index < task.clips.length;) {
        const { item, voice, parts } = task.clips[task.index];
        const ticket = task.jump;
        for (const part of parts) {
            if (!current(task, snap) || ticket !== task.jump) break;
            while (task.paused && current(task, snap) && ticket === task.jump) await new Promise(resolve => { task.wake = resolve; });
            if (!current(task, snap) || ticket !== task.jump) break;
            report({ state: 'synthesizing', mesId: snap.mesId, current: task.index + 1, total: task.clips.length, line: item.n });
            let blob;
            try {
                blob = await audioFor(voice.provider, part, voice, { signal: task.ctrl.signal });
            } catch (err) {
                if (!current(task, snap) || ticket !== task.jump) break;
                throw new Error(describeTtsError(voice.provider, err));
            }
            while (task.paused && current(task, snap) && ticket === task.jump) await new Promise(resolve => { task.wake = resolve; });
            if (!current(task, snap) || ticket !== task.jump) break;
            await player.play(blob, () => {
                if (!current(task, snap) || ticket !== task.jump) return;
                played = true;
                lastPlayed = { snap, sample: part.replace(/\s+/g, ' ').trim().slice(0, 72) };
                report({ state: 'playing', mesId: snap.mesId, current: task.index + 1, total: task.clips.length, line: item.n });
            });
        }
        if (!current(task, snap)) return false;
        if (ticket === task.jump) task.index++;
    }
    if (!played) toast('info', describeNoClips({ lines, reading, speaker, cast, lineNumber: line?.line ?? null }));
    return played;
}

export function stopReading() {
    if (!active) return;
    const task = active;
    active = null;
    task.ctrl.abort();
    task.wake?.();
    player.stop();
    report({ state: 'idle' });
}

export function togglePause() {
    if (!active || !active.clips.length) return;
    const task = active;
    task.paused = !task.paused;
    if (task.paused) {
        task.pauseState = state.state;
        if (task.pauseState === 'playing') player.pause();
        report({ ...state, state: 'paused' });
    } else {
        if (task.pauseState === 'playing') {
            player.resume();
            report({ ...state, state: 'playing' });
        } else {
            report({ ...state, state: 'synthesizing' });
        }
        task.pauseState = null;
        task.wake?.();
    }
}

export function stepReading(direction) {
    if (!active?.clips.length) return;
    const task = active;
    const target = Math.max(0, Math.min(task.clips.length - 1, task.index + direction));
    if (target === task.index && direction > 0) return;
    task.index = target;
    task.jump++;
    task.paused = false;
    task.wake?.();
    player.stop();
}

export function isReading() {
    return !!active;
}
