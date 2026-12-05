import { hasCachedAudio, cacheBus, splitForSpeech } from '../audio-cache.js';
import { analysisBus, buildLines, getRecord, isCurrent, snapshot } from '../analysis/engine.js';
import { findChar, getCast, isUserName, resolveSpeaker, voiceForRole } from '../cast.js';
import { getSettings } from '../settings.js';
import { locateReadingResult, projectReadingText } from '../text/tap-position.js';

const HIGHLIGHT = 'stab-cached';
const BADGE = 'stab-cache-marker';
const mounts = new WeakMap();
const graphemes = globalThis.Intl?.Segmenter ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
const sentences = globalThis.Intl?.Segmenter ? new Intl.Segmenter(undefined, { granularity: 'sentence' }) : null;

function signature() {
    const s = getSettings();
    return JSON.stringify([s.reading, s.tts, s.voices, s.defaultVoice, s.casts, s.analysis]);
}

function rendered(element, stop) {
    for (let at = element; at; at = at.parentElement) {
        if (at.hidden || at.getAttribute('aria-hidden') === 'true') return false;
        const style = at.ownerDocument.defaultView.getComputedStyle(at);
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
        if (at === stop) break;
    }
    return true;
}

function visible(mes, chat) {
    if (!mes.isConnected || !chat.contains(mes) || mes.getAttribute('is_user') === 'true' || mes.getAttribute('is_system') === 'true' || !rendered(mes)) return false;
    const rect = mes.getBoundingClientRect();
    const clip = chat.getBoundingClientRect();
    const view = chat.ownerDocument.defaultView;
    return mes.getClientRects().length > 0 && rect.width > 0 && rect.height > 0
        && rect.bottom > Math.max(0, clip.top) && rect.top < Math.min(view.innerHeight, clip.bottom)
        && rect.right > Math.max(0, clip.left) && rect.left < Math.min(view.innerWidth, clip.right);
}

// Normalize across node boundaries too (e.g. e + an accented combining mark in <em>).
// There is one map entry per UTF-16 code unit, not per code point or grapheme.
function domProjection(root) {
    const doc = root.ownerDocument;
    const walker = doc.createTreeWalker(root, doc.defaultView.NodeFilter.SHOW_TEXT);
    const positions = [];
    let raw = '';
    while (walker.nextNode()) {
        const node = walker.currentNode;
        if (node.parentElement.closest('script, style, template, noscript') || !rendered(node.parentElement, root)) continue;
        for (let i = 0; i < node.data.length; i++) positions.push({ node, start: i, end: i + 1, offset: raw.length + i });
        raw += node.data;
    }
    const parts = graphemes ? graphemes.segment(raw) : raw.matchAll(/(?:\P{M}\p{M}*|\p{M}+)/gu);
    let text = '';
    const chars = [];
    for (const part of parts) {
        const value = part.segment ?? part[0];
        const first = positions[part.index];
        const last = positions[part.index + value.length - 1];
        for (const ch of value.normalize('NFC')) {
            if (/\s/u.test(ch)) continue;
            const normalized = ch === '‘' || ch === '’' ? "'" : ch;
            text += normalized;
            for (let i = 0; i < normalized.length; i++) chars.push({ first, last });
        }
    }
    return { raw, text, chars };
}

function rangeFor(doc, dom, start, end) {
    const first = dom.chars[start]?.first;
    const last = dom.chars[end - 1]?.last;
    if (!first || !last) return null;
    const range = doc.createRange();
    range.setStart(first.node, first.start);
    range.setEnd(last.node, last.end);
    return range;
}

function eligible(line, reading, cast, scope) {
    if (line.type === 'S' || (reading.mode === 'dialogue' ? line.type !== 'D' : line.type === 'T' && !reading.thoughts)) return false;
    const speaker = reading.mode === 'dialogue' ? reading.dialogueSpeakers?.[scope.key] : '';
    if (!speaker) return true;
    if (line.from === 'rules') return false;
    const role = resolveSpeaker(cast, line.speaker);
    if (isUserName(speaker)) return role.kind === 'user';
    const selected = findChar(cast, speaker);
    return !!selected && role.kind === 'char' && selected.name === role.name;
}

