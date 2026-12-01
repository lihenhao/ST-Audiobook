// API keys stay in this browser's IndexedDB. They are never written to extension_settings,
// chat files or the ST server.
import { cleanKey } from './util.js';

const SLOTS = ['fish', 'openai'];
const cache = new Map();
let store = null;

function db() {
    store ??= SillyTavern.libs.localforage.createInstance({ name: 'ST-Audiobook', storeName: 'keys' });
    return store;
}

export async function loadKeys() {
    for (const slot of SLOTS) {
        try {
            cache.set(slot, (await db().getItem(slot)) ?? '');
        } catch (err) {
            console.warn('[ST-Audiobook] cannot read key store', err);
            cache.set(slot, '');
        }
    }
}

export function getKey(slot) {
    return cache.get(slot) ?? '';
}

export function allKeys() {
    return [...cache.values()].filter(Boolean);
}

export async function setKey(slot, value) {
    const key = cleanKey(value);
    if (key) await db().setItem(slot, key);
    else await db().removeItem(slot);
    cache.set(slot, key);
    return key;
}
