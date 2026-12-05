import { buildMask } from './segment.js';

const FORMATTING = /<!--[\s\S]*?(?:-->|$)|<\/?[A-Za-z][\w:-]*(?:\s[^<>]*)?\/?>|!?\[(?=[^\]\n]+\]\([^\n]*?\))|\]\([^\n]*?\)|^[ \t]*(?:#{1,6}[ \t]+|>[ \t]?|(?:[-+*]|\d+[.)])[ \t]+)|[*_~`]+|\\(?=[!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~])/gm;
const ENTITIES = /&(?:#x([a-f0-9]+)|#(\d+)|(amp|lt|gt|quot|apos|nbsp));/gi;
const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const graphemeSegmenter = globalThis.Intl?.Segmenter ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
const sentenceSegmenter = globalThis.Intl?.Segmenter ? new Intl.Segmenter(undefined, { granularity: 'sentence' }) : null;
const LATIN_WORD = /[A-Za-z0-9\u00c0-\u024f]/;

function decodeEntity(match) {
    const n = match[1] ? parseInt(match[1], 16) : Number(match[2]);
    if (match[3]) return named[match[3].toLowerCase()];
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : match[0];
}

function graphemes(text) {
    if (graphemeSegmenter) return [...graphemeSegmenter.segment(text)];
    return [...text.matchAll(/(?:\P{M}\p{M}*|\p{M}+)/gu)].map(m => ({ segment: m[0], index: m.index }));
}

function canonical(text) {
    return String(text ?? '').normalize('NFC').replace(/\s+/gu, '').replace(/[‘’]/g, "'");
}

function canonicalPosition(text, at) {
    const position = Math.max(0, Math.min(text.length, Number(at) || 0));
    const parts = graphemes(text);
    let selected = parts.find(part => position < part.index + part.segment.length);
    if (selected && /^\s+$/u.test(selected.segment)) {
        const visible = parts.filter(part => !/^\s+$/u.test(part.segment));
        selected = visible.reduce((best, part) => {
            const distance = position < part.index ? part.index - position : position >= part.index + part.segment.length ? position - part.index - part.segment.length + 1 : 0;
            const bestDistance = best ? (position < best.index ? best.index - position : position >= best.index + best.segment.length ? position - best.index - best.segment.length + 1 : 0) : Infinity;
            return distance < bestDistance ? part : best;
        }, null);
    }
    return selected ? canonical(text.slice(0, selected.index)).length : canonical(text).length;
}

function project(raw, excluded, preserveWhitespace = false) {
    const syntax = new Uint8Array(raw.length);
    for (const m of raw.matchAll(FORMATTING)) syntax.fill(1, m.index, m.index + m[0].length);
    const entities = new Map([...raw.matchAll(ENTITIES)].map(m => [m.index, m]));
    let sourceText = '';
    const sourceOffsets = [];
    const sourceEnds = [];
    for (let i = 0; i < raw.length;) {
        if (syntax[i] || excluded?.[i]) { i++; continue; }
        const entity = entities.get(i);
        const width = entity ? entity[0].length : (raw.codePointAt(i) > 0xffff ? 2 : 1);
        const value = entity ? decodeEntity(entity) : raw.slice(i, i + width);
        sourceText += value;
        for (let j = 0; j < value.length; j++) {
            sourceOffsets.push(i);
            sourceEnds.push(i + width);
        }
        i += width;
    }

    let text = '';
    const offsets = [];
    const ends = [];
    for (const part of graphemes(sourceText)) {
        const value = part.segment.normalize('NFC');
        const start = sourceOffsets[part.index];
        const end = sourceEnds[part.index + part.segment.length - 1];
        for (const ch of value) {
            if (!preserveWhitespace && /\s/u.test(ch)) continue;
            const normalized = preserveWhitespace ? ch : ch === '‘' || ch === '’' ? "'" : ch;
            text += normalized;
            for (let j = 0; j < normalized.length; j++) {
                offsets.push(start);
                ends.push(end);
            }
        }
    }
    return { text, offsets, ends };
}

/** Maps canonical visible text to inclusive/exclusive raw UTF-16 offsets. */
export function projectReadingText(raw, opts = {}) {
    const text = String(raw ?? '');
    return project(text, buildMask(text, opts));
}

function paragraphFor(offset, units) {
    return units.find(u => u.start <= offset && offset < u.end)?.para;
}

function candidateBoundary(raw, source, start, length, units, excluded) {
    const formatting = new Uint8Array(raw.length);
    for (const match of raw.matchAll(FORMATTING)) formatting.fill(1, match.index, match.index + match[0].length);
    const offsets = source.offsets.slice(start, start + length);
    const paragraphs = new Set();
    for (const offset of offsets) {
        const paragraph = paragraphFor(offset, units);
        if (paragraph === undefined) return 'filtered';
        paragraphs.add(paragraph);
    }
    if (paragraphs.size > 1) return 'boundary';
    for (let i = 1; i < offsets.length; i++) {
        for (let at = offsets[i - 1] + 1; at < offsets[i]; at++) {
            if (!formatting[at] && excluded[at]) return 'boundary';
            if (!formatting[at] && /\S/u.test(raw[at])) {
                const previous = offsets[i - 1];
                const next = offsets[i];
                if (paragraphFor(previous, units) !== paragraphFor(next, units)) return 'boundary';
            }
        }
    }
    return null;
}

function findOffset(raw, source, target, units, excluded) {
    const key = canonical(target.block);
    if (!key) return { reason: 'no-character' };
    if (target.full != null && source.text === canonical(target.full) && Number.isInteger(target.fullAt) && target.fullAt >= 0 && target.fullAt < target.full.length) {
        const fullPosition = canonicalPosition(target.full, target.fullAt);
        const offset = source.offsets[fullPosition];
        if (offset !== undefined && !excluded[offset] && paragraphFor(offset, units) !== undefined) return { offset };
    }
    const index = source.text.indexOf(key);
    if (index < 0) return { reason: 'not-found' };
    if (source.text.indexOf(key, index + 1) >= 0) return { reason: 'ambiguous' };
    const boundary = candidateBoundary(raw, source, index, key.length, units, excluded);
    if (boundary) return { reason: boundary };
    const position = index + canonicalPosition(target.block, target.at);
    if (position >= index + key.length) return { reason: 'not-found' };
    return { offset: source.offsets[position] };
}

function sentencesOf(text) {
    if (sentenceSegmenter) return [...sentenceSegmenter.segment(text)].map(s => ({ segment: s.segment, index: s.index }));
    return [...text.matchAll(/[^。！？.!?]+[。！？.!?]*[”’」』]*|[。！？.!?]+/gu)].map(m => ({ segment: m[0], index: m.index }));
}

function quoteBounds(raw, opts, unit) {
    const excluded = buildMask(raw, opts);
    const local = project(raw.slice(unit.start, unit.end), excluded.slice(unit.start, unit.end));
    const key = project(unit.shown).text;
    const base = local.text.indexOf(key);
    if (!key || base < 0 || local.text.indexOf(key, base + 1) >= 0) return null;
    return {
        start: unit.start,
        end: unit.start + local.ends[base + key.length - 1],
    };
}

function quoteRangeAt(raw, opts, offset) {
    const excluded = buildMask(raw, opts);
    const formatting = new Uint8Array(raw.length);
    for (const match of raw.matchAll(FORMATTING)) formatting.fill(1, match.index, match.index + match[0].length);
    const closers = new Map([
        ['“', '”'], ['「', '」'], ['『', '』'], ['«', '»'],
        ['"', '"'], ['＂', '＂'], ['‘', '’'],
    ]);
    const stack = [];
    const ranges = [];
    for (let i = 0; i < raw.length; i++) {
        if (excluded[i]) {
            if (!formatting[i]) stack.length = 0;
            continue;
        }
        const ch = raw[i];
        if (ch === '’' && LATIN_WORD.test(raw[i - 1] ?? '') && LATIN_WORD.test(raw[i + 1] ?? '')) continue;
        const top = stack.at(-1);
        if (top?.close === ch && (top.open !== ch || top.symmetric)) {
            stack.pop();
            ranges.push({ start: top.start, end: i + 1, open: top.open, innerStart: top.start + 1, innerEnd: i });
            continue;
        }
        if (!closers.has(ch)) continue;
        if (ch === '’' && LATIN_WORD.test(raw[i - 1] ?? '') && LATIN_WORD.test(raw[i + 1] ?? '')) continue;
        if (ch === '‘' && LATIN_WORD.test(raw[i - 1] ?? '')) continue;
        stack.push({ start: i, open: ch, close: closers.get(ch), symmetric: closers.get(ch) === ch });
    }
    return ranges
        .filter(range => range.start <= offset && offset < range.end)
        .sort((a, b) => a.start - b.start || b.end - a.end)[0] ?? null;
}

function quoteUnitAt(raw, opts, units, range) {
    const unitIndex = units.findIndex(unit => unit.kind === 'quote' && unit.start === range.start);
    if (unitIndex < 0) return null;
    const unit = units[unitIndex];
    const excluded = buildMask(raw, opts);
    const text = project(raw.slice(range.innerStart, range.innerEnd), excluded.slice(range.innerStart, range.innerEnd), true).text.trim();
    if (!text) return null;
    return { unitIndex, unit: { ...unit, end: range.end, text }, text };
}

function quoteHitAt(raw, opts, units, range, offset) {
    const found = quoteUnitAt(raw, opts, units, range);
    if (!found) return failed('boundary');
    const excluded = buildMask(raw, opts);
    const projected = project(raw.slice(range.innerStart, range.innerEnd), excluded.slice(range.innerStart, range.innerEnd), true);
    const at = projected.offsets.findIndex((start, i) => start <= offset - range.innerStart && offset - range.innerStart < projected.ends[i]);
    const safeAt = at >= 0 ? at : offset < range.innerStart ? 0 : projected.offsets.length - 1;
    if (safeAt < 0) return failed('filtered');
    const position = canonical(projected.text.slice(0, safeAt)).length;
    const sentences = sentencesOf(found.text);
    let sentenceIndex = sentences.findIndex(item => {
        const leading = item.segment.length - item.segment.trimStart().length;
        const start = canonical(found.text.slice(0, item.index)).length + canonical(item.segment.slice(0, leading)).length;
        return position >= start && position < start + canonical(item.segment.trim()).length;
    });
    if (sentenceIndex < 0) sentenceIndex = 0;
    return hitResult(found.unit, found.unitIndex, found.text, sentenceIndex, range.start, range.end, range.start, range.end);
}

function failed(reason) { return { hit: null, reason }; }

function hitResult(unit, unitIndex, sentence, sentenceIndex, sentenceStart, sentenceEnd, unitStart, unitEnd) {
    const hit = { line: unit.n, sentence };
    for (const [key, value] of Object.entries({ sentenceStart, sentenceEnd, sentenceIndex, unitIndex, unitStart, unitEnd })) {
        Object.defineProperty(hit, key, { value, enumerable: false });
    }
    return { hit, reason: null };
}

export function locateReadingResult(raw, opts, units, target) {
    if (!canonical(target.block ?? '')) return failed('no-character');
    const excluded = buildMask(raw, opts);
    const complete = project(raw);
    let found = findOffset(raw, complete, target, units, excluded);
    if (found.offset === undefined) {
        const filtered = project(raw, excluded);
        const visible = canonical(target.full ?? '');
        if (filtered.text === visible && (opts?.filterMode === 'include' || filtered.text !== complete.text)) {
            const alternate = findOffset(raw, filtered, target, units, excluded);
            if (alternate.offset !== undefined || found.reason === 'not-found' || found.reason === 'filtered') found = alternate;
        }
    }
    if (found.offset === undefined) return failed(found.reason ?? 'not-found');
    const offset = found.offset;
    if (excluded[offset]) return failed('filtered');
    const quote = quoteRangeAt(raw, opts, offset);
    if (quote) return quoteHitAt(raw, opts, units, quote, offset);
    const unitIndex = units.findIndex(u => u.start <= offset && offset < u.end);
    if (unitIndex < 0) return failed('filtered');
    const unit = units[unitIndex];
    const inTranslation = unit.tr && unit.tr.start !== unit.start && offset >= unit.tr.start && offset < unit.tr.end;
    const text = inTranslation ? unit.tr.text : unit.text;
    const unitStart = inTranslation ? unit.tr.start : unit.start;
    const unitEnd = inTranslation ? unit.tr.end : unit.end;
    const local = project(raw.slice(unitStart, unitEnd), excluded.slice(unitStart, unitEnd));
    const key = project(text).text;
    const base = local.text.indexOf(key);
    if (!key || base < 0 || local.text.indexOf(key, base + 1) >= 0) return failed('not-found');
    const mapped = local.offsets.indexOf(offset - unitStart);
    if (mapped < 0) return failed('filtered');
    const position = Math.max(0, Math.min(key.length - 1, mapped - base));
    const sentences = sentencesOf(text);

    for (let sentenceIndex = 0; sentenceIndex < sentences.length; sentenceIndex++) {
        const item = sentences[sentenceIndex];
        const sentence = item.segment.trim();
        const leading = item.segment.length - item.segment.trimStart().length;
        const start = canonical(text.slice(0, item.index)).length + canonical(item.segment.slice(0, leading)).length;
        const length = canonical(sentence).length;
        const end = start + length;
        if (position < start || position >= end) continue;
        if (!sentence || start + base >= local.offsets.length || end + base > local.offsets.length) return failed('not-found');
        const sentenceStart = unitStart + local.offsets[base + start];
        const sentenceEnd = unitStart + local.ends[base + end - 1];
        if (unit.kind === 'quote' && !inTranslation) {
            const bounds = quoteBounds(raw, opts, unit);
            if (!bounds) return failed('not-found');
            return hitResult(unit, unitIndex, text, sentenceIndex, bounds.start, bounds.end, unitStart, unitEnd);
        }
        return hitResult(unit, unitIndex, sentence, sentenceIndex, sentenceStart, sentenceEnd, unitStart, unitEnd);
    }
    return failed('not-found');
}

export function locateReading(raw, opts, units, target) {
    return locateReadingResult(raw, opts, units, target).hit;
}

export function tapFailureMessage(reason) {
    return ({
        'no-character': '没点到可定位的正文字符，请再点句子中间。',
        filtered: '这句在正文过滤范围外，当前不会朗读。',
        boundary: '点击内容跨越了段落或过滤区域，请在同一段落内点句子中间。',
        ambiguous: '页面上有多处相同文字，暂时无法确认这一处；请点更具体的词。',
        'not-found': '页面显示的文字和回复原文不一致，暂时无法确认这一句。',
    })[reason] ?? '这段文字暂时无法定位，请点同一段落中的具体词语。';
}
