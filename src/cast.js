// The cast of one character card (or group chat): who appears in the story, their other names
// and which saved voice reads each of them. Stored in extension_settings, never in the chat.
import { USER_SPEAKER } from './analysis/protocol.js';
import { getSettings, saveSettings } from './settings.js';
import { ctx } from './util.js';
import { defaultVoice, getVoiceById, listVoices } from './voices.js';

export const UNKNOWN = '?';

/** @typedef {{ name: string, aliases: string[], gender: 'm'|'f'|null, voice?: string, auto?: boolean }} CastChar */
/** @typedef {{ title: string, chars: CastChar[], hiddenChars?: CastChar[], narrator?: string, user?: string, unknown?: string }} Cast */
/** @typedef {{ kind: 'narrator'|'user'|'unknown'|'char', name?: string }} Role */

export function currentScope() {
    const c = ctx();
    if (c.groupId) {
        const g = c.groups?.find(x => x.id === c.groupId);
        if (!g) return null;
        const members = (g.members ?? []).map(a => c.characters.find(ch => ch.avatar === a)?.name).filter(Boolean);
        return { key: `g:${g.id}`, title: g.name, members };
    }
    const ch = c.characters?.[c.characterId];
    if (!ch) return null;
    return { key: `c:${ch.avatar}`, title: ch.name, members: [ch.name] };
}

