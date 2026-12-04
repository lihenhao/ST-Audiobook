import { complete, describeSideError, sideConfigured } from '../analysis/side-model.js';
import { getSettings, saveSettings } from '../settings.js';
import { buildGrammarMessages, buildGrammarRepairMessages, canApplyGrammarDraft, parseGrammar, applyGrammarIssues, grammarIssueListState } from '../grammar/protocol.js';
import { ctx } from '../util.js';
import { h } from './dom.js';
import { buildAnalysisView } from './analysis-view.js';
import { openPanel, pushView } from './float.js';

function setStatus(el, text, kind = '') {
    el.textContent = text;
    el.className = `stab-grammar-status${kind ? ` stab-${kind}` : ''}`;
}

function markedText(text, issues, selected, onToggle) {
    const out = h('div', { class: 'stab-grammar-marked', 'aria-label': '带错误标记的原文' });
    let cursor = 0;
    for (let i = 0; i < issues.length; i++) {
        const issue = issues[i];
        if (issue.start > cursor) out.append(document.createTextNode(text.slice(cursor, issue.start)));
        const mark = h('mark', {
            class: selected[i] ? 'stab-grammar-mark stab-grammar-selected' : 'stab-grammar-mark stab-grammar-ignored',
            title: `${issue.why || '英语检查建议'}；点击切换是否采用`,
            role: 'button',
            tabindex: '0',
            'aria-pressed': String(!!selected[i]),
        });
        mark.textContent = issue.start === issue.end ? `＋${issue.right}` : issue.wrong;
        mark.addEventListener('click', () => onToggle(i));
        mark.addEventListener('keydown', event => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            onToggle(i);
        });
        out.append(mark);
        cursor = issue.end;
    }
    if (cursor < text.length) out.append(document.createTextNode(text.slice(cursor)));
    return out;
}

function paragraphContext(text, index) {
    const paragraphs = text.split(/\n\s*\n/);
    return paragraphs[index] ?? '';
}

function issueList(text, issues, selected, onChange, resultState, rejectedCount = 0) {
    const list = h('div', { class: 'stab-grammar-issues', 'aria-label': '英语检查建议' });
    const listState = grammarIssueListState(resultState, issues.length, rejectedCount);
    if (listState === 'pending') {
        list.append(h('p', { class: 'stab-hint' }, '等待检查结果。'));
        return list;
    }
    if (listState === 'error') {
        list.append(h('p', { class: 'stab-hint' }, '检查结果无效；未能可靠定位建议，不能视为无错误。'));
        return list;
    }
    if (listState === 'clean') {
        list.append(h('p', { class: 'stab-hint' }, '未发现明确的语法、用词或拼写错误。'));
        return list;
    }
    if (rejectedCount) list.append(h('p', { class: 'stab-hint' }, `另有 ${rejectedCount} 处建议无法可靠定位，已忽略。`));

    const groups = new Map();
    for (let i = 0; i < issues.length; i++) {
        const paragraph = text.slice(0, issues[i].start).split(/\n\s*\n/).length - 1;
        if (!groups.has(paragraph)) groups.set(paragraph, []);
        groups.get(paragraph).push(i);
    }
    for (const [paragraph, indices] of groups) {
        const context = paragraphContext(text, paragraph).trim();
        const entries = h('div', { class: 'stab-grammar-issues' });
        for (const i of indices) {
            const issue = issues[i];
            const checkbox = h('input', { type: 'checkbox', checked: selected[i], 'aria-label': `采用第 ${i + 1} 条建议` });
            checkbox.addEventListener('change', () => onChange(i, checkbox.checked));
            entries.append(h('label', { class: 'stab-grammar-issue' },
                checkbox,
                h('span', { class: 'stab-grammar-issue-change' }, issue.wrong || '（插入）', ' → ', issue.right || '（删除）'),
                h('small', { class: 'stab-grammar-issue-why' }, `${issue.level === 'minor' ? '标点/格式' : '语法/用词'} · ${issue.why || '建议检查这处表达。'}`),
            ));
        }
        list.append(h('section', { class: 'stab-grammar-paragraph-group' },
            h('p', { class: 'stab-hint' }, `段落 ${paragraph + 1}：${context || '（空段落）'}`),
            entries,
        ));
    }
    return list;
}