function textsFor(unit, mode) {
    if (!unit.tr || mode === 'original') return [unit];
    return mode === 'translation' ? [unit.tr] : [unit, unit.tr];
}

function sentencesOf(text) {
    return sentences ? [...sentences.segment(text)].map(s => s.segment.trim()).filter(Boolean)
        : (text.match(/[^。！？.!?]+[。！？.!?]*[”’」』]*|[。！？.!?]+/gu) ?? []).map(s => s.trim()).filter(Boolean);
}

// Find a whole unit inside its own raw bounds first. Never guess a repeated substring's
// occurrence in a rendered message; repetitions are safe only with a full projection match.
function requestsFor(snap, lines, source, dom, settings, cast) {
    const requests = [];
    const units = lines.map(line => line.unit);
    for (const line of lines) {
        if (!eligible(line, settings.reading, cast, snap.scope)) continue;
        const role = ['N', 'Q'].includes(line.type) ? { kind: 'narrator' } : resolveSpeaker(cast, line.speaker);
        const choice = voiceForRole(cast, role);
        if (choice.skip) continue;
        const voice = choice.voice ?? { provider: settings.tts.active, voice: settings.tts[settings.tts.active]?.voice };
        for (const unit of textsFor(line.unit, settings.reading.translation)) {
            if (!unit.text || !Number.isInteger(unit.start) || !Number.isInteger(unit.end)) continue;
            // buildLines already bounded this unit to the selected filter scopes. Reapplying
            // include mode to a slice without its enclosing tag would exclude the unit itself.
            const local = projectReadingText(snap.text.slice(unit.start, unit.end));
            const key = projectReadingText(unit.text).text;
            const base = local.text.indexOf(key);
            if (!key || base < 0 || local.text.indexOf(key, base + 1) >= 0) continue;
            const append = (parts, at, tap = false) => {
                const keys = parts.map(part => projectReadingText(part).text);
                const joined = keys.join('');
                // A markup/entity split that cannot preserve the projection is unsafe.
                if (local.text.slice(base + at, base + at + joined.length) !== joined) return;
                let offset = at;
                for (let i = 0; i < parts.length; i++) {
                    const partKey = keys[i];
                    const startRaw = unit.start + local.offsets[base + offset];
                    const endRaw = unit.start + local.ends[base + offset + partKey.length - 1];
                    offset += partKey.length;
                    if (!partKey || !parts[i].trim()) continue;
                    const start = source.offsets.indexOf(startRaw);
                    const end = source.ends.lastIndexOf(endRaw) + 1;
                    if (start < 0 || end <= start || source.text.slice(start, end) !== partKey) continue;
                    if (tap) {
                        const at = dom.chars[start]?.first.offset;
                        const hit = locateReadingResult(snap.text, snap.opts, units, { block: dom.raw, at, full: dom.raw, fullAt: at }).hit;
                        // The actual tap locator is the authority, including translation bounds.
                        if (!hit || hit.line !== line.n || hit.sentence !== tap) continue;
                    }
                    requests.push({ provider: voice.provider, voice: voice.voice, text: parts[i], start, end });
                }
            };
            const replyParts = splitForSpeech(unit.text);
            if (replyParts.map(part => projectReadingText(part).text).join('') === key) append(replyParts, 0);
            // Taps use trimmed sentences, unlike full-reply requests. Keep the configured
            // line/speaker/translation filters conservative even though a tap can override mode.
            // Quote taps read the whole unit, just like reply playback. A cached
            // sentence must never imply that the rest of a quote is available.
            if (settings.reading.tapToRead && line.unit.kind !== 'quote') {
                let cursor = 0;
                for (const sentence of sentencesOf(unit.text)) {
                    const from = unit.text.indexOf(sentence, cursor);
                    if (from < 0) continue;
                    cursor = from + sentence.length;
                    const start = projectReadingText(unit.text.slice(0, from)).text.length;
                    append(splitForSpeech(sentence), start, sentence);
                }
            }
        }
    }
    return requests;
}

