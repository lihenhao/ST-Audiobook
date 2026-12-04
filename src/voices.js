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

export function voiceLabelFor(v) {
    return v.alias?.trim() || [serviceName(v.provider), v.sourceTitle || v.voice].join(' · ');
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
        alias: String(v.alias ?? '').trim().slice(0, 40),
        sourceTitle: String(v.sourceTitle ?? '').trim().slice(0, 80),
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
    if (typeof patch.alias === 'string') v.alias = patch.alias.trim().slice(0, 40);
    if (typeof patch.gender === 'string') v.gender = patch.gender;
    saveSettings();
}

/** Removes a voice; characters that used it fall back to the default voice. */
export function removeVoice(id) {
    const s = getSettings();
    s.voices = s.voices.filter(v => v.id !== id);
    for (const cast of Object.values(s.casts)) {
        for (const slot of ['narrator', 'user', 'unknown']) if (cast[slot] === id) delete cast[slot];
        for (const c of [...(cast.chars ?? []), ...(cast.hiddenChars ?? [])]) {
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
    let updated = false;
    for (const voice of s.voices) {
        if (typeof voice.alias === 'string') continue;
        voice.alias = voice.name ?? '';
        const current = s.tts[voice.provider];
        voice.sourceTitle = voice.provider === 'fish' && current?.voice === voice.voice ? (current.voiceTitle || '').split(' · ')[0] : '';
        updated = true;
    }
    if (updated) saveSettings();
    if (s.voicesMigrated) return;
    s.voicesMigrated = true;
    const fish = s.tts.fish;
    const ai = s.tts.openai;
    const made = {};
    if (fish.voice) {
        const sourceTitle = String(fish.voiceTitle || '').split(' · ')[0];
        made.fish = addVoice({ provider: 'fish', voice: fish.voice, sourceTitle, gender: guessGender(fish.voiceTitle) }).voice;
    }
    if (ai.voice) made.openai = addVoice({ provider: 'openai', voice: ai.voice }).voice;
    const preferred = made[s.tts.active];
    if (preferred) s.defaultVoice = preferred.id;
    saveSettings();
}
