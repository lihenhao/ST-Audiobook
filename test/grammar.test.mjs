import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { applyGrammarIssues, canApplyGrammarDraft, grammarIssueListState, parseGrammar } from '../src/grammar/protocol.js';

const issue = (fragment, right, extras = {}) => ({ fragment, right, ...extras });

test('grammar suggestions preserve exact positions and apply minimal UTF-16 edits', () => {
    const source = 'I has 😀 apples.';
    const reply = JSON.stringify({ issues: [
        { start: 2, end: 5, wrong: 'has', right: 'have', level: 'major', why: '主语和动词需要一致。' },
        { start: 9, end: 9, wrong: '', right: 'red ', level: 'minor', why: '补充缺失的形容词。' },
    ] });
    const parsed = parseGrammar(reply, source);
    assert.equal(parsed.issues.length, 2);
    assert.equal(parsed.rejectedCount, 0);
    assert.equal(parsed.corrected, 'I have 😀 red apples.');
    assert.equal(applyGrammarIssues(source, [parsed.issues[0]]), 'I have 😀 apples.');
});

test('fragment suggestions resolve exact context, insertions and valid legacy offsets', () => {
    const source = 'I has apples. I has oranges.';
    const parsed = parseGrammar(JSON.stringify({ issues: [
        issue('has', 'have', { before: 'I ', after: ' apples.', category: 'grammar' }),
        { start: 16, end: 19, wrong: 'has', right: 'have', level: 'major' },
        issue('', 'really ', { before: '', after: 'I has apples.', category: 'wording' }),
    ] }), source);
    assert.deepEqual(parsed.issues.map(({ wrong, right }) => ({ wrong, right })), [
        { wrong: '', right: 'really ' },
        { wrong: 's', right: 've' },
        { wrong: 's', right: 've' },
    ]);
    assert.equal(parsed.corrected, 'really I have apples. I have oranges.');
    assert.equal(parsed.rejectedCount, 0);
});

test('grammar parser keeps locatable edits and counts unlocatable or overlapping suggestions', () => {
    const source = 'I has apples.';
    const parsed = parseGrammar(JSON.stringify({ issues: [
        issue('has', 'have', { before: 'I ', after: ' apples.', category: 'grammar' }),
        issue('missing', 'present', { category: 'spelling' }),
        { start: 3, end: 6, wrong: 'as ', right: 'are ', level: 'major' },
        null,
    ] }), source);
    assert.equal(parsed.issues.length, 1);
    assert.equal(parsed.corrected, 'I have apples.');
    assert.equal(parsed.rejectedCount, 3);

    const whollyInvalid = parseGrammar(JSON.stringify({ issues: [issue('not present', 'fixed', { category: 'grammar' })] }), source);
    assert.deepEqual(whollyInvalid.issues, []);
    assert.equal(whollyInvalid.rejectedCount, 1);
    assert.equal(grammarIssueListState('checked', 0, whollyInvalid.rejectedCount), 'error');
});

test('grammar parser rejects malformed responses and malformed UTF-16 offsets', () => {
    const source = '😀 I has apples.';
    assert.equal(parseGrammar('not JSON', source), null);
    assert.equal(parseGrammar('{"issues":null}', source), null);
    assert.equal(parseGrammar(JSON.stringify({ issues: [
        { start: 1, end: 2, wrong: source.slice(1, 2), right: 'x' },
        { start: '4', end: 7, wrong: 'has', right: 'have' },
        issue('has', 'have', { before: 3, category: 'grammar' }),
    ] }), source).rejectedCount, 3);
    assert.deepEqual(parseGrammar('{"issues":[]}', source), { corrected: source, issues: [], rejectedCount: 0 });
});