async function messageRanges(mes, chat, valid) {
    const rawId = mes.getAttribute('mesid');
    if (!/^\d+$/.test(rawId ?? '')) return null;
    const snap = snapshot(Number(rawId));
    const body = mes.querySelector('.mes_text');
    if (!snap || !body) return null;
    const dom = domProjection(body);
    // Filters can remove text from speech without removing it from the rendered message.
    const source = [projectReadingText(snap.text, snap.opts), projectReadingText(snap.text)]
        .find(projection => projection.text && projection.text === dom.text);
    if (!source) return null;
    const current = () => valid() && isCurrent(snap) && visible(mes, chat) && mes.querySelector('.mes_text') === body;
    const record = await getRecord(snap); // Stored labels/overrides only; never ensureAnalysis.
    if (!current()) return null;
    const lines = buildLines(snap, record, null);
    const settings = getSettings();
    const cast = getCast(snap.scope);
    if (!current()) return null;
    const requests = requestsFor(snap, lines, source, dom, settings, cast);
    const ranges = [];
    const checks = new Map();
    const mapped = new Set();
    for (const request of requests) {
        const key = JSON.stringify([request.provider, request.voice, request.text]);
        if (!checks.has(key)) checks.set(key, hasCachedAudio(request.provider, request.text, { voice: request.voice }));
        request.key = key;
    }
    // These are passive, exact cache reads. Validate once after the batch rather
    // than rebuilding a message fingerprint before and after every chunk await.
    const hits = new Map(await Promise.all([...checks].map(async ([key, pending]) => [key, await pending])));
    if (!current()) return null;
    for (const request of requests) {
        const span = `${request.start}:${request.end}`;
        if (!hits.get(request.key) || mapped.has(span)) continue;
        const range = rangeFor(body.ownerDocument, dom, request.start, request.end);
        if (range) { ranges.push(range); mapped.add(span); }
    }
    return { mes, snap, ranges, current };
}

