const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  downsampleTo16kPcm,
  computeRmsInt16,
  encodePcm16Base64,
  decodePcm16Base64,
} = require('../src/renderer/audioEngine');

describe('audioEngine', () => {
  it('keeps app/src/renderer/audioEngine.js and server/public/audioEngine.js byte-for-byte identical', () => {
    const appCopy = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'audioEngine.js'), 'utf8');
    const serverCopy = fs.readFileSync(path.join(__dirname, '..', '..', 'server', 'public', 'audioEngine.js'), 'utf8');
    assert.equal(appCopy, serverCopy);
  });

  it('downsamples 48kHz, 44.1kHz, and 16kHz float audio to 16kHz Int16 PCM', () => {
    const sine48k = new Float32Array(4800);
    for (let i = 0; i < sine48k.length; i += 1) {
      sine48k[i] = Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.5;
    }
    const pcmFrom48 = downsampleTo16kPcm(sine48k, 48000, 16000);
    assert.equal(pcmFrom48.length, 1600);
    assert.ok(computeRmsInt16(pcmFrom48) > 0.3 && computeRmsInt16(pcmFrom48) < 0.4);

    const buf44k = new Float32Array(4410).fill(0.25);
    const pcmFrom44 = downsampleTo16kPcm(buf44k, 44100, 16000);
    assert.equal(pcmFrom44.length, 1600);
    assert.ok(Math.abs(pcmFrom44[100] - Math.round(0.25 * 32767)) <= 2);

    const clamped16k = downsampleTo16kPcm(new Float32Array([-2, -1, 0, 1, 2]), 16000, 16000);
    assert.deepEqual(Array.from(clamped16k), [-32768, -32768, 0, 32767, 32767]);
  });

  it('round-trips Int16 PCM through little-endian base64 without data loss', () => {
    const original = new Int16Array([-32768, -12345, -1, 0, 1, 12345, 32767]);
    const encoded = encodePcm16Base64(original);
    assert.ok(typeof encoded === 'string' && encoded.length > 0);
    const decoded = decodePcm16Base64(encoded);
    assert.deepEqual(Array.from(decoded), Array.from(original));
    assert.equal(encodePcm16Base64(new Int16Array(0)), '');
    assert.equal(decodePcm16Base64('').length, 0);
  });

  it('computes normalized RMS accurately for silence and full-scale signals', () => {
    assert.equal(computeRmsInt16(new Int16Array(0)), 0);
    assert.equal(computeRmsInt16(new Int16Array(128)), 0);
    const loud = new Int16Array(128).fill(16384);
    assert.ok(Math.abs(computeRmsInt16(loud) - 0.5) < 0.001);
  });
});
