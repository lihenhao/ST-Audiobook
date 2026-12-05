// Labels AI replies with the side model, once per exact text, and keeps the result in this
// browser (IndexedDB) under a fingerprint of that text. A reply that is edited, regenerated or
// swiped has a different fingerprint, so an old result can never be applied to it.
import { currentScope, findChar, getCast, isUserName, learnNames, UNKNOWN } from '../cast.js';
import { getSettings } from '../settings.js';
import { describeEmptyFilter, segmentMessage, SEGMENTER_VERSION } from '../text/segment.js';
import { ctx, emitter, hashText, splitList, toast } from '../util.js';
import { buildLabelMessages, parseLabels, PROTOCOL_VERSION } from './protocol.js';
import { complete, describeSideError, sideLabel, sideReady, sideSettings, useAi } from './side-model.js';

export const RECORD_VERSION = 2;
const BATCH_UNITS = 60;
const MEMORY_LIMIT = 200;
const STORE_LIMIT = 3000;

/** Events: 'state' {fp, mesId, state}, 'progress' {fp, mesId, labeled, total}, 'done', 'error', 'override'. */
export const analysisBus = emitter();

let db = null;
let pendingRecord = null;
const memory = new Map();
const segCache = new Map();
const jobs = new Map();
const queue = [];
let running = null;
let epoch = 0;
const writes = new Map();

function store() {
    db ??= SillyTavern.libs.localforage.createInstance({ name: 'ST-Audiobook', storeName: 'analysis' });
    return db;
}

function remember(map, key, value, limit) {
    map.delete(key);
    map.set(key, value);
    if (map.size > limit) map.delete(map.keys().next().value);
}

export function segmentOptions(reading = getSettings().reading) {
    const reasoning = ctx().powerUserSettings?.reasoning;
    const prefix = reasoning?.prefix?.trim();
    const suffix = reasoning?.suffix?.trim();
    const skipPairs = prefix && suffix ? [[prefix, suffix]] : [];
    const filterMode = reading.filterMode === 'include' ? 'include' : 'exclude';
    const names = value => [...new Set(splitList(value).map(name => name.replace(/^<\/?/, '').replace(/>$/, '').toLowerCase()))].sort();
    return { filterMode, skipTags: names(reading.skipTags), onlyTags: filterMode === 'include' ? names(reading.onlyTags) : [], skipStart: String(reading.skipStart ?? '').trim(), skipEnd: String(reading.skipEnd ?? '').trim(), skipPairs };
}

export function previewSegments(snap, reading) {
    return segFor(reading === undefined ? snap : { ...snap, opts: segmentOptions(reading) });
}

export function emptyFilterReason(snap, reading) {
    return describeEmptyFilter(snap.text, reading === undefined ? snap.opts : segmentOptions(reading));
}

/**
 * What analysis and playback of one message depend on, taken from its current text.
 * @returns {null | { mesId: number, chatId: string, name: string, text: string, fp: string, scope: { key: string, title: string, members: string[] }, opts: object }}
 */
export function snapshot(mesId) {
    const c = ctx();
    const m = c.chat?.[mesId];
    if (!m || m.is_user || m.is_system) return null;
    if (c.streamingProcessor?.messageId === mesId && !c.streamingProcessor.isFinished) return null;
    const scope = currentScope();
    if (!scope) return null;
    const text = String(m.mes ?? '');
    if (!text.trim() || text.trim() === '...') return null;
    const opts = segmentOptions();
    const chatId = c.getCurrentChatId();
    const before = previousTail({ mesId, opts });
    const a = sideSettings();
    const identity = hashText(JSON.stringify([
        SEGMENTER_VERSION, scope.key, chatId, mesId, m.swipe_id ?? 0, m.send_date ?? '', m.name, opts, text,
    ]));
    const fp = hashText(JSON.stringify([
        RECORD_VERSION, PROTOCOL_VERSION, identity, before, c.name1,
        a.method, a.source, a.transport, a.url, a.model, a.profileId,
    ]));
    return { mesId, chatId, text, fp, identity, scope, opts, before, message: m };
}

export function isCurrent(snap) {
    if (!snap || ctx().chat?.[snap.mesId] !== snap.message) return false;
    return snapshot(snap.mesId)?.fp === snap.fp;
}