/** Opens the pre-send English review for the current SillyTavern draft. */
export async function openGrammarReview() {
    const draft = document.getElementById('send_textarea');
    const Popup = ctx().Popup;
    const POPUP_TYPE = ctx().POPUP_TYPE;
    if (!draft || !Popup || !POPUP_TYPE) return;
    if (!sideConfigured()) {
        globalThis.toastr?.info?.('请先配置副模型，再检查英语。已打开副模型设置。', '有声书', { escapeHtml: true });
        const view = buildAnalysisView();
        openPanel();
        pushView(view.title, view.el, view.onLeave);
        return;
    }

    const originalDraft = draft.value;
    const sourceChatId = ctx().getCurrentChatId?.();
    const editor = h('textarea', { class: 'stab-grammar-editor', rows: 5, spellcheck: true, 'aria-label': '待检查的英语草稿', value: originalDraft });
    const marked = h('div', { class: 'stab-grammar-marked-wrap' });
    const issuesBox = h('div', { class: 'stab-grammar-results' });
    const preview = h('div', { class: 'stab-grammar-preview', 'aria-label': '采用所选建议后的草稿预览' });
    const status = h('small', { class: 'stab-grammar-status', 'aria-live': 'polite' });
    const ignoreFormattingCheckbox = h('input', {
        type: 'checkbox',
        checked: getSettings().grammar?.ignoreFormatting !== false,
        'aria-label': '忽略标点和格式建议',
    });
    const ignoreFormattingLabel = h('label', { class: 'stab-grammar-formatting-option' }, ignoreFormattingCheckbox, ' 忽略标点和格式');
    const pendingText = h('p', { 'aria-live': 'polite', style: { margin: '0', fontSize: '1.1em', fontWeight: '600' } }, '正在检查… 已用 0 秒');
    let checkButton, selectAllButton, applyButton, overlayCancelButton;
    const pendingOverlay = h('div', { class: 'stab-grammar-pending-overlay', hidden: true, style: {
        position: 'relative', inset: 'auto', zIndex: 'auto', display: 'none', alignItems: 'center', justifyContent: 'center', flexDirection: 'column', gap: '12px',
        maxWidth: '420px', margin: '12px auto', padding: '18px', border: '1px solid var(--SmartThemeBorderColor, #777)',
        borderRadius: '8px', background: 'var(--SmartThemeBlurTintColor, rgba(0, 0, 0, 0.12))', textAlign: 'center',
    } });
    overlayCancelButton = h('button', { type: 'button', class: 'menu_button', onclick: () => cancelCheck() }, '取消检查');
    pendingOverlay.append(pendingText, overlayCancelButton);
    const controls = h('div', { class: 'stab-grammar-controls', style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
        checkButton = h('button', { type: 'button', class: 'menu_button', onclick: () => void check() }, '检查'),
        selectAllButton = h('button', { type: 'button', class: 'menu_button', onclick: () => {
            if (!hasCurrentResult()) return;
            selected = issues.map(() => true);
            render();
        } }, '全部采用'),
        applyButton = h('button', { type: 'button', class: 'menu_button', onclick: () => apply() }, '应用所选修改到输入框'),
    );
    const content = h('div', { class: 'stab-grammar-view', style: { position: 'relative' } },
        status,
        pendingOverlay,
        ignoreFormattingLabel,
        controls,
        h('label', { class: 'stab-field-label' }, '原文（可直接修改后重新检查）'), editor,
        h('div', { class: 'stab-grammar-section-title' }, '原文标记（点击标记可切换是否采用）'), marked,
        h('div', { class: 'stab-grammar-section-title' }, '修改建议'), issuesBox,
        h('div', { class: 'stab-grammar-section-title' }, '应用所选后的预览'), preview,
    );
    // Keep button keyboard activation native while avoiding the host Popup's Enter/Escape result path.
    controls.addEventListener('keydown', event => {
        if (event.target instanceof HTMLButtonElement && (event.key === 'Enter' || event.key === ' ')) event.stopPropagation();
    });

    let popup;
    let original = originalDraft;
    let issues = [];
    let rejectedCount = 0;
    let selected = [];
    let request;
    let sequence = 0;
    let checkedText = null;
    let resultState = 'unchecked';
    let closed = false;
    let draftChanged = false;
    let chatChanged = false;
    let applyingDraft = false;
    let lastDraftValue = draft.value;
    let chatListener;

    function hasCurrentResult() {
        return !closed && !draftChanged && !chatChanged && checkedText !== null
            && editor.value === checkedText && editor.value === original;
    }

    const render = () => {
        const current = editor.value;
        const currentResult = hasCurrentResult();
        const activeIssues = currentResult ? issues : [];
        const activeSelection = currentResult ? selected : [];
        const toggle = index => {
            if (!currentResult) return;
            selected[index] = !selected[index];
            render();
        };
        marked.replaceChildren(markedText(current, activeIssues, activeSelection, toggle));
        issuesBox.replaceChildren(issueList(current, activeIssues, activeSelection, (i, value) => {
            if (!currentResult) return;
            selected[i] = value;
            render();
        }, currentResult ? 'checked' : resultState, currentResult ? rejectedCount : 0));
        const chosen = currentResult ? activeIssues.filter((_, i) => activeSelection[i]) : [];
        preview.replaceChildren(document.createTextNode(currentResult ? applyGrammarIssues(current, chosen) : current));
        selectAllButton.disabled = !currentResult || !issues.length;
        applyButton.disabled = !currentResult || (rejectedCount > 0 && !activeIssues.length);
    };

    const detachChatListener = () => {
        if (!chatListener) return;
        const { source, type, handler } = chatListener;
        source.off?.(type, handler);
        source.removeListener?.(type, handler);
        chatListener = null;
    };
    const cancelForScopeChange = message => {
        if (closed) return;
        sequence++;
        request?.abort();
        request = null;
        hidePendingOverlay();
        checkedText = null;
        resultState = 'error';
        issues = [];
        selected = [];
        render();
        setStatus(status, message, 'error');
    };
    const onDraftChange = () => {
        if (applyingDraft || draft.value === lastDraftValue) return;
        lastDraftValue = draft.value;
        draftChanged = true;
        cancelForScopeChange('输入框草稿已更改；当前检查已取消，不能覆盖新草稿。');
    };
    const close = () => {
        if (closed) return;
        closed = true;
        sequence++;
        request?.abort();
        request = null;
        hidePendingOverlay();
        detachChatListener();
        draft.removeEventListener('input', onDraftChange);
        draft.removeEventListener('change', onDraftChange);
    };

    let pendingTimer = null;
    let pendingStartedAt = 0;

    function hidePendingOverlay() {
        clearInterval(pendingTimer);
        pendingTimer = null;
        pendingOverlay.hidden = true;
        pendingOverlay.style.display = 'none';
    }

    const showPendingOverlay = () => {
        clearInterval(pendingTimer);
        pendingStartedAt = Date.now();
        const update = () => {
            pendingText.textContent = `正在检查… 已用 ${Math.floor((Date.now() - pendingStartedAt) / 1000)} 秒`;
        };
        update();
        pendingOverlay.hidden = false;
        pendingOverlay.style.display = 'flex';
        pendingTimer = setInterval(update, 1000);
    };

    const cancelCheck = () => {
        if (!request) return;
        sequence++;
        request.abort();
        request = null;
        hidePendingOverlay();
        checkedText = null;
        resultState = 'error';
        issues = [];
        rejectedCount = 0;
        selected = [];
        render();
        setStatus(status, '检查已取消。');
    };

    const check = async () => {
        const text = editor.value;
        original = text;
        checkedText = null;
        resultState = 'pending';
        issues = [];
        rejectedCount = 0;
        selected = [];
        render();
        request?.abort();
        const run = new AbortController();
        request = run;
        const token = ++sequence;
        if (!text.trim()) {
            request = null;
            resultState = 'unchecked';
            render();
            setStatus(status, '请输入要检查的英语。');
            return;
        }
        if (closed || draftChanged || chatChanged) {
            setStatus(status, '输入框草稿或聊天已变化；请关闭此窗口并重新打开审核。', 'error');
            return;
        }
        const ignoreFormatting = ignoreFormattingCheckbox.checked;
        const parserOptions = { ignoreFormatting };
        setStatus(status, '正在检查…');
        showPendingOverlay();
        try {
            let result = await complete(buildGrammarMessages(text, { ignoreFormatting }), { signal: run.signal, maxTokens: 1800, timeout: 90000 });
            if (run.signal.aborted || token !== sequence || closed || draftChanged || chatChanged || editor.value !== text) return;
            let parsed = parseGrammar(result.content, text, parserOptions);
            if (!parsed) {
                result = await complete(buildGrammarRepairMessages(text, result.content, { ignoreFormatting }), { signal: run.signal, maxTokens: 1800, timeout: 90000 });
                if (run.signal.aborted || token !== sequence || closed || draftChanged || chatChanged || editor.value !== text) return;
                parsed = parseGrammar(result.content, text, parserOptions);
            }
            if (!parsed) throw new Error('副模型返回的批改格式无法识别。');
            if (ctx().getCurrentChatId?.() !== sourceChatId) {
                chatChanged = true;
                resultState = 'error';
                render();
                setStatus(status, '当前聊天已切换，旧草稿不会应用到新聊天。', 'error');
                return;
            }
            checkedText = text;
            resultState = 'checked';
            checkButton.textContent = '重新检查';
            issues = parsed.issues;
            rejectedCount = parsed.rejectedCount;
            selected = issues.map(() => true);
            render();
            if (!issues.length && rejectedCount) {
                setStatus(status, `检查结果无法可靠定位任何建议（${rejectedCount} 处已忽略）；不能视为无错误。`, 'error');
            } else if (issues.length && rejectedCount) {
                setStatus(status, `发现 ${issues.length} 处建议；另有 ${rejectedCount} 处无法可靠定位。`, 'error');
            } else {
                setStatus(status, issues.length ? `发现 ${issues.length} 处建议；默认全部勾选，可逐条取消。` : '未发现明确错误。');
            }
        } catch (err) {
            if (run.signal.aborted || token !== sequence || closed) return;
            resultState = 'error';
            render();
            setStatus(status, err?.kind ? describeSideError(err) : String(err?.message ?? err), 'error');
        } finally {
            if (request === run) request = null;
            if (token === sequence) hidePendingOverlay();
        }
    };
    editor.addEventListener('input', () => {
        sequence++;
        request?.abort();
        request = null;
        hidePendingOverlay();
        checkedText = null;
        resultState = 'unchecked';
        issues = [];
        selected = [];
        render();
        setStatus(status, '草稿已修改，请重新检查。');
    });

    ignoreFormattingCheckbox.addEventListener('change', () => {
        const grammar = getSettings().grammar ??= {};
        grammar.ignoreFormatting = ignoreFormattingCheckbox.checked;
        saveSettings();
        sequence++;
        request?.abort();
        request = null;
        hidePendingOverlay();
        checkedText = null;
        resultState = 'unchecked';
        issues = [];
        rejectedCount = 0;
        selected = [];
        render();
        setStatus(status, '标点和格式偏好已保存；检查结果已清除，请重新检查。');
    });

    const apply = () => {
        if (!canApplyGrammarDraft({
            draft: draft.value,
            expectedDraft: originalDraft,
            editor: editor.value,
            checkedText,
            chatId: ctx().getCurrentChatId?.(),
            expectedChatId: sourceChatId,
            scopeValid: !closed && !draftChanged && !chatChanged,
        }) || !hasCurrentResult()) {
            setStatus(status, '原稿、聊天或检查结果已经变化。没有覆盖输入框；请重新检查当前草稿。', 'error');
            return;
        }
        const chosen = issues.filter((_, i) => selected[i]);
        applyingDraft = true;
        try {
            draft.value = applyGrammarIssues(checkedText, chosen);
            draft.dispatchEvent(new Event('input', { bubbles: true }));
            lastDraftValue = draft.value;
        } finally {
            applyingDraft = false;
        }
        void popup.complete(1);
    };

    popup = new Popup(content, POPUP_TYPE.TEXT, '', {
        okButton: false,
        cancelButton: '关闭',
        wide: true,
        large: true,
        leftAlign: true,
        allowVerticalScrolling: true,
        onOpen: () => {
            draft.addEventListener('input', onDraftChange);
            draft.addEventListener('change', onDraftChange);
            const c = ctx();
            const source = c.eventSource;
            const type = c.eventTypes?.CHAT_CHANGED;
            if (source && type) {
                const handler = () => {
                    chatChanged = true;
                    cancelForScopeChange('聊天已切换；当前检查已取消，不能应用到新聊天。');
                };
                source.on(type, handler);
                chatListener = { source, type, handler };
            }
            void check();
        },
        onClose: close,
    });
    render();
    await popup.show();
}