test('grammar parser ignores punctuation and typography even when labeled major', () => {
    const source = 'I like “color”.';
    const parsed = parseGrammar(JSON.stringify({ issues: [
        issue('“', '"', { category: 'grammar', level: 'major' }),
        issue('.', '!', { category: 'grammar', level: 'major' }),
        issue('color', 'colour', { category: 'grammar', level: 'major' }),
    ] }), source);
    assert.equal(parsed.issues.length, 1);
    assert.equal(parsed.corrected, 'I like “colour”.');

    const typographyOnly = parseGrammar(JSON.stringify({ issues: [
        issue('“', '"', { category: 'grammar', level: 'major' }),
    ] }), source);
    assert.equal(typographyOnly.issues.length, 0);
    assert.equal(typographyOnly.rejectedCount, 0);
    assert.equal(typographyOnly.corrected, source);
});

test('grammar parser retains grammar-significant apostrophes when formatting is ignored', () => {
    const source = 'Its fine, dont worry.';
    const parsed = parseGrammar(JSON.stringify({ issues: [
        issue('Its', "It's", { category: 'grammar', level: 'major' }),
        issue('dont', "don't", { category: 'formatting', level: 'minor' }),
    ] }), source);
    assert.deepEqual(parsed.issues.map(({ wrong, right }) => [wrong, right]), [
        ['', "'"], ['', "'"],
    ]);
    assert.equal(parsed.corrected, "It's fine, don't worry.");

    const curlyTypography = parseGrammar(JSON.stringify({ issues: [
        issue('don’t', "don't", { category: 'formatting', level: 'minor' }),
    ] }), 'don’t stop');
    assert.equal(curlyTypography.issues.length, 0);
});

test('formatting preferences reveal formatting edits only when enabled', () => {
    const reply = JSON.stringify({ issues: [issue(',', ';', { category: 'formatting', level: 'minor' })] });
    assert.equal(parseGrammar(reply, 'Hello, world.', { ignoreFormatting: true }).issues.length, 0);
    assert.equal(parseGrammar(reply, 'Hello, world.', { ignoreFormatting: false }).corrected, 'Hello; world.');
});

test('grammar result list distinguishes unchecked, pending, failed and verified clean results', () => {
    assert.equal(grammarIssueListState('unchecked', 0), 'pending');
    assert.equal(grammarIssueListState('pending', 0), 'pending');
    assert.equal(grammarIssueListState('error', 0), 'error');
    assert.equal(grammarIssueListState('checked', 0), 'clean');
    assert.equal(grammarIssueListState('checked', 1), 'issues');
    assert.equal(grammarIssueListState('checked', 0, 1), 'error');
});

test('grammar check can only apply to the unchanged draft, editor result, and chat', () => {
    const args = { draft: 'I has apples.', expectedDraft: 'I has apples.', editor: 'I has apples.', checkedText: 'I has apples.', chatId: 'chat-a', expectedChatId: 'chat-a' };
    assert.equal(canApplyGrammarDraft(args), true);
    assert.equal(canApplyGrammarDraft({ ...args, draft: 'new draft' }), false);
    assert.equal(canApplyGrammarDraft({ ...args, editor: 'edited after review' }), false);
    assert.equal(canApplyGrammarDraft({ ...args, checkedText: null }), false);
    assert.equal(canApplyGrammarDraft({ ...args, chatId: 'chat-b' }), false);
});

class MockNode {
    constructor(tagName = '#text', text = '') {
        this.tagName = String(tagName).toUpperCase();
        this._text = text;
        this.children = [];
        this.parentNode = null;
        this.attributes = {};
        this.style = {};
        this.listeners = new Map();
        this.hidden = false;
        this.disabled = false;
    }
    append(...nodes) {
        for (const node of nodes) {
            this.children.push(node);
            node.parentNode = this;
        }
    }
    replaceChildren(...nodes) {
        this.children = [];
        this._text = '';
        this.append(...nodes);
    }
    addEventListener(type, listener) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(listener);
    }
    removeEventListener(type, listener) {
        this.listeners.set(type, (this.listeners.get(type) ?? []).filter(fn => fn !== listener));
    }
    dispatchEvent(event) {
        const e = { ...event, target: this, preventDefault() {}, stopPropagation() {} };
        for (const listener of this.listeners.get(e.type) ?? []) listener(e);
        return true;
    }
    click() { this.dispatchEvent({ type: 'click' }); }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    getAttribute(name) { return this.attributes[name] ?? null; }
    get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
    set textContent(value) { this._text = String(value); this.children = []; }
}

