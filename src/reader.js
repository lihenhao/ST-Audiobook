import { findChar, getCast, isUserName, resolveSpeaker, voiceForRole } from './cast.js';
import { buildLines, describeError, emptyFilterReason, ensureAnalysis, getRecord, isCurrent, snapshot } from './analysis/engine.js';
import { audioFor, hasCachedAudio, splitForSpeech } from './audio-cache.js';
import * as player from './player.js';
import { getSettings } from './settings.js';
import { describeTtsError } from './tts/index.js';
import { ctx, emitter, hashText, isAbort, toast, uuid } from './util.js';

export const readerBus = emitter();
let active;
let lastPlayed;
let lastTap;
let state = { state: 'idle' };
const WAITING = new Set(['analyzing', 'checking-cache', 'cached', 'synthesizing', 'starting']);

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
export function describeNoClips({ lines = [], reading, speaker = '', cast, lineNumber = null, snap } = {}) {
    if (!lines.length) return snap ? `正文过滤：${emptyFilterReason(snap, reading)}` : '这条回复没有可读正文。请打开“正文过滤”查看具体排除原因。';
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
    const snap = snapshot(mesId);
    const key = options.tapId && snap ? tapKey(snap, options) : null;
    if (key && active?.tapKey === key && isCurrent(active.snap)) {
        const task = active;
        task.options.tapX = options.tapX;
        task.options.tapY = options.tapY;
        if (state.state === 'playing') stopReading();
        else publish(task, {});
        return task.promise;
    }
    return start(snap, options, key);
}

function replayTap(detail, force = false) {
    if (!detail?.tapKey || detail.mesId == null || detail.identity == null || detail.chatId == null) return;
    if (active && active.options.tapId !== detail.taskId) return;
    const snap = snapshot(detail.mesId);
    if (!snap || snap.identity !== detail.identity || snap.chatId !== detail.chatId) return;
    const key = tapKey(snap, detail);
    if (key !== detail.tapKey) return;
    if (active) stopReading('stopped');
    const options = {
        ...detail,
        tapId: uuid(),
        forceSynthesis: force,
    };
    delete options.taskId;
    delete options.tapKey;
    delete options.identity;
    delete options.chatId;
    delete options.mesId;
    delete options.startedAt;
    delete options.elapsedMs;
    delete options.waitMs;
    delete options.waiting;
    delete options.attempt;
    delete options.retrying;
    void start(snap, options, key);
}

function tapKey(snap, options = {}) {
    const settings = getSettings();
    const cast = getCast(snap.scope);
    const manualVoices = [...(cast.chars ?? []), ...(cast.hiddenChars ?? [])]
        .filter(char => char.voice !== undefined && !char.auto)
        .map(({ name, voice }) => [name, voice])
        .sort(([a], [b]) => a.localeCompare(b));
    return hashText(JSON.stringify([
        snap.identity,
        options.sentenceStart ?? options.line ?? null,
        options.sentenceEnd ?? null,
        options.sentence ?? '',
        options.mode ?? settings.reading.mode,
        settings.tts.active,
        settings.tts.fish,
        settings.tts.openai,
        settings.voices.map(({ id, provider, voice }) => [id, provider, voice]),
        settings.defaultVoice,
        cast.narrator ?? null,
        cast.user ?? null,
        cast.unknown ?? null,
        manualVoices,
    ]));
}

// Sentence-task status stays independent of its DOM location and of subsequent tap IDs.
// Provider retries/job polling are not exposed here: null means unknown, never inferred.
function tapState(task, update) {
    return {
        ...update,
        ...tapFields(task.options),
        taskId: task.options.tapId,
        tapKey: task.tapKey,
        identity: task.snap.identity,
        chatId: task.snap.chatId,
        mesId: task.snap.mesId,
        startedAt: task.startedAt,
        elapsedMs: Math.max(0, Date.now() - task.startedAt),
        waitMs: task.waitMs + (task.waitSince == null ? 0 : Math.max(0, Date.now() - task.waitSince)),
        waiting: task.waitSince != null,
        attempt: task.attempt,
        retrying: null,
    };
}

function publish(task, update) {
    if (!current(task, task.snap)) return;
    const now = Date.now();
    if (task.waitSince != null) task.waitMs += Math.max(0, now - task.waitSince);
    task.status = { ...task.status, ...update };
    task.waitSince = !task.paused && WAITING.has(task.status.state) ? now : null;
    report(tapState(task, { ...task.status, state: task.paused ? 'paused' : task.status.state }));
}

