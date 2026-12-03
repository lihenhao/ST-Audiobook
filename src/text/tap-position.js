import { buildMask } from './segment.js';

const FORMATTING = /<!--[^]*?(?:-->|$)|<\/?[A-Za-z][\w:-]*(?:\s[^<>]*)?\/?>|!?\[(?=[^\]\n]+\]\([^\n]*?\))|\]\([^\n]*?\)|^[ \t]*(?:#{1,6}[ \t]+|>[ \t]?|(?:[-+*]|\d+[.)])[ \t]+)|[*_~`]+|\\(?=[!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~])/gm;
const ENTITIES = /&(?:#x([a-f0-9]+)|#(\d+)|(amp|lt|gt|quot|apos|nbsp));/gi;
const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntity(match) {
    const n = match[1] ? parseInt(match[1], 16) : Number(match[2]);
    if (match[3]) return named[match[3].toLowerCase()];
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : match[0];
}

function canonical(text) {
    return text.replace(/\s+/gu, '').replace(/[‘’]/g, "'");
}

function project(raw, excluded) {
    const syntax = new Uint8Array(raw.length);
    for (const m of raw.matchAll(FORMATTING)) syntax.fill(1, m.index, m.index + m[0].length);
    const entities = new Map([...raw.matchAll(ENTITIES)].map(m => [m.index, m]));
    const offsets = [];
    let text = '';
    for (let i = 0; i < raw.length; i++) {
        if (syntax[i] || excluded?.[i]) continue;
        const entity = entities.get(i);
        const value = canonical(entity ? decodeEntity(entity) : raw[i]);
        text += value;
        for (let j = 0; j < value.length; j++) offsets.push(i);
        if (entity) i += entity[0].length - 1;
    }
    return { text, offsets };
}

function findOffset(source, { block, at, full, fullAt }) {
    if (full && source.text === canonical(full)) return source.offsets[canonical(full.slice(0, fullAt)).length];
    const key = canonical(block);
    if (!key || !canonical(block[at] ?? '')) return;
    const index = source.text.indexOf(key);
    if (index < 0 || source.text.indexOf(key, index + 1) >= 0) return;
    return source.offsets[index + canonical(block.slice(0, at)).length];
}

const sentenceSegmenter = globalThis.Intl?.Segmenter ? new Intl.Segmenter(undefined, { granularity: 'sentence' }) : null;

function sentencesOf(text) {
    if (sentenceSegmenter) return [...sentenceSegmenter.segment(text)].map(s => s.segment);
    return text.match(/[^。！？.!?]+[。！？.!?]*[”’」』]*|[。！？.!?]+/gu) ?? [text];
}

export function locateReading(raw, opts, units, target) {
    if (!canonical(target.block[target.at] ?? '')) return null;
    const excluded = buildMask(raw, opts);
    const complete = project(raw);
    let offset = findOffset(complete, target);
    if (offset === undefined) {
        const filtered = project(raw, excluded);
        const visible = canonical(target.full ?? '');
        if (filtered.text === visible && (opts?.filterMode === 'include' || filtered.text !== complete.text)) {
            offset = findOffset(filtered, target);
        }
    }
    if (offset === undefined || excluded[offset]) return null;
    const unit = units.find(u => u.start <= offset && offset < u.end);
    if (!unit) return null;
    const inTranslation = unit.tr && unit.tr.start !== unit.start && offset >= unit.tr.start;
    const text = inTranslation ? unit.tr.text : unit.text;
    const sentences = sentencesOf(text);
    if (sentences.length === 1) return { line: unit.n, sentence: text };
    const start = inTranslation ? unit.tr.start : unit.start;
    const end = inTranslation ? unit.tr.end : unit.end;
    const local = project(raw.slice(start, end), excluded.slice(start, end));
    const key = project(text).text;
    const base = local.text.indexOf(key);
    const position = local.offsets.indexOf(offset) - base;
    if (!key || base < 0 || local.text.indexOf(key, base + 1) >= 0 || position < 0 || position >= key.length) return null;
    let consumed = 0;
    for (const sentence of sentences) {
        consumed += project(sentence).text.length;
        if (position < consumed) return { line: unit.n, sentence: sentence.trim() };
    }
    return null;
}
