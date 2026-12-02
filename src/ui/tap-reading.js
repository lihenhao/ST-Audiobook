import { isCurrent, segFor, snapshot } from '../analysis/engine.js';
import { readMessage } from '../reader.js';
import { getSettings } from '../settings.js';
import { locateReading } from '../text/tap-position.js';
import { toast } from '../util.js';

const INTERACTIVE = 'a, button, input, textarea, select, summary, [contenteditable], [role="button"], .mes_reasoning_details, pre, code';
const BLOCK = 'p, li, blockquote, td, th, h1, h2, h3, h4, h5, h6, div';

function atPoint(e) {
    const caret = document.caretPositionFromPoint?.(e.clientX, e.clientY) ?? document.caretRangeFromPoint?.(e.clientX, e.clientY);
    const node = caret?.offsetNode ?? caret?.startContainer;
    const offset = caret?.offset ?? caret?.startOffset;
    if (node?.nodeType !== Node.TEXT_NODE || !e.target.contains(node)) return null;
    const range = document.createRange();
    for (const i of [offset, offset - 1]) {
        if (i < 0 || i >= node.length || /\s/u.test(node.data[i])) continue;
        range.setStart(node, i);
        range.setEnd(node, i + 1);
        if ([...range.getClientRects()].some(r => e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom)) return { node, offset: i };
    }
    return null;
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
        const snap = snapshot(Number(mes.getAttribute('mesid')));
        if (!snap) return;
        const point = atPoint(e);
        if (!point || !body.contains(point.node)) {
            toast('info', '没有定位到这句原文。请点文字本身，或使用回复旁的耳机播放。');
            return;
        }
        const block = point.node.parentElement?.closest(BLOCK);
        const full = textAt(body, point.node, point.offset);
        const local = block && body.contains(block) && block !== body ? textAt(block, point.node, point.offset) : full;
        const hit = locateReading(snap.text, snap.opts, segFor(snap).units, { block: local.text, at: local.at, full: full.text, fullAt: full.at });
        if (!hit) {
            toast('info', '这句原文无法安全匹配。可能被正文过滤或美化插件改写，请使用回复旁的耳机播放。');
            return;
        }
        if (!isCurrent(snap)) {
            toast('info', '这条回复刚刚发生变化，请重新点选。');
            return;
        }
        void readMessage(snap.mesId, { ...hit, mode: 'audiobook' });
    });
}
