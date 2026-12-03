import { getKey, allKeys } from '../keys.js';
import { getSettings } from '../settings.js';
import { ctx, redact, sleep } from '../util.js';
import { HttpError, request } from '../net.js';

// A secret id that never exists, so ST does not attach the key saved for its own custom API.
const NO_SECRET = 'st-audiobook-no-secret';

export function sideSettings() {
    return getSettings().analysis;
}

export function normalizeUrl(input) {
    let s = String(input ?? '').trim().replace(/\/+$/, '');
    s = s.replace(/\/(?:chat\/completions|models)$/i, '');
    if (s && !/^https?:\/\//i.test(s) && !s.includes('://')) {
        s = /^(?:localhost|127(?:\.\d+){3}|\[::1\]|(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.)(?=[:/]|$|\d)/i.test(s) ? `http://${s}` : `https://${s}`;
    }
    return s;
}

function baseUrl(a) {
    const value = normalizeUrl(a.url);
    try {
        const url = new URL(value);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error();
    } catch {
        throw new HttpError('地址无效', { kind: 'url' });
    }
    return value;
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

export function sideConfigured() {
    const a = sideSettings();
    if (a.source === 'profile') return listProfiles().some(p => p.id === a.profileId);
    return !!normalizeUrl(a.url) && !!a.model.trim();
}

/** True when labeling with the side model is chosen and enough is filled in to try. */
export function sideReady() {
    return useAi() && sideConfigured();
}

export function sideLabel() {
    const a = sideSettings();
    if (a.method !== 'ai') return '简单模式';
    if (a.source === 'profile') return listProfiles().find(p => p.id === a.profileId)?.name ?? '未设置';
    return a.model.trim() || '未设置';
}

function customHeaders() {
    const key = getKey('side');
    return key ? { Authorization: `Bearer ${key}` } : {};
}

async function once(messages, maxTokens, signal) {
    const a = sideSettings();
    const c = ctx();
    if (a.source === 'profile') {
        if (!c.ConnectionManagerRequestService) throw new Error('Connection Manager is not available');
        return c.ConnectionManagerRequestService.sendRequest(a.profileId, messages, maxTokens, {
            stream: false,
            signal,
            extractData: true,
            includePreset: false,
            includeInstruct: false,
        }, { temperature: 0 });
    }
    const base = baseUrl(a);
    const headers = customHeaders();
    const payload = { stream: false, messages, model: a.model.trim(), max_tokens: maxTokens, temperature: 0 };
    if (a.transport === 'direct') {
        const { json } = await request(`${base}/chat/completions`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
            body: JSON.stringify(payload), signal, timeout: 180000,
        });
        if (json?.error) throw new HttpError('请求被拒绝', { detail: String(json.error.message ?? json.error) });
        const content = json?.choices?.[0]?.message?.content;
        if (typeof content !== 'string') throw new HttpError('没有返回正文', { kind: 'response' });
        return { content };
    }
    return c.ChatCompletionService.processRequest({
        ...payload,
        chat_completion_source: 'custom',
        custom_url: base,
        custom_include_headers: Object.keys(headers).length ? JSON.stringify(headers) : '',
        secret_id: NO_SECRET,
    }, {}, true, signal);
}

function errorText(err) {
    return [err?.message ?? String(err), err?.detail, err?.cause?.message].filter(Boolean).join(': ');
}

function isRateLimit(err) {
    return err?.status === 429 || /429|too many requests|rate limit/i.test(errorText(err));
}

/**
 * Sends one labeling request. Retries twice on rate limits only.
 * @param {{ role: string, content: string }[]} messages
 * @returns {Promise<{ content: string, ms: number }>}
 */
export async function complete(messages, { signal, maxTokens = 4096, timeout = 180000 } = {}) {
    const route = sideSettings().source === 'profile' ? 'profile' : sideSettings().transport;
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
                    throw new HttpError(timedOut ? 'timeout' : 'aborted', { kind: timedOut ? 'timeout' : 'abort' });
                }
                if (!isRateLimit(err) || attempt >= 2) {
                    if (err instanceof Error) err.sideRoute = route;
                    throw err;
                }
                await sleep(4000 * (attempt + 1), ctrl.signal);
            }
        }
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', forward);
    }
}

