/**
 * Small element factory. Strings become text nodes, so untrusted data is never parsed as HTML.
 * @param {string} tag
 * @param {Record<string, any>|null} [props]
 * @param {...any} children
 * @returns {HTMLElement}
 */
export function h(tag, props, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props ?? {})) {
        if (v === null || v === undefined || v === false) continue;
        if (k === 'class') el.className = Array.isArray(v) ? v.filter(Boolean).join(' ') : v;
        else if (k === 'dataset') Object.assign(el.dataset, v);
        else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
        else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
        else if (k === 'value' || k === 'checked' || k === 'selected' || k === 'disabled') el[k] = v;
        else el.setAttribute(k, v === true ? '' : String(v));
    }
    append(el, children);
    return el;
}

function append(el, children) {
    for (const c of children) {
        if (c === null || c === undefined || c === false) continue;
        if (Array.isArray(c)) append(el, c);
        else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
}

export function icon(name, extra = '') {
    return h('i', { class: `fa-solid ${name} ${extra}`.trim(), 'aria-hidden': 'true' });
}

export function button(label, props = {}, iconName = '') {
    const { class: cls, ...rest } = props;
    return h('button', { type: 'button', ...rest, class: ['menu_button', 'stab-btn', cls] },
        iconName ? icon(iconName) : null,
        label ? h('span', null, label) : null,
    );
}

export function field(label, control, hint) {
    return h('div', { class: 'stab-field' },
        h('div', { class: 'stab-field-label' }, label),
        control,
        hint ? h('small', { class: 'stab-hint' }, hint) : null,
    );
}

export function clear(el) {
    while (el.firstChild) el.firstChild.remove();
    return el;
}
