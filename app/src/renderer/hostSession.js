/**
 * Manages the Host side: signaling registration, explicit approval flow,
 * screen/window capture via getDisplayMedia, WebRTC video streaming,
 * Pause/Blank canvas track swapping, and forwarding remote input to main process.
 */
(function initHostSession(global) {
  function generateLocalPin() {
    const arr = new Uint32Array(1);
    crypto.getRandomValues(arr);
    return String(arr[0] % 1000000).padStart(6, '0');
  }

  function createPauseStreamTrack() {
    const canvas = document.createElement('canvas');
    canvas.width = 1280;
    canvas.height = 720;
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = '#0b1120';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    ctx.strokeStyle = '#f59e0b';
    ctx.lineWidth = 4;
    ctx.strokeRect(48, 48, canvas.width - 96, canvas.height - 96);

    ctx.fillStyle = '#fcd34d';
    ctx.font = 'bold 44px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Host Paused Screen Sharing', canvas.width / 2, canvas.height / 2 - 18);

    ctx.fillStyle = '#93a4c7';
    ctx.font = '24px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillText('Remote mouse & keyboard input is blocked.', canvas.width / 2, canvas.height / 2 + 34);

    const stream = canvas.captureStream(1);
    return { stream, track: stream.getVideoTracks()[0], canvas };
  }

  function mergeIceServers(localServers, serverServers) {
    const out = [];
    const seen = new Set();
    const blockedPort53 = /:53(\?|$|\/)/i;
    const all = [...(Array.isArray(serverServers) ? serverServers : []), ...(Array.isArray(localServers) ? localServers : [])];
    for (const s of all) {
      if (!s || !s.urls) continue;
      const rawUrls = Array.isArray(s.urls) ? s.urls : [s.urls];
      const cleanUrls = rawUrls
        .map((u) => (typeof u === 'string' ? u.trim() : ''))
        .filter((u) => u && !blockedPort53.test(u));
      if (cleanUrls.length === 0) continue;
      const key = `${cleanUrls.join(',')}|${s.username || ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const entry = { urls: cleanUrls.length === 1 ? cleanUrls[0] : cleanUrls };
      if (s.username !== undefined) entry.username = s.username;
      if (s.credential !== undefined) entry.credential = s.credential;
      out.push(entry);
    }
    return out.length > 0 ? out : [{ urls: 'stun:stun.l.google.com:19302' }];
  }

  class HostSession {
    constructor({
      socket,
      getIceServers,
      getSelectedSource,
      getScreenSources,
      getDisplayName,
      getHostPlatform,
      getUnattendedConfig,
      getAudioMode,
      getAllowDataSync,
      getAllowResolutionResize,
      getSignalingUrl,
      getLicenseKey,
      getInstallToken,
      onEvent,
      onLog,
    }) {
      this.socket = socket;
      this.getIceServers = getIceServers;
      this.getSelectedSource = getSelectedSource;
      this.getScreenSources = getScreenSources || (() => []);
      this.getDisplayName = getDisplayName;
      this.getHostPlatform = getHostPlatform || (() => 'unknown');
      this.getUnattendedConfig = getUnattendedConfig || (() => ({ enabled: false, password: '' }));
      this.getAudioMode = getAudioMode || (() => 'loopback');
      this.getAllowDataSync = getAllowDataSync || (() => true);
      this.getAllowResolutionResize = getAllowResolutionResize || (() => true);
      this.getSignalingUrl = getSignalingUrl || (() => '');
      this.getLicenseKey = getLicenseKey || (() => '');
      this.getInstallToken = getInstallToken || (() => '');
      this.onEvent = onEvent;
      this.onLog = onLog;

      this.isHosting = false;
      this.deviceId = '';
      this.pin = generateLocalPin();
      this.pendingRequest = null;

      this.sessionId = null;
      this.rejoinToken = '';
      this.peerName = '';
      this.allowControl = false;
      this.paused = false;
      this.sessionIceServers = null;
      this.iceRestartTimer = null;
      this.lastIceRestartAt = 0;
      this.iceRestarting = false;

      this.pc = null;
      this.pendingIceCandidates = [];
      this.dataChannel = null;
      this.fastControlChannel = null;
      this.qualityPreset = 'auto';
      this.fileTransfer = null;
      this.captureStream = null;
      this.systemAudioStream = null;
      this.systemAudioTrack = null;
      this.systemAudioMuted = false;
      this.micStream = null;
      this.micTrack = null;
      this.micEnabled = false;
      this.micToggling = false;
      this.speakerMuted = false;
      this.peerListening = false;
      this.peerMicEnabled = false;
      this.mixAudioCtx = null;
      this.mixDestination = null;
      this.mixBusNode = null;
      this.systemSourceNode = null;
      this.systemGainNode = null;
      this.micSourceNode = null;
      this.micGainNode = null;
      this.audioRelayCapturer = null;
      this.audioRelaySeq = 0;
      this.relayPlayer = null;
      this.incomingAudioStream = null;
      this.incomingAnalyserCtx = null;
      this.incomingAnalyserTimer = null;
      this.duckUntil = 0;
      this.duckTimer = null;
      this.hostIncomingAudioEl = document.getElementById('hostIncomingAudio');
      this.videoSender = null;
      this.pauseCanvas = null;
      this.clipboardTimer = null;
      this.heartbeatTimer = null;
      this.keepWarmTimer = null;
      this.fallbackWatchdog = null;
      this.fallbackInterval = null;
      this.fallbackVideo = null;
      this.fallbackCanvas = null;
      this.fallbackEncoding = false;
      this.fallbackMime = '';
      this.fallbackSeq = 0;
      this.fallbackAckedSeq = 0;
      this.fallbackLastAckAt = 0;
      this.lastHostClipboard = '';

      this._bindSocketEvents();
    }

    setSocket(socket) {
      if (this.socket === socket) return;
      this.socket = socket;
      this._bindSocketEvents();
    }

    _bindSocketEvents() {
      if (!this.socket) return;

      this.socket.on('connect', () => {
        if (this.sessionId && this.rejoinToken) {
          this.socket.emit(
            'session:rejoin',
            { sessionId: this.sessionId, role: 'host', rejoinToken: this.rejoinToken },
            (ack) => {
              if (ack?.ok) {
                this.onLog('Signaling reconnected — active session preserved.');
                this._syncMainAndServerState();
                return;
              }
              if (this.sessionId) {
                this._cleanupSession();
                this.onEvent('session-ended', { reason: 'Session expired while offline' });
              }
              if (this.isHosting) {
                this._registerOnServer({ preferredDeviceId: this.deviceId, keepExistingPin: true })
                  .then(() => {
                    this.onLog(`Reconnected — Host active (${this.deviceId})`);
                    this.onEvent('hosting-changed', this.getState());
                  })
                  .catch((err) => {
                    this.onLog(`Auto-reconnect failed: ${err.message}`);
                  });
              }
            }
          );
          return;
        }
        if (this.isHosting) {
          this._registerOnServer({ preferredDeviceId: this.deviceId, keepExistingPin: true })
            .then(() => {
              this.onLog(`Reconnected — Host active (${this.deviceId})`);
              this.onEvent('hosting-changed', this.getState());
            })
            .catch((err) => {
              this.onLog(`Auto-reconnect failed: ${err.message}`);
            });
        }
      });

      this.socket.on('host:incoming-request', (req) => {
        if (!this.isHosting || this.sessionId) return;
        this.pendingRequest = req;
        this.onLog(`Incoming request from ${req.controllerName}`);
        window.remoteDesk.notifyIncomingRequest({ controllerName: req.controllerName });
        this.onEvent('incoming-request', req);
      });

      this.socket.on('host:request-cancelled', (data) => {
        if (this.pendingRequest?.requestId === data?.requestId) {
          this.pendingRequest = null;
          this.onLog('Incoming connection request was cancelled.');
          this.onEvent('request-cancelled');
        }
      });

      this.socket.on('session:approved', async (data) => {
        if (data?.role !== 'host') return;
        this.sessionId = data.sessionId;
        this.rejoinToken = String(data.rejoinToken || '');
        this.peerName = data.peerName || 'Controller';
        const src = this.getSelectedSource();
        const isWindow = src?.kind === 'window';
        this.allowControl = Boolean(data.allowControl) && !isWindow;
        this.paused = false;
        this.sessionIceServers = mergeIceServers(this.getIceServers(), data.iceServers);

        if (data.autoApproved) {
          this.onLog(`Unattended session started by ${this.peerName} (${this.allowControl ? 'View + Control' : 'View Only'})`);
          window.remoteDesk.notifyUnattendedConnected({ controllerName: this.peerName });
        } else {
          this.onLog(`Session approved for ${this.peerName} (${this.allowControl ? 'View + Control' : 'View Only'})`);
        }
        this._syncMainAndServerState();
        this.onEvent('session-started', this.getState());

        await this._startWebRtc();
      });

      this.socket.on('webrtc:answer', async (data) => {
        if (!this.pc || data?.sessionId !== this.sessionId || !data?.sdp) return;
        try {
          await this.pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
          while (this.pendingIceCandidates.length > 0 && this.pc) {
            const candidate = this.pendingIceCandidates.shift();
            try {
              await this.pc.addIceCandidate(new RTCIceCandidate(candidate));
            } catch {
              // ignore stale candidates
            }
          }
        } catch (err) {
          this.onLog(`Failed to apply answer: ${err.message}`);
        }
      });

      this.socket.on('webrtc:ice-candidate', async (data) => {
        if (data?.sessionId !== this.sessionId || !data?.candidate) return;
        if (!this.pc || !this.pc.remoteDescription || !this.pc.remoteDescription.type) {
          if (this.pendingIceCandidates.length < 64) {
            this.pendingIceCandidates.push(data.candidate);
          }
          return;
        }
        try {
          await this.pc.addIceCandidate(new RTCIceCandidate(data.candidate));
        } catch {
          // ignore stale candidates
        }
      });

      this.socket.on('webrtc:fallback-ack', (data) => {
        if (data?.sessionId !== this.sessionId) return;
        this.fallbackAckedSeq = Math.max(this.fallbackAckedSeq, Number(data.seq) || 0);
        this.fallbackLastAckAt = Date.now();
      });

      this.socket.on('webrtc:fallback-control', (data) => {
        if (data?.sessionId !== this.sessionId || !data?.payload) return;
        this._handleControlMessage(data.payload);
      });

      this.socket.on('webrtc:fallback-audio', (data) => {
        if (!this.sessionId || data?.sessionId !== this.sessionId) return;
        if (this._isWebRtcConnected() || this.speakerMuted) return;
        if (!this.relayPlayer && global.RemoteDeskAudio) {
          this.relayPlayer = new global.RemoteDeskAudio.PcmStreamPlayer({ muted: this.speakerMuted });
        }
        const res = this.relayPlayer?.playChunk({
          pcm16: data.pcm16,
          sampleRate: data.sampleRate || 16000,
        });
        if (res?.played && res.rms >= 0.008) {
          this._triggerSystemDuck();
        }
      });

      this.socket.on('session:ended', (data) => {
        if (!this.sessionId || (data?.sessionId && data.sessionId !== this.sessionId)) return;
        this.onLog(`Session ended: ${data?.reason || 'Peer disconnected'}`);
        this._cleanupSession();
        this.onEvent('session-ended', { reason: data?.reason || 'Peer disconnected' });
      });
    }

    getState() {
      return {
        isHosting: this.isHosting,
        deviceId: this.deviceId,
        pin: this.pin,
        sessionActive: Boolean(this.sessionId),
        peerName: this.peerName,
        allowControl: this.allowControl,
        paused: this.paused,
        hasSystemAudio: Boolean(this.systemAudioTrack),
        systemAudioMuted: Boolean(this.systemAudioMuted || !this.systemAudioTrack),
        micEnabled: Boolean(this.micEnabled),
        speakerMuted: Boolean(this.speakerMuted),
        peerListening: Boolean(this.peerListening),
        peerMicEnabled: Boolean(this.peerMicEnabled),
      };
    }

    async _registerOnServer({ preferredDeviceId, keepExistingPin = false } = {}) {
      if (!this.socket || !this.socket.connected) {
        throw new Error('Signaling server is offline. Check Settings.');
      }

      const source = this.getSelectedSource();
      if (!source) {
        throw new Error('Select a screen or window to share first.');
      }

      await window.remoteDesk.selectSource(source);

      if (!keepExistingPin || !/^\d{6}$/.test(this.pin)) {
        this.pin = generateLocalPin();
      }
      const unattended = this.getUnattendedConfig();
      const ack = await new Promise((resolve) => {
        this.socket.emit(
          'host:register',
          {
            deviceId: preferredDeviceId || this.deviceId || '',
            pin: this.pin,
            hostName: this.getDisplayName(),
            hostPlatform: this.getHostPlatform(),
            platform: this.getHostPlatform(),
            unattendedEnabled: Boolean(unattended?.enabled),
            unattendedPassword: unattended?.password || '',
            unattendedAllowControl: source.kind !== 'window',
            licenseKey: this.getLicenseKey(),
            installToken: this.getInstallToken(),
          },
          resolve
        );
      });

      if (!ack?.ok) {
        throw new Error(ack?.error || 'Could not register Host on signaling server');
      }

      this.deviceId = ack.deviceId;
      this.pin = ack.pin;
      return ack;
    }

    _startHeartbeat() {
      this._stopHeartbeat();
      this.heartbeatTimer = setInterval(() => {
        if (!this.isHosting || !this.socket?.connected || this.sessionId) return;
        this.socket.emit('host:heartbeat', { deviceId: this.deviceId }, (ack) => {
          if (ack?.ok && ack.registered === false && this.isHosting && !this.sessionId) {
            this._registerOnServer({ preferredDeviceId: this.deviceId, keepExistingPin: true })
              .then(() => {
                this.onLog('Heartbeat restored Host registration.');
                this.onEvent('hosting-changed', this.getState());
              })
              .catch(() => {});
          }
        });
      }, 25000);

      // Keep cloud free-tier hosts (e.g. Render) warm while actively waiting to share.
      this.keepWarmTimer = setInterval(() => {
        if (!this.isHosting) return;
        const baseUrl = String(this.getSignalingUrl() || '').replace(/\/+$/, '');
        if (/^https?:\/\//i.test(baseUrl)) {
          fetch(`${baseUrl}/health`).catch(() => {});
        }
      }, 240_000);
    }

    _stopHeartbeat() {
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
      if (this.keepWarmTimer) {
        clearInterval(this.keepWarmTimer);
        this.keepWarmTimer = null;
      }
    }

    async startHosting(preferredDeviceId) {
      await this._registerOnServer({ preferredDeviceId, keepExistingPin: false });
      this.isHosting = true;
      this._startHeartbeat();
      this._syncMainAndServerState();
      this.onLog(`Hosting started — Device ID ${this.deviceId}`);
      this.onEvent('hosting-changed', this.getState());
      return this.getState();
    }

    async stopHosting() {
      this._stopHeartbeat();
      this.isHosting = false;
      this._cleanupSession();
      this.pendingRequest = null;
      if (this.socket && this.socket.connected) {
        await new Promise((resolve) => this.socket.emit('host:unregister', resolve));
      }
      this._syncMainAndServerState();
      this.onLog('Hosting stopped.');
      this.onEvent('hosting-changed', this.getState());
      this.onEvent('request-cancelled');
    }

    async regeneratePin() {
      this.pin = generateLocalPin();
      if (this.isHosting && this.socket?.connected) {
        await new Promise((resolve) =>
          this.socket.emit('host:update-pin', { pin: this.pin }, resolve)
        );
        this.onLog('Generated a new 6-digit PIN.');
      }
      this.onEvent('pin-changed', this.pin);
      return this.pin;
    }

    async updateUnattended({ enabled, password }) {
      const src = this.getSelectedSource();
      if (!this.isHosting || !this.socket?.connected) {
        return { ok: true, localOnly: true };
      }
      const ack = await new Promise((resolve) => {
        this.socket.emit(
          'host:update-unattended',
          {
            enabled: Boolean(enabled),
            password: password || '',
            allowControl: src?.kind !== 'window',
            hostName: this.getDisplayName(),
            platform: this.getHostPlatform(),
            licenseKey: this.getLicenseKey(),
            installToken: this.getInstallToken(),
          },
          resolve
        );
      });
      if (ack?.ok) {
        this.onLog(enabled ? 'Unattended Personal Access enabled.' : 'Unattended Personal Access disabled.');
      }
      return ack;
    }

    respondToRequest(accepted, allowControl) {
      if (!this.pendingRequest || !this.socket?.connected) return;
      const src = this.getSelectedSource();
      const safeControl = Boolean(allowControl) && src?.kind !== 'window';
      const reqId = this.pendingRequest.requestId;
      this.pendingRequest = null;

      this.socket.emit('host:respond-request', {
        requestId: reqId,
        accepted: Boolean(accepted),
        allowControl: safeControl,
      });

      if (!accepted) {
        this.onLog('Declined incoming connection request.');
      }
    }

    async _startWebRtc() {
      try {
        const src = this.getSelectedSource();
        if (src) {
          await window.remoteDesk.selectSource(src);
        }

        const audioMode = src?.kind === 'window' ? 'none' : (this.getAudioMode() || 'loopback');
        this.systemAudioMuted = audioMode === 'none';
        this.micEnabled = false;
        this.speakerMuted = false;
        this.peerListening = false;
        this.peerMicEnabled = false;

        if (audioMode === 'loopback') {
          await window.remoteDesk.setSystemAudio(true);
          try {
            this.captureStream = await navigator.mediaDevices.getDisplayMedia({
              video: { frameRate: { ideal: 30, max: 60 } },
              audio: true,
            });
          } catch {
            // Fall back cleanly to video-only if loopback audio isn't available on this OS/device.
            await window.remoteDesk.setSystemAudio(false);
            this.captureStream = await navigator.mediaDevices.getDisplayMedia({
              video: { frameRate: { ideal: 30, max: 60 } },
              audio: false,
            });
          }
        } else {
          await window.remoteDesk.setSystemAudio(false);
          this.captureStream = await navigator.mediaDevices.getDisplayMedia({
            video: { frameRate: { ideal: 30, max: 60 } },
            audio: false,
          });
          if (audioMode.startsWith('device:')) {
            const deviceId = audioMode.slice('device:'.length);
            try {
              this.systemAudioStream = await navigator.mediaDevices.getUserMedia({
                audio: {
                  deviceId: { exact: deviceId },
                  echoCancellation: false,
                  noiseSuppression: false,
                  autoGainControl: false,
                },
                video: false,
              });
            } catch (err) {
              this.onLog(`Audio device unavailable, streaming video only: ${err.message}`);
            }
          }
        }

        const videoTrack = this.captureStream.getVideoTracks()[0];
        if (videoTrack) {
          videoTrack.addEventListener('ended', () => {
            if (this.sessionId) {
              this.disconnectSession('Screen capture ended');
            }
          });
        }

        this.systemAudioTrack =
          this.captureStream.getAudioTracks()[0] ||
          this.systemAudioStream?.getAudioTracks()[0] ||
          null;

        if (this.systemAudioTrack && this.captureStream.getAudioTracks().length > 0) {
          // Keep system audio alive even if monitor video tracks are switched later.
          this.systemAudioStream = new MediaStream([this.systemAudioTrack]);
        }

        this.pc = new RTCPeerConnection({ iceServers: this.sessionIceServers || this.getIceServers() });

        this.pc.ontrack = (event) => {
          if (event.track?.kind !== 'audio') return;
          if (!this.incomingAudioStream) {
            this.incomingAudioStream = new MediaStream();
          }
          if (!this.incomingAudioStream.getTracks().includes(event.track)) {
            this.incomingAudioStream.addTrack(event.track);
          }
          const incomingEl = this._getIncomingAudioEl();
          if (incomingEl) {
            if (incomingEl.srcObject !== this.incomingAudioStream) {
              incomingEl.srcObject = this.incomingAudioStream;
            }
            incomingEl.muted = this.speakerMuted;
            incomingEl.play().catch(() => {});
          }
          event.track.addEventListener('unmute', () => {
            const el = this._getIncomingAudioEl();
            if (el) {
              el.muted = this.speakerMuted;
              el.play().catch(() => {});
            }
          });
          this._startIncomingVoiceMonitor(this.incomingAudioStream);
        };

        this.pc.onicecandidate = (event) => {
          if (event.candidate && this.sessionId && this.socket?.connected) {
            this.socket.emit('webrtc:ice-candidate', {
              sessionId: this.sessionId,
              candidate: event.candidate.toJSON(),
            });
          }
        };

        this.pc.onconnectionstatechange = () => {
          const state = this.pc?.connectionState;
          if (state === 'connected') {
            if (this.iceRestartTimer) {
              clearTimeout(this.iceRestartTimer);
              this.iceRestartTimer = null;
            }
            this._stopFallbackRelay();
            return;
          }
          if (state === 'failed' || state === 'disconnected') {
            if (this.sessionId) {
              this.onLog(`Direct WebRTC ${state} — enabling HTTPS relay fallback.`);
              this._startFallbackRelay();
              if (state === 'failed') {
                this._scheduleIceRestart();
              }
            }
            return;
          }
          if (state === 'closed' && this.sessionId) {
            this.disconnectSession('WebRTC connection closed');
          }
        };

        this.videoSender = this.pc.addTrack(videoTrack, this.captureStream);
        this._applyVideoEncoding(this.qualityPreset);
        // Prefer H.264 / VP8 for iPadOS Safari & Android hardware decoding compatibility.
        try {
          const transceiver = this.pc.getTransceivers().find((t) => t.sender === this.videoSender);
          if (
            transceiver &&
            typeof transceiver.setCodecPreferences === 'function' &&
            typeof RTCRtpReceiver !== 'undefined' &&
            typeof RTCRtpReceiver.getCapabilities === 'function'
          ) {
            const caps = RTCRtpReceiver.getCapabilities('video');
            if (caps && Array.isArray(caps.codecs)) {
              const preferred = [
                ...caps.codecs.filter((c) => /video\/H264/i.test(c.mimeType)),
                ...caps.codecs.filter((c) => /video\/VP8/i.test(c.mimeType)),
                ...caps.codecs.filter((c) => !/video\/(H264|VP8)/i.test(c.mimeType)),
              ];
              if (preferred.length > 0) transceiver.setCodecPreferences(preferred);
            }
          }
        } catch {
          // ignore if codec preferences unsupported
        }

        // Always attach a persistent sendrecv WebAudio mixer track so Host Mic & System Audio
        // can be toggled live mid-session without SDP renegotiation.
        const mixedTrack = this._setupAudioMixer();
        if (mixedTrack) {
          const audioSender = this.pc.addTrack(mixedTrack, this.mixDestination.stream);
          try {
            const audioTr = this.pc.getTransceivers().find((t) => t.sender === audioSender);
            if (audioTr) audioTr.direction = 'sendrecv';
          } catch {
            // ignore if direction unsupported
          }
        } else {
          try {
            this.pc.addTransceiver('audio', { direction: 'sendrecv' });
          } catch {
            // ignore
          }
        }
        if (this.systemAudioTrack) {
          this.onLog('Desktop audio ready (toggle ON/OFF anytime).');
        }

        const fileChannel = this.pc.createDataChannel('files', { ordered: true });
        this.fileTransfer = new global.FileTransferChannel({
          channel: fileChannel,
          role: 'host',
          canReceive: () => this.allowControl && !this.paused && this.getAllowDataSync(),
          onProgress: (info) => this.onEvent('file-progress', info),
          onFileReceived: (info) => {
            this.onLog(`Received file: ${info.name}`);
            this.onEvent('file-received', info);
          },
          onFileSent: (info) => {
            this.onLog(`Sent file: ${info.name}`);
            this.onEvent('file-sent', info);
          },
          onError: (info) => this.onLog(`File transfer error: ${info.message}`),
        });

        this.dataChannel = this.pc.createDataChannel('control', { ordered: true });
        this.dataChannel.onopen = () => {
          this.sendScreensList();
          this.sendResolutionsList();
          this._broadcastAudioStatus();
          this._startClipboardWatcher();
        };
        this.dataChannel.onmessage = (event) => {
          let payload;
          try {
            payload = JSON.parse(event.data);
          } catch {
            return;
          }
          this._handleControlMessage(payload);
        };

        this.fastControlChannel = this.pc.createDataChannel('input-fast', {
          ordered: false,
          maxRetransmits: 0,
        });
        this.fastControlChannel.onmessage = (event) => {
          if (typeof event.data !== 'string') return;
          let payload;
          try {
            payload = JSON.parse(event.data);
          } catch {
            return;
          }
          this._handleControlMessage(payload);
        };

        const offer = await this.pc.createOffer();
        await this.pc.setLocalDescription(offer);
        this.socket.emit('webrtc:offer', {
          sessionId: this.sessionId,
          sdp: this.pc.localDescription.toJSON(),
        });

        // If direct P2P WebRTC hasn't connected within 3s (e.g. strict 4G/5G/iPad NAT), start relay fallback.
        if (this.fallbackWatchdog) clearTimeout(this.fallbackWatchdog);
        this.fallbackWatchdog = setTimeout(() => {
          if (this.sessionId && !this._isWebRtcConnected()) {
            this.onLog('Direct WebRTC slow to connect — enabling HTTPS relay fallback.');
            this._startFallbackRelay();
            this.sendScreensList();
            this.sendResolutionsList();
            this._broadcastAudioStatus();
            this._startClipboardWatcher();
          }
        }, 3000);
      } catch (err) {
        this.onLog(`Capture/WebRTC error: ${err.message}`);
        this.onEvent('capture-error', { message: err.message });
        this.disconnectSession(`Could not start screen sharing: ${err.message}`);
      }
    }

    _isWebRtcConnected() {
      return Boolean(
        this.pc &&
        (this.pc.connectionState === 'connected' || this.pc.iceConnectionState === 'connected' || this.pc.iceConnectionState === 'completed')
      );
    }

    _getQualityConfig(preset = this.qualityPreset) {
      const normalized = preset === 'fast' || preset === 'sharp' ? preset : 'auto';
      if (normalized === 'fast') {
        return {
          preset: 'fast',
          contentHint: 'motion',
          degradationPreference: 'maintain-framerate',
          maxBitrate: 1_500_000,
          maxFramerate: 45,
          scaleResolutionDownBy: 1.5,
          fallbackMaxWidth: 960,
          fallbackQuality: 0.5,
          fallbackIntervalMs: 55,
        };
      }
      if (normalized === 'sharp') {
        return {
          preset: 'sharp',
          contentHint: 'detail',
          degradationPreference: 'maintain-resolution',
          maxBitrate: 6_000_000,
          maxFramerate: 30,
          scaleResolutionDownBy: 1,
          fallbackMaxWidth: 1440,
          fallbackQuality: 0.78,
          fallbackIntervalMs: 85,
        };
      }
      return {
        preset: 'auto',
        contentHint: 'motion',
        degradationPreference: 'maintain-framerate',
        maxBitrate: 3_500_000,
        maxFramerate: 60,
        scaleResolutionDownBy: 1,
        fallbackMaxWidth: 1280,
        fallbackQuality: 0.62,
        fallbackIntervalMs: 65,
      };
    }

    _applyVideoEncoding(preset = this.qualityPreset) {
      const cfg = this._getQualityConfig(preset);
      this.qualityPreset = cfg.preset;
      const track = this.captureStream?.getVideoTracks?.()[0];
      if (track) {
        try { track.contentHint = cfg.contentHint; } catch { /* noop */ }
      }
      if (!this.videoSender || typeof this.videoSender.getParameters !== 'function') return;
      try {
        const params = this.videoSender.getParameters() || {};
        params.degradationPreference = cfg.degradationPreference;
        if (!Array.isArray(params.encodings) || params.encodings.length === 0) {
          params.encodings = [{}];
        }
        params.encodings[0].maxBitrate = cfg.maxBitrate;
        params.encodings[0].maxFramerate = cfg.maxFramerate;
        params.encodings[0].scaleResolutionDownBy = cfg.scaleResolutionDownBy;
        this.videoSender.setParameters(params).catch(() => {});
      } catch {
        // ignore unsupported sender parameters
      }
    }

    _scheduleIceRestart() {
      if (this.iceRestartTimer || !this.sessionId || !this.pc) return;
      const elapsed = Date.now() - this.lastIceRestartAt;
      const delayMs = elapsed >= 15_000 ? 3000 : Math.max(3000, 15_000 - elapsed);
      this.iceRestartTimer = setTimeout(async () => {
        this.iceRestartTimer = null;
        if (!this.sessionId || !this.pc || !this.socket?.connected || this.iceRestarting) return;
        if (this._isWebRtcConnected()) return;
        this.iceRestarting = true;
        this.lastIceRestartAt = Date.now();
        try {
          const offer = await this.pc.createOffer({ iceRestart: true });
          await this.pc.setLocalDescription(offer);
          this.socket.emit('webrtc:offer', {
            sessionId: this.sessionId,
            sdp: this.pc.localDescription.toJSON(),
          });
          this.onLog('Attempting automatic WebRTC ICE restart…');
        } catch {
          // Relay fallback keeps the session alive.
        } finally {
          this.iceRestarting = false;
        }
      }, delayMs);
    }

    _startFallbackRelay() {
      if (this.fallbackInterval || !this.sessionId || !this.captureStream) return;

      if (!this.fallbackVideo) {
        this.fallbackVideo = document.createElement('video');
        this.fallbackVideo.muted = true;
        this.fallbackVideo.playsInline = true;
        this.fallbackVideo.srcObject = this.captureStream;
        this.fallbackVideo.play().catch(() => {});
      }
      if (!this.fallbackCanvas) {
        this.fallbackCanvas = document.createElement('canvas');
      }
      if (!this.fallbackMime) {
        try {
          const probe = document.createElement('canvas');
          probe.width = 2;
          probe.height = 2;
          this.fallbackMime = probe.toDataURL('image/webp').startsWith('data:image/webp')
            ? 'image/webp'
            : 'image/jpeg';
        } catch {
          this.fallbackMime = 'image/jpeg';
        }
      }
      this.fallbackEncoding = false;
      this.fallbackSeq = 0;
      this.fallbackAckedSeq = 0;
      this.fallbackLastAckAt = Date.now();

      const cfg = this._getQualityConfig(this.qualityPreset);
      const mime = this.fallbackMime || 'image/jpeg';

      this.fallbackInterval = setInterval(() => {
        if (!this.sessionId || !this.socket?.connected) {
          this._stopFallbackRelay();
          return;
        }
        if (this._isWebRtcConnected()) {
          this._stopFallbackRelay();
          return;
        }
        if (this.fallbackEncoding) return;
        if (this.fallbackSeq - this.fallbackAckedSeq > 2 && Date.now() - this.fallbackLastAckAt < 1500) {
          return;
        }

        const ctx = this.fallbackCanvas.getContext('2d');
        if (!ctx) return;

        let width = cfg.fallbackMaxWidth;
        let height = Math.round((width * 9) / 16);
        if (this.paused) {
          if (!this.pauseCanvas) this.pauseCanvas = createPauseStreamTrack();
          this.fallbackCanvas.width = width;
          this.fallbackCanvas.height = height;
          ctx.drawImage(this.pauseCanvas.canvas, 0, 0, width, height);
        } else {
          if (this.fallbackVideo?.paused) {
            this.fallbackVideo.play().catch(() => {});
          }
          const vw = this.fallbackVideo?.videoWidth || 0;
          const vh = this.fallbackVideo?.videoHeight || 0;
          if (!vw || !vh) return;
          const scale = Math.min(1, cfg.fallbackMaxWidth / vw);
          width = Math.max(2, Math.round(vw * scale));
          height = Math.max(2, Math.round(vh * scale));
          this.fallbackCanvas.width = width;
          this.fallbackCanvas.height = height;
          ctx.drawImage(this.fallbackVideo, 0, 0, width, height);
        }

        const activeSessionId = this.sessionId;
        if (typeof this.fallbackCanvas.toBlob === 'function') {
          this.fallbackEncoding = true;
          this.fallbackCanvas.toBlob(
            async (blob) => {
              try {
                if (!blob || !this.sessionId || this.sessionId !== activeSessionId || !this.socket?.connected) {
                  return;
                }
                const frame = await blob.arrayBuffer();
                this.fallbackSeq += 1;
                this.socket.emit('webrtc:fallback-frame', {
                  sessionId: activeSessionId,
                  seq: this.fallbackSeq,
                  width,
                  height,
                  mime,
                  frame,
                });
              } catch {
                // ignore transient encode errors
              } finally {
                this.fallbackEncoding = false;
              }
            },
            mime,
            cfg.fallbackQuality
          );
          return;
        }

        let dataUrl = '';
        try {
          dataUrl = this.fallbackCanvas.toDataURL('image/jpeg', cfg.fallbackQuality);
        } catch {
          return;
        }
        this.fallbackSeq += 1;
        this.socket.emit('webrtc:fallback-frame', {
          sessionId: activeSessionId,
          seq: this.fallbackSeq,
          width,
          height,
          dataUrl,
        });
      }, cfg.fallbackIntervalMs);
    }

    _stopFallbackRelay() {
      if (this.fallbackWatchdog) {
        clearTimeout(this.fallbackWatchdog);
        this.fallbackWatchdog = null;
      }
      if (this.fallbackInterval) {
        clearInterval(this.fallbackInterval);
        this.fallbackInterval = null;
      }
      if (this.fallbackVideo) {
        try { this.fallbackVideo.srcObject = null; } catch { /* noop */ }
        this.fallbackVideo = null;
      }
      this.fallbackCanvas = null;
      this.fallbackEncoding = false;
    }

    _handleControlMessage(payload) {
      if (!payload || typeof payload !== 'object') return;

      // Always accept viewer audio/mic status updates even in View-Only mode.
      if (payload.type === 'viewer-audio-state') {
        this.peerListening = Boolean(payload.listening);
        this.peerMicEnabled = Boolean(payload.micEnabled);
        this.onEvent('session-updated', this.getState());
        return;
      }

      if (payload.type === 'set-quality') {
        this._applyVideoEncoding(payload.preset);
        if (this.fallbackInterval) {
          clearInterval(this.fallbackInterval);
          this.fallbackInterval = null;
          this.fallbackEncoding = false;
          this._startFallbackRelay();
        }
        return;
      }

      if (!this.allowControl || this.paused) return;

      if (payload.type === 'switch-screen') {
        this.switchScreen(payload.screenId);
        return;
      }
      if (payload.type === 'set-resolution') {
        if (!this.getAllowResolutionResize()) return;
        window.remoteDesk.setDisplayMode({
          width: Number(payload.width),
          height: Number(payload.height),
          hiDpi: Boolean(payload.hiDpi),
        }).then((res) => {
          if (res?.ok) {
            this.onLog(`Resized display to ${payload.width}×${payload.height} (auto-restores on disconnect)`);
            setTimeout(() => this.sendResolutionsList(), 400);
          } else {
            this.onLog(`Display resize failed: ${res?.error || 'unknown error'}`);
          }
        }).catch(() => {});
        return;
      }
      if (payload.type === 'restore-resolution') {
        window.remoteDesk.restoreDisplayMode().then((res) => {
          if (res?.ok && res.restored) {
            this.onLog('Restored original display resolution.');
            setTimeout(() => this.sendResolutionsList(), 400);
          }
        }).catch(() => {});
        return;
      }
      if (payload.type === 'clipboard-push') {
        if (!this.getAllowDataSync() || typeof payload.text !== 'string') return;
        this.lastHostClipboard = payload.text;
        window.remoteDesk.writeHostClipboard(payload.text).catch(() => {});
        return;
      }
      if (payload.type === 'clipboard-pull') {
        if (!this.getAllowDataSync()) return;
        window.remoteDesk.readHostClipboard().then((res) => {
          if (res?.ok) {
            this.lastHostClipboard = res.text;
            this._sendControl({ type: 'clipboard-data', text: res.text });
          }
        }).catch(() => {});
        return;
      }

      window.remoteDesk.sendRemoteInput(payload);
    }

    _sendControl(payload) {
      if (this.dataChannel && this.dataChannel.readyState === 'open') {
        try {
          this.dataChannel.send(JSON.stringify(payload));
          return;
        } catch {
          // fall through to socket relay
        }
      }
      if (this.sessionId && this.socket?.connected) {
        this.socket.emit('webrtc:fallback-control', {
          sessionId: this.sessionId,
          payload,
        });
      }
    }

    sendScreensList() {
      const screens = this.getScreenSources().map((s) => ({
        id: s.id,
        name: s.name,
        width: s.bounds?.width || 0,
        height: s.bounds?.height || 0,
      }));
      const active = this.getSelectedSource();
      this._sendControl({
        type: 'screens-list',
        screens,
        activeScreenId: active?.id || '',
      });
    }

    async switchScreen(screenId) {
      if (!this.sessionId || !this.allowControl || this.paused || !this.videoSender) return;
      const screens = this.getScreenSources();
      const target = screens.find((s) => s.id === screenId);
      if (!target || target.kind !== 'screen') return;

      try {
        await window.remoteDesk.selectSource(target);
        await window.remoteDesk.setSystemAudio(false);
        const nextStream = await navigator.mediaDevices.getDisplayMedia({
          video: { frameRate: { ideal: 30, max: 60 } },
          audio: false,
        });
        const newTrack = nextStream.getVideoTracks()[0];
        if (!newTrack) return;

        newTrack.addEventListener('ended', () => {
          if (this.sessionId && this.captureStream === nextStream) {
            this.disconnectSession('Screen capture ended');
          }
        });

        await this.videoSender.replaceTrack(newTrack);
        if (this.captureStream) {
          for (const t of this.captureStream.getVideoTracks()) t.stop();
        }
        this.captureStream = nextStream;
        this._applyVideoEncoding(this.qualityPreset);
        if (this.fallbackVideo) {
          this.fallbackVideo.srcObject = nextStream;
          this.fallbackVideo.play().catch(() => {});
        }
        this.onEvent('screen-switched', target);
        this.onLog(`Switched shared display to ${target.name}`);
        this.sendScreensList();
      } catch (err) {
        this.onLog(`Monitor switch failed: ${err.message}`);
      }
    }

    sendFiles(fileList) {
      if (!this.fileTransfer) return false;
      this.fileTransfer.enqueueFiles(fileList);
      return true;
    }

    _startClipboardWatcher() {
      this._stopClipboardWatcher();
      this.clipboardTimer = setInterval(async () => {
        if (!this.sessionId || !this.allowControl || this.paused || !this.getAllowDataSync()) return;
        const canSend = (this.dataChannel && this.dataChannel.readyState === 'open') || Boolean(this.socket?.connected);
        if (!canSend) return;
        try {
          const res = await window.remoteDesk.readHostClipboard();
          if (res?.ok && res.text && res.text !== this.lastHostClipboard) {
            this.lastHostClipboard = res.text;
            this._sendControl({ type: 'clipboard-data', text: res.text });
          }
        } catch {
          // ignore
        }
      }, 1200);
    }

    _stopClipboardWatcher() {
      if (this.clipboardTimer) {
        clearInterval(this.clipboardTimer);
        this.clipboardTimer = null;
      }
    }

    syncDataAllowSetting() {
      if (!this.getAllowDataSync()) {
        this.fileTransfer?.abortIncoming();
      }
      this._syncMainAndServerState();
    }

    async sendResolutionsList() {
      if (!this.getAllowResolutionResize() || this.getSelectedSource()?.kind === 'window') {
        this._sendControl({ type: 'resolutions-list', supported: false, current: null, modes: [], hasOriginal: false });
        return;
      }
      try {
        const res = await window.remoteDesk.listDisplayModes();
        this._sendControl({
          type: 'resolutions-list',
          supported: Boolean(res?.supported),
          current: res?.current || null,
          modes: Array.isArray(res?.modes) ? res.modes : [],
          hasOriginal: Boolean(res?.hasOriginal),
        });
      } catch {
        // ignore
      }
    }

    _setupAudioMixer() {
      const Ctor = typeof AudioContext !== 'undefined'
        ? AudioContext
        : (typeof webkitAudioContext !== 'undefined' ? webkitAudioContext : null);
      if (!Ctor) return null;

      try {
        this.mixAudioCtx = new Ctor();
        if (this.mixAudioCtx.state === 'suspended') {
          this.mixAudioCtx.resume().catch(() => {});
        }
        this.mixDestination = this.mixAudioCtx.createMediaStreamDestination();
        this.mixBusNode = this.mixAudioCtx.createGain();
        this.mixBusNode.gain.value = 1;
        this.mixBusNode.connect(this.mixDestination);

        this.systemGainNode = this.mixAudioCtx.createGain();
        this.systemGainNode.gain.value = 0;
        this.systemGainNode.connect(this.mixBusNode);

        this.micGainNode = this.mixAudioCtx.createGain();
        this.micGainNode.gain.value = 0;
        this.micGainNode.connect(this.mixBusNode);

        if (this.systemAudioTrack) {
          const sysStream = this.systemAudioStream || new MediaStream([this.systemAudioTrack]);
          this.systemSourceNode = this.mixAudioCtx.createMediaStreamSource(sysStream);
          this.systemSourceNode.connect(this.systemGainNode);
        }

        if (global.RemoteDeskAudio) {
          this.audioRelayCapturer = new global.RemoteDeskAudio.PcmChunkCapturer({
            audioContext: this.mixAudioCtx,
            sourceNode: this.mixBusNode,
            shouldCapture: () => Boolean(
              this.sessionId &&
              this.socket?.connected &&
              !this.paused &&
              !this._isWebRtcConnected() &&
              this.peerListening &&
              ((this.systemAudioTrack && !this.systemAudioMuted) || (this.micTrack && this.micEnabled))
            ),
            onChunk: ({ pcm16, sampleRate }) => {
              if (!this.sessionId || !this.socket?.connected) return;
              this.audioRelaySeq += 1;
              this.socket.emit('webrtc:fallback-audio', {
                sessionId: this.sessionId,
                seq: this.audioRelaySeq,
                sampleRate,
                pcm16: global.RemoteDeskAudio.encodePcm16Base64(pcm16),
              });
            },
          });
        }

        this._applyHostAudioGains();
        return this.mixDestination.stream.getAudioTracks()[0] || null;
      } catch (err) {
        this.onLog(`Audio mixer unavailable: ${err.message}`);
        return null;
      }
    }

    _startIncomingVoiceMonitor(stream) {
      this._stopIncomingVoiceMonitor();
      const Ctor = typeof AudioContext !== 'undefined'
        ? AudioContext
        : (typeof webkitAudioContext !== 'undefined' ? webkitAudioContext : null);
      if (!Ctor || !stream) return;

      try {
        this.incomingAnalyserCtx = new Ctor();
        if (this.incomingAnalyserCtx.state === 'suspended') {
          this.incomingAnalyserCtx.resume().catch(() => {});
        }
        const source = this.incomingAnalyserCtx.createMediaStreamSource(stream);
        const analyser = this.incomingAnalyserCtx.createAnalyser();
        analyser.fftSize = 256;
        source.connect(analyser);
        const buf = new Float32Array(analyser.fftSize);
        this.incomingAnalyserTimer = setInterval(() => {
          if (!this.sessionId || this.speakerMuted) return;
          analyser.getFloatTimeDomainData(buf);
          let sumSq = 0;
          for (let i = 0; i < buf.length; i += 1) {
            sumSq += buf[i] * buf[i];
          }
          const rms = Math.sqrt(sumSq / buf.length);
          if (rms >= 0.012) {
            this._triggerSystemDuck();
          }
        }, 80);
      } catch {
        // ignore analyser errors
      }
    }

    _stopIncomingVoiceMonitor() {
      if (this.incomingAnalyserTimer) {
        clearInterval(this.incomingAnalyserTimer);
        this.incomingAnalyserTimer = null;
      }
      if (this.incomingAnalyserCtx) {
        try { this.incomingAnalyserCtx.close().catch(() => {}); } catch { /* noop */ }
        this.incomingAnalyserCtx = null;
      }
    }

    _triggerSystemDuck() {
      // Prevent Mac/Windows system loopback from echoing the Viewer's voice back to them.
      this.duckUntil = Date.now() + 320;
      this._applyHostAudioGains();
      if (this.duckTimer) clearTimeout(this.duckTimer);
      this.duckTimer = setTimeout(() => {
        this.duckTimer = null;
        this._applyHostAudioGains();
      }, 340);
    }

    _applyHostAudioGains() {
      const ducked = !this.speakerMuted && Date.now() < this.duckUntil;
      if (this.systemAudioTrack) {
        this.systemAudioTrack.enabled = !this.paused && !this.systemAudioMuted;
      }
      if (this.systemGainNode) {
        const shouldSendSys = Boolean(this.systemAudioTrack && !this.paused && !this.systemAudioMuted);
        this.systemGainNode.gain.value = shouldSendSys ? (ducked ? 0.05 : 1) : 0;
      }
      if (this.micGainNode) {
        const shouldSendMic = Boolean(this.micTrack && !this.paused && this.micEnabled);
        this.micGainNode.gain.value = shouldSendMic ? 1 : 0;
      }
    }

    _broadcastAudioStatus() {
      this._sendControl({
        type: 'audio-status',
        hasAudio: true,
        hasSystemAudio: Boolean(this.systemAudioTrack),
        systemAudioMuted: Boolean(this.systemAudioMuted || !this.systemAudioTrack),
        hostMicEnabled: Boolean(this.micEnabled && !this.paused),
        hostSpeakerMuted: Boolean(this.speakerMuted),
      });
    }

    toggleSystemAudio() {
      if (!this.sessionId) return;
      if (!this.systemAudioTrack) {
        this.onLog('No system audio source captured for this share.');
        return;
      }
      this.systemAudioMuted = !this.systemAudioMuted;
      this._applyHostAudioGains();
      this._broadcastAudioStatus();
      this.onLog(this.systemAudioMuted ? 'Computer sound muted.' : 'Computer sound unmuted.');
      this.onEvent('session-updated', this.getState());
    }

    _getIncomingAudioEl() {
      if (!this.hostIncomingAudioEl) {
        this.hostIncomingAudioEl = document.getElementById('hostIncomingAudio');
      }
      return this.hostIncomingAudioEl;
    }

    async toggleMic() {
      if (!this.sessionId) return { ok: false, error: 'No active session' };
      if (this.micToggling) return { ok: false, error: 'Microphone toggle in progress' };
      this.micToggling = true;
      try {
        if (this.micEnabled || this.micStream) {
          this.micEnabled = false;
          if (this.micSourceNode) {
            try { this.micSourceNode.disconnect(); } catch { /* noop */ }
            this.micSourceNode = null;
          }
          if (this.micStream) {
            for (const t of this.micStream.getTracks()) {
              try { t.stop(); } catch { /* noop */ }
            }
            this.micStream = null;
          }
          this.micTrack = null;
          this._applyHostAudioGains();
          this._broadcastAudioStatus();
          this.onLog('Host microphone turned OFF.');
          this.onEvent('session-updated', this.getState());
          return { ok: true, enabled: false };
        }

        if (window.remoteDesk?.requestMicAccess) {
          const perm = await window.remoteDesk.requestMicAccess();
          if (!perm?.granted) {
            const msg = perm?.status === 'denied' || perm?.status === 'restricted'
              ? 'Microphone permission denied. Allow Duo in System Settings → Privacy & Security → Microphone.'
              : 'Microphone permission was not granted.';
            this.onLog(msg);
            return { ok: false, error: msg, status: perm?.status };
          }
        }

        const activeSessionId = this.sessionId;
        let stream = null;
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: {
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
            },
            video: false,
          });
        } catch (err) {
          const msg = `Could not access microphone: ${err.message}`;
          this.onLog(msg);
          return { ok: false, error: msg };
        }

        if (!this.sessionId || this.sessionId !== activeSessionId) {
          for (const t of stream.getTracks()) {
            try { t.stop(); } catch { /* noop */ }
          }
          return { ok: false, error: 'Session ended' };
        }

        this.micStream = stream;
        this.micTrack = stream.getAudioTracks()[0] || null;
        if (!this.micTrack) {
          for (const t of stream.getTracks()) t.stop();
          this.micStream = null;
          return { ok: false, error: 'No microphone track available' };
        }

        this.micTrack.addEventListener('ended', () => {
          if (this.micEnabled && this.micStream === stream) {
            this.micEnabled = false;
            this.micTrack = null;
            this.micStream = null;
            if (this.micSourceNode) {
              try { this.micSourceNode.disconnect(); } catch { /* noop */ }
              this.micSourceNode = null;
            }
            this._applyHostAudioGains();
            this._broadcastAudioStatus();
            this.onLog('Host microphone disconnected — turned OFF.');
            this.onEvent('session-updated', this.getState());
          }
        });

        if (this.mixAudioCtx && this.micGainNode) {
          if (this.mixAudioCtx.state === 'suspended') {
            this.mixAudioCtx.resume().catch(() => {});
          }
          if (this.micSourceNode) {
            try { this.micSourceNode.disconnect(); } catch { /* noop */ }
          }
          this.micSourceNode = this.mixAudioCtx.createMediaStreamSource(stream);
          this.micSourceNode.connect(this.micGainNode);
        }

        this.micEnabled = true;
        this._applyHostAudioGains();
        this._broadcastAudioStatus();
        this.onLog('Host microphone turned ON (live).');
        this.onEvent('session-updated', this.getState());
        return { ok: true, enabled: true };
      } finally {
        this.micToggling = false;
      }
    }

    toggleSpeaker() {
      if (!this.sessionId) return;
      this.speakerMuted = !this.speakerMuted;
      const incomingEl = this._getIncomingAudioEl();
      if (incomingEl) {
        incomingEl.muted = this.speakerMuted;
        if (!this.speakerMuted) {
          incomingEl.play().catch(() => {});
        }
      }
      this.relayPlayer?.setMuted(this.speakerMuted);
      this._applyHostAudioGains();
      this._broadcastAudioStatus();
      this.onLog(this.speakerMuted ? 'Host speaker muted (viewer voice silenced).' : 'Host speaker unmuted.');
      this.onEvent('session-updated', this.getState());
    }

    async togglePause() {
      if (!this.sessionId) return;
      this.paused = !this.paused;

      this._applyHostAudioGains();
      this._broadcastAudioStatus();
      if (this.paused) {
        this.fileTransfer?.abortIncoming();
      }

      if (this.videoSender) {
        try {
          if (this.paused) {
            if (!this.pauseCanvas) {
              this.pauseCanvas = createPauseStreamTrack();
            }
            await this.videoSender.replaceTrack(this.pauseCanvas.track);
          } else if (this.captureStream) {
            const liveTrack = this.captureStream.getVideoTracks()[0];
            if (liveTrack) {
              await this.videoSender.replaceTrack(liveTrack);
            }
          }
        } catch (err) {
          this.onLog(`Track swap error: ${err.message}`);
        }
      }

      this._syncMainAndServerState();
      this.onLog(this.paused ? 'Stream paused & input blocked.' : 'Stream resumed.');
      this.onEvent('session-updated', this.getState());
    }

    toggleAllowControl() {
      if (!this.sessionId) return;
      if (this.getSelectedSource()?.kind === 'window') return;
      this.allowControl = !this.allowControl;
      this._syncMainAndServerState();
      this.onLog(this.allowControl ? 'Remote control enabled.' : 'Switched to View Only.');
      this.onEvent('session-updated', this.getState());
    }

    _syncMainAndServerState() {
      window.remoteDesk.setHostSessionState({
        hosting: Boolean(this.isHosting),
        active: Boolean(this.sessionId),
        allowControl: this.allowControl,
        paused: this.paused,
        allowDataSync: Boolean(this.getAllowDataSync()),
        allowResolutionResize: Boolean(this.getAllowResolutionResize()),
        peerName: this.peerName,
      });

      if (this.sessionId && this.socket?.connected) {
        this.socket.emit('host:session-state', {
          paused: this.paused,
          allowControl: this.allowControl,
        });
      }
    }

    disconnectSession(reason = 'Host disconnected') {
      if (this.sessionId && this.socket?.connected) {
        this.socket.emit('session:end', { reason });
      }
      this.onLog(`Disconnected: ${reason}`);
      this._cleanupSession();
      this.onEvent('session-ended', { reason });
    }

    _cleanupSession() {
      this._stopClipboardWatcher();
      this._stopFallbackRelay();
      this._stopIncomingVoiceMonitor();
      if (this.duckTimer) {
        clearTimeout(this.duckTimer);
        this.duckTimer = null;
      }
      this.duckUntil = 0;
      if (this.iceRestartTimer) {
        clearTimeout(this.iceRestartTimer);
        this.iceRestartTimer = null;
      }
      this.iceRestarting = false;
      this.lastIceRestartAt = 0;
      this.sessionId = null;
      this.rejoinToken = '';
      this.peerName = '';
      this.allowControl = false;
      this.paused = false;
      this.sessionIceServers = null;
      this.pendingIceCandidates = [];
      this.lastHostClipboard = '';
      this.systemAudioMuted = false;
      this.micEnabled = false;
      this.micToggling = false;
      this.speakerMuted = false;
      this.peerListening = false;
      this.peerMicEnabled = false;

      if (this.audioRelayCapturer) {
        this.audioRelayCapturer.destroy();
        this.audioRelayCapturer = null;
      }
      if (this.relayPlayer) {
        this.relayPlayer.destroy();
        this.relayPlayer = null;
      }
      if (this.micSourceNode) {
        try { this.micSourceNode.disconnect(); } catch { /* noop */ }
        this.micSourceNode = null;
      }
      if (this.micStream) {
        for (const t of this.micStream.getTracks()) {
          try { t.stop(); } catch { /* noop */ }
        }
        this.micStream = null;
      }
      this.micTrack = null;
      if (this.systemSourceNode) {
        try { this.systemSourceNode.disconnect(); } catch { /* noop */ }
        this.systemSourceNode = null;
      }
      if (this.systemAudioStream) {
        for (const t of this.systemAudioStream.getTracks()) {
          try { t.stop(); } catch { /* noop */ }
        }
        this.systemAudioStream = null;
      }
      this.systemAudioTrack = null;
      this.systemGainNode = null;
      this.micGainNode = null;
      this.mixBusNode = null;
      this.mixDestination = null;
      if (this.mixAudioCtx) {
        try { this.mixAudioCtx.close().catch(() => {}); } catch { /* noop */ }
        this.mixAudioCtx = null;
      }
      this.incomingAudioStream = null;
      const incomingEl = this._getIncomingAudioEl();
      if (incomingEl) {
        incomingEl.srcObject = null;
        incomingEl.muted = false;
      }

      if (this.fileTransfer) {
        this.fileTransfer.close();
        this.fileTransfer = null;
      }
      if (this.fastControlChannel) {
        try { this.fastControlChannel.close(); } catch { /* noop */ }
        this.fastControlChannel = null;
      }
      if (this.dataChannel) {
        try { this.dataChannel.close(); } catch { /* noop */ }
        this.dataChannel = null;
      }
      this.qualityPreset = 'auto';
      this.fallbackEncoding = false;
      if (this.pc) {
        try { this.pc.close(); } catch { /* noop */ }
        this.pc = null;
      }
      if (this.captureStream) {
        for (const t of this.captureStream.getTracks()) t.stop();
        this.captureStream = null;
      }
      if (this.pauseCanvas) {
        for (const t of this.pauseCanvas.stream.getTracks()) t.stop();
        this.pauseCanvas = null;
      }
      this.videoSender = null;

      window.remoteDesk.setHostSessionState({
        hosting: Boolean(this.isHosting),
        active: false,
        allowControl: false,
        paused: false,
        allowDataSync: true,
        allowResolutionResize: true,
        peerName: '',
      });
    }
  }

  global.HostSession = HostSession;
})(window);