function tapFields(options = {}) {
    if (!options.tapId) return {};
    return {
        tapId: options.tapId,
        sentence: options.sentence,
        sentenceStart: options.sentenceStart,
        sentenceEnd: options.sentenceEnd,
        unitIndex: options.unitIndex,
        line: options.line,
        mode: options.mode,
        tapX: options.tapX,
        tapY: options.tapY,
    };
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

function start(snap, options = {}, key = null) {
    stopReading();
    if (!snap) {
        toast('info', '当前没有可朗读的角色回复。');
        return Promise.resolve(false);
    }
    player.stop();
    player.unlock();
    const startedAt = Date.now();
    const task = {
        snap, tapKey: key, ctrl: new AbortController(), paused: false, wake: null,
        clips: [], index: 0, jump: 0, played: false, options: { ...options },
        startedAt, waitMs: 0, waitSince: startedAt, status: { state: 'analyzing', mesId: snap.mesId },
        attempt: key && lastTap?.key === key && lastTap.reason === 'failed' && isCurrent(lastTap.snap) ? lastTap.attempt + 1 : 1,
    };
    active = task;
    if (options.tapId) {
        // Also stop audio promptly if a message changes without the usual host event.
        task.timer = setInterval(() => {
            if (!current(task, snap)) {
                if (active === task) stopReading('cancelled');
                return;
            }
        }, 1000);
    }
    task.promise = run(task, snap).catch(err => {
        if (!isAbort(err) && current(task, snap)) {
            task.tapFinal = 'failed';
            publish(task, { state: 'failed', message: err.message });
            if (!task.options.tapId) {
                readerBus.emit('error', err.message);
                toast('error', err.message);
            }
        }
        return false;
    }).finally(() => {
        if (active === task) stopReading(!isCurrent(snap) ? 'cancelled' : task.tapFinal ?? 'finished');
    });
    return task.promise;
}

async function run(task, snap) {
    const { line } = task.options;
    const settings = getSettings();
    const reading = { ...settings.reading, mode: task.options.mode ?? settings.reading.mode };
    const speaker = line == null && reading.mode === 'dialogue' ? reading.dialogueSpeakers[snap.scope.key] : '';
    let played = false;
    if (!current(task, snap)) return false;
    publish(task, { state: 'analyzing' });
    let record;
    if (task.options.tapId) {
        record = await getRecord(snap);
    } else {
        try {
            record = await ensureAnalysis(snap.mesId, { priority: true });
        } catch (err) {
            if (!current(task, snap)) return false;
            if (isAbort(err)) {
                task.tapFinal = 'cancelled';
                return false;
            }
            if (reading.mode === 'dialogue') throw new Error(describeError(err));
            if (!task.options.tapId) toast('warning', `${describeError(err)} 本条按引号规则朗读。`);
            record = await getRecord(snap);
        }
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
            publish(task, { state: task.options.tapId ? 'checking-cache' : 'synthesizing', current: task.index + 1, total: task.clips.length, line: item.n });
            const cached = task.options.tapId && task.options.forceSynthesis !== true
                ? await hasCachedAudio(voice.provider, part, { voice: voice.voice })
                : false;
            if (!current(task, snap) || ticket !== task.jump) break;
            publish(task, { state: cached ? 'cached' : 'synthesizing' });
            let blob;
            try {
                blob = await audioFor(voice.provider, part, voice, { signal: task.ctrl.signal, force: task.options.forceSynthesis === true });
            } catch (err) {
                if (!current(task, snap) || ticket !== task.jump) break;
                throw new Error(describeTtsError(voice.provider, err));
            }
            while (task.paused && current(task, snap) && ticket === task.jump) await new Promise(resolve => { task.wake = resolve; });
            if (!current(task, snap) || ticket !== task.jump) break;
            publish(task, { state: 'starting' });
            const result = await player.play(blob, () => {
                if (!current(task, snap) || ticket !== task.jump) return;
                played = task.played = true;
                lastPlayed = { snap, sample: part.replace(/\s+/g, ' ').trim().slice(0, 72) };
                if (task.paused) player.pause();
                publish(task, { state: 'playing' });
            });
            if (!current(task, snap)) return false;
            if (ticket === task.jump && result === 'stopped') {
                task.tapFinal = 'stopped';
                return played;
            }
        }
        if (!current(task, snap)) return false;
        if (ticket === task.jump) task.index++;
    }
    if (!played) {
        const message = describeNoClips({ lines, reading, speaker, cast, lineNumber: line ?? null, snap });
        task.tapFinal = 'failed';
        publish(task, { state: 'failed', message });
        if (!task.options.tapId) toast('info', message);
    }
    return played;
}

export function stopReading(reason = 'stopped') {
    if (!active) return;
    const task = active;
    // This function is also used directly as a DOM click handler.
    if (typeof reason !== 'string') reason = 'stopped';
    active = null;
    clearInterval(task.timer);
    if (task.waitSince != null) task.waitMs += Math.max(0, Date.now() - task.waitSince);
    task.waitSince = null;
    task.ctrl.abort();
    task.wake?.();
    player.stop();
    if (task.options.tapId) {
        lastTap = { key: task.tapKey, snap: task.snap, attempt: task.attempt, reason };
        readerBus.emit('tap', tapState(task, { ...task.status, state: reason }));
    }
    report({ state: 'idle' });
}

export function togglePause() {
    if (!active) return;
    const task = active;
    if (!current(task, task.snap)) {
        stopReading('cancelled');
        return;
    }
    task.paused = !task.paused;
    if (task.status.state === 'playing') {
        if (task.paused) player.pause();
        else player.resume();
    }
    publish(task, {});
    if (!task.paused) task.wake?.();
}

readerBus.on('control', detail => {
    const { taskId, action } = detail ?? {};
    if (action === 'replay' || action === 'regenerate') {
        replayTap(detail, action === 'regenerate');
        return;
    }
    if (taskId && active?.options.tapId === taskId) {
        if (action === 'stop') stopReading(active.played ? 'stopped' : 'cancelled');
        else if (action === 'pause') togglePause();
    }
});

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