class MockElement extends MockNode {}
class MockPopup {
    static instances = [];
    constructor(content, type, title, options) {
        Object.assign(this, { content, type, title, options });
        MockPopup.instances.push(this);
    }
    show() { this.options.onOpen(); return Promise.resolve(); }
    complete(result) { this.completedResult = result; this.options.onClose?.(); }
}

const find = (root, predicate) => {
    if (predicate(root)) return root;
    for (const child of root.children) {
        const result = find(child, predicate);
        if (result) return result;
    }
    return null;
};
const waitForUi = () => new Promise(resolve => setImmediate(resolve));

async function loadGrammarView() {
    const source = readFileSync(new URL('../src/ui/grammar-view.js', import.meta.url), 'utf8')
        .replace(/^import .*;\r?\n/gm, '');
    const prelude = `
        const { complete, describeSideError, sideConfigured } = globalThis.__grammarTestDeps;
        const { getSettings, saveSettings } = globalThis.__grammarTestDeps;
        const { buildGrammarMessages, buildGrammarRepairMessages, canApplyGrammarDraft, parseGrammar, applyGrammarIssues, grammarIssueListState } = globalThis.__grammarTestDeps;
        const { ctx } = globalThis.__grammarTestDeps;
        const { h } = globalThis.__grammarTestDeps;
        const { buildAnalysisView } = globalThis.__grammarTestDeps;
        const { openPanel, pushView } = globalThis.__grammarTestDeps;
    `;
    const encoded = Buffer.from(prelude + source).toString('base64');
    return import(`data:text/javascript;base64,${encoded}#${Date.now()}-${Math.random()}`);
}

function installGrammarUiDeps(settingsContext) {
    globalThis.__grammarTestDeps = {
        complete: (messages, options) => globalThis.__grammarTestDeps.completeImpl(messages, options),
        completeImpl: (messages, options) => settingsContext.ChatCompletionService.processRequest(messages, {}, true, options?.signal),
        describeSideError: err => String(err?.message ?? err),
        sideConfigured: () => true,
        getSettings: () => settingsContext.extensionSettings.st_audiobook,
        saveSettings: () => settingsContext.saveSettingsDebounced(),
        buildGrammarMessages: (text, options) => [{ role: 'user', content: `${text}:${options.ignoreFormatting}` }],
        buildGrammarRepairMessages: () => [],
        canApplyGrammarDraft,
        parseGrammar,
        applyGrammarIssues,
        grammarIssueListState,
        ctx: () => settingsContext,
        h: (tag, props, ...children) => {
            const el = document.createElement(tag);
            for (const [key, value] of Object.entries(props ?? {})) {
                if (key === 'class') el.className = value;
                else if (key === 'style') Object.assign(el.style, value);
                else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2).toLowerCase(), value);
                else if (['value', 'checked', 'selected', 'disabled'].includes(key)) el[key] = value;
                else if (value !== null && value !== undefined && value !== false) el.setAttribute(key, value === true ? '' : String(value));
            }
            for (const child of children.flat(Infinity)) {
                if (child === null || child === undefined || child === false) continue;
                el.append(child instanceof Node ? child : document.createTextNode(String(child)));
            }
            return el;
        },
        buildAnalysisView: () => ({ title: 'settings', el: new MockElement('div') }),
        openPanel() {},
        pushView() {},
    };
}

