// Fish Audio through its OpenAI-compatible endpoint, which browsers may call directly.
// Native options go in the body: X-Fish-* headers are blocked by Fish's CORS policy.
import { HttpError, request, stHeaders, viaStProxy } from '../net.js';

const API = 'https://api.fish.audio';

export const FISH_MODELS = [
    { id: 'fish-audio/s2.1-pro-free', label: 'S2.1 Pro Free（免费）' },
    { id: 'fish-audio/s2.1-pro', label: 'S2.1 Pro' },
    { id: 'fish-audio/s2-pro', label: 'S2 Pro' },
    { id: 'fish-audio/s1', label: 'S1（2026-12-31 停用）' },
];

const VOICE_ID = /\b([0-9a-f]{32})\b/i;

/** Accepts a bare voice ID or a fish.audio voice page URL. */
export function parseVoiceId(input) {
    return String(input ?? '').match(VOICE_ID)?.[1]?.toLowerCase() ?? '';
}

function url(cfg, path) {
    const full = API + path;
    return cfg.transport === 'st-proxy' ? viaStProxy(full) : full;
}

function headers(cfg, key, json = false) {
    const h = cfg.transport === 'st-proxy' ? stHeaders() : {};
    if (key) h.Authorization = `Bearer ${key}`;
    if (json) h['Content-Type'] = 'application/json';
    return h;
}

function toVoice(m) {
    return {
        id: String(m?._id ?? m?.id ?? ''),
        title: String(m?.title ?? '').slice(0, 80) || '(未命名)',
        languages: Array.isArray(m?.languages) ? m.languages.map(String) : [],
        tags: Array.isArray(m?.tags) ? m.tags.map(String).slice(0, 6) : [],
        sample: typeof m?.samples?.[0]?.audio === 'string' ? m.samples[0].audio : '',
        state: String(m?.state ?? ''),
        likes: Number(m?.like_count) || 0,
    };
}

/**
 * @param {object} cfg settings.tts.fish
 * @param {string} key
 * @param {{ text: string, voice?: string, speed?: number, signal?: AbortSignal }} req
 * @returns {Promise<Blob>}
 */
export async function synthesize(cfg, key, req) {
    if (!key) throw new HttpError('no key', { kind: 'http', status: 401, code: 'no_key' });
    const body = {
        model: cfg.model || FISH_MODELS[0].id,
        input: req.text,
        voice: req.voice ?? cfg.voice ?? '',
        response_format: 'mp3',
        provider: { options: { 'fish-audio': { latency: cfg.latency || 'normal' } } },
    };
    const speed = Number(req.speed ?? cfg.speed);
    if (speed && speed !== 1) body.speed = speed;
    const { blob } = await request(url(cfg, '/compat/v1/audio/speech'), {
        method: 'POST',
        headers: headers(cfg, key, true),
        body: JSON.stringify(body),
        timeout: 120000,
        signal: req.signal,
        as: 'blob',
    });
    return blob;
}

export async function listModels(cfg, key) {
    const { json } = await request(url(cfg, '/compat/v1/models'), { headers: headers(cfg, key), timeout: 20000, retries: 1 });
    const ids = (Array.isArray(json?.data) ? json.data : [])
        .map(m => String(m?.id ?? ''))
        .filter(id => id && !/transcribe|stt|asr|whisper/i.test(id));
    const known = new Map(FISH_MODELS.map(m => [m.id, m.label]));
    return ids.map(id => ({ id, label: known.get(id) ?? id.replace(/^fish-audio\//, '') }));
}

export async function listMyVoices(cfg, key) {
    if (!key) throw new HttpError('no key', { kind: 'http', status: 401, code: 'no_key' });
    const { json } = await request(url(cfg, '/model?self=true&page_size=100&sort_by=created_at'), { headers: headers(cfg, key), timeout: 20000, retries: 1 });
    return (Array.isArray(json?.items) ? json.items : []).map(toVoice).filter(v => v.id);
}

/**
 * Searches the public voice library. Works without a key.
 * @param {{ query: string, language?: string, page?: number }} q
 */
export async function searchVoices(cfg, key, q) {
    const params = new URLSearchParams({ page_size: '20', page_number: String(q.page ?? 1), sort_by: 'score' });
    if (q.query) params.set('title', q.query);
    if (q.language) params.set('language', q.language);
    const { json } = await request(url(cfg, `/model?${params}`), { headers: headers(cfg, key), timeout: 20000, retries: 1 });
    return {
        total: Number(json?.total) || 0,
        items: (Array.isArray(json?.items) ? json.items : []).map(toVoice).filter(v => v.id),
    };
}

export async function getVoice(cfg, key, id) {
    const { json } = await request(url(cfg, `/model/${encodeURIComponent(id)}`), { headers: headers(cfg, key), timeout: 20000, retries: 1 });
    return toVoice(json);
}

/** Turns a Fish error into one plain Chinese sentence. */
export function describeError(err) {
    if (err.kind === 'network') return '连不上 Fish Audio。请确认手机开着 VPN，网络正常。';
    if (err.kind === 'timeout') return 'Fish Audio 太久没有回应，请稍后再试。';
    switch (err.status) {
        case 400: return `Fish Audio 拒绝了请求：${err.detail || '参数不对'}。如果是音色 ID，请检查是否填对。`;
        case 401: return err.code === 'no_key' ? '还没有填 Fish Audio 的 API Key。' : 'Fish Audio 的 Key 不对或已失效，请到 fish.audio 的 API Keys 页面重新复制。';
        case 402: return 'Fish Audio 账户没有余额。可以把模型换成免费的「S2.1 Pro Free」。';
        case 403: return '这个 Key 没有权限使用该音色或模型。';
        case 404: return '找不到这个音色或模型，请检查音色 ID。';
        case 413: return '这段文字太长了。';
        case 429: return 'Fish Audio 同时请求太多，请稍等几秒再试。';
        default:
            if (err.status >= 500) return 'Fish Audio 服务暂时出错，请稍后再试。';
            return `Fish Audio 出错（${err.status}）：${err.detail || err.message}`;
    }
}
