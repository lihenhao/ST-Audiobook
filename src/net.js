import { sleep } from './util.js';

export class HttpError extends Error {
    /**
     * @param {string} message
     * @param {{ kind?: 'http'|'network'|'timeout'|'abort', status?: number, code?: string, detail?: string, body?: any }} [info]
     */
    constructor(message, info = {}) {
        super(message);
        this.name = 'HttpError';
        this.kind = info.kind ?? 'http';
        this.status = info.status ?? 0;
        this.code = info.code ?? '';
        this.detail = info.detail ?? '';
        this.body = info.body;
    }
}

async function toHttpError(res) {
    let text = '';
    try {
        text = (await res.text()).slice(0, 4000);
    } catch {
        // Body unreadable; the status is still useful.
    }
    let body;
    try {
        body = JSON.parse(text);
    } catch {
        body = undefined;
    }
    const err = body?.error;
    const detail = (typeof err === 'string' ? err : err?.message) ?? body?.message ?? body?.detail ?? (body ? '' : text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200));
    const code = (typeof err === 'object' && err?.code) || body?.code || '';
    return new HttpError(`HTTP ${res.status}`, { status: res.status, code: String(code), detail: String(detail ?? ''), body });
}

/**
 * fetch with a timeout, an optional outer abort signal and uniform errors.
 * `retries` repeats the request when the connection drops before any response arrives,
 * so pass it only for requests that are safe to send twice.
 * @param {string} url
 * @param {{ method?: string, headers?: Record<string,string>, body?: BodyInit, timeout?: number, signal?: AbortSignal, as?: 'json'|'blob'|'text', retries?: number }} [options]
 */
export async function request(url, options = {}) {
    const { retries = 0, ...once } = options;
    for (let attempt = 0; ; attempt++) {
        try {
            return await requestOnce(url, once);
        } catch (err) {
            if (err.kind !== 'network' || attempt >= retries) throw err;
            try {
                await sleep(1000 * (attempt + 1), once.signal);
            } catch {
                throw new HttpError('aborted', { kind: 'abort' });
            }
        }
    }
}

async function requestOnce(url, options) {
    const { method = 'GET', headers = {}, body, timeout = 60000, signal, as = 'json' } = options;
    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        ctrl.abort();
    }, timeout);
    const forward = () => ctrl.abort();
    if (signal?.aborted) ctrl.abort();
    else signal?.addEventListener('abort', forward, { once: true });

    try {
        const res = await fetch(url, { method, headers, body, signal: ctrl.signal, cache: 'no-store' });
        if (!res.ok) throw await toHttpError(res);
        if (as === 'blob') return { blob: await res.blob(), headers: res.headers };
        if (as === 'text') return { text: await res.text(), headers: res.headers };
        return { json: await res.json(), headers: res.headers };
    } catch (err) {
        if (err instanceof HttpError) throw err;
        if (timedOut) throw new HttpError('timeout', { kind: 'timeout' });
        if (signal?.aborted || err?.name === 'AbortError') throw new HttpError('aborted', { kind: 'abort' });
        if (err instanceof SyntaxError) throw new HttpError('bad response', { kind: 'http', detail: '返回内容不是 JSON' });
        throw new HttpError(String(err?.message ?? err), { kind: 'network' });
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', forward);
    }
}

/** Wraps a URL so the request goes through SillyTavern's /proxy/ route (needs enableCorsProxy). */
export function viaStProxy(url) {
    return `/proxy/${encodeURIComponent(url)}`;
}

export function stHeaders() {
    return { ...SillyTavern.getContext().getRequestHeaders() };
}
