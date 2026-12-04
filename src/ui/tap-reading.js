import { isCurrent, segFor, snapshot } from '../analysis/engine.js';
import { readerBus, readMessage } from '../reader.js';
import { getSettings } from '../settings.js';
import { locateReadingResult } from '../text/tap-position.js';
import { uuid } from '../util.js';
import { unlock } from '../player.js';

const SINGLE_TAP_DELAY = 450;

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
    let pending;
    let lastClick = -Infinity;
    const cancelPending = () => {
        clearTimeout(pending);
        pending = null;
    };
    const pointerDown = e => {
        cancelPending();
        touch = { x: e.clientX, y: e.clientY, time: e.timeStamp };
    };
    const pointerCancel = () => { touch = null; cancelPending(); };
    const click = e => {
        const press = touch;
        touch = null;
        cancelPending();
        const repeated = e.detail > 1 || e.timeStamp - lastClick <= SINGLE_TAP_DELAY;
        lastClick = e.timeStamp;
        const reading = getSettings().reading;
        if (repeated || !reading.tapToRead || !press || e.timeStamp - press.time > 600 || Math.hypot(e.clientX - press.x, e.clientY - press.y) > 8) return;
        if (e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.altKey || e.shiftKey || e.metaKey || !document.getSelection()?.isCollapsed) return;
        const target = e.target;
        const body = target.closest?.('.mes_text');
        if (!body || target.closest(INTERACTIVE)) return;
        const mes = body.closest('.mes');
        if (!mes) return;
        const mesId = Number(mes.getAttribute('mesid'));
        const snap = snapshot(mesId);
        if (!snap) return;
        const point = atPoint(e);
        if (!point || !body.contains(point.node)) return;
        const block = point.node.parentElement?.closest(BLOCK);
        const full = textAt(body, point.node, point.offset);
        const local = block && body.contains(block) && block !== body ? textAt(block, point.node, point.offset) : full;
        const units = segFor(snap).units;
        const { hit } = locateReadingResult(snap.text, snap.opts, units, { block: local.text, at: local.at, full: full.text, fullAt: full.at });
        if (!hit || (reading.tapScope !== 'all' && (units[hit.unitIndex]?.kind !== 'quote' || hit.unitStart !== units[hit.unitIndex].start))) return;
        const scope = reading.tapScope;
        const nodeText = point.node.data;
        const tapX = e.clientX;
        const tapY = e.clientY;
        // Preserve the mobile playback gesture before the single-click confirmation timer.
        unlock();
        pending = setTimeout(() => {
            pending = null;
            const currentReading = getSettings().reading;
            if (e.defaultPrevented || !currentReading.tapToRead || currentReading.tapScope !== scope
                || !isCurrent(snap) || !body.isConnected || !body.contains(point.node) || point.node.data !== nodeText
                || !document.getSelection()?.isCollapsed) return;
            const tapId = uuid();
            emitTap({ tapId, state: 'ready', mesId, sentence: hit.sentence, start: hit.sentenceStart, end: hit.sentenceEnd, unitIndex: hit.unitIndex, x: tapX, y: tapY });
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
                tapX,
                tapY,
                mode: 'audiobook',
            });
        }, SINGLE_TAP_DELAY);
    };
    chat.addEventListener('pointerdown', pointerDown, { passive: true });
    chat.addEventListener('pointercancel', pointerCancel, { passive: true });
    chat.addEventListener('click', click);
    return () => {
        cancelPending();
        chat.removeEventListener('pointerdown', pointerDown);
        chat.removeEventListener('pointercancel', pointerCancel);
        chat.removeEventListener('click', click);
    };
}