export function segFor(snap) {
    // Draft previews can share a saved snapshot while using different options.
    const key = hashText(JSON.stringify([SEGMENTER_VERSION, snap.text, snap.opts]));
    let seg = segCache.get(key);
    if (!seg) {
        seg = segmentMessage(snap.text, snap.opts);
        remember(segCache, key, seg, 50);
    }
    return seg;
}

export async function loadRecord(fp) {
    if (pendingRecord?.fp === fp) await pendingRecord.promise;
    if (memory.has(fp)) return memory.get(fp);
    let rec = null;
    try {
        rec = await store().getItem(fp);
    } catch (err) {
        console.warn('[ST-Audiobook] cannot read analysis store', err);
    }
    if (pendingRecord?.fp === fp) return loadRecord(fp);
    if (rec && rec.v !== RECORD_VERSION) rec = null;
    const latest = memory.get(fp) ?? rec;
    if (latest) remember(memory, fp, latest, MEMORY_LIMIT);
    return latest;
}

async function saveRecord(rec, job) {
    const prior = await loadRecord(rec.fp);
    const valid = () => !job.ctrl.signal.aborted && isCurrent(job.snap);
    if (!valid()) throw stale();
    const promise = (async () => {
        try {
            await store().setItem(rec.fp, rec);
            if (!valid()) {
                if (prior) await store().setItem(rec.fp, prior);
                else await store().removeItem(rec.fp);
                return;
            }
        } catch (err) {
            console.warn('[ST-Audiobook] cannot save analysis', err);
        }
        if (valid()) remember(memory, rec.fp, rec, MEMORY_LIMIT);
    })();
    pendingRecord = { fp: rec.fp, promise };
    try { await promise; }
    finally { pendingRecord = null; }
}

/** In a one-on-one chat a quote is most likely the character's; in a group nobody is guessed. */
function ruleGuess(scope) {
    return scope.members.length === 1 ? scope.members[0] : UNKNOWN;
}