export function mountCacheMarkers(chat) {
    if (!chat) return () => {};
    mounts.get(chat)?.();
    const doc = chat.ownerDocument;
    const view = doc.defaultView;
    const highlights = view.CSS?.highlights;
    const native = !!highlights && typeof view.Highlight === 'function';
    let timer;
    let generation = 0;
    let disposed = false;
    let config = signature();
    let lastViewport = null;
    let messages = null;
    const viewportMessages = () => (messages ??= [...chat.querySelectorAll('.mes')]).filter(mes => visible(mes, chat));
    const badges = new Set();
    const clear = () => {
        highlights?.delete(HIGHLIGHT);
        for (const badge of badges) badge.remove();
        badges.clear();
    };
    const schedule = () => {
        if (disposed) return;
        ++generation; // Invalidate immediately, including while debounce is pending.
        clearTimeout(timer);
        timer = null;
        clear();
        if (getSettings().reading.showCachedMarkers) timer = setTimeout(() => void render(), 80);
    };
    const checkSettings = () => {
        if (disposed) return;
        const next = signature();
        if (next !== config) { config = next; schedule(); }
    };
    const render = async () => {
        checkSettings();
        clearTimeout(timer);
        timer = null;
        const ticket = generation;
        const valid = () => !disposed && ticket === generation && getSettings().reading.showCachedMarkers;
        try {
            if (!valid()) return;
            const results = [];
            const viewport = viewportMessages();
            lastViewport = viewport.map(mes => ({ mes, snap: snapshot(Number(mes.getAttribute('mesid'))) }));
            for (const mes of viewport) {
                if (!valid()) return;
                const result = await messageRanges(mes, chat, valid);
                if (result) results.push(result);
            }
            checkSettings(); // Catch silent edits made while cache reads were pending.
            if (!valid() || results.some(result => !result.current())) return;
            const ranges = results.flatMap(result => result.ranges);
            if (native) {
                if (ranges.length) highlights.set(HIGHLIGHT, new view.Highlight(...ranges));
            } else {
                for (const { mes, ranges } of results) {
                    if (!ranges.length) continue;
                    const badge = doc.createElement('span');
                    badge.className = BADGE;
                    badge.textContent = `已缓存 ${ranges.length} 处`;
                    badge.title = '当前声音已有可用音频；仅标记可精确定位的内容。';
                    mes.appendChild(badge); // Outside .mes_text: no wrapping or text-node changes.
                    badges.add(badge);
                }
            }
        } catch {
            // Passive decoration must not break chat rendering or leak rejected promises.
            if (ticket === generation) clear();
        } finally {
            checkSettings(); // getCast may initialize a previously unseen cast while rendering.
        }
    };
    const own = node => node?.nodeType === 1 && node.classList.contains(BADGE);
    const observer = new view.MutationObserver(records => {
        // Inspect the whole batch before .some short-circuits: a style mutation
        // and insertion delivered together must still refresh message membership.
        if (records.some(record => record.type === 'attributes' && record.attributeName === 'class'
            || record.type === 'childList' && [...record.addedNodes, ...record.removedNodes].some(node => !own(node)))) messages = null;
        if (records.some(record => {
            const target = record.target.nodeType === 1 ? record.target : record.target.parentElement;
            if (target?.closest(`.${BADGE}`)) return false;
            if (record.type === 'attributes') return true;
            if (record.type === 'characterData') return !!target.closest('.mes_text');
            return [...record.addedNodes, ...record.removedNodes].some(node => !own(node));
        })) schedule();
    });
    observer.observe(chat, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['mesid', 'is_user', 'is_system', 'hidden', 'aria-hidden', 'class', 'style', 'open'] });
    // Observe only the ancestor nodes themselves. A floating UI sibling's per-frame
    // style writes must not enter this observer or trigger settings serialization.
    const ancestors = new view.MutationObserver(records => {
        if (records.some(record => record.type === 'attributes'
            || [...record.addedNodes, ...record.removedNodes].some(node => node === chat || node.contains?.(chat)))) schedule();
    });
    for (let at = chat.parentElement; at; at = at.parentElement) {
        ancestors.observe(at, { attributes: true, attributeFilter: ['hidden', 'aria-hidden', 'class', 'style', 'open'], childList: true });
    }
    // Bubble after the checkbox's own handler. Native-event microtasks can run
    // between capture and target listeners, so a capture-only check is too early.
    const onSettingEvent = () => queueMicrotask(checkSettings);
    const onScroll = event => {
        const target = event.target;
        if (target === doc || target === chat || chat.contains(target) || target?.contains?.(chat)) schedule();
    };
    doc.addEventListener('change', onSettingEvent);
    doc.addEventListener('input', onSettingEvent);
    doc.addEventListener('scroll', onScroll, true);
    view.addEventListener('resize', schedule, { passive: true });
    const off = [cacheBus.on('ready', schedule), cacheBus.on('miss', schedule), cacheBus.on('invalidate', schedule),
        analysisBus.on('done', schedule), analysisBus.on('override', schedule)];
    // Silent settings/swipes need a bounded fallback even with no DOM/host event.
    // Only the last visible messages get snapshots, once a second. Broader layout
    // discovery is limited to once every four ticks and paused during FAB dragging.
    let layoutTicks = 0;
    const poll = setInterval(() => {
        checkSettings(); // Keep running while markers/chat/settings UI are hidden.
        if (!getSettings().reading.showCachedMarkers || timer || !lastViewport) return;
        if (lastViewport.some(({ mes, snap }) => !visible(mes, chat) || (snap ? !isCurrent(snap) : !!snapshot(Number(mes.getAttribute('mesid')))))) {
            schedule();
            return;
        }
        if (++layoutTicks < 4) return;
        layoutTicks = 0;
        const anchor = doc.querySelector('.stab-float-anchor');
        if (anchor?.getAttribute('data-dragging') === 'true') return;
        const viewport = viewportMessages();
        if (viewport.length !== lastViewport.length || viewport.some((mes, i) => mes !== lastViewport[i].mes)) schedule();
    }, 1000);
    const dispose = () => {
        if (disposed) return;
        disposed = true;
        ++generation;
        clearTimeout(timer);
        clearInterval(poll);
        observer.disconnect();
        ancestors.disconnect();
        doc.removeEventListener('change', onSettingEvent);
        doc.removeEventListener('input', onSettingEvent);
        doc.removeEventListener('scroll', onScroll, true);
        view.removeEventListener('resize', schedule);
        off.forEach(unsubscribe => unsubscribe());
        clear();
        if (mounts.get(chat) === dispose) mounts.delete(chat);
    };
    mounts.set(chat, dispose);
    schedule();
    return dispose;
}
