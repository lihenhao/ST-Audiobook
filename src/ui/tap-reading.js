import { isCurrent, segFor, snapshot } from '../analysis/engine.js';
import { readerBus, readMessage } from '../reader.js';
import { getSettings } from '../settings.js';
import { locateReadingResult, tapFailureMessage } from '../text/tap-position.js';
import { toast, uuid } from '../util.js';

const INTERACTIVE = 'a, button, input, textarea, select, summary, [contenteditable], [role="button"], .mes_reasoning_details, pre, code';
const BLOCK = 'p, li, blockquote, td, th, h1, h2, h3, h4, h5, h6, div';
const GRAPHEMES = globalThis.Intl?.Segmenter ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
const HIT_TOLERANCE = 12;

export function textHitDistance(rect, x, y) {
    const vertical = y < rect.top ? rect.top - y : y > rect.bottom ? y - rect.bottom : 0;
    const horizontal = x < rect.left ? rect.left - x : x > rect.right ? x - rect.right : 0;
    if (vertical > 3 || horizontal > HIT_TOLERANCE) return null;
    return vertical * 4 + horizontal;
}

function nearbyGraphemes(text, offset) {
    const parts = GRAPHEMES ? [...GRAPHEMES.segment(text)] : [...text.matchAll(/(?:\P{M}\p{M}*|\p{M}+)/gu)].map(m => ({ segment: m[0], index: m.index }));
    const index = parts.findIndex(part => offset <= part.index + part.segment.length);
    const center = index < 0 ? parts.length : index;
    return parts.slice(Math.max(0, center - 8), Math.min(parts.length, center + 8));
}

function atPoint(e) {
    const caret = document.caretPositionFromPoint?.(e.clientX, e.clientY) ?? document.caretRangeFromPoint?.(e.clientX, e.clientY);
    const node = caret?.offsetNode ?? caret?.startContainer;
    const offset = caret?.offset ?? caret?.startOffset;
    if (node?.nodeType !== Node.TEXT_NODE || !e.target.contains(node)) return null;
    const range = document.createRange();
    let best = null;
    for (const part of nearbyGraphemes(node.data, offset)) {
        if (/^[\r\n]+$/u.test(part.segment)) continue;
        const start = part.index;
        const end = start + part.segment.length;
        range.setStart(node, start);
        range.setEnd(node, end);
        for (const rect of range.getClientRects()) {
            const distance = textHitDistance(rect, e.clientX, e.clientY);
            if (distance !== null && (!best || distance < best.distance)) best = { node, offset: start, distance };
        }
    }
    return best;
}

function textAt(root, node, offset) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let text = '';
    let at = -1;
    while (walker.nextNode()) {
        if (walker.currentNode === node) at = text.length + offset;
        text += walker.currentNode.data;
    }
    return { text, at };
}

function emitTap(detail) {
    readerBus.emit('tap', detail);
}

export function installTapReading(chat) {
    let touch;
    chat.addEventListener('pointerdown', e => { touch = { x: e.clientX, y: e.clientY, time: e.timeStamp }; }, { passive: true });
    chat.addEventListener('pointercancel', () => { touch = null; }, { passive: true });
    chat.addEventListener('click', e => {
        const press = touch;
        touch = null;
        if (!getSettings().reading.tapToRead || !press || e.timeStamp - press.time > 600 || Math.hypot(e.clientX - press.x, e.clientY - press.y) > 8) return;
        if (e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.altKey || e.shiftKey || e.metaKey || !document.getSelection()?.isCollapsed) return;
        const target = e.target;
        const body = target.closest?.('.mes_text');
        if (!body || target.closest(INTERACTIVE)) return;
        const mes = body.closest('.mes');
        if (!mes) return;
        const mesId = Number(mes.getAttribute('mesid'));
        const tapId = uuid();
        const snap = snapshot(mesId);
        if (!snap) {
            const message = '当前回复已变化，无法定位；请重新点击原文。';
            emitTap({ tapId, state: 'not-found', reason: 'stale', message, mesId });
            return;
        }
        emitTap({ tapId, state: 'locating', mesId, x: e.clientX, y: e.clientY });
        const point = atPoint(e);
        if (!point || !body.contains(point.node)) {
            const reason = 'no-character';
            const message = tapFailureMessage(reason);
            emitTap({ tapId, state: 'not-found', reason, message, mesId });
            toast('info', message);
            return;
        }
        const block = point.node.parentElement?.closest(BLOCK);
        const full = textAt(body, point.node, point.offset);
        const local = block && body.contains(block) && block !== body ? textAt(block, point.node, point.offset) : full;
        const result = locateReadingResult(snap.text, snap.opts, segFor(snap).units, { block: local.text, at: local.at, full: full.text, fullAt: full.at });
        if (!result.hit) {
            const reason = result.reason;
            const message = tapFailureMessage(reason);
            emitTap({ tapId, state: 'not-found', reason, message, mesId });
            toast('info', message);
            return;
        }
        if (!isCurrent(snap)) {
            const reason = 'stale';
            const message = '这条回复刚刚发生变化，请重新点选。';
            emitTap({ tapId, state: 'not-found', reason, message, mesId });
            toast('info', message);
            return;
        }
        const hit = result.hit;
        emitTap({ tapId, state: 'ready', mesId, sentence: hit.sentence, start: hit.sentenceStart, end: hit.sentenceEnd, unitIndex: hit.unitIndex, x: e.clientX, y: e.clientY });
        void readMessage(mesId, {
            line: hit.line,
            sentence: hit.sentence,
            sentenceStart: hit.sentenceStart,
            sentenceEnd: hit.sentenceEnd,
            sentenceIndex: hit.sentenceIndex,
            unitIndex: hit.unitIndex,
            unitStart: hit.unitStart,
            unitEnd: hit.unitEnd,
            tapId,
            tapX: e.clientX,
            tapY: e.clientY,
            mode: 'audiobook',
        });
    });
}
