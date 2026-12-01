// One shared <audio> element. Reusing it keeps mobile autoplay permission after the first tap.
let audio = null;
let objectUrl = null;
let finish = null;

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

/**
 * Plays a Blob or a URL. Resolves with 'ended' or 'stopped'.
 * @param {Blob|string} source
 */
export function play(source) {
    stop();
    const a = element();
    if (source instanceof Blob) {
        objectUrl = URL.createObjectURL(source);
        a.src = objectUrl;
    } else {
        a.src = source;
    }
    return new Promise((resolve, reject) => {
        const done = (fn, value) => {
            a.onended = null;
            a.onerror = null;
            finish = null;
            fn(value);
        };
        finish = () => done(resolve, 'stopped');
        a.onended = () => done(resolve, 'ended');
        a.onerror = () => done(reject, new Error('这段音频无法播放'));
        a.play().catch(err => {
            if (err?.name === 'AbortError') return;
            const msg = err?.name === 'NotAllowedError' ? '浏览器拦住了自动播放，请再点一次播放' : `播放失败：${err?.message ?? err}`;
            done(reject, new Error(msg));
        });
    });
}

export function stop() {
    if (audio) {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
    }
    release();
    finish?.();
}

export function isPlaying() {
    return finish !== null;
}
