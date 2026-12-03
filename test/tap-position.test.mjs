import assert from 'node:assert/strict';
import test from 'node:test';
import { segmentMessage } from '../src/text/segment.js';
import { locateReadingResult } from '../src/text/tap-position.js';

function click(raw, visible, at, options = {}) {
    const units = segmentMessage(raw, options).units;
    return locateReadingResult(raw, options, units, {
        block: visible,
        at,
        full: visible,
        fullAt: at,
    });
}

function visibleRaw(raw) {
    return raw.replace(/<[^>]+>/g, '').replace(/\*\*/g, '').replace(/[“”"']/g, '');
}

test('mixed English and Italian sentence maps every visible character including spaces and punctuation', () => {
    const raw = '"An old man? Così crudele, mia piccola."';
    for (let at = 0; at < raw.length; at++) {
        const result = click(raw, raw, at);
        assert.ok(result.hit, `character ${at} (${JSON.stringify(raw[at])}): ${result.reason}`);
        assert.ok(['An old man?', 'Così crudele, mia piccola.'].includes(result.hit.sentence));
        assert.ok(visibleRaw(raw.slice(result.hit.sentenceStart, result.hit.sentenceEnd)).includes(result.hit.sentence));
    }
});

test('mixed sentence maps across nested markup and preserves exact raw sentence offsets', () => {
    const raw = '“An **old** man? Così <em>crudele</em>, mia piccola.”';
    const visible = '“An old man? Così crudele, mia piccola.”';
    for (let at = 0; at < visible.length; at++) {
        const result = click(raw, visible, at);
        assert.ok(result.hit, `character ${at} (${JSON.stringify(visible[at])}): ${result.reason}`);
        assert.ok(['An old man?', 'Così crudele, mia piccola.'].includes(result.hit.sentence));
        assert.ok(visibleRaw(raw.slice(result.hit.sentenceStart, result.hit.sentenceEnd)).includes(result.hit.sentence));
    }
});

test('repeated mixed-language sentences resolve by clicked absolute position', () => {
    const phrase = 'An old man? Così crudele, mia piccola.';
    const visible = `${phrase} ${phrase}`;
    for (const at of [1, phrase.length + 2, visible.length - 2]) {
        const result = click(visible, visible, at);
        assert.ok(result.hit, `character ${at}: ${result.reason}`);
        const occurrence = visible.slice(result.hit.sentenceStart, result.hit.sentenceEnd);
        assert.equal(occurrence, result.hit.sentence);
        assert.ok(at >= result.hit.sentenceStart - 1 && at <= result.hit.sentenceEnd + 1);
    }
});

test('include-filtered content cannot be clicked but target text within the included tag can', () => {
    const raw = '<status>Do not read this.</status><content>An old man? Così crudele, mia piccola.</content>';
    const options = { filterMode: 'include', onlyTags: ['content'] };
    const outside = click(raw, 'Do not read this.', 3, options);
    assert.equal(outside.hit, null);
    const insideText = 'An old man? Così crudele, mia piccola.';
    for (let at = 0; at < insideText.length; at++) {
        const result = locateReadingResult(raw, options, segmentMessage(raw, options).units, {
            block: insideText,
            at,
            full: insideText,
            fullAt: at,
        });
        assert.ok(result.hit, `included character ${at}: ${result.reason}`);
    }
});
