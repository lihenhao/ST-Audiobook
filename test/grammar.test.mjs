import assert from 'node:assert/strict';
import test from 'node:test';
import { applyGrammarIssues, canApplyGrammarDraft, grammarIssueListState, parseGrammar } from '../src/grammar/protocol.js';

test('grammar suggestions validate exact UTF-16 positions and apply selected edits', () => {
    const source = 'I has 😀 apples.';
    const reply = JSON.stringify({ issues: [
        { start: 2, end: 5, wrong: 'has', right: 'have', level: 'major', why: '主语和动词需要一致。' },
        { start: 9, end: 9, wrong: '', right: 'red ', level: 'minor', why: '补充缺失的形容词。' },
    ] });
    const parsed = parseGrammar(reply, source);
    assert.equal(parsed.issues.length, 2);
    assert.equal(parsed.corrected, 'I have 😀 red apples.');
    assert.equal(applyGrammarIssues(source, [parsed.issues[0]]), 'I have 😀 apples.');
});

test('grammar parser rejects malformed edits instead of reporting a false clean result', () => {
    const source = 'I has apples.';
    const malformed = [
        { start: '2', end: 5, wrong: 'has', right: 'have' },
        { start: 2.5, end: 5, wrong: 'has', right: 'have' },
        { start: 2, end: 5, wrong: 'bad', right: 'have' },
        { start: 99, end: 99, wrong: '', right: 'x' },
        null,
    ];
    for (const issue of malformed) {
        assert.equal(parseGrammar(JSON.stringify({ issues: [issue] }), source), null);
    }
    assert.equal(parseGrammar(JSON.stringify({ issues: [
        { start: 2, end: 5, wrong: 'has', right: 'have' },
        { start: 3, end: 6, wrong: 'as ', right: 'are ' },
    ] }), source), null);
    assert.equal(parseGrammar('not JSON', source), null);
    assert.deepEqual(parseGrammar('{"issues":[]}', source), { corrected: source, issues: [] });
});

test('grammar parser requires UTF-16 boundaries and minimalizes common edit edges', () => {
    const source = '😀 color';
    assert.equal(parseGrammar(JSON.stringify({ issues: [
        { start: 1, end: 2, wrong: source.slice(1, 2), right: 'x' },
    ] }), source), null);

    const parsed = parseGrammar(JSON.stringify({ issues: [
        { start: 3, end: 8, wrong: 'color', right: 'colour' },
    ] }), source);
    assert.deepEqual(parsed.issues.map(({ start, end, wrong, right }) => ({ start, end, wrong, right })), [
        { start: 7, end: 7, wrong: '', right: 'u' },
    ]);
    assert.equal(parsed.corrected, '😀 colour');
});

test('grammar result list distinguishes unchecked, pending, failed and verified clean results', () => {
    assert.equal(grammarIssueListState('unchecked', 0), 'pending');
    assert.equal(grammarIssueListState('pending', 0), 'pending');
    assert.equal(grammarIssueListState('error', 0), 'error');
    assert.equal(grammarIssueListState('checked', 0), 'clean');
    assert.equal(grammarIssueListState('checked', 1), 'issues');
});

test('grammar check can only apply to the unchanged draft, editor result, and chat', () => {
    const args = { draft: 'I has apples.', expectedDraft: 'I has apples.', editor: 'I has apples.', checkedText: 'I has apples.', chatId: 'chat-a', expectedChatId: 'chat-a' };
    assert.equal(canApplyGrammarDraft(args), true);
    assert.equal(canApplyGrammarDraft({ ...args, draft: 'new draft' }), false);
    assert.equal(canApplyGrammarDraft({ ...args, editor: 'edited after review' }), false);
    assert.equal(canApplyGrammarDraft({ ...args, checkedText: null }), false);
    assert.equal(canApplyGrammarDraft({ ...args, chatId: 'chat-b' }), false);
});

test('grammar parser rejects wrong, overlapping, and out-of-range suggestions', () => {
    const source = 'I has apples.';
    const reply = JSON.stringify({ issues: [
        { start: 2, end: 5, wrong: 'bad', right: 'have', why: 'invalid' },
        { start: 2, end: 5, wrong: 'has', right: 'have', why: 'valid' },
        { start: 3, end: 6, wrong: 'as ', right: 'are ', why: 'overlap' },
        { start: 99, end: 99, wrong: '', right: 'x', why: 'out' },
    ] });
    assert.equal(parseGrammar(reply, source), null);
});
