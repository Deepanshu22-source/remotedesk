/**
 * Shared zero-dependency WebAudio PCM capture, encoding, and playback engine
 * for RemoteDesk two-way voice and relay-fallback audio streaming.
 * Works in both browser/Electron renderers (window.RemoteDeskAudio) and Node.js (module.exports).
 */
(function initRemoteDeskAudio(root) {
  function downsampleTo16kPcm(float32Samples, inputSampleRate, targetRate = 16000) {
    if (!float32Samples || float32Samples.length === 0) {
      return new Int16Array(0);
    }
    const inRate = Number(inputSampleRate) || targetRate;
    const outRate = Number(targetRate) || 16000;

    if (inRate === outRate) {
      const out = new Int16Array(float32Samples.length);
      for (let i = 0; i < float32Samples.length; i += 1) {
        const s = Math.max(-1, Math.min(1, float32Samples[i]));
        out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
      }
      return out;
    }

    const ratio = inRate / outRate;
    const outLength = Math.floor(float32Samples.length / ratio);
    if (outLength <= 0) return new Int16Array(0);

    const out = new Int16Array(outLength);
    if (ratio > 1) {
      // Box-filter averaging prevents aliasing when downsampling 48k/44.1k -> 16k.
      for (let i = 0; i < outLength; i += 1) {
        const start = Math.floor(i * ratio);
        const end = Math.min(float32Samples.length, Math.floor((i + 1) * ratio));
        let sum = 0;
        let count = 0;
        for (let j = start; j < end; j += 1) {
          sum += float32Samples[j];
          count += 1;
        }
        const avg = count > 0 ? sum / count : float32Samples[start] || 0;
        const clamped = Math.max(-1, Math.min(1, avg));
        out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
      }
    } else {
      // Linear interpolation if input sample rate is lower than target.
      for (let i = 0; i < outLength; i += 1) {
        const pos = i * ratio;
        const idx = Math.floor(pos);
        const frac = pos - idx;
        const a = float32Samples[idx] || 0;
        const b = float32Samples[Math.min(float32Samples.length - 1, idx + 1)] || a;
        const s = Math.max(-1, Math.min(1, a + (b - a) * frac));
        out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
      }
    }
    return out;
  }

  function computeRmsInt16(int16Samples) {
    if (!int16Samples || int16Samples.length === 0) return 0;
    let sumSq = 0;
    for (let i = 0; i < int16Samples.length; i += 1) {
      const s = int16Samples[i];
      sumSq += s * s;
    }
    return Math.sqrt(sumSq / int16Samples.length) / 32768;
  }

  function encodePcm16Base64(int16Samples) {
    if (!int16Samples || int16Samples.length === 0) return '';
    const bytes = new Uint8Array(int16Samples.length * 2);
    for (let i = 0; i < int16Samples.length; i += 1) {
      const v = int16Samples[i] & 0xffff;
      bytes[i * 2] = v & 0xff;
      bytes[i * 2 + 1] = (v >> 8) & 0xff;
    }
    if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
    }
    let binary = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return btoa(binary);
  }

  function decodePcm16Base64(base64Str) {
    if (typeof base64Str !== 'string' || base64Str.length === 0) {
      return new Int16Array(0);
    }
    let bytes;
    if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
      const buf = Buffer.from(base64Str, 'base64');
      bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    } else {
      const binary = atob(base64Str);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
    }
    const sampleCount = Math.floor(bytes.length / 2);
    const out = new Int16Array(sampleCount);
    for (let i = 0; i < sampleCount; i += 1) {
      const lo = bytes[i * 2];
      const hi = bytes[i * 2 + 1];
      let val = lo | (hi << 8);
      if (val >= 0x8000) val -= 0x10000;
      out[i] = val;
    }
    return out;
  }

  function getAudioContextCtor() {
    if (typeof AudioContext !== 'undefined') return AudioContext;
    if (typeof webkitAudioContext !== 'undefined') return webkitAudioContext;
    return null;
  }

  class PcmChunkCapturer {
    constructor({
      audioContext = null,
      sourceNode = null,
      stream = null,
      shouldCapture = null,
      targetSampleRate = 16000,
      chunkSamples = 2048,
      silenceThreshold = 0.0012,
      hangoverChunks = 2,
      onChunk = null,
    } = {}) {
      this.ownsContext = !audioContext;
      this.audioContext = audioContext;
      this.sourceNode = sourceNode;
      this.ownsSource = false;
      this.stream = stream;
      this.shouldCapture = typeof shouldCapture === 'function' ? shouldCapture : null;
      this.targetSampleRate = Number(targetSampleRate) || 16000;
      this.chunkSamples = Number(chunkSamples) || 2048;
      this.silenceThreshold = Number(silenceThreshold) || 0.0012;
      this.hangoverChunks = Number(hangoverChunks) || 2;
      this.onChunk = typeof onChunk === 'function' ? onChunk : () => {};

      this.pending = [];
      this.hangoverLeft = 0;
      this.processorNode = null;
      this.zeroGainNode = null;
      this.destroyed = false;

      this._init();
    }

    _init() {
      const Ctor = getAudioContextCtor();
      if (!this.audioContext && Ctor) {
        this.audioContext = new Ctor();
      }
      if (!this.audioContext) return;
      if (this.audioContext.state === 'suspended') {
        this.audioContext.resume().catch(() => {});
      }

      if (!this.sourceNode && this.stream) {
        this.sourceNode = this.audioContext.createMediaStreamSource(this.stream);
        this.ownsSource = true;
      }
      if (!this.sourceNode || typeof this.audioContext.createScriptProcessor !== 'function') {
        return;
      }

      this.processorNode = this.audioContext.createScriptProcessor(4096, 1, 1);
      this.zeroGainNode = this.audioContext.createGain();
      this.zeroGainNode.gain.value = 0;

      this.processorNode.onaudioprocess = (event) => {
        if (this.destroyed) return;
        if (this.shouldCapture && !this.shouldCapture()) {
          if (this.pending.length > 0) this.pending.length = 0;
          this.hangoverLeft = 0;
          return;
        }
        const input = event.inputBuffer.getChannelData(0);
        const pcm = downsampleTo16kPcm(input, event.inputBuffer.sampleRate, this.targetSampleRate);
        for (let i = 0; i < pcm.length; i += 1) {
          this.pending.push(pcm[i]);
        }

        while (this.pending.length >= this.chunkSamples) {
          const slice = new Int16Array(this.chunkSamples);
          for (let i = 0; i < this.chunkSamples; i += 1) {
            slice[i] = this.pending[i];
          }
          this.pending.splice(0, this.chunkSamples);

          const rms = computeRmsInt16(slice);
          if (rms >= this.silenceThreshold) {
            this.hangoverLeft = this.hangoverChunks;
            this.onChunk({ pcm16: slice, sampleRate: this.targetSampleRate, rms });
          } else if (this.hangoverLeft > 0) {
            this.hangoverLeft -= 1;
            this.onChunk({ pcm16: slice, sampleRate: this.targetSampleRate, rms });
          }
        }
      };

      this.sourceNode.connect(this.processorNode);
      this.processorNode.connect(this.zeroGainNode);
      this.zeroGainNode.connect(this.audioContext.destination);
    }

    destroy() {
      this.destroyed = true;
      this.pending.length = 0;
      if (this.processorNode) {
        try { this.processorNode.onaudioprocess = null; } catch { /* noop */ }
        try { this.processorNode.disconnect(); } catch { /* noop */ }
        this.processorNode = null;
      }
      if (this.zeroGainNode) {
        try { this.zeroGainNode.disconnect(); } catch { /* noop */ }
        this.zeroGainNode = null;
      }
      if (this.ownsSource && this.sourceNode) {
        try { this.sourceNode.disconnect(); } catch { /* noop */ }
        this.sourceNode = null;
      }
      if (this.ownsContext && this.audioContext) {
        try { this.audioContext.close().catch(() => {}); } catch { /* noop */ }
        this.audioContext = null;
      }
    }
  }

  class PcmStreamPlayer {
    constructor({ muted = false } = {}) {
      this.audioContext = null;
      this.gainNode = null;
      this.muted = Boolean(muted);
      this.nextPlayTime = 0;
      this.lastVoiceAt = 0;
    }

    _ensureContext() {
      if (this.audioContext) return this.audioContext;
      const Ctor = getAudioContextCtor();
      if (!Ctor) return null;
      this.audioContext = new Ctor();
      this.gainNode = this.audioContext.createGain();
      this.gainNode.gain.value = this.muted ? 0 : 1;
      this.gainNode.connect(this.audioContext.destination);
      return this.audioContext;
    }

    unlock() {
      const ctx = this._ensureContext();
      if (!ctx) return;
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }
    }

    setMuted(muted) {
      this.muted = Boolean(muted);
      if (this.gainNode) {
        this.gainNode.gain.value = this.muted ? 0 : 1;
      }
      if (this.muted) {
        this.nextPlayTime = 0;
      } else {
        this.unlock();
      }
    }

    playChunk({ pcm16, sampleRate = 16000 } = {}) {
      if (this.muted || !pcm16) return { played: false, rms: 0 };
      const samples = typeof pcm16 === 'string' ? decodePcm16Base64(pcm16) : pcm16;
      if (!samples || samples.length === 0) return { played: false, rms: 0 };

      const ctx = this._ensureContext();
      if (!ctx) return { played: false, rms: 0 };
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }

      const rms = computeRmsInt16(samples);
      if (rms >= 0.008) {
        this.lastVoiceAt = Date.now();
      }

      const rate = Math.max(8000, Math.min(48000, Number(sampleRate) || 16000));
      const buffer = ctx.createBuffer(1, samples.length, rate);
      const channelData = buffer.getChannelData(0);
      for (let i = 0; i < samples.length; i += 1) {
        channelData[i] = samples[i] / 32768;
      }

      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(this.gainNode);

      const now = ctx.currentTime;
      if (this.nextPlayTime < now || this.nextPlayTime > now + 0.45) {
        this.nextPlayTime = now + 0.09;
      }
      source.start(this.nextPlayTime);
      this.nextPlayTime += buffer.duration;

      return { played: true, rms };
    }

    destroy() {
      this.nextPlayTime = 0;
      if (this.gainNode) {
        try { this.gainNode.disconnect(); } catch { /* noop */ }
        this.gainNode = null;
      }
      if (this.audioContext) {
        try { this.audioContext.close().catch(() => {}); } catch { /* noop */ }
        this.audioContext = null;
      }
    }
  }

  const api = {
    downsampleTo16kPcm,
    computeRmsInt16,
    encodePcm16Base64,
    decodePcm16Base64,
    PcmChunkCapturer,
    PcmStreamPlayer,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.RemoteDeskAudio = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
