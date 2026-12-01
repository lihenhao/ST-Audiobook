import { getCast, resolveSpeaker, voiceForRole } from './cast.js';
import { buildLines, describeError, ensureAnalysis, getRecord, isCurrent, snapshot } from './analysis/engine.js';
import { audioFor, splitForSpeech } from './audio-cache.js';
import * as player from './player.js';
import { getSettings } from './settings.js';
import { describeTtsError } from './tts/index.js';
import { ctx, emitter, isAbort, toast } from './util.js';

export const readerBus = emitter();
let active;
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
    if (line.type === 'S' || line.type === 'Q') return false;
    if (settings.mode === 'dialogue') return line.type === 'D';
    return line.type !== 'T' || settings.thoughts;
}

function current(task, snap) {
    return active === task && !task.ctrl.signal.aborted && isCurrent(snap);
}

export function readMessage(mesId, options = {}) {
    return start([snapshot(mesId)].filter(Boolean), options);
}

export function readChat() {
    return start((ctx().chat ?? []).map((_, id) => snapshot(id)).filter(Boolean));
}

function start(snaps, options = {}) {
    stopReading();
    player.stop();
    player.unlock();
    if (!snaps.length) {
        toast('info', '当前没有可朗读的角色回复。');
        return Promise.resolve(false);
    }
    const task = { ctrl: new AbortController(), paused: false, wake: null, clips: [], index: 0, jump: 0, options };
    active = task;
    return run(task, snaps).catch(err => {
        if (!isAbort(err) && !task.ctrl.signal.aborted) {
            readerBus.emit('error', err.message);
            toast('error', err.message);
        }
        return false;
    }).finally(() => { if (active === task) stopReading(); });
}

async function run(task, snaps) {
    const { line, speaker } = task.options;
    const settings = getSettings();
    const reading = { ...settings.reading };
    let played = false;
    for (const snap of snaps) {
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
        const castRole = item => item.type === 'N' ? { kind: 'narrator', label: '旁白' } : resolveSpeaker(cast, item.speaker);
        task.clips = buildLines(snap, record).filter(item => shouldRead(item, reading) &&
            (line == null || line === item.n) && (!speaker || castRole(item).label === speaker)).flatMap(item => {
            const choice = voiceForRole(cast, castRole(item));
            if (choice.skip) return [];
            const voice = choice.voice ?? { provider: settings.tts.active, voice: settings.tts[settings.tts.active].voice };
            return [{ item, voice, parts: textFor(item.unit, reading.translation).flatMap(text => splitForSpeech(text)) }];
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
                report({ state: 'playing', mesId: snap.mesId, current: task.index + 1, total: task.clips.length, line: item.n });
                played = true;
                await player.play(blob);
            }
            if (!current(task, snap)) return false;
            if (ticket === task.jump) task.index++;
        }
        task.clips = [];
    }
    if (!played) toast('info', '当前模式下没有可朗读的台词，或这些角色已设为跳过。');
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
