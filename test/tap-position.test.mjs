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

test('mixed English and Italian quote maps every visible character to the complete quote unit', () => {
    const raw = '"An old man? Così crudele, mia piccola."';
    const quote = '"An old man? Così crudele, mia piccola."';
    for (let at = 0; at < raw.length; at++) {
        const result = click(raw, raw, at);
        assert.ok(result.hit, `character ${at} (${JSON.stringify(raw[at])}): ${result.reason}`);
        assert.equal(result.hit.sentence, 'An old man? Così crudele, mia piccola.');
        assert.equal(raw.slice(result.hit.sentenceStart, result.hit.sentenceEnd), quote);
    }
});

test('multi-sentence nested quote maps through formatting and omits attached translation', () => {
    const raw = '“First? **‘Nested!** Still <em>nested.</em>’ Second?” (附加译文。)';
    const expected = 'First? ‘Nested! Still nested.’ Second?';
    const visible = '“First? ‘Nested! Still nested.’ Second?” (附加译文。)';
    for (const word of ['First', 'Nested', 'Still', 'Second']) {
        const at = visible.indexOf(word);
        const result = click(raw, visible, at);
        assert.ok(result.hit, `word ${word}: ${result.reason}`);
        assert.equal(result.hit.sentence, expected);
        assert.equal(visibleRaw(raw.slice(result.hit.sentenceStart, result.hit.sentenceEnd)), expected);
    }
});

test('mixed quote maps across nested markup and preserves the entire raw quote range', () => {
    const raw = '“An **old** man? Così <em>crudele</em>, mia piccola.”';
    const visible = '“An old man? Così crudele, mia piccola.”';
    for (let at = 0; at < visible.length; at++) {
        const result = click(raw, visible, at);
        assert.ok(result.hit, `character ${at} (${JSON.stringify(visible[at])}): ${result.reason}`);
        assert.equal(result.hit.sentence, 'An old man? Così crudele, mia piccola.');
        assert.equal(visibleRaw(raw.slice(result.hit.sentenceStart, result.hit.sentenceEnd)), 'An old man? Così crudele, mia piccola.');
    }
});

test('multiline quotes and grammar apostrophes retain the whole original speech', () => {
    for (const raw of ['“First sentence.\nSecond sentence.”', '‘Don’t go. Stay here.’']) {
        const expected = raw.slice(1, -1);
        for (const word of raw.includes('\n') ? ['First', 'Second'] : ['Don’t', 'Stay']) {
            const result = click(raw, raw, raw.indexOf(word));
            assert.equal(result.hit?.sentence, expected);
            assert.equal(result.hit.sentenceStart, 0);
            assert.equal(result.hit.sentenceEnd, raw.length);
        }
    }
});

test('a quote cannot bridge a removed content block', () => {
    const raw = '“First. <status>hidden</status>Second.”';
    const result = click(raw, '“First. Second.”', 3, { skipTags: ['status'] });
    assert.ok(!result.hit || !result.hit.sentence.includes('Second'));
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
