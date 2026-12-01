// OpenAI-compatible text-to-speech: POST {base}/audio/speech.
// Latent Audio (audio.latent.moe) speaks this protocol and adds idempotency keys and job pick-up.
import { HttpError, request, stHeaders, viaStProxy } from '../net.js';
import { sleep, uuid } from '../util.js';

export const OPENAI_VOICES = ['alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'onyx', 'nova', 'sage', 'shimmer', 'verse', 'marin', 'cedar'];

const IDEMPOTENT_HOSTS = new Set(['audio.latent.moe']);
const RETRY_CODES = new Set(['concurrent_limit', 'queue_full']);

export function normalizeBase(input) {
    let s = String(input ?? '').trim().replace(/\/+$/, '');
    s = s.replace(/\/audio\/speech$/i, '');
    if (s && !/^https?:\/\//i.test(s)) s = `https://${s}`;
    return s;
}

function host(base) {
    try {
        return new URL(base).host;
    } catch {
        return '';
    }
}

export function isLatent(cfg) {
    return host(normalizeBase(cfg.baseUrl)) === 'audio.latent.moe';
}

/** Accepts a voice name or a pasted voice page URL; a URL becomes its last path segment. */
export function parseVoice(input) {
    const s = String(input ?? '').trim();
    if (!/^https?:\/\//i.test(s)) return s;
    try {
        const last = new URL(s).pathname.split('/').filter(Boolean).at(-1) ?? '';
        return decodeURIComponent(last);
    } catch {
        return s;
    }
}

function url(cfg, full) {
    return cfg.transport === 'st-proxy' ? viaStProxy(full) : full;
}

function headers(cfg, key, extra = {}) {
    const h = cfg.transport === 'st-proxy' ? stHeaders() : {};
    if (key) h.Authorization = `Bearer ${key}`;
    return Object.assign(h, extra);
}

async function blobError(blob) {
    let body;
    try {
        body = JSON.parse(await blob.text());
    } catch {
        body = undefined;
    }
    const e = body?.error;
    return new HttpError('bad audio', {
        status: 200,
        code: String((typeof e === 'object' && e?.code) || ''),
        detail: String((typeof e === 'string' ? e : e?.message) ?? body?.message ?? '返回的不是音频'),
        body,
    });
}

async function collectJob(cfg, key, base, jobId, signal) {
    const origin = new URL(base).origin;
    const deadline = Date.now() + 4 * 60 * 1000;
    while (Date.now() < deadline) {
        await sleep(3000, signal);
        try {
            const { blob } = await request(url(cfg, `${origin}/api/jobs/${encodeURIComponent(jobId)}/audio`), {
                headers: headers(cfg, key),
                timeout: 60000,
                signal,
                as: 'blob',
            });
            if (!/json/i.test(blob.type)) return blob;
        } catch (err) {
            if (err.kind === 'abort' || [401, 403, 409, 410].includes(err.status)) throw err;
        }
    }
    throw new HttpError('job timeout', { kind: 'timeout' });
}

/**
 * @param {object} cfg settings.tts.openai
 * @param {string} key
 * @param {{ text: string, voice?: string, speed?: number, signal?: AbortSignal }} req
 * @returns {Promise<Blob>}
 */
export async function synthesize(cfg, key, req) {
    const base = normalizeBase(cfg.baseUrl);
    if (!base) throw new HttpError('no base', { status: 400, code: 'no_base' });
    const voice = req.voice ?? cfg.voice ?? '';
    if (!voice) throw new HttpError('no voice', { status: 400, code: 'voice_required' });
    const body = { model: cfg.model || 'tts-1', input: req.text, voice, response_format: cfg.format || 'mp3' };
    const speed = Number(req.speed ?? cfg.speed);
    if (speed && speed !== 1) body.speed = speed;

    const extra = { 'Content-Type': 'application/json' };
    const idempotent = IDEMPOTENT_HOSTS.has(host(base));
    if (idempotent) extra['Idempotency-Key'] = uuid();

    for (let attempt = 0; ; attempt++) {
        try {
            const { blob } = await request(url(cfg, `${base}/audio/speech`), {
                method: 'POST',
                headers: headers(cfg, key, extra),
                body: JSON.stringify(body),
                timeout: 90000,
                signal: req.signal,
                as: 'blob',
                retries: idempotent ? 2 : 0,
            });
            if (/json|text\/html/i.test(blob.type)) throw await blobError(blob);
            return blob;
        } catch (err) {
            const jobId = err.body?.job_id ?? err.body?.error?.job_id;
            if (err.status === 504 && jobId) return collectJob(cfg, key, base, String(jobId), req.signal);
            const retryable = RETRY_CODES.has(err.code) || err.status === 503 || (err.status === 429 && err.code !== 'quota_exhausted');
            if (!retryable || attempt >= 3) throw err;
            await sleep(2000 * 2 ** attempt, req.signal);
        }
    }
}

/**
 * Checks a key without synthesizing anything. Latent answers an empty input with 400 only after
 * the key is accepted; other servers are checked through GET /models when they have it.
 * @returns {Promise<'ok'|'unknown'>}
 */
export async function checkKey(cfg, key) {
    const base = normalizeBase(cfg.baseUrl);
    if (isLatent(cfg)) {
        try {
            await request(url(cfg, `${base}/audio/speech`), {
                method: 'POST',
                headers: headers(cfg, key, { 'Content-Type': 'application/json' }),
                body: JSON.stringify({ model: cfg.model || 'latent-audio', input: '', voice: cfg.voice || 'aria' }),
                timeout: 20000,
                as: 'blob',
                retries: 2,
            });
        } catch (err) {
            if (err.status === 400 || err.code === 'empty_input') return 'ok';
            throw err;
        }
        return 'ok';
    }
    try {
        await listModels(cfg, key);
        return 'ok';
    } catch (err) {
        if (err.status === 401 || err.status === 403 || err.kind === 'network') throw err;
        return 'unknown';
    }
}

export async function listModels(cfg, key) {
    const base = normalizeBase(cfg.baseUrl);
    const { json } = await request(url(cfg, `${base}/models`), { headers: headers(cfg, key), timeout: 20000, retries: 1 });
    const ids = (Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : [])
        .map(m => String(m?.id ?? m ?? ''))
        .filter(Boolean);
    const speech = /tts|speech|audio|voice/i;
    return [...ids.filter(id => speech.test(id)), ...ids.filter(id => !speech.test(id))].map(id => ({ id, label: id }));
}

function toVoices(json) {
    const list = Array.isArray(json) ? json : json?.voices ?? json?.data ?? json?.items ?? json?.result ?? [];
    if (!Array.isArray(list)) return [];
    return list.map(v => {
        if (typeof v === 'string') return { id: v, title: v };
        const id = String(v?.voice_id ?? v?.id ?? v?.uri ?? v?.name ?? '');
        return { id, title: String(v?.name ?? v?.title ?? v?.customName ?? id) };
    }).filter(v => v.id);
}

/** Tries the voice-list routes that OpenAI-compatible servers commonly expose. */
export async function listVoices(cfg, key) {
    const base = normalizeBase(cfg.baseUrl);
    if (host(base) === 'api.openai.com') return OPENAI_VOICES.map(v => ({ id: v, title: v }));
    let last;
    for (const path of ['/audio/voices', '/voices', '/audio/voice/list']) {
        try {
            const { json } = await request(url(cfg, base + path), { headers: headers(cfg, key), timeout: 15000, retries: 1 });
            const voices = toVoices(json);
            if (voices.length) return voices;
        } catch (err) {
            last = err;
            if (err.kind === 'network' || err.status === 401) break;
        }
    }
    throw last ?? new HttpError('no voices', { status: 404, code: 'no_voice_list' });
}

/** Turns an error into one plain Chinese sentence. */
export function describeError(err, cfg) {
    const latent = isLatent(cfg);
    const name = latent ? 'Latent Audio' : host(normalizeBase(cfg.baseUrl)) || '语音服务';
    if (err.kind === 'network') return `连不上 ${name}。可能是网络不通，或者这个服务不允许网页直接调用（跨域）。后一种情况可以把“连接方式”改成“通过酒馆转发”。`;
    if (err.kind === 'timeout') return `${name} 太久没有回应，请稍后再试。`;
    switch (err.code) {
        case 'no_base': return '还没有填接口地址。';
        case 'voice_required': return '还没有填音色。';
        case 'invalid_api_key': return latent ? 'Key 无效或已过期。Latent 的 Key 30 天过期，重新登录一次 Latent 网站就会续期。' : 'Key 无效。';
        case 'voice_not_found': return '找不到这个音色，或者它还没有发布（Latent 只能用已发布的音色）。';
        case 'quota_exhausted': return '本周的免费额度用完了。';
        case 'concurrent_limit': return '上一句还没合成完，请稍等再试。';
        case 'queue_full': return '服务器排队已满，请过一会儿再试。';
        case 'input_too_long': return '这段文字太长了。';
        case 'empty_input': return '没有可以朗读的文字。';
        case 'unsupported_format': return '服务不支持这个音频格式，请换成 mp3。';
        case 'no_voice_list': return '这个服务不提供音色列表，请手动填写音色。';
        default: break;
    }
    switch (err.status) {
        case 400: return `${name} 拒绝了请求：${err.detail || '参数不对'}`;
        case 401: return latent ? 'Key 无效或已过期。Latent 的 Key 30 天过期，重新登录一次 Latent 网站就会续期。' : `${name} 的 Key 不对或已失效。`;
        case 403: return `${name} 拒绝访问（403）。`;
        case 404: return latent ? '找不到这个音色，或者它还没有发布。' : `${name} 找不到这个地址或音色（404）。请检查接口地址是否以 /v1 结尾。`;
        case 409: return '这次合成在网站上被取消了。';
        case 429: return `${name} 请求太频繁，请稍后再试。`;
        default:
            if (err.status >= 500) return `${name} 服务暂时出错（${err.status}），请稍后再试。`;
            return `${name} 出错（${err.status || err.kind}）：${err.detail || err.message}`;
    }
}
