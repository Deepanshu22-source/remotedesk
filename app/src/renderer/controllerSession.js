/**
 * Manages the Controller side: requesting connection with Device ID + PIN,
 * receiving WebRTC video, computing accurate letterboxed coordinates,
 * throttling mousemove, forwarding keyboard/mouse over the control DataChannel,
 * and polling FPS/RTT stats.
 */
(function initControllerSession(global) {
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

  class ControllerSession {
    constructor({ socket, getIceServers, getLocalPlatform, getLicenseKey, getInstallToken, videoEl, viewportEl, onEvent }) {
      this.socket = socket;
      this.getIceServers = getIceServers;
      this.getLocalPlatform = getLocalPlatform || (() => 'unknown');
      this.getLicenseKey = getLicenseKey || (() => '');
      this.getInstallToken = getInstallToken || (() => '');
      this.videoEl = videoEl;
      this.viewportEl = viewportEl;
      this.onEvent = onEvent;

      this.sessionId = null;
      this.rejoinToken = '';
      this.peerName = '';
      this.hostPlatform = 'unknown';
      this.swapCtrlMeta = false;
      this.sessionIceServers = null;
      this.allowControl = false;
      this.hostPaused = false;
      this.awaitingApproval = false;

      this.pc = null;
      this.pendingIceCandidates = [];
      this.remoteMediaStream = null;
      this.fallbackImgEl = document.getElementById('fallbackRemoteImg');
      this.usingFallback = false;
      this.fallbackWidth = 1280;
      this.fallbackHeight = 720;
      this.fallbackFrameCount = 0;
      this.fallbackObjectUrl = '';
      this.dataChannel = null;
      this.fastControlChannel = null;
      this.qualityPreset = 'auto';
      this.fileTransfer = null;
      this.statsTimer = null;
      this.clipboardTimer = null;
      this.autoSyncClipboard = false;
      this.lastLocalClipboard = '';
      this.remoteScreens = [];
      this.activeScreenId = '';
      this.remoteResolutions = [];
      this.remoteCurrentResolution = null;
      this.remoteHasOriginalRes = false;
      this.remoteHasAudio = false;
      this.remoteHasSystemAudio = false;
      this.hostSystemAudioMuted = false;
      this.hostMicEnabled = false;
      this.hostSpeakerMuted = false;
      this.audioMuted = true;
      this.micStream = null;
      this.micTrack = null;
      this.micEnabled = false;
      this.micToggling = false;
      this.audioTransceiver = null;
      this.relayPlayer = null;
      this.relayCapturer = null;
      this.audioRelaySeq = 0;
      this.lastFramesDecoded = 0;
      this.lastStatsTime = 0;
      this.lastMoveSentAt = 0;
      this.heldKeys = new Set();

      this._bindSocketEvents();
      this._bindInputListeners();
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
            { sessionId: this.sessionId, role: 'controller', rejoinToken: this.rejoinToken },
            (ack) => {
              if (!ack?.ok && !this._isWebRtcConnected() && this.sessionId) {
                this._cleanup();
                this.onEvent('session-ended', { reason: 'Session expired while offline' });
              }
            }
          );
        }
      });

      this.socket.on('controller:awaiting-approval', () => {
        this.awaitingApproval = true;
        this.onEvent('awaiting-approval');
      });

      this.socket.on('controller:rejected', (data) => {
        this.awaitingApproval = false;
        this.onEvent('rejected', { reason: data?.reason || 'Connection declined' });
      });

      this.socket.on('session:approved', (data) => {
        if (data?.role !== 'controller') return;
        this.awaitingApproval = false;
        this.sessionId = data.sessionId;
        this.rejoinToken = String(data.rejoinToken || '');
        this.peerName = data.peerName || 'Host';
        this.hostPlatform = data.hostPlatform || 'unknown';
        const localPlat = this.getLocalPlatform();
        this.swapCtrlMeta =
          this.hostPlatform !== 'unknown' &&
          localPlat !== 'unknown' &&
          (localPlat === 'darwin') !== (this.hostPlatform === 'darwin');
        this.sessionIceServers = mergeIceServers(this.getIceServers(), data.iceServers);
        this.allowControl = Boolean(data.allowControl);
        this.hostPaused = false;

        this._setupPeerConnection();
        this.onEvent('session-started', this.getState());
      });

      this.socket.on('webrtc:offer', async (data) => {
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
          const audioTr = this.pc.getTransceivers().find(
            (t) => t.receiver?.track?.kind === 'audio' || t.sender?.track?.kind === 'audio'
          );
          if (audioTr) {
            this.audioTransceiver = audioTr;
            try { audioTr.direction = 'sendrecv'; } catch { /* noop */ }
            if (this.micEnabled && this.micTrack) {
              await audioTr.sender.replaceTrack(this.micTrack).catch(() => {});
            }
          }
          const answer = await this.pc.createAnswer();
          await this.pc.setLocalDescription(answer);
          this.socket.emit('webrtc:answer', {
            sessionId: this.sessionId,
            sdp: this.pc.localDescription.toJSON(),
          });
        } catch (err) {
          this.onEvent('error', { message: `WebRTC answer failed: ${err.message}` });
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

      this.socket.on('webrtc:fallback-frame', (data) => {
        if (!this.sessionId || data?.sessionId !== this.sessionId) return;
        const hasBinary = data.frame instanceof ArrayBuffer || ArrayBuffer.isView(data.frame);
        const hasDataUrl = typeof data.dataUrl === 'string';
        if (!hasBinary && !hasDataUrl) return;
        if (this.socket?.connected) {
          this.socket.emit('webrtc:fallback-ack', { sessionId: this.sessionId, seq: data.seq });
        }
        const webrtcReady = Boolean(
          this.videoEl.videoWidth > 0 &&
          !this.videoEl.paused &&
          this.pc?.connectionState === 'connected'
        );
        if (webrtcReady) {
          if (this.usingFallback) {
            this.usingFallback = false;
            this.videoEl.classList.remove('hidden');
            this.fallbackImgEl?.classList.add('hidden');
          }
          return;
        }
        this.usingFallback = true;
        this.fallbackWidth = Number(data.width) || 1280;
        this.fallbackHeight = Number(data.height) || 720;
        this.fallbackFrameCount += 1;
        if (this.fallbackImgEl) {
          if (hasBinary) {
            const mime = data.mime === 'image/webp' ? 'image/webp' : 'image/jpeg';
            const blob = new Blob([data.frame], { type: mime });
            const nextUrl = URL.createObjectURL(blob);
            const prevUrl = this.fallbackObjectUrl;
            this.fallbackObjectUrl = nextUrl;
            this.fallbackImgEl.src = nextUrl;
            if (prevUrl) {
              try { URL.revokeObjectURL(prevUrl); } catch { /* noop */ }
            }
          } else {
            if (this.fallbackObjectUrl) {
              try { URL.revokeObjectURL(this.fallbackObjectUrl); } catch { /* noop */ }
              this.fallbackObjectUrl = '';
            }
            this.fallbackImgEl.src = data.dataUrl;
          }
          this.fallbackImgEl.classList.remove('hidden');
          this.videoEl.classList.add('hidden');
        }
      });

      this.socket.on('webrtc:fallback-control', (data) => {
        if (!this.sessionId || data?.sessionId !== this.sessionId || !data?.payload) return;
        this._handleControlMessage(data.payload);
      });

      this.socket.on('webrtc:fallback-audio', (data) => {
        if (!this.sessionId || data?.sessionId !== this.sessionId) return;
        if (this.audioMuted || this._isWebRtcConnected()) return;
        if (!this.relayPlayer && global.RemoteDeskAudio) {
          this.relayPlayer = new global.RemoteDeskAudio.PcmStreamPlayer({ muted: this.audioMuted });
        }
        this.relayPlayer?.playChunk({
          pcm16: data.pcm16,
          sampleRate: data.sampleRate || 16000,
        });
      });

      this.socket.on('host:session-state', (data) => {
        if (!this.sessionId || data?.sessionId !== this.sessionId) return;
        if (typeof data.paused === 'boolean') this.hostPaused = data.paused;
        if (typeof data.allowControl === 'boolean') this.allowControl = data.allowControl;
        if (!this.canSendInput()) this.releaseAllKeys();
        this.onEvent('session-updated', this.getState());
      });

      this.socket.on('session:ended', (data) => {
        if (!this.sessionId || (data?.sessionId && data.sessionId !== this.sessionId)) return;
        this._cleanup();
        this.onEvent('session-ended', {
          reason: data?.reason || 'Host disconnected',
          code: data?.code || '',
        });
      });
    }

    getState() {
      return {
        sessionActive: Boolean(this.sessionId),
        awaitingApproval: this.awaitingApproval,
        peerName: this.peerName,
        hostPlatform: this.hostPlatform,
        swapCtrlMeta: this.swapCtrlMeta,
        allowControl: this.allowControl,
        hostPaused: this.hostPaused,
        remoteScreens: this.remoteScreens,
        activeScreenId: this.activeScreenId,
        remoteHasAudio: this.remoteHasAudio,
        remoteHasSystemAudio: this.remoteHasSystemAudio,
        hostSystemAudioMuted: this.hostSystemAudioMuted,
        hostMicEnabled: this.hostMicEnabled,
        hostSpeakerMuted: this.hostSpeakerMuted,
        audioMuted: this.audioMuted,
        micEnabled: this.micEnabled,
        qualityPreset: this.qualityPreset,
        autoSyncClipboard: this.autoSyncClipboard,
      };
    }

    _isWebRtcConnected() {
      return Boolean(
        this.pc &&
        (this.pc.connectionState === 'connected' || this.pc.iceConnectionState === 'connected' || this.pc.iceConnectionState === 'completed')
      );
    }

    _sendSessionSignal(payload) {
      if (!this.sessionId) return;
      if (this.dataChannel && this.dataChannel.readyState === 'open') {
        try {
          this.dataChannel.send(JSON.stringify(payload));
          return;
        } catch {
          // fall through to socket relay
        }
      }
      if (this.socket?.connected) {
        this.socket.emit('webrtc:fallback-control', {
          sessionId: this.sessionId,
          payload,
        });
      }
    }

    _sendViewerAudioState() {
      this._sendSessionSignal({
        type: 'viewer-audio-state',
        listening: !this.audioMuted,
        micEnabled: Boolean(this.micEnabled),
      });
    }

    toggleAudioMute() {
      this.audioMuted = !this.audioMuted;
      this.videoEl.muted = this.audioMuted;
      if (!this.relayPlayer && global.RemoteDeskAudio) {
        this.relayPlayer = new global.RemoteDeskAudio.PcmStreamPlayer({ muted: this.audioMuted });
      }
      this.relayPlayer?.setMuted(this.audioMuted);
      if (!this.audioMuted) {
        this.relayPlayer?.unlock();
        this.videoEl.play().catch(() => {});
      }
      this._sendViewerAudioState();
      this.onEvent('session-updated', this.getState());
      return this.audioMuted;
    }

    async toggleMic() {
      if (!this.sessionId) return { ok: false, error: 'No active session' };
      if (this.micToggling) return { ok: false, error: 'Microphone toggle in progress' };
      this.micToggling = true;
      try {
        if (this.micEnabled || this.micStream) {
          this.micEnabled = false;
          if (this.relayCapturer) {
            this.relayCapturer.destroy();
            this.relayCapturer = null;
          }
          if (this.audioTransceiver?.sender) {
            try { await this.audioTransceiver.sender.replaceTrack(null); } catch { /* noop */ }
          }
          if (this.micStream) {
            for (const t of this.micStream.getTracks()) {
              try { t.stop(); } catch { /* noop */ }
            }
            this.micStream = null;
          }
          this.micTrack = null;
          this._sendViewerAudioState();
          this.onEvent('session-updated', this.getState());
          return { ok: true, enabled: false };
        }

        if (window.remoteDesk?.requestMicAccess) {
          const perm = await window.remoteDesk.requestMicAccess();
          if (!perm?.granted) {
            return {
              ok: false,
              error: perm?.status === 'denied' || perm?.status === 'restricted'
                ? 'Microphone permission denied. Allow Duo in System Settings → Privacy & Security → Microphone.'
                : 'Microphone permission was not granted.',
            };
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
          return { ok: false, error: `Could not access microphone: ${err.message}` };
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
            if (this.relayCapturer) {
              this.relayCapturer.destroy();
              this.relayCapturer = null;
            }
            this._sendViewerAudioState();
            this.onEvent('session-updated', this.getState());
          }
        });

        if (this.audioTransceiver?.sender) {
          try { await this.audioTransceiver.sender.replaceTrack(this.micTrack); } catch { /* noop */ }
        }

        if (global.RemoteDeskAudio) {
          if (this.relayCapturer) this.relayCapturer.destroy();
          this.relayCapturer = new global.RemoteDeskAudio.PcmChunkCapturer({
            stream,
            shouldCapture: () => Boolean(
              this.sessionId &&
              this.socket?.connected &&
              this.micEnabled &&
              !this._isWebRtcConnected() &&
              !this.hostSpeakerMuted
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

        this.micEnabled = true;
        this._sendViewerAudioState();
        this.onEvent('session-updated', this.getState());
        return { ok: true, enabled: true };
      } finally {
        this.micToggling = false;
      }
    }

    setQualityPreset(preset) {
      this.qualityPreset = preset === 'fast' || preset === 'sharp' ? preset : 'auto';
      this._sendSessionSignal({ type: 'set-quality', preset: this.qualityPreset });
      this.onEvent('session-updated', this.getState());
      return this.qualityPreset;
    }

    requestSwitchScreen(screenId) {
      if (!this.canSendInput()) return;
      this._sendControl({ type: 'switch-screen', screenId });
    }

    requestSetResolution(mode) {
      if (!this.canSendInput()) return;
      this._sendControl({
        type: 'set-resolution',
        width: Number(mode.width),
        height: Number(mode.height),
        hiDpi: Boolean(mode.hiDpi),
      });
    }

    requestRestoreResolution() {
      if (!this.canSendInput()) return;
      this._sendControl({ type: 'restore-resolution' });
    }

    async pushLocalClipboard() {
      if (!this.canSendInput()) return;
      const text = await window.remoteDesk.readLocalClipboard();
      this.lastLocalClipboard = text;
      this._sendControl({ type: 'clipboard-push', text });
    }

    pullRemoteClipboard() {
      if (!this.canSendInput()) return;
      this._sendControl({ type: 'clipboard-pull' });
    }

    setAutoSyncClipboard(enabled) {
      this.autoSyncClipboard = Boolean(enabled);
      if (this.autoSyncClipboard) {
        this._startClipboardWatcher();
      } else {
        this._stopClipboardWatcher();
      }
      this.onEvent('session-updated', this.getState());
    }

    _startClipboardWatcher() {
      this._stopClipboardWatcher();
      this.clipboardTimer = setInterval(async () => {
        if (!this.autoSyncClipboard || !this.canSendInput()) return;
        try {
          const text = await window.remoteDesk.readLocalClipboard();
          if (text && text !== this.lastLocalClipboard) {
            this.lastLocalClipboard = text;
            this._sendControl({ type: 'clipboard-push', text });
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

    sendFiles(fileList) {
      if (!this.fileTransfer) return false;
      this.fileTransfer.enqueueFiles(fileList);
      return true;
    }

    toggleSwapCtrlMeta() {
      this.releaseAllKeys();
      this.swapCtrlMeta = !this.swapCtrlMeta;
      this.onEvent('session-updated', this.getState());
      return this.swapCtrlMeta;
    }

    sendKeyTap(code, modifiers = [], opts = {}) {
      if (!this.canSendInput()) return;
      this._sendControl({
        type: 'keytap',
        code,
        modifiers,
        swapCtrlMeta: opts.swapCtrlMeta === undefined ? this.swapCtrlMeta : Boolean(opts.swapCtrlMeta),
      });
    }

    sendAndroidNav(action) {
      if (!this.canSendInput()) return;
      this._sendControl({
        type: 'android-nav',
        action: String(action || ''),
      });
    }

    canSendInput() {
      return Boolean(
        this.sessionId &&
        this.allowControl &&
        !this.hostPaused &&
        ((this.dataChannel && this.dataChannel.readyState === 'open') || Boolean(this.socket?.connected))
      );
    }

    async requestConnect({ deviceId, secret, pin, controllerName }) {
      if (!this.socket || !this.socket.connected) {
        throw new Error('Signaling server is offline. Check Settings.');
      }

      const authSecret = secret || pin || '';
      const ack = await new Promise((resolve) => {
        this.socket.emit(
          'controller:request-connect',
          {
            deviceId,
            secret: authSecret,
            pin: authSecret,
            controllerName,
            platform: this.getLocalPlatform(),
            licenseKey: this.getLicenseKey(),
            installToken: this.getInstallToken(),
          },
          resolve
        );
      });

      if (!ack?.ok) {
        const err = new Error(ack?.error || 'Connection request failed');
        err.code = ack?.code || '';
        throw err;
      }
      if (ack.status === 'approved') {
        this.awaitingApproval = false;
        return ack;
      }
      this.awaitingApproval = true;
      this.onEvent('awaiting-approval');
      return ack;
    }

    cancelRequest() {
      this.awaitingApproval = false;
      if (this.socket?.connected) {
        this.socket.emit('controller:cancel-request');
      }
      this.onEvent('cancelled');
    }

    _setupPeerConnection() {
      this.pc = new RTCPeerConnection({ iceServers: this.sessionIceServers || this.getIceServers() });
      this.remoteMediaStream = new MediaStream();

      this.pc.ontrack = (event) => {
        if (!this.remoteMediaStream.getTracks().includes(event.track)) {
          this.remoteMediaStream.addTrack(event.track);
        }
        if (event.track.kind === 'audio') {
          this.remoteHasAudio = true;
          this.onEvent('session-updated', this.getState());
        } else if (event.track.kind === 'video' && event.receiver) {
          try {
            if ('playoutDelayHint' in event.receiver) event.receiver.playoutDelayHint = 0;
            if ('jitterBufferTarget' in event.receiver) event.receiver.jitterBufferTarget = 0;
          } catch {
            // ignore unsupported receiver hints
          }
        }
        if (this.videoEl.srcObject !== this.remoteMediaStream) {
          this.videoEl.srcObject = this.remoteMediaStream;
        }
        this.videoEl.muted = this.audioMuted;
        if (this.videoEl.paused) {
          this.videoEl.play().catch(() => {
            this.audioMuted = true;
            this.videoEl.muted = true;
            this.videoEl.play().catch(() => {});
            this.onEvent('session-updated', this.getState());
          });
        }
      };

      this.pc.ondatachannel = (event) => {
        if (event.channel.label === 'input-fast') {
          this.fastControlChannel = event.channel;
          return;
        }
        if (event.channel.label === 'control') {
          this.dataChannel = event.channel;
          this.dataChannel.onopen = () => {
            this._sendViewerAudioState();
          };
          this.dataChannel.onmessage = (msgEvent) => {
            if (typeof msgEvent.data !== 'string') return;
            let msg;
            try { msg = JSON.parse(msgEvent.data); } catch { return; }
            this._handleControlMessage(msg);
          };
          return;
        }
        if (event.channel.label === 'files') {
          this.fileTransfer = new global.FileTransferChannel({
            channel: event.channel,
            role: 'controller',
            canReceive: () => Boolean(this.sessionId),
            onProgress: (info) => this.onEvent('file-progress', info),
            onFileReceived: (info) => this.onEvent('file-received', info),
            onFileSent: (info) => this.onEvent('file-sent', info),
            onError: (info) => this.onEvent('file-error', info),
          });
        }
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
        if (state === 'connected' && this.videoEl.videoWidth > 0) {
          this.usingFallback = false;
          this.videoEl.classList.remove('hidden');
          this.fallbackImgEl?.classList.add('hidden');
        }
        if (state === 'closed' && this.sessionId) {
          this.disconnect('WebRTC connection closed');
        }
      };

      this._startStatsPolling();
    }

    _handleControlMessage(msg) {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'screens-list') {
        this.remoteScreens = Array.isArray(msg.screens) ? msg.screens : [];
        this.activeScreenId = msg.activeScreenId || '';
        this.onEvent('screens-updated', {
          screens: this.remoteScreens,
          activeScreenId: this.activeScreenId,
        });
      } else if (msg.type === 'resolutions-list') {
        this.remoteResolutions = Array.isArray(msg.modes) ? msg.modes : [];
        this.remoteCurrentResolution = msg.current || null;
        this.remoteHasOriginalRes = Boolean(msg.hasOriginal);
        this.onEvent('resolutions-updated', {
          modes: this.remoteResolutions,
          current: this.remoteCurrentResolution,
          hasOriginal: this.remoteHasOriginalRes,
        });
      } else if (msg.type === 'audio-status') {
        this.remoteHasAudio = Boolean(msg.hasAudio);
        if (msg.hasSystemAudio !== undefined) {
          this.remoteHasSystemAudio = Boolean(msg.hasSystemAudio);
        }
        if (msg.systemAudioMuted !== undefined) {
          this.hostSystemAudioMuted = Boolean(msg.systemAudioMuted);
        }
        if (msg.hostMicEnabled !== undefined) {
          this.hostMicEnabled = Boolean(msg.hostMicEnabled);
        }
        if (msg.hostSpeakerMuted !== undefined) {
          this.hostSpeakerMuted = Boolean(msg.hostSpeakerMuted);
        }
        this.onEvent('session-updated', this.getState());
      } else if (msg.type === 'clipboard-data' && typeof msg.text === 'string') {
        this.lastLocalClipboard = msg.text;
        if (this.autoSyncClipboard) {
          window.remoteDesk.writeLocalClipboard(msg.text).catch(() => {});
        }
        this.onEvent('clipboard-received', msg.text);
      }
    }

    _startStatsPolling() {
      this._stopStatsPolling();
      this.lastFramesDecoded = 0;
      this.lastStatsTime = performance.now();

      this.statsTimer = setInterval(async () => {
        if (!this.pc) return;
        try {
          const report = await this.pc.getStats();
          let fps = null;
          let rttMs = null;

          report.forEach((stat) => {
            if (stat.type === 'inbound-rtp' && stat.kind === 'video') {
              const now = performance.now();
              const frames = Number(stat.framesDecoded) || 0;
              const elapsedSec = (now - this.lastStatsTime) / 1000;
              if (elapsedSec > 0.25 && frames >= this.lastFramesDecoded) {
                fps = Math.round((frames - this.lastFramesDecoded) / elapsedSec);
              }
              this.lastFramesDecoded = frames;
              this.lastStatsTime = now;
            }
            if (stat.type === 'candidate-pair' && stat.state === 'succeeded' && stat.currentRoundTripTime != null) {
              rttMs = Math.round(stat.currentRoundTripTime * 1000);
            }
          });

          const relayFps = this.fallbackFrameCount;
          this.fallbackFrameCount = 0;
          this.onEvent('stats', {
            fps: fps != null ? fps : (this.usingFallback ? relayFps : null),
            rttMs,
            usingFallback: this.usingFallback,
          });
        } catch {
          // ignore
        }
      }, 1000);
    }

    _stopStatsPolling() {
      if (this.statsTimer) {
        clearInterval(this.statsTimer);
        this.statsTimer = null;
      }
    }

    _sendControl(payload) {
      if (!this.canSendInput()) return;
      if (
        (payload.type === 'mousemove' || payload.type === 'wheel') &&
        this.fastControlChannel &&
        this.fastControlChannel.readyState === 'open'
      ) {
        try {
          this.fastControlChannel.send(JSON.stringify(payload));
          return;
        } catch {
          // fall through to reliable channel
        }
      }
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

    _coordsFromEvent(event) {
      const targetEl = this.usingFallback && this.fallbackImgEl ? this.fallbackImgEl : this.videoEl;
      const rect = targetEl.getBoundingClientRect();
      const vw = this.usingFallback ? this.fallbackWidth : this.videoEl.videoWidth;
      const vh = this.usingFallback ? this.fallbackHeight : this.videoEl.videoHeight;
      return global.RemoteDeskMath.computeVideoNormalizedCoords(
        event.clientX,
        event.clientY,
        rect,
        vw,
        vh
      );
    }

    _bindInputListeners() {
      this.viewportEl.addEventListener('mousemove', (e) => {
        if (!this.canSendInput()) return;
        const now = performance.now();
        if (now - this.lastMoveSentAt < 16) return; // ~60 Hz throttle
        const pt = this._coordsFromEvent(e);
        if (!pt) return;
        this.lastMoveSentAt = now;
        this._sendControl({ type: 'mousemove', x: pt.x, y: pt.y });
      });

      this.viewportEl.addEventListener('mousedown', (e) => {
        this.viewportEl.focus();
        if (!this.canSendInput()) return;
        const pt = this._coordsFromEvent(e);
        if (!pt) return;
        e.preventDefault();
        this._sendControl({ type: 'mousedown', button: e.button, x: pt.x, y: pt.y });
      });

      this.viewportEl.addEventListener('mouseup', (e) => {
        if (!this.canSendInput()) return;
        const pt = this._coordsFromEvent(e);
        if (!pt) return;
        e.preventDefault();
        this._sendControl({ type: 'mouseup', button: e.button, x: pt.x, y: pt.y });
      });

      this.viewportEl.addEventListener('contextmenu', (e) => {
        if (this.canSendInput()) e.preventDefault();
      });

      this.viewportEl.addEventListener('wheel', (e) => {
        if (!this.canSendInput()) return;
        const pt = this._coordsFromEvent(e);
        if (!pt) return;
        e.preventDefault();
        this._sendControl({ type: 'wheel', deltaX: e.deltaX, deltaY: e.deltaY });
      }, { passive: false });

      this.viewportEl.addEventListener('keydown', (e) => {
        if (!this.canSendInput()) return;
        e.preventDefault();
        this.heldKeys.add(e.code);
        this._sendControl({ type: 'keydown', code: e.code, swapCtrlMeta: this.swapCtrlMeta });
      });

      this.viewportEl.addEventListener('keyup', (e) => {
        if (!this.canSendInput()) return;
        e.preventDefault();
        this.heldKeys.delete(e.code);
        this._sendControl({ type: 'keyup', code: e.code, swapCtrlMeta: this.swapCtrlMeta });
      });

      window.addEventListener('blur', () => {
        this.releaseAllKeys();
      });
    }

    releaseAllKeys() {
      const canSendDc = Boolean(this.dataChannel && this.dataChannel.readyState === 'open');
      const canSendRelay = Boolean(!canSendDc && this.sessionId && this.socket?.connected);
      if (!canSendDc && !canSendRelay) {
        this.heldKeys.clear();
        return;
      }
      const sendRaw = (obj) => {
        if (canSendDc) {
          try {
            this.dataChannel.send(JSON.stringify(obj));
          } catch {
            // noop
          }
        } else if (canSendRelay) {
          this.socket.emit('webrtc:fallback-control', {
            sessionId: this.sessionId,
            payload: obj,
          });
        }
      };
      for (const code of this.heldKeys) {
        sendRaw({ type: 'keyup', code, swapCtrlMeta: this.swapCtrlMeta });
      }
      this.heldKeys.clear();
      sendRaw({ type: 'release-all' });
    }

    disconnect(reason = 'Controller disconnected') {
      if (this.sessionId && this.socket?.connected) {
        this.socket.emit('session:end', { reason });
      }
      this._cleanup();
      this.onEvent('session-ended', { reason });
    }

    _cleanup() {
      this._stopClipboardWatcher();
      this.releaseAllKeys();
      this._stopStatsPolling();
      this.sessionId = null;
      this.rejoinToken = '';
      this.peerName = '';
      this.hostPlatform = 'unknown';
      this.swapCtrlMeta = false;
      this.sessionIceServers = null;
      this.pendingIceCandidates = [];
      this.allowControl = false;
      this.hostPaused = false;
      this.awaitingApproval = false;
      this.remoteScreens = [];
      this.activeScreenId = '';
      this.remoteResolutions = [];
      this.remoteCurrentResolution = null;
      this.remoteHasOriginalRes = false;
      this.remoteHasAudio = false;
      this.remoteHasSystemAudio = false;
      this.hostSystemAudioMuted = false;
      this.hostMicEnabled = false;
      this.hostSpeakerMuted = false;
      this.audioMuted = true;
      this.micEnabled = false;
      this.micToggling = false;
      this.audioTransceiver = null;
      if (this.relayCapturer) {
        this.relayCapturer.destroy();
        this.relayCapturer = null;
      }
      if (this.relayPlayer) {
        this.relayPlayer.destroy();
        this.relayPlayer = null;
      }
      if (this.micStream) {
        for (const t of this.micStream.getTracks()) {
          try { t.stop(); } catch { /* noop */ }
        }
        this.micStream = null;
      }
      this.micTrack = null;
      this.usingFallback = false;
      this.fallbackFrameCount = 0;
      this.remoteMediaStream = null;
      this.videoEl.muted = true;
      this.videoEl.classList.remove('hidden');
      if (this.fallbackObjectUrl) {
        try { URL.revokeObjectURL(this.fallbackObjectUrl); } catch { /* noop */ }
        this.fallbackObjectUrl = '';
      }
      if (this.fallbackImgEl) {
        this.fallbackImgEl.removeAttribute('src');
        this.fallbackImgEl.classList.add('hidden');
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
      if (this.pc) {
        try { this.pc.close(); } catch { /* noop */ }
        this.pc = null;
      }
      this.videoEl.srcObject = null;
    }
  }

  global.ControllerSession = ControllerSession;
})(window);
