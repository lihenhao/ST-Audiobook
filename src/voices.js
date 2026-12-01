// Saved voices ("我的声音"): voices from either speech service, kept in a list so that
// characters, the narrator and the default can each point at one by id.
import { getSettings, saveSettings } from './settings.js';
import { isLatent } from './tts/openai.js';
import { uuid } from './util.js';

export function listVoices() {
    return getSettings().voices;
}

export function getVoiceById(id) {
    return id ? listVoices().find(v => v.id === id) ?? null : null;
}

/** The voice used wherever nothing more specific is chosen. */
export function defaultVoice() {
    return getVoiceById(getSettings().defaultVoice) ?? listVoices()[0] ?? null;
}

export function setDefaultVoice(id) {
    getSettings().defaultVoice = id;
    saveSettings();
}

export function serviceName(provider) {
    if (provider === 'fish') return 'Fish';
    return isLatent(getSettings().tts.openai) ? 'Latent' : 'OpenAI 兼容';
}

export function genderLabel(g) {
    return g === 'm' ? '男' : g === 'f' ? '女' : '';
}

/** Reads a gender hint from a voice title or tags such as "温柔女声" or "male, young". */
export function guessGender(...texts) {
    const s = texts.flat().filter(Boolean).join(' ').toLowerCase();
    if (/女|female|woman|girl|lady/.test(s)) return 'f';
    if (/男|(^|[^a-z])(male|man|boy|guy)([^a-z]|$)/.test(s)) return 'm';
    return '';
}

/**
 * Adds a voice, or returns the saved one when the same service already has it.
 * @param {{ provider: 'fish'|'openai', voice: string, name?: string, gender?: string }} v
 */
export function addVoice(v) {
    const s = getSettings();
    const existing = s.voices.find(x => x.provider === v.provider && x.voice === v.voice);
    if (existing) return { voice: existing, added: false };
    const entry = {
        id: `v_${uuid().replace(/-/g, '').slice(0, 10)}`,
        name: String(v.name || v.voice).trim().slice(0, 40),
        provider: v.provider,
        voice: v.voice,
        gender: v.gender ?? '',
    };
    s.voices.push(entry);
    if (!getVoiceById(s.defaultVoice)) s.defaultVoice = entry.id;
    saveSettings();
    return { voice: entry, added: true };
}

export function updateVoice(id, patch) {
    const v = getVoiceById(id);
    if (!v) return;
    if (typeof patch.name === 'string') v.name = patch.name.trim().slice(0, 40) || v.voice;
    if (typeof patch.gender === 'string') v.gender = patch.gender;
    saveSettings();
}

/** Removes a voice; characters that used it fall back to the default voice. */
export function removeVoice(id) {
    const s = getSettings();
    s.voices = s.voices.filter(v => v.id !== id);
    for (const cast of Object.values(s.casts)) {
        for (const slot of ['narrator', 'user', 'unknown']) if (cast[slot] === id) delete cast[slot];
        for (const c of cast.chars ?? []) {
            if (c.voice === id) {
                delete c.voice;
                delete c.auto;
            }
        }
    }
    if (s.defaultVoice === id) s.defaultVoice = s.voices[0]?.id ?? '';
    saveSettings();
}

/** Version 0.1 kept one voice per service. Those become the first saved voices. */
export function migrateVoices() {
    const s = getSettings();
    if (s.voicesMigrated) return;
    s.voicesMigrated = true;
    const fish = s.tts.fish;
    const ai = s.tts.openai;
    const made = {};
    if (fish.voice) {
        const name = String(fish.voiceTitle || '').split(' · ')[0] || 'Fish 声音';
        made.fish = addVoice({ provider: 'fish', voice: fish.voice, name, gender: guessGender(fish.voiceTitle) }).voice;
    }
    if (ai.voice) made.openai = addVoice({ provider: 'openai', voice: ai.voice, name: ai.voice }).voice;
    const preferred = made[s.tts.active];
    if (preferred) s.defaultVoice = preferred.id;
    saveSettings();
}
