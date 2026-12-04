// Plugin settings live in extension_settings (synced to the ST server). API keys never go here.
import { ctx, SETTINGS_KEY } from './util.js';

export const DEFAULT_PREVIEW_TEXT = '你好，这是一段试听。Hello, this is a voice preview.';

const DEFAULTS = Object.freeze({
    version: 2,
    floatButton: { show: true, side: 'right', y: 0.62 },
    tts: {
        active: 'fish',
        previewText: DEFAULT_PREVIEW_TEXT,
        fish: {
            model: 'fish-audio/s2.1-pro-free',
            voice: '',
            voiceTitle: '',
            latency: 'normal',
            speed: 1,
            transport: 'direct',
        },
        openai: {
            baseUrl: 'https://audio.latent.moe/v1',
            model: 'latent-audio',
            voice: '',
            speed: 1,
            format: 'mp3',
            transport: 'direct',
        },
    },
    /** Saved voices: { id, alias, sourceTitle, provider: 'fish'|'openai', voice, gender: 'm'|'f'|'' } */
    voices: [],
    defaultVoice: '',
    voicesMigrated: false,
    grammar: { ignoreFormatting: true },
    autoAssign: true,
    reading: {
        mode: 'audiobook',
        dialogueSpeakers: {},
        autoplay: false,
        thoughts: true,
        translation: 'original',
        filterMode: 'exclude',
        skipTags: 'status, state, details',
        onlyTags: '',
        skipStart: '',
        skipEnd: '',
        tapToRead: false,
        tapScope: 'quotes',
        ignorePunctuation: true,
        showCachedMarkers: true,
    },
    analysis: {
        method: 'ai',
        auto: true,
        source: 'custom',
        transport: 'st-proxy',
        url: '',
        model: '',
        profileId: '',
    },
    /** One entry per character card ("c:<avatar>") or group ("g:<id>"). */
    casts: {},
});

function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Fills keys missing from `target` with defaults, keeping every value the user already has. */
function fillDefaults(target, defaults) {
    const out = isPlainObject(target) ? target : {};
    for (const [k, v] of Object.entries(defaults)) {
        if (isPlainObject(v)) out[k] = fillDefaults(out[k], v);
        else if (out[k] === undefined || typeof out[k] !== typeof v || Array.isArray(out[k]) !== Array.isArray(v)) out[k] = structuredClone(v);
    }
    return out;
}

export function initSettings() {
    const all = ctx().extensionSettings;
    all[SETTINGS_KEY] = fillDefaults(all[SETTINGS_KEY], DEFAULTS);
    all[SETTINGS_KEY].version = DEFAULTS.version;
    return all[SETTINGS_KEY];
}

export function getSettings() {
    return ctx().extensionSettings[SETTINGS_KEY] ?? initSettings();
}

export function saveSettings() {
    ctx().saveSettingsDebounced();
}
