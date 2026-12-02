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
    const castRole = item => ['N', 'Q'].includes(item.type) ? { kind: 'narrator', label: '旁白' } : resolveSpeaker(cast, item.speaker);
    const selectedUser = speaker && isUserName(speaker);
    const selectedChar = speaker && !selectedUser ? findChar(cast, speaker) : null;
    task.clips = buildLines(snap, record, null).flatMap(item => {
        if (!shouldRead(item, reading) || (line != null && line !== item.n)) return [];
        const role = castRole(item);
        if (speaker && (item.from === 'rules' || !(selectedUser ? role.kind === 'user' : selectedChar && role.kind === 'char' && role.name === selectedChar.name))) return [];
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
    if (!played) toast('info', speaker ? `没有可确认、可播放的「${speaker}」对白。不会改读其他角色。` : '当前模式下没有可朗读的台词，或这些角色已设为跳过。');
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
        player.pause();
        report({ ...state, state: 'paused' });
    } else {
        player.resume();
        task.wake?.();
        report({ ...state, state: 'playing' });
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
