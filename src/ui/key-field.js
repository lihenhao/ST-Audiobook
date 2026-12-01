import { getKey, setKey } from '../keys.js';
import { cleanKey, maskKey } from '../util.js';
import { button, field, h } from './dom.js';

export function buildKeyField(slot, placeholder, onChange) {
    const status = h('small', { class: 'stab-status', 'aria-live': 'polite' });
    const box = h('input', { class: 'text_pole stab-input masked-secret stab-secret', 'aria-label': `API Key（${slot}）`, placeholder, autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' });
    let timer;
    let revision = 0;
    let savedRevision = 0;
    let pending;
    function paint() {
        status.className = 'stab-status';
        status.textContent = getKey(slot) ? `已保存 ${maskKey(getKey(slot))}` : '还没有填写 Key';
        onChange?.();
    }
    function flush() {
        clearTimeout(timer);
        const raw = box.value;
        const id = revision;
        if (pending?.id === id) return pending.promise;
        if (!cleanKey(raw) || savedRevision === id) return Promise.resolve();
        const promise = persist(raw, id);
        pending = { id, promise };
        return promise;
    }
    async function persist(raw, id) {
        try {
            await setKey(slot, raw);
            if (revision === id) {
                savedRevision = id;
                if (document.activeElement !== box) box.value = '';
                paint();
            }
        } catch {
            if (revision === id) {
                status.className = 'stab-status stab-error';
                status.textContent = '保存失败，浏览器没有写入 Key。';
            }
            throw new Error('浏览器未能保存 Key，请检查浏览器存储。');
        } finally {
            if (pending?.id === id) pending = null;
        }
    }
    const commit = () => { void flush().catch(() => {}); };
    box.addEventListener('input', () => {
        revision++;
        clearTimeout(timer);
        status.className = 'stab-status';
        status.textContent = '将自动保存…';
        timer = setTimeout(commit, 800);
    });
    box.addEventListener('change', commit);
    box.addEventListener('blur', () => {
        if (savedRevision === revision) box.value = '';
        commit();
    });
    const wipe = button('清除', { class: 'stab-quiet', onclick: () => {
        clearTimeout(timer);
        const id = ++revision;
        box.value = '';
        const promise = persist('', id);
        pending = { id, promise };
        void promise.catch(() => {});
    } });
    paint();
    return { el: field('API Key', h('div', null, h('div', { class: 'stab-row' }, box, wipe), status), '粘贴后自动保存。Key 不会写进酒馆设置。'), flush };
}
