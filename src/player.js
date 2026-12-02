// One shared <audio> element. Reusing it keeps mobile autoplay permission after the first tap.
let audio = null;
let objectUrl = null;
let finish = null;
let silence = null;
let playVersion = 0;

function element() {
    if (!audio) {
        audio = new Audio();
        audio.preload = 'auto';
    }
    return audio;
}

function release() {
    if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
        objectUrl = null;
    }
}

/** 0.1 s of 8-bit silence, played inside a tap so later plays that start after a wait are allowed. */
function silentWav() {
    const n = 800;
    const b = new Uint8Array(44 + n);
    const v = new DataView(b.buffer);
    const put = (o, s) => [...s].forEach((c, i) => { b[o + i] = c.charCodeAt(0); });
    put(0, 'RIFF');
    v.setUint32(4, 36 + n, true);
    put(8, 'WAVE');
    put(12, 'fmt ');
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, 1, true);
    v.setUint32(24, 8000, true);
    v.setUint32(28, 8000, true);
    v.setUint16(32, 1, true);
    v.setUint16(34, 8, true);
    put(36, 'data');
    v.setUint32(40, n, true);
    b.fill(128, 44);
    return new Blob([b], { type: 'audio/wav' });
}

/** Call synchronously from a tap handler before any await. Does nothing while audio is playing. */
export function unlock() {
    if (finish) return;
    silence ??= silentWav();
    const a = element();
    release();
    objectUrl = URL.createObjectURL(silence);
    a.src = objectUrl;
    a.play().catch(() => {});
}

/**
 * Plays a Blob or a URL. Resolves with 'ended' or 'stopped'.
 * @param {Blob|string} source
 * @param {() => void} [onStart]
 * @param {{ timeoutMs?: number }} [options]
 */
export function play(source, onStart, options = {}) {
    stop();
    const a = element();
    const version = playVersion;
    if (source instanceof Blob) {
        objectUrl = URL.createObjectURL(source);
        a.src = objectUrl;
    } else {
        a.src = source;
    }
    return new Promise((resolve, reject) => {
        let settled = false;
        const timeoutMs = Math.max(0, Number(options.timeoutMs ?? 8000));
        let watchdog;
        let cancel;
        const done = (fn, value) => {
            if (settled) return;
            settled = true;
            clearTimeout(watchdog);
            if (version === playVersion) {
                a.onended = null;
                a.onerror = null;
                if (finish === cancel) finish = null;
            }
            fn(value);
        };
        cancel = () => done(resolve, 'stopped');
        finish = cancel;
        a.onended = () => done(resolve, 'ended');
        a.onerror = () => done(reject, new Error('这段音频无法播放'));
        watchdog = setTimeout(() => {
            if (version !== playVersion || settled) return;
            a.pause();
            a.removeAttribute('src');
            a.load();
            release();
            done(reject, new Error('播放没有响应，请再点一次播放'));
        }, timeoutMs);
        a.play().then(() => {
            if (settled) return;
            clearTimeout(watchdog);
            watchdog = null;
            onStart?.();
        }).catch(err => {
            if (err?.name === 'AbortError') { done(resolve, 'stopped'); return; }
            const msg = err?.name === 'NotAllowedError' ? '浏览器拦住了自动播放，请再点一次播放' : `播放失败：${err?.message ?? err}`;
            done(reject, new Error(msg));
        });
    });
}

export function stop() {
    playVersion++;
    const cancel = finish;
    finish = null;
    if (audio) {
        audio.onended = null;
        audio.onerror = null;
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
    }
    release();
    cancel?.();
}

export function pause() {
    if (audio && finish) audio.pause();
}

export function resume() {
    if (audio && finish && audio.paused) audio.play().catch(() => {});
}

export function isPlaying() {
    return finish !== null;
}

export function isPaused() {
    return finish !== null && !!audio?.paused;
}
