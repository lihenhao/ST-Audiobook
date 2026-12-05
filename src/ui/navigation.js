// A private field is added to object states; non-object states are wrapped and restored verbatim.
const STATE_KEY = '__stAudiobookOverlayNavigation';
const OWNER = 'ST-Audiobook/overlay-navigation/v1';

/**
 * Manage one overlay's history without patching the host's History methods.
 *
 * enter(): number — open at depth 1 (or return the existing depth).
 * push(): number — synchronously reserve the next depth; returns 0 when closed.
 * back(): number — return the requested target depth; onBack(targetDepth) is delivered
 *   on popstate, or synchronously when History is unavailable. At 0, onClose() fires.
 * close(): number — return 0 and call onClose() immediately, once per open session;
 *   asynchronously unwind the currently owned entries with history.go(-ownedDepth).
 * dispose(): void — close, finish any pending cleanup, then remove the listener.
 * depth: number — the requested depth, including back() requests not yet traversed.
 *
 * onBack receives an absolute positive depth, never a decrement or a view count.
 * enter/push update UI depth synchronously; history writes wait behind pending traversal.
 * Calls after dispose are inert. push/back while closed are inert. No-history hosts keep
 * the same interface and button navigation using local depth alone.
 *
 * The original entry is temporarily marked at depth 0, then enter pushes a same-URL
 * sentinel at depth 1. All writes omit the URL argument, preserving URL and hash.
 * Unknown states/events are left alone. Versioned marks from a previous document
 * are stripped in place on enter/popstate without callbacks or traversal. If the host
 * replaces ownership, subsequent button actions fall back to local navigation.
 * History cannot delete arbitrary entries: close returns to the original entry;
 * retired forward entries are stripped lazily, without reopening UI or auto-traversing.
 * A host that copies our token into its own pushState is indistinguishable from an
 * owned entry; hosts should retain their own state without copying this private field.
 *
 * @param {{ window?: Window, onBack?: (depth: number) => void, onClose?: () => void }} options
 */
