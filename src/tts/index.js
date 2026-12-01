import * as fish from './fish.js';
import * as openai from './openai.js';
import { allKeys, getKey } from '../keys.js';
import { getSettings } from '../settings.js';
import { redact } from '../util.js';

export const PROVIDERS = {
    fish: { id: 'fish', label: 'Fish Audio', mod: fish },
    openai: { id: 'openai', label: 'OpenAI 兼容', mod: openai },
};

export function providerConfig(id) {
    return getSettings().tts[id];
}

/**
 * @param {'fish'|'openai'} providerId
 * @param {{ text: string, voice?: string, speed?: number, signal?: AbortSignal }} req
 */
export function synthesize(providerId, req) {
    const p = PROVIDERS[providerId];
    return p.mod.synthesize(providerConfig(providerId), getKey(providerId), req);
}

export function describeTtsError(providerId, err) {
    const p = PROVIDERS[providerId];
    const text = typeof p?.mod.describeError === 'function' && err?.kind
        ? p.mod.describeError(err, providerConfig(providerId))
        : String(err?.message ?? err);
    return redact(text, allKeys());
}