function ruleLabel(unit, guess, cast) {
    if (unit.kind === 'quote') return ['D', guess, null];
    if (unit.kind === 'narr') {
        const m = unit.text.match(/^([^\s:：，。！？,.!?“”"「」]{1,16})\s*[:：]\s*\S/);
        if (m && cast && (findChar(cast, m[1]) || isUserName(m[1]))) return ['D', m[1], null];
    }
    return ['N', null, null];
}

function batches(seg) {
    const out = [];
    let start = 0;
    let count = 0;
    for (const p of seg.paragraphs) {
        if (count && count + p.units.length > BATCH_UNITS) {
            out.push([start, start + count]);
            start += count;
            count = 0;
        }
        count += p.units.length;
        while (count > BATCH_UNITS) {
            out.push([start, start + BATCH_UNITS]);
            start += BATCH_UNITS;
            count -= BATCH_UNITS;
        }
    }
    if (count) out.push([start, start + count]);
    return out;
}

function sliceSeg(seg, from, to) {
    return {
        units: seg.units.slice(from, to).map((u, i) => ({ ...u, n: i + 1 })),
        paragraphs: seg.paragraphs
            .map(p => ({ ...p, units: p.units.filter(i => i >= from && i < to).map(i => i - from) }))
            .filter(p => p.units.length),
    };
}

function previousTail(snap) {
    const prev = ctx().chat?.[snap.mesId - 1];
    if (!prev?.mes || prev.is_system) return '';
    // Every prior turn uses the same scope as the current reply, including user
    // turns. Include mode must never fall back to unwrapped context.
    const seg = segmentMessage(String(prev.mes), snap.opts);
    const text = seg.units.map(u => u.shown + (u.tr?.shown ?? '')).join('\n').slice(-300).trim();
    return text ? `${prev.is_user ? '你' : prev.name}：${text}` : '';
}

function rosterFor(cast) {
    return cast.chars.map(c => ({ name: c.name, aliases: c.aliases, note: c.gender === 'm' ? '男' : c.gender === 'f' ? '女' : '' }));
}

async function runJob(job) {
    const { snap } = job;
    const seg = segFor(snap);
    const cast = getCast(snap.scope);
    const total = seg.units.length;
    const labels = new Array(total).fill(null);
    const added = [];
    let ms = 0;
    let missing = 0;
    let understood = 0;
    job.total = total;
    for (const [from, to] of batches(seg)) {
        if (job.ctrl.signal.aborted || !isCurrent(snap)) throw Object.assign(new Error('aborted'), { kind: 'abort' });
        const sub = sliceSeg(seg, from, to);
        const before = from ? seg.units.slice(Math.max(0, from - 4), from).map(u => u.shown + (u.tr?.shown ?? '')).join('\n') : snap.before;
        const messages = buildLabelMessages({ seg: sub, roster: rosterFor(cast), userName: ctx().name1, before, review: job.review });
        const res = await complete(messages, { signal: job.ctrl.signal });
        if (job.ctrl.signal.aborted || !isCurrent(snap)) throw Object.assign(new Error('aborted'), { kind: 'abort' });
        ms += res.ms;
        const parsed = parseLabels(res.content, sub.units.length);
        missing += parsed.missing.length;
        understood += parsed.labels.size;
        added.push(...parsed.newcomers);
        for (let i = 0; i < sub.units.length; i++) {
            const l = parsed.labels.get(i + 1);
            labels[from + i] = l ? [l.type, l.speaker, l.tone] : null;
        }
        job.labeled = to;
        job.partial = labels;
        analysisBus.emit('progress', { fp: job.fp, mesId: job.mesId, labeled: to, total });
    }
    if (job.ctrl.signal.aborted || !isCurrent(snap)) throw Object.assign(new Error('aborted'), { kind: 'abort' });
    if (total && !understood) {
        throw Object.assign(new Error('unreadable'), { kind: 'format' });
    }
    const rec = { v: RECORD_VERSION, fp: snap.fp, at: Date.now(), by: 'ai', model: sideLabel(), ms, count: total, labels, missing };
    await saveRecord(rec, job);
    if (job.ctrl.signal.aborted || !isCurrent(snap)) throw stale();
    const learned = learnNames(cast, { speakers: labels.flatMap(l => l?.[1] ? [l[1]] : []), newcomers: added });
    if (learned.length) toast('info', `发现新角色：${learned.map(c => c.name).join('、')}。可在「角色声音」里调整。`);
    return getRecord(snap);
}

function stale() {
    return Object.assign(new Error('回复已改变，请重新打开台词表。'), { kind: 'abort' });
}

async function pump() {
    if (running || !queue.length) return;
    const job = queue.shift();
    running = job;
    job.state = 'running';
    analysisBus.emit('state', { fp: job.fp, mesId: job.mesId, state: 'running' });
    try {
        const rec = await runJob(job);
        if (job.ctrl.signal.aborted || !isCurrent(job.snap)) throw stale();
        job.state = 'done';
        job.resolve(rec);
        analysisBus.emit('done', { fp: job.fp, mesId: job.mesId, record: rec });
    } catch (err) {
        job.state = 'error';
        job.reject(err);
        analysisBus.emit('error', { fp: job.fp, mesId: job.mesId, error: err, message: describeError(err) });
    } finally {
        for (const [key, value] of jobs) if (value === job) jobs.delete(key);
        running = null;
        pump();
    }
}

export function describeError(err) {
    if (err?.kind === 'format') return '副模型返回的格式无法识别。可以换个模型，或点「让副模型重新判断」再试。';
    return describeSideError(err);
}

export function jobFor(fp) {
    return jobs.get(fp) ?? null;
}

/** True when labels can come from the side model right now. */
export function aiAvailable() {
    return useAi() && sideReady();
}

/**
 * Makes sure a message has labels. Resolves with the stored record, or null when only the quote
 * rules are available. `force` asks the model again even when a result exists.
 */
export async function ensureAnalysis(mesId, { priority = false, force = false } = {}) {
    const snap = snapshot(mesId);
    if (!snap) return null;
    const started = epoch;
    const rec = await getRecord(snap);
    if (started !== epoch || !isCurrent(snap)) throw stale();
    if (!force && rec?.by === 'ai') return rec;
    if (!segFor(snap).units.length || !aiAvailable()) return rec;
    const existing = jobs.get(snap.fp);
    if (existing && !existing.ctrl.signal.aborted && existing.snap.message === snap.message) {
        if (priority && existing.state === 'queued') {
            queue.splice(queue.indexOf(existing), 1);
            queue.unshift(existing);
        }
        if (force && !existing.review) {
            await existing.promise.catch(() => {});
            if (started !== epoch || !isCurrent(snap)) throw stale();
            return ensureAnalysis(mesId, { priority, force });
        }
        return existing.promise;
    }
    const job = { snap, fp: snap.fp, mesId, review: force, ctrl: new AbortController(), labeled: 0, total: 0, partial: null, state: 'queued' };
    job.promise = new Promise((resolve, reject) => {
        job.resolve = resolve;
        job.reject = reject;
    });
    job.promise.catch(() => {});
    jobs.set(snap.fp, job);
    if (priority) queue.unshift(job);
    else queue.push(job);
    analysisBus.emit('state', { fp: job.fp, mesId, state: 'queued' });
    pump();
    return job.promise;
}

/** Background analysis of a reply that was just generated. */
export function analyzeInBackground(mesId) {
    if (!sideSettings().auto || !aiAvailable()) return;
    ensureAnalysis(mesId).catch(() => {});
}

export function cancelAll() {
    epoch++;
    for (const job of queue.splice(0)) {
        job.ctrl.abort();
        job.state = 'error';
        job.reject(Object.assign(new Error('aborted'), { kind: 'abort' }));
        jobs.delete(job.fp);
        analysisBus.emit('error', { fp: job.fp, mesId: job.mesId, error: { kind: 'abort' }, message: '已取消。' });
    }
    running?.ctrl.abort();
}

/**
 * @typedef {{ n: number, unit: object, type: string, speaker: string|null, tone: string|null, from: 'user'|'ai'|'rules', pending: boolean }} Line
 */

/**
 * Lines of a message, each with the label to use: the user's correction first, then the model's
 * label, then the quote rules.
 * @returns {Line[]}
 */
export function buildLines(snap, record, job = jobFor(snap.fp)) {
    if (!isCurrent(snap)) return [];
    const seg = segFor(snap);
    const cast = getCast(snap.scope);
    const guess = ruleGuess(snap.scope);
    if (record?.fp !== snap.fp) record = null;
    const ai = record?.by === 'ai' && record.labels?.length === seg.units.length ? record.labels : null;
    const partial = job?.partial;
    return seg.units.map((u, i) => {
        const ov = record?.ov?.[u.n];
        const base = ai?.[i] ?? partial?.[i] ?? null;
        const l = ov ?? base ?? ruleLabel(u, guess, cast);
        return {
            n: u.n,
            unit: u,
            type: l[0],
            speaker: l[0] === 'D' || l[0] === 'T' ? (l[1] ?? UNKNOWN) : null,
            tone: l[2] ?? null,
            from: ov ? 'user' : base ? 'ai' : 'rules',
            pending: !ov && !base && !!job,
        };
    });
}

export async function getRecord(snap) {
    const overrideKey = `o:${snap.identity}`;
    await writes.get(overrideKey)?.catch(() => {});
    const [rec, correction] = await Promise.all([loadRecord(snap.fp), loadRecord(overrideKey)]);
    return rec || correction ? { ...rec, fp: snap.fp, ov: correction?.ov ?? {} } : null;
}

function changeOverrides(snap, update) {
    const key = `o:${snap.identity}`;
    const previous = writes.get(key) ?? Promise.resolve();
    const write = previous.catch(() => {}).then(async () => {
        const rec = await loadRecord(key);
        if (!isCurrent(snap)) throw stale();
        const ov = update({ ...rec?.ov });
        const value = { v: RECORD_VERSION, fp: key, at: Date.now(), ov };
        await store().setItem(key, value);
        remember(memory, key, value, MEMORY_LIMIT);
        if (isCurrent(snap)) analysisBus.emit('override', { fp: snap.fp, mesId: snap.mesId });
    });
    writes.set(key, write);
    return write.finally(() => { if (writes.get(key) === write) writes.delete(key); });
}

export function setOverride(snap, n, label) {
    return changeOverrides(snap, ov => {
        if (label) ov[n] = [label[0], label[1] ?? null, label[2] ?? null];
        else delete ov[n];
        return ov;
    });
}

export function clearOverrides(snap) {
    return changeOverrides(snap, () => ({}));
}

/** Keeps the store from growing without bound: drops the oldest results past the limit. */
export async function pruneStore() {
    try {
        const items = [];
        await store().iterate((value, key) => {
            if (!key.startsWith('o:')) items.push([key, Number(value?.at) || 0]);
        });
        if (items.length <= STORE_LIMIT) return;
        items.sort((a, b) => a[1] - b[1]);
        for (const [key] of items.slice(0, items.length - STORE_LIMIT + 300)) await store().removeItem(key);
    } catch (err) {
        console.warn('[ST-Audiobook] cannot prune analysis store', err);
    }
}