export function createOverlayNavigation({ window: win, onBack = () => {}, onClose = () => {} } = {}) {
    const sessions = new Map();
    const tasks = [];
    let active = null;
    let pending = null;
    let pumping = false;
    let scheduled = false;
    let disposed = false;
    let listening = false;
    let history;
    try {
        history = win?.history;
        if (!['pushState', 'replaceState', 'go'].every(key => typeof history?.[key] === 'function')
            || typeof win?.addEventListener !== 'function' || typeof win?.removeEventListener !== 'function') history = null;
    } catch { history = null; }

    function state() {
        try { return history?.state; } catch { return undefined; }
    }

    function marker(value) {
        const mark = value?.[STATE_KEY];
        return mark?.owner === OWNER && typeof mark.token === 'string'
            && Number.isInteger(mark.depth) && mark.depth >= 0 ? mark : null;
    }

    function owned(value = state()) {
        const mark = marker(value);
        const session = sessions.get(mark?.token);
        return session && mark.depth <= session.maxDepth ? { session, mark } : null;
    }

    function unmark(value) {
        const mark = marker(value);
        if (!mark) return value;
        if (mark.wrapped) return mark.original;
        const result = { ...value };
        if (mark.hadPrevious) result[STATE_KEY] = mark.previous;
        else delete result[STATE_KEY];
        return result;
    }

    function marked(value, session, depth) {
        const object = value !== null && typeof value === 'object'
            && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
        const mark = { owner: OWNER, token: session.token, depth };
        if (!object) return { [STATE_KEY]: { ...mark, wrapped: true, original: value } };
        if (Object.hasOwn(value, STATE_KEY)) {
            mark.hadPrevious = true;
            mark.previous = value[STATE_KEY];
        }
        return { ...value, [STATE_KEY]: mark };
    }

    function cleanCurrent() {
        if (!marker(state())) return;
        try { history.replaceState(unmark(state()), ''); } catch { /* Restricted host; local navigation still works. */ }
    }

    function schedule() {
        if (scheduled) return;
        scheduled = true;
        queueMicrotask(() => { scheduled = false; pump(); });
    }

    function notify(session, depth) {
        if (session.closed || active !== session) return;
        session.depth = depth;
        if (depth > 0) onBack(depth);
        else finishClose(session, false);
    }

    function localBack(session, target, version) {
        if (!session.closed && session.version === version) notify(session, target);
    }

    function traverse(session, kind, delta, version) {
        pending = { session, kind, version };
        try { history.go(delta); }
        catch {
            pending = null;
            session.attached = false;
            cleanCurrent();
            if (kind === 'back') localBack(session, Math.max(0, session.depth), version);
        }
    }

    function pump() {
        if (pumping) return;
        pumping = true;
        try {
            while (!pending && tasks.length) {
                const task = tasks.shift();
                const { session } = task;
                if (task.kind === 'close') {
                    const entry = owned();
                    if (entry?.session === session) {
                        if (entry.mark.depth > 0) traverse(session, 'close', -entry.mark.depth);
                        else cleanCurrent();
                    }
                    continue;
                }
                if (session.closed) continue;
                if (task.kind === 'enter') {
                    try {
                        // Retired marks can be reached while a previous close is finishing.
                        if (marker(state()) && (!owned() || owned().session.closed)) cleanCurrent();
                        const base = state();
                        history.replaceState(marked(base, session, 0), '');
                        history.pushState(marked(base, session, 1), '');
                        session.attached = true;
                    } catch {
                        session.attached = false;
                        if (owned()?.session === session) cleanCurrent();
                    }
                    continue;
                }
                const entry = owned();
                if (!session.attached || entry?.session !== session || entry.mark.depth === 0) {
                    session.attached = false;
                    if (task.kind === 'back') localBack(session, task.depth, task.version);
                    continue;
                }
                if (task.kind === 'push') {
                    try { history.pushState(marked(unmark(state()), session, task.depth), ''); }
                    catch { session.attached = false; cleanCurrent(); }
                } else traverse(session, 'back', -1, task.version);
            }
        } finally {
            pumping = false;
            if (disposed && !pending && !tasks.length && listening) {
                win.removeEventListener('popstate', popstate);
                listening = false;
            }
        }
    }

    function finishClose(session, cleanup) {
        session.closed = true;
        session.depth = 0;
        session.version++;
        if (active === session) active = null;
        if (cleanup && history) {
            tasks.push({ kind: 'close', session });
            schedule();
        }
        onClose();
    }

    function popstate(event) {
        // Use event.state for identity: another host listener may have replaced history.state.
        const entry = owned(event.state);
        const traversal = pending;
        pending = null;
        try {
            if (!entry) {
                // A reload starts with a new token registry. Strip only this module's
                // versioned metadata; never traverse or notify UI for a previous document.
                const stale = marker(event.state);
                const current = marker(state());
                if (stale && !sessions.has(stale.token) && current?.token === stale.token
                    && current.depth === stale.depth) cleanCurrent();
                return;
            }
            const { session, mark } = entry;
            const current = owned();
            const isCurrent = current?.session === session && current.mark.depth === mark.depth;
            if (session.closed || !session.attached || active !== session) {
                // A back already in flight may land before the queued close can unwind
                // the remaining depth. Keep that mark until the close task runs.
                const awaitingClose = tasks.some(task => task.session === session && task.kind === 'close');
                if (isCurrent && !awaitingClose) cleanCurrent();
                return;
            }
            // Forward must not resurrect child views already removed by a back operation.
            if (mark.depth > session.depth) {
                if (traversal?.session === session && traversal.kind === 'back') {
                    // A newer synchronous push/back owns the UI; this is its older traversal.
                    if (traversal.version !== session.version) return;
                }
                if (isCurrent) cleanCurrent();
                return;
            }
            if (traversal?.session === session && traversal.kind === 'back'
                && traversal.version !== session.version) return;
            if (mark.depth === 0 && isCurrent) cleanCurrent();
            notify(session, mark.depth);
        } finally { schedule(); }
    }

    if (history) {
        try { win.addEventListener('popstate', popstate); listening = true; }
        catch { history = null; }
    }

    return {
        get depth() { return active?.depth ?? 0; },
        enter() {
            if (disposed) return 0;
            if (active) return active.depth;
            const token = win?.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}-${Math.random()}`;
            const session = { token, depth: 1, maxDepth: 1, version: 0, attached: false, closed: false };
            sessions.set(token, session);
            active = session;
            if (history) { tasks.push({ kind: 'enter', session }); pump(); }
            return session.depth;
        },
        push() {
            if (disposed || !active) return 0;
            const session = active;
            const depth = ++session.depth;
            session.maxDepth = Math.max(session.maxDepth, depth);
            session.version++;
            if (history) { tasks.push({ kind: 'push', session, depth }); pump(); }
            return depth;
        },
        back() {
            if (disposed || !active) return 0;
            const session = active;
            const depth = Math.max(0, session.depth - 1);
            if (session.depth === 0) return 0;
            session.depth = depth;
            const version = ++session.version;
            if (history) { tasks.push({ kind: 'back', session, depth, version }); pump(); }
            else localBack(session, depth, version);
            return depth;
        },
        close() {
            if (!disposed && active) finishClose(active, true);
            return 0;
        },
        dispose() {
            if (disposed) return;
            disposed = true;
            if (active) finishClose(active, true);
            schedule();
        },
    };
}
