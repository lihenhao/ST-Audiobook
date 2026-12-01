// The cheap "side" model that labels lines. Requests go through SillyTavern's server
// (ChatCompletionService), so local reverse proxies work without CORS. The main chat model
// and its prompt are never involved.
import { getKey, allKeys } from '../keys.js';
import { getSettings } from '../settings.js';
import { ctx, redact, sleep } from '../util.js';

// A secret id that never exists, so ST does not attach the key saved for its own custom API.
const NO_SECRET = 'st-audiobook-no-secret';

export function sideSettings() {
    return getSettings().analysis;
}

export function normalizeUrl(input) {
    let s = String(input ?? '').trim().replace(/\/+$/, '');
    s = s.replace(/\/chat\/completions$/i, '');
    if (s && !/^https?:\/\//i.test(s)) s = `http://${s}`;
    return s;
}

/** Chat Completion connection profiles saved in ST's Connection Manager. */
export function listProfiles() {
    const c = ctx();
    if (c.extensionSettings.disabledExtensions?.includes('connection-manager')) return [];
    const profiles = c.extensionSettings.connectionManager?.profiles ?? [];
    return profiles.filter(p => p?.api && c.CONNECT_API_MAP?.[p.api]?.selected === 'openai' && c.CONNECT_API_MAP[p.api].source);
}

export function useAi() {
    return sideSettings().method === 'ai';
}

/** True when labeling with the model is chosen and enough is filled in to try. */
export function sideReady() {
    const a = sideSettings();
    if (a.method !== 'ai') return false;
    if (a.source === 'profile') return listProfiles().some(p => p.id === a.profileId);
    return !!normalizeUrl(a.url) && !!a.model.trim();
}

export function sideLabel() {
    const a = sideSettings();
    if (a.method !== 'ai') return '简单模式';
    if (a.source === 'profile') return listProfiles().find(p => p.id === a.profileId)?.name ?? '未设置';
    return a.model.trim() || '未设置';
}

function customHeaders() {
    const key = getKey('side');
    return key ? JSON.stringify({ Authorization: `Bearer ${key}` }) : '';
}

async function once(messages, maxTokens, signal) {
    const a = sideSettings();
    const c = ctx();
    if (a.source === 'profile') {
        return c.ConnectionManagerRequestService.sendRequest(a.profileId, messages, maxTokens, {
            stream: false,
            signal,
            extractData: true,
            includePreset: false,
            includeInstruct: false,
        }, { temperature: 0 });
    }
    return c.ChatCompletionService.processRequest({
        stream: false,
        messages,
        model: a.model.trim(),
        chat_completion_source: 'custom',
        custom_url: normalizeUrl(a.url),
        custom_include_headers: customHeaders(),
        secret_id: NO_SECRET,
        max_tokens: maxTokens,
        temperature: 0,
    }, {}, true, signal);
}

function errorText(err) {
    return [err?.message ?? String(err), err?.cause?.message].filter(Boolean).join(': ');
}

function isRateLimit(err) {
    return /429|too many requests|rate limit/i.test(errorText(err));
}

/**
 * Sends one labeling request. Retries twice on rate limits only.
 * @param {{ role: string, content: string }[]} messages
 * @returns {Promise<{ content: string, ms: number }>}
 */
export async function complete(messages, { signal, maxTokens = 4096, timeout = 180000 } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error('timeout')), timeout);
    const forward = () => ctrl.abort(signal.reason);
    if (signal?.aborted) ctrl.abort(signal.reason);
    else signal?.addEventListener('abort', forward, { once: true });
    const t0 = Date.now();
    try {
        for (let attempt = 0; ; attempt++) {
            try {
                const res = await once(messages, maxTokens, ctrl.signal);
                return { content: String(res?.content ?? ''), ms: Date.now() - t0 };
            } catch (err) {
                if (ctrl.signal.aborted) {
                    const timedOut = !signal?.aborted;
                    throw Object.assign(new Error(timedOut ? 'timeout' : 'aborted'), { kind: timedOut ? 'timeout' : 'abort' });
                }
                if (!isRateLimit(err) || attempt >= 2) throw err;
                await sleep(4000 * (attempt + 1), ctrl.signal);
            }
        }
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', forward);
    }
}

/** Reads the model list of the custom endpoint through ST's status route. */
export async function listSideModels({ signal } = {}) {
    const a = sideSettings();
    const deadline = AbortSignal.timeout(20000);
    const res = await fetch('/api/backends/chat-completions/status', {
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        method: 'POST',
        headers: ctx().getRequestHeaders(),
        body: JSON.stringify({
            chat_completion_source: 'custom',
            custom_url: normalizeUrl(a.url),
            custom_include_headers: customHeaders(),
            secret_id: NO_SECRET,
        }),
        cache: 'no-store',
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json || json.error) throw new Error(json?.message || json?.error?.message || `HTTP ${res.status}`);
    const list = Array.isArray(json.data) ? json.data : Array.isArray(json) ? json : [];
    return list.map(m => String(m?.id ?? m ?? '')).filter(Boolean);
}

/** Turns a side-model failure into one plain Chinese sentence. */
export function describeSideError(err) {
    if (err?.kind === 'timeout' || err?.name === 'TimeoutError') return '副模型请求超时，请检查网络，或换个快一点的模型。';
    if (err?.kind === 'abort') return '已取消。';
    const msg = redact(errorText(err), allKeys());
    if (/ECONNREFUSED|Connection refused/i.test(msg)) return '连不上副模型的地址。请确认反代程序开着，地址和端口写对。这个地址是由酒馆去连的：反代和酒馆在同一台手机上时，填 127.0.0.1。';
    if (/ENOTFOUND|getaddrinfo|fetch failed|Invalid URL|ECONNRESET|ETIMEDOUT/i.test(msg)) return `连不上副模型（${msg.slice(0, 80)}）。请检查接口地址和网络。`;
    if (/Unauthorized|401|invalid.*key|api key/i.test(msg)) return '副模型拒绝了 Key（401）。请检查 Key 是否填对。';
    if (/Forbidden|403/i.test(msg)) return '副模型拒绝访问（403）。';
    if (/Not Found|404/i.test(msg)) return '找不到这个地址或模型（404）。请检查接口地址是否以 /v1 结尾，模型名是否写对。';
    if (isRateLimit(err)) return '副模型说请求太频繁或额度用完了（429），请稍后再试。';
    if (/Profile not found|Could not find profile/i.test(msg)) return '找不到选中的连接配置，请重新选择。';
    if (/Connection Manager is not available/i.test(msg)) return '酒馆的「连接配置」扩展被停用了，请改用自定义接口。';
    if (/Bad Gateway|502|503|504|Internal Server Error|500/i.test(msg)) return `副模型的服务出错了（${msg.slice(0, 60)}），请稍后再试。`;
    return `副模型出错：${msg.slice(0, 160)}`;
}