function norm(s) {
    return String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

export function isUserName(name) {
    const n = norm(name);
    return !!n && (n === norm(USER_SPEAKER) || n === norm(ctx().name1));
}

/** @returns {CastChar|null} */
export function findChar(cast, name) {
    const n = norm(name);
    if (!n) return null;
    const characters = [...(cast?.chars ?? []), ...(cast?.hiddenChars ?? [])];
    return characters.find(c => norm(c.name) === n) ?? characters.find(c => c.aliases.some(a => norm(a) === n)) ?? null;
}

/** @returns {Cast|null} */
export function getCast(scope = currentScope()) {
    if (!scope) return null;
    const s = getSettings();
    let cast = s.casts[scope.key];
    let changed = false;
    if (!cast || !Array.isArray(cast.chars)) {
        cast = s.casts[scope.key] = { title: scope.title, chars: [] };
        changed = true;
    }
    if (cast.title !== scope.title) {
        cast.title = scope.title;
        changed = true;
    }
    for (const name of scope.members) {
        if (!findChar(cast, name)) {
            addChar(cast, { name }, false);
            changed = true;
        }
    }
    if (changed) saveSettings();
    return cast;
}

/** Stored choice for a role: undefined = default voice, '' = not read, otherwise a saved voice id. */
export function roleChoice(cast, role) {
    if (role.kind === 'narrator') return cast.narrator;
    if (role.kind === 'user') return cast.user;
    if (role.kind === 'unknown') return cast.unknown;
    return findChar(cast, role.name)?.voice;
}

export function setRoleChoice(cast, role, value) {
    const v = value === undefined || value === null ? undefined : String(value);
    if (role.kind === 'char') {
        const c = findChar(cast, role.name);
        if (!c) return;
        if (v === undefined) delete c.voice;
        else c.voice = v;
        delete c.auto;
    } else if (v === undefined) {
        delete cast[role.kind];
    } else {
        cast[role.kind] = v;
    }
    saveSettings();
}

/**
 * @returns {{ skip: true } | { skip: false, voice: object|null, isDefault: boolean }}
 */
export function voiceForRole(cast, role) {
    const choice = roleChoice(cast, role);
    if (choice === '') return { skip: true };
    const chosen = getVoiceById(choice);
    if (chosen) return { skip: false, voice: chosen, isDefault: false };
    return { skip: false, voice: defaultVoice(), isDefault: true };
}

/** Gives a new character a saved voice that the narrator and the rest of the cast use least. */
function autoAssign(cast, char) {
    if (!getSettings().autoAssign || char.voice !== undefined) return;
    const voices = listVoices();
    if (voices.length < 2) return;
    const narrator = voiceForRole(cast, { kind: 'narrator' });
    const narratorId = narrator.skip ? null : narrator.voice?.id;
    const used = new Map();
    for (const c of [...cast.chars, ...(cast.hiddenChars ?? [])]) if (c.voice) used.set(c.voice, (used.get(c.voice) ?? 0) + 1);
    const fits = v => !char.gender || !v.gender || v.gender === char.gender;
    const score = v => (used.get(v.id) ?? 0) * 2 + (char.gender && v.gender === char.gender ? 0 : 1);
    let best = null;
    for (const v of voices) {
        if (v.id === narratorId || !fits(v)) continue;
        if (!best || score(v) < score(best)) best = v;
    }
    if (!best) return;
    char.voice = best.id;
    char.auto = true;
}

/** @returns {CastChar} */
export function addChar(cast, { name, gender = null, aliases = [] }, save = true) {
    const clean = String(name).trim().slice(0, 40);
    const char = {
        name: clean,
        aliases: [...new Set(aliases.map(a => String(a).trim()).filter(a => a && norm(a) !== norm(clean) && !findChar(cast, a) && !isUserName(a)))],
        gender: gender === 'm' || gender === 'f' ? gender : null,
    };
    cast.chars.push(char);
    autoAssign(cast, char);
    if (save) saveSettings();
    return char;
}

/**
 * Adds characters the labeling model met for the first time.
 * @param {Cast} cast
 * @param {{ speakers: string[], newcomers: { name: string, gender: string|null, aliases: string[] }[] }} found
 * @returns {CastChar[]} characters that were added
 */
export function learnNames(cast, { speakers, newcomers }) {
    const added = [];
    let changed = false;
    for (const n of newcomers) {
        if (isUserName(n.name) || n.name === UNKNOWN) continue;
        const existing = findChar(cast, n.name);
        if (!existing) {
            added.push(addChar(cast, n, false));
            continue;
        }
        for (const a of n.aliases) {
            if (!findChar(cast, a) && !isUserName(a)) {
                existing.aliases.push(a);
                changed = true;
            }
        }
        if (!existing.gender && (n.gender === 'm' || n.gender === 'f')) {
            existing.gender = n.gender;
            changed = true;
        }
    }
    for (const sp of speakers) {
        if (!sp || sp === UNKNOWN || isUserName(sp) || findChar(cast, sp)) continue;
        added.push(addChar(cast, { name: sp }, false));
    }
    if (added.length || changed) saveSettings();
    return added;
}

export function mergeChar(cast, fromName, intoName) {
    const from = findChar(cast, fromName);
    const into = findChar(cast, intoName);
    if (!from || !into || from === into) return;
    const names = [...into.aliases, from.name, ...from.aliases].filter(a => norm(a) !== norm(into.name));
    into.aliases = [...new Map(names.map(a => [norm(a), a])).values()];
    if (!into.gender && from.gender) into.gender = from.gender;
    cast.chars = cast.chars.filter(c => c !== from);
    if (cast.hiddenChars) cast.hiddenChars = cast.hiddenChars.filter(c => c !== from);
    saveSettings();
}

/** Hides the settings row, keeping speaker identity, aliases and voice available to playback. */
export function removeChar(cast, name) {
    const c = findChar(cast, name);
    if (!c || !cast.chars.includes(c)) return;
    cast.chars = cast.chars.filter(x => x !== c);
    (cast.hiddenChars ??= []).push(c);
    saveSettings();
}

export function restoreChar(cast, name) {
    const c = findChar(cast, name);
    if (!c || !cast.hiddenChars?.includes(c)) return;
    cast.hiddenChars = cast.hiddenChars.filter(x => x !== c);
    cast.chars.push(c);
    saveSettings();
}

export function updateChar(cast, name, patch) {
    const c = findChar(cast, name);
    if (!c) return;
    if (patch.gender !== undefined) c.gender = patch.gender === 'm' || patch.gender === 'f' ? patch.gender : null;
    if (Array.isArray(patch.aliases)) {
        c.aliases = [...new Set(patch.aliases.map(a => String(a).trim()).filter(a => a && norm(a) !== norm(c.name) && !isUserName(a)))]
            .filter(a => {
                const owner = findChar(cast, a);
                return !owner || owner === c;
            });
    }
    saveSettings();
}

/**
 * Maps a speaker written by the labeling model to a role in the cast.
 * @returns {Role & { label: string, missing?: boolean }}
 */
export function resolveSpeaker(cast, raw) {
    const name = String(raw ?? '').trim();
    if (!name || name === UNKNOWN) return { kind: 'unknown', label: '未知' };
    if (isUserName(name)) return { kind: 'user', label: '你' };
    const c = findChar(cast, name);
    if (c) return { kind: 'char', name: c.name, label: c.name };
    return { kind: 'unknown', label: name, missing: true };
}
