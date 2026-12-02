import assert from 'node:assert/strict';
import test from 'node:test';

const calls = [];
class TestAudio {
    constructor() {
        this.paused = true;
        this.src = '';
    }
    play() {
        const call = Promise.withResolvers();
        calls.push({ audio: this, call });
        return call.promise;
    }
    pause() { this.paused = true; }
    load() {}
    removeAttribute(name) { if (name === 'src') this.src = ''; }
}
globalThis.Audio = TestAudio;
const { isPlaying, play, stop } = await import('../src/player.js');

function reset() {
    calls.splice(0);
    stop();
}

function wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

test.afterEach(reset);

test('clears the start watchdog after play begins, including long audio', async () => {
    let started = false;
    const result = play('long-audio', () => { started = true; }, { timeoutMs: 10 });
    assert.equal(calls.length, 1);
    calls[0].call.resolve();
    await wait(25);
    assert.equal(started, true);
    assert.equal(isPlaying(), true);
    calls[0].audio.onended();
    assert.equal(await result, 'ended');
    assert.equal(isPlaying(), false);
});

test('times out a play promise that never starts and clears busy state', async () => {
    await assert.rejects(play('stuck-audio', undefined, { timeoutMs: 10 }), /播放没有响应/);
    assert.equal(isPlaying(), false);
});

test('handles AbortError as a stopped play', async () => {
    const result = play('aborted-audio', undefined, { timeoutMs: 50 });
    const err = Object.assign(new Error('aborted'), { name: 'AbortError' });
    calls[0].call.reject(err);
    assert.equal(await result, 'stopped');
    assert.equal(isPlaying(), false);
});

test('stop settles the old play without affecting a newer play', async () => {
    const first = play('first-audio', undefined, { timeoutMs: 50 });
    const firstCall = calls[0];
    stop();
    assert.equal(await first, 'stopped');

    const second = play('second-audio', undefined, { timeoutMs: 50 });
    const secondCall = calls[1];
    firstCall.call.resolve();
    await wait(0);
    assert.equal(isPlaying(), true);
    secondCall.call.resolve();
    secondCall.audio.onended();
    assert.equal(await second, 'ended');
});

test('surfaces browser autoplay rejection', async () => {
    const result = play('blocked-audio', undefined, { timeoutMs: 50 });
    calls[0].call.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
    await assert.rejects(result, /浏览器拦住了自动播放/);
    assert.equal(isPlaying(), false);
});