test('grammar review UI starts cleanly, shows pending, applies a successful suggestion', async () => {
    let answer;
    const draft = new MockElement('textarea');
    draft.value = 'I has apples.';
    const settingsContext = {
        extensionSettings: {},
        Popup: MockPopup,
        POPUP_TYPE: { TEXT: 1 },
        getCurrentChatId: () => 'chat-ui',
        saveSettingsDebounced() {},
        ChatCompletionService: { processRequest: () => new Promise(resolve => { answer = resolve; }) },
    };
    globalThis.Node = MockNode;
    globalThis.HTMLButtonElement = MockElement;
    globalThis.document = {
        body: new MockElement('body'),
        createElement: tag => new MockElement(tag),
        createTextNode: text => new MockNode('#text', String(text)),
        getElementById: id => id === 'send_textarea' ? draft : null,
    };
    globalThis.SillyTavern = { getContext: () => settingsContext };
    installGrammarUiDeps(settingsContext);
    const { initSettings } = await import('../src/settings.js');
    initSettings();
    const { openGrammarReview } = await loadGrammarView();

    await openGrammarReview();
    await waitForUi();
    const popup = MockPopup.instances.at(-1);
    const status = find(popup.content, node => node.className === 'stab-grammar-status');
    const pending = find(popup.content, node => node.className === 'stab-grammar-pending-overlay');
    assert.equal(status.textContent, '正在检查…');
    assert.equal(pending.hidden, false);
    assert.equal(find(popup.content, node => node.tagName === 'BUTTON' && node.textContent === '检查') !== null, true);

    answer({ content: JSON.stringify({ issues: [issue('has', 'have', { before: 'I ', after: ' apples.', category: 'grammar' })] }) });
    await waitForUi();
    assert.equal(pending.hidden, true);
    assert.equal(status.textContent, '发现 1 处建议；默认全部勾选，可逐条取消。');
    assert.ok(find(popup.content, node => node.tagName === 'BUTTON' && node.textContent === '重新检查'));
    const apply = find(popup.content, node => node.tagName === 'BUTTON' && node.textContent === '应用所选修改到输入框');
    apply.click();
    assert.equal(draft.value, 'I have apples.');
    assert.equal(status.textContent, '发现 1 处建议；默认全部勾选，可逐条取消。');
    assert.equal(popup.completedResult, 1);
});

test('grammar review cancellation clears its pending indicator and formatting preference persists', async () => {
    let abortCount = 0;
    const draft = new MockElement('textarea');
    draft.value = 'Hello, world.';
    let saved = 0;
    const settingsContext = {
        extensionSettings: {},
        Popup: MockPopup,
        POPUP_TYPE: { TEXT: 1 },
        getCurrentChatId: () => 'chat-cancel',
        saveSettingsDebounced() { saved++; },
        ChatCompletionService: { processRequest: (_payload, _options, _quiet, signal) => new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => { abortCount++; reject(new Error('aborted')); }, { once: true });
        }) },
    };
    document.getElementById = id => id === 'send_textarea' ? draft : null;
    SillyTavern.getContext = () => settingsContext;
    installGrammarUiDeps(settingsContext);
    const { initSettings, getSettings } = await import('../src/settings.js');
    initSettings();
    const { openGrammarReview } = await loadGrammarView();

    await openGrammarReview();
    await waitForUi();
    const popup = MockPopup.instances.at(-1);
    const pending = find(popup.content, node => node.className === 'stab-grammar-pending-overlay');
    find(popup.content, node => node.tagName === 'BUTTON' && node.textContent === '取消检查').click();
    await waitForUi();
    assert.equal(abortCount, 1);
    assert.equal(pending.hidden, true);
    assert.equal(find(popup.content, node => node.className === 'stab-grammar-status').textContent, '检查已取消。');

    await openGrammarReview();
    await waitForUi();
    const preference = find(MockPopup.instances.at(-1).content, node => node.tagName === 'INPUT' && node.getAttribute('aria-label') === '忽略标点和格式建议');
    preference.checked = false;
    preference.dispatchEvent({ type: 'change' });
    await waitForUi();
    assert.equal(getSettings().reading.ignorePunctuation, false);
    assert.ok(saved > 0);
    assert.equal(find(MockPopup.instances.at(-1).content, node => node.className === 'stab-grammar-status').textContent, '标点和格式偏好已保存；检查结果已清除，请重新检查。');
});