export async function listSideModels({ signal } = {}) {
    const a = sideSettings();
    const base = baseUrl(a);
    const headers = customHeaders();
    try {
        const { json } = a.transport === 'direct' ? await request(`${base}/models`, { headers, signal, timeout: 20000 }) :
            await request('/api/backends/chat-completions/status', {
                method: 'POST', headers: ctx().getRequestHeaders(), signal, timeout: 20000,
                body: JSON.stringify({
                    chat_completion_source: 'custom', custom_url: base, secret_id: NO_SECRET,
                    custom_include_headers: Object.keys(headers).length ? JSON.stringify(headers) : '',
                }),
            });
        if (json?.error) throw new HttpError('模型列表读取失败', { kind: 'model-list' });
        const list = Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : [];
        return [...new Set(list.map(m => typeof m === 'string' ? m : m?.id).filter(id => typeof id === 'string' && id.trim()))];
    } catch (err) {
        if (err instanceof Error) err.sideRoute = a.transport;
        throw err;
    }
}

/** Turns a side-model failure into one plain Chinese sentence. */
export function describeSideError(err) {
    if (err?.kind === 'timeout' || err?.name === 'TimeoutError') return '副模型请求超时，请检查网络，或换个快一点的模型。';
    if (err?.kind === 'abort') return '已取消。';
    const direct = err?.sideRoute === 'direct';
    const msg = redact(errorText(err), allKeys());
    if (err?.kind === 'url') return '请填写有效的 HTTP/HTTPS 接口地址，例如 http://127.0.0.1:端口/v1。';
    if (err?.kind === 'response' || /不是 JSON/.test(msg)) return '接口有回应，但不是兼容的聊天正文。请检查接口地址和模型。';
    if (err?.kind === 'model-list') return '酒馆没有读到模型列表。可以手动输入模型，或改用直连测试。';
    if (err?.kind === 'network' || /ECONNREFUSED|Connection refused|ENOTFOUND|getaddrinfo|fetch failed|Failed to fetch|ECONNRESET|ETIMEDOUT/i.test(msg)) {
        return direct ? '浏览器直连失败。请检查地址、反代是否运行，以及反代是否允许网页跨域访问（CORS）；HTTPS 页面也可能拦截 HTTP 地址。' :
            '酒馆连不上副模型。请从酒馆所在设备检查地址和端口；反代和酒馆在同一台设备才填 127.0.0.1。';
    }
    if (err?.status === 401 || /Unauthorized|401|invalid.*key|api key/i.test(msg)) {
        if (err?.sideRoute === 'st-proxy' && !getKey('side')) return '生成请求被拒绝（401）。如果反代不需要 Key，请选「浏览器直连」并保持 Key 留空；转发会附加认证头。';
        return '副模型拒绝了认证（401）。请核对接口和 Key；不需要 Key 的反代应在直连时留空。';
    }
    if (err?.status === 403 || /Forbidden|403/i.test(msg)) return '副模型拒绝访问（403）。请检查权限或反代限制。';
    if (err?.status === 404 || /Not Found|404/i.test(msg)) return '找不到接口或模型（404）。请核对模型名，地址通常以 /v1 结尾。';
    if (isRateLimit(err)) return '副模型请求太频繁或额度用完了（429），请稍后再试。';
    if (/Profile not found|Could not find profile/i.test(msg)) return '找不到选中的连接配置，请重新选择。';
    if (/Connection Manager is not available/i.test(msg)) return '酒馆的「连接配置」不可用，请改用自定义接口。';
    if (err?.status >= 500 || /Bad Gateway|502|503|504|Internal Server Error|500/i.test(msg)) return '副模型或转发服务暂时出错，请检查反代是否正常响应。';
    if (/Response not OK/i.test(msg) && err?.sideRoute === 'st-proxy') return '酒馆没有给出具体错误。可以用相同的接口地址和模型，切换到「浏览器直连」再测试。';
    return '副模型请求失败。请核对连接方式、接口地址和模型，再试一次。';
}
