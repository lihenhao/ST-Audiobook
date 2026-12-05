// Splits one chat message into readable units: narration, quoted speech and *actions*.
// Pure and synchronous so it runs the same in the browser and in Node tests.

export const SEGMENTER_VERSION = 4;
const REASONING_TAGS = ['think', 'thinking', 'reasoning', 'analysis', 'thought', 'chain-of-thought', 'chain_of_thought', 'reflection'];

const PAIRS = new Map([
    ['“', ['”']],
    ['「', ['」']],
    ['『', ['』']],
    ['«', ['»']],
    ['"', ['"']],
    ['＂', ['＂']],
    ['‘', ['’']],
]);

const BLOCKS = [/<!--[\s\S]*?(?:-->|$)|```[\s\S]*?(?:```|$)|<(script|style)(?=[\s>])(?:"[^"]*"|'[^']*'|[^'"<>])*?>[\s\S]*?(?:<\/\1\s*>|$)/gi];
// Keep quoted attributes intact, including > and tag-like strings inside quotes.
const TAG = /<(\/?)([A-Za-z][\w:-]*)(?=[\s/>])(?:"[^"]*"|'[^']*'|[^'"<>])*?>/g;
const LINE_MARKS = [/^[ \t]*#{1,6}[ \t]+/gm, /^[ \t]*>[ \t]?/gm, /^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/gm];
const INLINE_MARKS = [/\*\*/g, /~~/g];

const WORD = /[\p{L}\p{N}]/u;
const LATIN_WORD = /[A-Za-z0-9\u00c0-\u024f]/;
const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/gu;
const LATIN = /[A-Za-z\u00c0-\u024f]/g;
const SPACE = /[ \t\u3000\u00a0]/;

function markRange(mask, start, end) {
    for (let i = start; i < end; i++) mask[i] = 1;
}

function scopedIntervals(text, names, excluded) {
    const selected = new Set(names.map(name => name.toLowerCase()));
    const stacks = new Map();
    const ranges = [];
    for (const match of text.matchAll(TAG)) {
        const closing = !!match[1];
        const name = match[2].toLowerCase();
        if (!selected.has(name) || excluded?.[match.index]) continue;
        const stack = stacks.get(name) ?? [];
        stacks.set(name, stack);
        if (closing) {
            const start = stack.pop();
            if (start !== undefined) ranges.push([start, match.index]);
        } else if (!/\/\s*>$/.test(match[0])) stack.push(match.index + match[0].length);
    }
    // Union nested targets, but keep separate sibling blocks as separate scopes.
    ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    const scopes = [];
    for (const [start, end] of ranges) {
        const last = scopes.at(-1);
        if (last && start < last[1]) last[1] = Math.max(last[1], end);
        else scopes.push([start, end]);
    }
    return scopes;
}

export function hasScopedTagContent(text, names = []) {
    return filterText(String(text ?? ''), { filterMode: 'include', onlyTags: names }).scopes.length > 0;
}

function skipBlocks(text, mask, options, removed) {
    const names = new Set([...REASONING_TAGS, 'script', 'style', ...(options.skipTags ?? [])].map(t => t.toLowerCase()));
    const starts = new Map();
    for (const match of text.matchAll(TAG)) {
        const [, closing, tag] = match;
        const name = tag.toLowerCase();
        if (!names.has(name) || mask[match.index]) continue;
        const stack = starts.get(name) ?? [];
        starts.set(name, stack);
        if (closing) {
            if (stack.length) {
                const start = stack.pop();
                const end = match.index + match[0].length;
                markRange(mask, start, end);
                removed?.push({ kind: 'tag', name, start, end });
            }
        } else if (!/\/\s*>$/.test(match[0])) stack.push(match.index);
    }
    for (const [name, stack] of starts) for (const start of stack) {
        markRange(mask, start, text.length);
        removed?.push({ kind: 'tag', name, start, end: text.length, unclosed: true });
    }
    for (const [start, end] of [[options.skipStart, options.skipEnd], ...(options.skipPairs ?? [])]) {
        if (!start || !end) continue;
        for (let at = text.indexOf(start); at >= 0;) {
            if (mask[at]) { at = text.indexOf(start, at + start.length); continue; }
            let cursor = at + start.length;
            let depth = 1;
            while (depth > 0) {
                const close = text.indexOf(end, cursor);
                if (close < 0) { cursor = text.length; break; }
                const next = start !== end ? text.indexOf(start, cursor) : -1;
                if (next >= 0 && next < close) { cursor = next + start.length; depth++; }
                else { cursor = close + end.length; depth--; }
            }
            markRange(mask, at, cursor);
            removed?.push({ kind: start === options.skipStart && end === options.skipEnd ? 'marker' : 'reasoning',
                start: at, end: cursor, unclosed: depth > 0 });
            at = text.indexOf(start, cursor);
        }
    }
}

function filterText(text, options, removed) {
    const mask = new Uint8Array(text.length);
    for (const re of BLOCKS) {
        for (const m of text.matchAll(re)) {
            markRange(mask, m.index, m.index + m[0].length);
            removed?.push({ kind: 'block', start: m.index, end: m.index + m[0].length });
        }
    }
    skipBlocks(text, mask, options, removed);

    const only = (options.onlyTags ?? []).filter(Boolean);
    const include = options.filterMode === 'include' || (options.filterMode == null && only.length);
    const scopes = include ? scopedIntervals(text, only, mask) : [[0, text.length]];
    if (include) {
        const keep = new Uint8Array(text.length);
        for (const [start, end] of scopes) markRange(keep, start, end);
        for (let i = 0; i < text.length; i++) if (!keep[i]) mask[i] = 1;
    }
    // Distinguish excluded content from inline formatting. Units must not bridge
    // a removed block, while normal <em>markup</em> can remain in one unit.
    const barriers = [];
    for (let i = 0; i < mask.length;) {
        if (!mask[i]) { i++; continue; }
        const start = i;
        while (i < mask.length && mask[i]) i++;
        barriers.push([start, i]);
    }
    for (const re of [TAG, ...LINE_MARKS, ...INLINE_MARKS]) {
        for (const m of text.matchAll(re)) markRange(mask, m.index, m.index + m[0].length);
    }
    return { mask, scopes, barriers };
}

export function buildMask(text, options = {}) {
    return filterText(text, options).mask;
}

function visible(text, mask, start, end) {
    let out = '';
    for (let i = start; i < end; i++) if (!mask[i]) out += text[i];
    return out.replace(/[ \t\u3000\u00a0]+/g, ' ');
}

/** @returns {'cjk'|'latin'|'mixed'} */
export function scriptOf(s) {
    const cjk = (s.match(CJK) ?? []).length;
    const latin = (s.match(LATIN) ?? []).length;
    if (latin >= 3 && latin > cjk * 3) return 'latin';
    if (cjk >= 2 && cjk * 2 > latin) return 'cjk';
    return 'mixed';
}

function isTranslationPair(a, b) {
    const x = scriptOf(a);
    const y = scriptOf(b);
    return x !== 'mixed' && y !== 'mixed' && x !== y;
}

function prevVisible(text, mask, i, floor) {
    for (let k = i - 1; k >= floor; k--) if (!mask[k]) return text[k];
    return '';
}

function nextVisible(text, mask, i, ceil) {
    for (let k = i + 1; k < ceil; k++) if (!mask[k]) return text[k];
    return '';
}

function findCloser(text, mask, from, end, closers) {
    for (let k = from; k < end; k++) {
        if (!mask[k] && closers.includes(text[k]) && canClose(text, mask, k, end)) return k;
    }
    return -1;
}

function canClose(text, mask, i, end) {
    // A right single quote between two Latin letters is an apostrophe (don’t, it’s).
    if (text[i] !== '’') return true;
    return !(LATIN_WORD.test(prevVisible(text, mask, i, 0)) && LATIN_WORD.test(nextVisible(text, mask, i, end)));
}

function canOpen(text, mask, i, start, end) {
    const ch = text[i];
    if (ch !== '‘') return true;
    if (LATIN_WORD.test(prevVisible(text, mask, i, start))) return false;
    return findCloser(text, mask, i + 1, end, ['’']) >= 0;
}

function findParenEnd(text, mask, k, end) {
    let depth = 0;
    for (let x = k; x < end; x++) {
        if (mask[x]) continue;
        const c = text[x];
        if (c === '（' || c === '(') depth++;
        else if (c === '）' || c === ')') {
            depth--;
            if (depth === 0) return x;
        }
    }
    return -1;
}

function splitInnerTranslation(unit) {
    const m = unit.text.match(/^([\s\S]*?\S)\s*[（(]([^（）()]+)[）)]\s*$/);
    if (!m || !isTranslationPair(m[1], m[2])) return;
    unit.text = m[1].trim();
    unit.tr = { text: m[2].trim(), start: unit.start, end: unit.end, shown: '' };
}

function hasWords(s) {
    return WORD.test(s);
}

function breakPositions(text, barriers) {
    const breaks = [...barriers];
    for (let i = 0; i < text.length; i++) if (text[i] === '\n') breaks.push([i, i + 1]);
    for (const m of text.matchAll(TAG)) {
        if (!m[1] && m[2].toLowerCase() === 'br') breaks.push([m.index, m.index + m[0].length]);
    }
    breaks.sort((a, b) => a[0] - b[0]);
    const ranges = [];
    let pos = 0;
    for (const [s, e] of breaks) {
        if (s < pos) continue;
        ranges.push([pos, s]);
        pos = e;
    }
    ranges.push([pos, text.length]);
    return ranges;
}

/** Skips `count` visible characters from `from` and returns the raw index reached. */
function advanceVisible(mask, from, end, count) {
    let k = from;
    let seen = 0;
    while (k < end && seen < count) {
        if (!mask[k]) seen++;
        k++;
    }
    return k;
}

function speakerLabel(text, mask, ps, pe, names) {
    if (!names?.length) return null;
    const head = visible(text, mask, ps, Math.min(pe, ps + 64)).replace(/^\s+/, '');
    for (const name of names) {
        if (!name || !head.startsWith(name)) continue;
        const rest = head.slice(name.length).match(/^\s*[:：]\s*/);
        if (!rest || !hasWords(head.slice(name.length + rest[0].length))) continue;
        const leading = visible(text, mask, ps, pe).match(/^\s*/)[0].length;
        return { name, end: advanceVisible(mask, ps, pe, leading + name.length + rest[0].length) };
    }
    return null;
}

/**
 * @typedef {object} Unit
 * @property {number} n        1-based number used in the labeling prompt
 * @property {'narr'|'quote'|'action'} kind
 * @property {number} para     paragraph index
 * @property {number} start    raw offset, inclusive
 * @property {number} end      raw offset, exclusive; includes quote marks and an attached translation
 * @property {string} text     text to read: quote marks, asterisks and markup removed
 * @property {string} shown    source text as shown to the labeling model
 * @property {string} [open]   opening quote mark
 * @property {{ text: string, start: number, end: number, shown: string }} [tr] attached translation
 */

/**
 * @param {string} raw message text exactly as stored in chat[i].mes
 * @param {{ skipTags?: string[], onlyTags?: string[], names?: string[] }} [options]
 * @returns {{ units: Unit[], paragraphs: { start: number, end: number, label: string|null, units: number[] }[] }}
 */
export function segmentMessage(raw, options = {}) {
    const text = String(raw ?? '');
    const { mask, scopes, barriers } = filterText(text, options);
    const ranges = breakPositions(text, barriers);
    const names = [...new Set(options.names ?? [])].sort((a, b) => b.length - a.length);
    const units = [];
    const paragraphs = [];
    const consumed = new Set();

    const push = (unit, para) => {
        unit.n = units.length + 1;
        unit.para = paragraphs.length - 1;
        para.units.push(units.length);
        units.push(unit);
    };

    for (let r = 0; r < ranges.length; r++) {
        if (consumed.has(r)) continue;
        const [ps, pe] = ranges[r];
        if (!hasWords(visible(text, mask, ps, pe))) continue;

        const label = speakerLabel(text, mask, ps, pe, names);
        const para = { start: ps, end: pe, label: label?.name ?? null, units: [] };
        paragraphs.push(para);

        const pushNarr = (s, e) => {
            while (s < e && (mask[s] || /\s/.test(text[s]))) s++;
            while (e > s && (mask[e - 1] || /\s/.test(text[e - 1]))) e--;
            const t = visible(text, mask, s, e).trim();
            if (hasWords(t)) push({ kind: 'narr', start: s, end: e, text: t, shown: t }, para);
        };

        let i = label ? label.end : ps;
        let runStart = i;
        while (i < pe) {
            if (mask[i]) { i++; continue; }
            const ch = text[i];

            if (PAIRS.has(ch) && canOpen(text, mask, i, ps, pe)) {
                let close = findCloser(text, mask, i + 1, pe, PAIRS.get(ch));
                if (close < 0 && ch === '“') close = findCloser(text, mask, i + 1, pe, ['“']);
                const qEnd = close < 0 ? pe : close + 1;
                const innerEnd = close < 0 ? pe : close;
                const inner = visible(text, mask, i + 1, innerEnd).replace(/\*/g, '').trim();
                pushNarr(runStart, i);
                const unit = { kind: 'quote', start: i, end: qEnd, open: ch, text: inner, shown: visible(text, mask, i, qEnd).trim() };
                let after = qEnd;

                let k = qEnd;
                while (k < pe && (mask[k] || SPACE.test(text[k]))) k++;
                if (k < pe && (text[k] === '（' || text[k] === '(')) {
                    const pEnd = findParenEnd(text, mask, k, pe);
                    const tr = pEnd > k ? visible(text, mask, k + 1, pEnd).trim() : '';
                    if (tr && isTranslationPair(inner, tr)) {
                        unit.tr = { text: tr, start: k, end: pEnd + 1, shown: visible(text, mask, k, pEnd + 1).trim() };
                        unit.end = after = pEnd + 1;
                    }
                } else if (k >= pe) {
                    let nr = r + 1;
                    while (nr < ranges.length && !hasWords(visible(text, mask, ranges[nr][0], ranges[nr][1]))) nr++;
                    if (nr < ranges.length) {
                        const [ns, ne] = ranges[nr];
                        const next = visible(text, mask, ns, ne).trim();
                        const m = next.match(/^[（(]([\s\S]+)[）)]$/);
                        const sameScope = scopes.some(([start, end]) => start <= i && ne <= end);
                        const crossesExcluded = barriers.some(([start, end]) => start < ns && end > pe);
                        if (sameScope && !crossesExcluded && m && !/[（）()]/.test(m[1]) && isTranslationPair(inner, m[1])) {
                            unit.tr = { text: m[1].trim(), start: ns, end: ne, shown: next };
                            unit.end = ne;
                            consumed.add(nr);
                        }
                    }
                }
                if (!unit.tr) splitInnerTranslation(unit);
                if (hasWords(unit.text)) push(unit, para);
                i = runStart = after;
                continue;
            }

            if (ch === '*') {
                const close = findCloser(text, mask, i + 1, pe, ['*']);
                if (close > i + 1) {
                    const inner = visible(text, mask, i + 1, close).trim();
                    pushNarr(runStart, i);
                    if (hasWords(inner)) push({ kind: 'action', start: i, end: close + 1, text: inner, shown: `*${inner}*` }, para);
                    i = runStart = close + 1;
                    continue;
                }
                mask[i] = 1;
            }
            i++;
        }
        pushNarr(runStart, pe);
        if (!para.units.length) paragraphs.pop();
    }

    return { units, paragraphs };
}

/** Explain an empty segmentation using the rules that actually matched; never relax filtering. */
export function describeEmptyFilter(raw, options = {}) {
    const text = String(raw ?? '');
    if (!text.trim()) return '原文为空。';
    const removed = [];
    filterText(text, options, removed);
    const include = options.filterMode === 'include' || (options.filterMode == null && options.onlyTags?.length);
    const targets = include ? scopedIntervals(text, options.onlyTags ?? []) : [[0, text.length]];
    if (include && !targets.length) {
        const names = (options.onlyTags ?? []).map(name => `<${name}>`).join('、');
        return `未找到完整闭合的目标标签${names ? ` ${names}` : ''}；请核对“只看这些标签”。不会改读范围外内容。`;
    }
    const matches = removed.filter(rule => targets.some(([start, end]) => rule.start < end && rule.end > start));
    if (matches.length) {
        const descriptions = [...new Set(matches.map(rule => {
            const label = rule.kind === 'tag' ? `排除标签 <${rule.name}>`
                : rule.kind === 'marker' ? '自定义成对排除标记'
                : rule.kind === 'reasoning' ? '酒馆的推理起止标记' : '代码块、注释、脚本或样式规则';
            return label + (rule.unclosed ? '（未找到结束位置，从起点排除到回复末尾）' : '');
        }))];
        return `可读正文已被以下规则排除：${descriptions.join('；')}。切换过滤方式不会清除这些排除规则。`;
    }
    return include ? '目标标签完整闭合，但内部没有可朗读文字（可能只有空白、标签或符号）。'
        : '原文没有可朗读文字（可能只有空白、标签或符号）。';
}
