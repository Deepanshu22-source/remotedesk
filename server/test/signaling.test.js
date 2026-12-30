const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { io: ioClient } = require('socket.io-client');
const { createSignalingServer } = require('../src/index');
const { resolveIceServers, getTurnProviderName, sanitizeIceServers, resolveTurnTtlSeconds } = require('../src/ice');

function connectClient(url) {
  return new Promise((resolve, reject) => {
    const socket = ioClient(url, {
      transports: ['websocket'],
      forceNew: true,
    });
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}

function emitAck(socket, event, payload) {
  return new Promise((resolve) => {
    socket.emit(event, payload, resolve);
  });
}

function waitForEvent(socket, event, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${event}`)), timeoutMs);
    socket.once(event, (data) => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

describe('RemoteDesk signaling server', () => {
  let srv;
  let baseUrl;

  before(async () => {
    srv = createSignalingServer({
      corsOrigin: '*',
      rateLimiter: { maxFailures: 5, windowMs: 60_000, blockMs: 60_000 },
    });
    await new Promise((resolve) => srv.httpServer.listen(0, '127.0.0.1', resolve));
    const addr = srv.httpServer.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    srv.io.close();
    await new Promise((resolve) => srv.httpServer.close(resolve));
  });

  it('exposes /health and tracks registered hosts', async () => {
    const host = await connectClient(baseUrl);
    try {
      const reg = await emitAck(host, 'host:register', {
        pin: '123456',
        hostName: 'Test Mac',
        platform: 'darwin',
      });
      assert.equal(reg.ok, true);
      assert.match(reg.deviceId, /^\d{3}-\d{3}-\d{3}$/);
      assert.equal(reg.pin, '123456');

      const res = await fetch(`${baseUrl}/health`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.status, 'ok');
      assert.equal(body.activeHosts, 1);
    } finally {
      host.disconnect();
    }
  });

  it('rejects wrong PINs and rate-limits after 5 failures', async () => {
    const host = await connectClient(baseUrl);
    const controller = await connectClient(baseUrl);
    try {
      const reg = await emitAck(host, 'host:register', {
        pin: '654321',
        hostName: 'Locked Host',
        platform: 'darwin',
      });

      for (let i = 1; i <= 4; i++) {
        const res = await emitAck(controller, 'controller:request-connect', {
          deviceId: reg.deviceId,
          pin: '000000',
          controllerName: 'Attacker',
        });
        assert.equal(res.ok, false);
        assert.equal(res.code, 'INVALID_PIN');
      }

      const fifth = await emitAck(controller, 'controller:request-connect', {
        deviceId: reg.deviceId,
        pin: '000000',
        controllerName: 'Attacker',
      });
      assert.equal(fifth.ok, false);
      assert.equal(fifth.code, 'RATE_LIMITED');

      // Even the right PIN is blocked during the lockout window.
      const blocked = await emitAck(controller, 'controller:request-connect', {
        deviceId: reg.deviceId,
        pin: '654321',
        controllerName: 'Attacker',
      });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.code, 'RATE_LIMITED');
    } finally {
      host.disconnect();
      controller.disconnect();
    }
  });

  it('handles Host declining an incoming request', async () => {
    const host = await connectClient(baseUrl);
    const controller = await connectClient(baseUrl);
    try {
      const reg = await emitAck(host, 'host:register', {
        pin: '246810',
        hostName: 'Host Decline Test',
      });

      const incomingPromise = waitForEvent(host, 'host:incoming-request');
      const rejectedPromise = waitForEvent(controller, 'controller:rejected');

      const reqAck = await emitAck(controller, 'controller:request-connect', {
        deviceId: reg.deviceId,
        pin: '246810',
        controllerName: 'Visitor',
      });
      assert.equal(reqAck.ok, true);

      const incoming = await incomingPromise;
      assert.equal(incoming.controllerName, 'Visitor');

      const respAck = await emitAck(host, 'host:respond-request', {
        requestId: incoming.requestId,
        accepted: false,
      });
      assert.equal(respAck.ok, true);
      assert.equal(respAck.accepted, false);

      const rejected = await rejectedPromise;
      assert.equal(rejected.requestId, incoming.requestId);
    } finally {
      host.disconnect();
      controller.disconnect();
    }
  });

  it('pairs Host and Controller, relays SDP/ICE/state, blocks outsiders, and cleans up on end', async () => {
    const host = await connectClient(baseUrl);
    const controller = await connectClient(baseUrl);
    const outsider = await connectClient(baseUrl);
    try {
      const reg = await emitAck(host, 'host:register', {
        pin: '135790',
        hostName: 'Studio Mac',
      });

      const incomingPromise = waitForEvent(host, 'host:incoming-request');
      await emitAck(controller, 'controller:request-connect', {
        deviceId: reg.deviceId,
        pin: '135790',
        controllerName: 'Laptop Controller',
      });
      const incoming = await incomingPromise;

      const hostApprovedP = waitForEvent(host, 'session:approved');
      const ctrlApprovedP = waitForEvent(controller, 'session:approved');

      await emitAck(host, 'host:respond-request', {
        requestId: incoming.requestId,
        accepted: true,
        allowControl: true,
      });

      const hostApproved = await hostApprovedP;
      const ctrlApproved = await ctrlApprovedP;
      assert.equal(hostApproved.sessionId, ctrlApproved.sessionId);
      assert.equal(ctrlApproved.allowControl, true);

      // Outsider attempting to inject SDP/ICE must be ignored.
      let outsiderOfferDelivered = false;
      controller.once('webrtc:offer', (data) => {
        if (data.sdp?.sdp === 'evil') outsiderOfferDelivered = true;
      });
      outsider.emit('webrtc:offer', {
        sessionId: hostApproved.sessionId,
        sdp: { type: 'offer', sdp: 'evil' },
      });

      // Legitimate SDP offer/answer & ICE relay.
      const offerP = waitForEvent(controller, 'webrtc:offer');
      host.emit('webrtc:offer', {
        sessionId: hostApproved.sessionId,
        sdp: { type: 'offer', sdp: 'legit-offer' },
      });
      const offer = await offerP;
      assert.equal(offer.sdp.sdp, 'legit-offer');
      assert.equal(outsiderOfferDelivered, false);

      const answerP = waitForEvent(host, 'webrtc:answer');
      controller.emit('webrtc:answer', {
        sessionId: ctrlApproved.sessionId,
        sdp: { type: 'answer', sdp: 'legit-answer' },
      });
      const answer = await answerP;
      assert.equal(answer.sdp.sdp, 'legit-answer');

      const iceP = waitForEvent(host, 'webrtc:ice-candidate');
      controller.emit('webrtc:ice-candidate', {
        sessionId: ctrlApproved.sessionId,
        candidate: { candidate: 'candidate:1' },
      });
      const ice = await iceP;
      assert.equal(ice.candidate.candidate, 'candidate:1');

      // Pause state relay.
      const stateP = waitForEvent(controller, 'host:session-state');
      host.emit('host:session-state', { paused: true, allowControl: true });
      const state = await stateP;
      assert.equal(state.paused, true);

      // End session cleanly.
      const endedP = waitForEvent(controller, 'session:ended');
      host.emit('session:end', { reason: 'Host clicked disconnect' });
      const ended = await endedP;
      assert.equal(ended.reason, 'Host clicked disconnect');
      assert.equal(srv.rooms.getStats().activeSessions, 0);
    } finally {
      host.disconnect();
      controller.disconnect();
      outsider.disconnect();
    }
  });

  it('serves the Android Mobile Web / PWA controller static assets and /api/info', async () => {
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(htmlRes.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(htmlRes.headers.get('referrer-policy'), 'no-referrer');
    assert.match(htmlRes.headers.get('content-security-policy') || '', /default-src 'self'/);
    const html = await htmlRes.text();
    assert.match(html, /RemoteDesk/);
    assert.match(html, /\/socket\.io\/socket\.io\.js/);

    const manifestRes = await fetch(`${baseUrl}/manifest.webmanifest`);
    assert.equal(manifestRes.status, 200);
    const manifest = await manifestRes.json();
    assert.equal(manifest.display, 'standalone');

    const jsRes = await fetch(`${baseUrl}/mobile.js`);
    assert.equal(jsRes.status, 200);

    const audioEngineRes = await fetch(`${baseUrl}/audioEngine.js`);
    assert.equal(audioEngineRes.status, 200);

    const swRes = await fetch(`${baseUrl}/sw.js`);
    assert.equal(swRes.status, 200);

    const sioRes = await fetch(`${baseUrl}/socket.io/socket.io.js`);
    assert.equal(sioRes.status, 200);

    const infoRes = await fetch(`${baseUrl}/api/info`);
    assert.equal(infoRes.status, 200);
    const info = await infoRes.json();
    assert.ok(Array.isArray(info.lanAddresses));
    assert.equal(info.turnProvider, 'stun-only');
    assert.match(info.downloads?.apkUrl || '', /RemoteDesk-Android\.apk/);
  });

  it('resolves STUN-only, Coturn HMAC-SHA1, and static TURN ICE servers', async () => {
    assert.equal(getTurnProviderName({}), 'stun-only');
    const stunOnly = await resolveIceServers({});
    assert.equal(stunOnly.provider, 'stun-only');
    assert.ok(stunOnly.iceServers.length >= 2);

    const hmacEnv = {
      TURN_URLS: 'turn:turn.example.com:3478,turns:turn.example.com:5349',
      TURN_SECRET: 'super-secret-key',
    };
    assert.equal(getTurnProviderName(hmacEnv), 'coturn-hmac');
    const hmac = await resolveIceServers(hmacEnv);
    assert.equal(hmac.provider, 'coturn-hmac');
    const turnEntry = hmac.iceServers.find((s) => Array.isArray(s.urls));
    assert.ok(turnEntry);
    assert.deepEqual(turnEntry.urls, ['turn:turn.example.com:3478', 'turns:turn.example.com:5349']);
    assert.match(turnEntry.username, /^\d+:remotedesk$/);
    assert.ok(typeof turnEntry.credential === 'string' && turnEntry.credential.length > 10);

    const staticEnv = {
      TURN_URLS: 'turn:static.example.com:3478',
      TURN_USERNAME: 'u1',
      TURN_CREDENTIAL: 'p1',
    };
    assert.equal(getTurnProviderName(staticEnv), 'static-turn');
    const stat = await resolveIceServers(staticEnv);
    const statTurn = stat.iceServers.find((s) => s.username === 'u1');
    assert.equal(statTurn.credential, 'p1');
  });

  it('supports opt-in unattended password access with min length, auto-approve, hostPlatform, and rate limiting', async () => {
    const host = await connectClient(baseUrl);
    const controller = await connectClient(baseUrl);
    try {
      const reg = await emitAck(host, 'host:register', {
        pin: '112233',
        hostName: 'Office PC',
        hostPlatform: 'win32',
        unattendedEnabled: false,
      });
      assert.equal(reg.unattendedEnabled, false);

      // Rejects too-short password (<8 chars).
      const tooShort = await emitAck(host, 'host:update-unattended', {
        enabled: true,
        password: 'short',
      });
      assert.equal(tooShort.ok, false);

      // Enables valid unattended password.
      const enabled = await emitAck(host, 'host:update-unattended', {
        enabled: true,
        password: 'StrongPassword!42',
        allowControl: true,
      });
      assert.equal(enabled.ok, true);
      assert.equal(enabled.unattendedEnabled, true);

      // Connects immediately without waiting for approval popup.
      const hostApprovedP = waitForEvent(host, 'session:approved');
      const ctrlApprovedP = waitForEvent(controller, 'session:approved');
      const ack = await emitAck(controller, 'controller:request-connect', {
        deviceId: reg.deviceId,
        secret: 'StrongPassword!42',
        controllerName: 'My Mac',
      });
      assert.equal(ack.ok, true);
      assert.equal(ack.status, 'approved');

      const hostApproved = await hostApprovedP;
      const ctrlApproved = await ctrlApprovedP;
      assert.equal(hostApproved.autoApproved, true);
      assert.equal(ctrlApproved.autoApproved, true);
      assert.equal(ctrlApproved.hostPlatform, 'win32');
      assert.ok(Array.isArray(ctrlApproved.iceServers) && ctrlApproved.iceServers.length >= 2);

      // End session & disable unattended access; password must now fail.
      const endedP = waitForEvent(host, 'session:ended');
      controller.emit('session:end', { reason: 'done' });
      await endedP;

      await emitAck(host, 'host:update-unattended', { enabled: false });
      const denied = await emitAck(controller, 'controller:request-connect', {
        deviceId: reg.deviceId,
        secret: 'StrongPassword!42',
        controllerName: 'My Mac',
      });
      assert.equal(denied.ok, false);
      assert.equal(denied.code, 'INVALID_PIN');
    } finally {
      host.disconnect();
      controller.disconnect();
    }
  });

  it('responds accurately to host:heartbeat for registered vs unregistered sockets', async () => {
    const host = await connectClient(baseUrl);
    const other = await connectClient(baseUrl);
    try {
      const reg = await emitAck(host, 'host:register', {
        pin: '778899',
        hostName: 'Heartbeat Host',
      });
      const okBeat = await emitAck(host, 'host:heartbeat', { deviceId: reg.deviceId });
      assert.equal(okBeat.ok, true);
      assert.equal(okBeat.registered, true);

      const wrongBeat = await emitAck(other, 'host:heartbeat', { deviceId: reg.deviceId });
      assert.equal(wrongBeat.ok, true);
      assert.equal(wrongBeat.registered, false);
    } finally {
      host.disconnect();
      other.disconnect();
    }
  });

  it('builds public HTTPS QR URLs behind cloud reverse proxies without leaking container LAN IPs', async () => {
    const res = await fetch(`${baseUrl}/api/mobile-info?deviceId=123-456-789`, {
      headers: {
        'X-Forwarded-Host': 'remotedesk.example.com',
        'X-Forwarded-Proto': 'https',
      },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.mobileUrl, 'https://remotedesk.example.com/?id=123-456-789');
    assert.ok(body.qrDataUrl.startsWith('data:image/png;base64,'));
  });

  it('sanitizes restricted port :53 ICE URLs and clamps TURN TTL seconds', () => {
    const cleaned = sanitizeIceServers([
      {
        urls: [
          'stun:stun.cloudflare.com:53',
          'stun:stun.cloudflare.com:3478',
          'turn:turn.cloudflare.com:53?transport=udp',
          'turn:turn.cloudflare.com:3478?transport=udp',
          'turns:turn.cloudflare.com:5349?transport=tcp',
          'turns:turn.cloudflare.com:443?transport=tcp',
        ],
        username: 'u',
        credential: 'p',
      },
      { urls: 'stun:blocked.example.com:53' },
      // Duplicate entry should be deduplicated
      { urls: 'stun:stun.cloudflare.com:3478', username: 'u', credential: 'p' },
    ]);

    assert.equal(cleaned.length, 2);
    assert.deepEqual(cleaned[0].urls, [
      'stun:stun.cloudflare.com:3478',
      'turn:turn.cloudflare.com:3478?transport=udp',
      'turns:turn.cloudflare.com:5349?transport=tcp',
      'turns:turn.cloudflare.com:443?transport=tcp',
    ]);
    assert.equal(cleaned[1].urls, 'stun:stun.cloudflare.com:3478');

    assert.equal(resolveTurnTtlSeconds({}), 7200);
    assert.equal(resolveTurnTtlSeconds({ TURN_TTL_SECONDS: '60' }), 300);
    assert.equal(resolveTurnTtlSeconds({ TURN_TTL_SECONDS: '999999' }), 86400);
    assert.equal(resolveTurnTtlSeconds({ TURN_TTL_SECONDS: '3600' }), 3600);
  });

  it('cancels pending requests on controller:cancel-request and notifies the Host', async () => {
    const host = await connectClient(baseUrl);
    const controller = await connectClient(baseUrl);
    try {
      const reg = await emitAck(host, 'host:register', {
        pin: '998877',
        hostName: 'Cancel Test Host',
      });

      const incomingP = waitForEvent(host, 'host:incoming-request');
      await emitAck(controller, 'controller:request-connect', {
        deviceId: reg.deviceId,
        pin: '998877',
        controllerName: 'Caller',
      });
      const incoming = await incomingP;

      const cancelledP = waitForEvent(host, 'host:request-cancelled');
      const cancelAck = await emitAck(controller, 'controller:cancel-request');
      assert.equal(cancelAck.ok, true);
      assert.equal(cancelAck.cancelled, 1);

      const cancelled = await cancelledP;
      assert.equal(cancelled.requestId, incoming.requestId);
    } finally {
      host.disconnect();
      controller.disconnect();
    }
  });

  it('expires stale pending requests via pruneStale', async () => {
    const host = await connectClient(baseUrl);
    const controller = await connectClient(baseUrl);
    try {
      const reg = await emitAck(host, 'host:register', {
        pin: '554433',
        hostName: 'Expiry Test Host',
      });
      await emitAck(controller, 'controller:request-connect', {
        deviceId: reg.deviceId,
        pin: '554433',
        controllerName: 'Idle Caller',
      });
      assert.equal(srv.rooms.getStats().pendingRequests, 1);

      const future = Date.now() + 180_000;
      const { expiredRequests } = srv.rooms.pruneStale(future, 120_000);
      assert.equal(expiredRequests.length, 1);
      assert.equal(srv.rooms.getStats().pendingRequests, 0);
    } finally {
      host.disconnect();
      controller.disconnect();
    }
  });

  it('relays fallback video frames, acks, and control payloads only between paired session peers', async () => {
    const host = await connectClient(baseUrl);
    const controller = await connectClient(baseUrl);
    const outsider = await connectClient(baseUrl);
    try {
      const reg = await emitAck(host, 'host:register', {
        pin: '445566',
        hostName: 'Relay Fallback Host',
      });
      const incomingP = waitForEvent(host, 'host:incoming-request');
      await emitAck(controller, 'controller:request-connect', {
        deviceId: reg.deviceId,
        pin: '445566',
        controllerName: 'iPad Safari',
      });
      const incoming = await incomingP;

      const hostApprovedP = waitForEvent(host, 'session:approved');
      await emitAck(host, 'host:respond-request', {
        requestId: incoming.requestId,
        accepted: true,
        allowControl: true,
      });
      const { sessionId } = await hostApprovedP;

      const frameP = waitForEvent(controller, 'webrtc:fallback-frame');
      host.emit('webrtc:fallback-frame', {
        sessionId,
        seq: 1,
        width: 1280,
        height: 720,
        dataUrl: 'data:image/jpeg;base64,/9j/4AAQ',
      });
      const frame = await frameP;
      assert.equal(frame.seq, 1);
      assert.equal(frame.width, 1280);

      // Oversized binary frames (> 1.5 MB) must be dropped; valid WebP binary frames must relay.
      let oversizedBinaryDelivered = false;
      const oversizedListener = (d) => {
        if (d?.seq === 2) oversizedBinaryDelivered = true;
      };
      controller.on('webrtc:fallback-frame', oversizedListener);
      host.emit('webrtc:fallback-frame', {
        sessionId,
        seq: 2,
        width: 1280,
        height: 720,
        mime: 'image/webp',
        frame: Buffer.alloc(1_600_000, 1),
      });

      const binFrameP = waitForEvent(controller, 'webrtc:fallback-frame');
      const webpSample = Buffer.from('RIFFtestWEBP');
      host.emit('webrtc:fallback-frame', {
        sessionId,
        seq: 3,
        width: 960,
        height: 540,
        mime: 'image/webp',
        frame: webpSample,
      });
      const binFrame = await binFrameP;
      controller.off('webrtc:fallback-frame', oversizedListener);
      assert.equal(binFrame.seq, 3);
      assert.equal(binFrame.mime, 'image/webp');
      assert.equal(Buffer.from(binFrame.frame).equals(webpSample), true);
      assert.equal(oversizedBinaryDelivered, false);

      const ackP = waitForEvent(host, 'webrtc:fallback-ack');
      controller.emit('webrtc:fallback-ack', { sessionId, seq: 1 });
      const ack = await ackP;
      assert.equal(ack.seq, 1);

      // Outsider, array, and oversized control payloads must be rejected.
      let badCtrlDelivered = false;
      const badCtrlListener = (d) => {
        if (Array.isArray(d?.payload) || d?.payload?.type === 'evil' || d?.payload?.type === 'huge') {
          badCtrlDelivered = true;
        }
      };
      host.on('webrtc:fallback-control', badCtrlListener);
      outsider.emit('webrtc:fallback-control', { sessionId, payload: { type: 'evil' } });
      controller.emit('webrtc:fallback-control', { sessionId, payload: ['not-an-object'] });
      controller.emit('webrtc:fallback-control', { sessionId, payload: { type: 'huge', text: 'x'.repeat(140_000) } });

      const ctrlP = waitForEvent(host, 'webrtc:fallback-control');
      controller.emit('webrtc:fallback-control', { sessionId, payload: { type: 'click', button: 0, x: 0.5, y: 0.5 } });
      const ctrl = await ctrlP;
      host.off('webrtc:fallback-control', badCtrlListener);
      assert.equal(ctrl.payload.type, 'click');
      assert.equal(badCtrlDelivered, false);
    } finally {
      host.disconnect();
      controller.disconnect();
      outsider.disconnect();
    }
  });

  it('relays bidirectional fallback audio only between paired session peers and drops oversized chunks', async () => {
    const host = await connectClient(baseUrl);
    const controller = await connectClient(baseUrl);
    const outsider = await connectClient(baseUrl);
    try {
      const reg = await emitAck(host, 'host:register', {
        pin: '667788',
        hostName: 'Audio Relay Host',
      });
      const incomingP = waitForEvent(host, 'host:incoming-request');
      await emitAck(controller, 'controller:request-connect', {
        deviceId: reg.deviceId,
        pin: '667788',
        controllerName: 'Phone Mic',
      });
      const incoming = await incomingP;

      const hostApprovedP = waitForEvent(host, 'session:approved');
      await emitAck(host, 'host:respond-request', {
        requestId: incoming.requestId,
        accepted: true,
        allowControl: false,
      });
      const { sessionId } = await hostApprovedP;

      // Outsider and oversized chunks must be dropped.
      let badDelivered = false;
      const badListener = (d) => {
        if (d?.seq === 1 || d?.seq === 2) badDelivered = true;
      };
      controller.on('webrtc:fallback-audio', badListener);
      outsider.emit('webrtc:fallback-audio', {
        sessionId,
        seq: 1,
        sampleRate: 16000,
        pcm16: 'AAAA',
      });
      host.emit('webrtc:fallback-audio', {
        sessionId,
        seq: 2,
        sampleRate: 16000,
        pcm16: 'A'.repeat(40_000),
      });

      // Host -> Controller audio chunk.
      const hostToCtrlP = waitForEvent(controller, 'webrtc:fallback-audio');
      host.emit('webrtc:fallback-audio', {
        sessionId,
        seq: 3,
        sampleRate: 16000,
        pcm16: 'AQACAAMA',
      });
      const downAudio = await hostToCtrlP;
      controller.off('webrtc:fallback-audio', badListener);
      assert.equal(downAudio.seq, 3);
      assert.equal(downAudio.sampleRate, 16000);
      assert.equal(downAudio.pcm16, 'AQACAAMA');
      assert.equal(badDelivered, false);

      // Controller -> Host mic audio chunk (works even in View-Only mode!).
      const ctrlToHostP = waitForEvent(host, 'webrtc:fallback-audio');
      controller.emit('webrtc:fallback-audio', {
        sessionId,
        seq: 4,
        sampleRate: 16000,
        pcm16: 'BAAFAAGA',
      });
      const upAudio = await ctrlToHostP;
      assert.equal(upAudio.seq, 4);
      assert.equal(upAudio.pcm16, 'BAAFAAGA');
    } finally {
      host.disconnect();
      controller.disconnect();
      outsider.disconnect();
    }
  });

  it('serves short download redirects, winPortableUrl, macZipUrl, and SHA-256 verified /install.ps1 and /install.sh', async () => {
    const infoRes = await fetch(`${baseUrl}/api/info`);
    assert.equal(infoRes.status, 200);
    const info = await infoRes.json();
    assert.match(info.downloads.winPortableUrl, /RemoteDesk-Windows-Portable\.exe$/);
    assert.match(info.downloads.macZipUrl, /RemoteDesk-Mac\.zip$/);

    for (const [route, pattern] of [
      ['/win', /RemoteDesk-Windows-Setup\.exe|\/downloads\/win/],
      ['/win-portable', /RemoteDesk-Windows-Portable\.exe/],
      ['/mac', /RemoteDesk-Mac\.dmg|\/downloads\/mac/],
      ['/mac-zip', /RemoteDesk-Mac\.zip/],
      ['/android', /RemoteDesk-Android\.apk/],
    ]) {
      const res = await fetch(`${baseUrl}${route}`, { redirect: 'manual' });
      assert.equal(res.status, 302, `Expected 302 for ${route}`);
      assert.match(res.headers.get('location') || '', pattern, `Unexpected Location for ${route}`);
    }

    const psRes = await fetch(`${baseUrl}/install.ps1`);
    assert.equal(psRes.status, 200);
    assert.match(psRes.headers.get('content-type') || '', /text\/plain/i);
    const psBody = await psRes.text();
    assert.match(psBody, /Get-FileHash/);
    assert.match(psBody, /SHA256SUMS\.txt/);
    assert.match(psBody, /RemoteDesk-Windows-Setup\.exe/);
    assert.match(psBody, /Unblock-File/);

    const shRes = await fetch(`${baseUrl}/install.sh`);
    assert.equal(shRes.status, 200);
    assert.match(shRes.headers.get('content-type') || '', /text\/plain/i);
    const shBody = await shRes.text();
    assert.match(shBody, /shasum -a 256/);
    assert.match(shBody, /SHA256SUMS\.txt/);
    assert.match(shBody, /RemoteDesk-Mac\.zip/);
    assert.match(shBody, /codesign --verify --deep --strict/);
    assert.match(shBody, /\/Applications\/RemoteDesk\.app/);
  });

  it('keeps active sessions alive across brief disconnects via session:rejoin and expires after grace window', async () => {
    const graceSrv = createSignalingServer({
      corsOrigin: '*',
      sessionGraceMs: 250,
    });
    await new Promise((resolve) => graceSrv.httpServer.listen(0, '127.0.0.1', resolve));
    const graceUrl = `http://127.0.0.1:${graceSrv.httpServer.address().port}`;
    const host = await connectClient(graceUrl);
    const ctrl1 = await connectClient(graceUrl);
    let ctrl2 = null;
    try {
      const reg = await emitAck(host, 'host:register', {
        pin: '778899',
        hostName: 'Grace Test Host',
      });
      const incomingP = waitForEvent(host, 'host:incoming-request');
      await emitAck(ctrl1, 'controller:request-connect', {
        deviceId: reg.deviceId,
        pin: '778899',
        controllerName: 'Phone',
      });
      const incoming = await incomingP;
      const hostApprovedP = waitForEvent(host, 'session:approved');
      const ctrlApprovedP = waitForEvent(ctrl1, 'session:approved');
      await emitAck(host, 'host:respond-request', {
        requestId: incoming.requestId,
        accepted: true,
        allowControl: true,
      });
      const hostApproved = await hostApprovedP;
      const ctrlApproved = await ctrlApprovedP;
      assert.ok(hostApproved.rejoinToken);
      assert.ok(ctrlApproved.rejoinToken);

      let hostEndedEarly = false;
      const earlyListener = () => { hostEndedEarly = true; };
      host.on('session:ended', earlyListener);

      // Disconnect controller briefly — session must stay alive during grace window.
      ctrl1.disconnect();
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(hostEndedEarly, false);

      // Wrong rejoin token must be rejected.
      ctrl2 = await connectClient(graceUrl);
      const badRejoin = await emitAck(ctrl2, 'session:rejoin', {
        sessionId: ctrlApproved.sessionId,
        role: 'controller',
        rejoinToken: 'wrong-token',
      });
      assert.equal(badRejoin.ok, false);

      // Valid rejoin token restores the live session and resumes relay traffic.
      const goodRejoin = await emitAck(ctrl2, 'session:rejoin', {
        sessionId: ctrlApproved.sessionId,
        role: 'controller',
        rejoinToken: ctrlApproved.rejoinToken,
      });
      assert.equal(goodRejoin.ok, true);

      const ctrlP = waitForEvent(host, 'webrtc:fallback-control');
      ctrl2.emit('webrtc:fallback-control', {
        sessionId: ctrlApproved.sessionId,
        payload: { type: 'click', button: 0, x: 0.2, y: 0.3 },
      });
      const received = await ctrlP;
      assert.equal(received.payload.type, 'click');

      // Disconnecting without rejoining expires cleanly after sessionGraceMs.
      host.off('session:ended', earlyListener);
      const endedP = waitForEvent(host, 'session:ended', 1000);
      ctrl2.disconnect();
      const ended = await endedP;
      assert.equal(ended.sessionId, ctrlApproved.sessionId);
    } finally {
      host.disconnect();
      ctrl1.disconnect();
      ctrl2?.disconnect();
      graceSrv.io.close();
      await new Promise((resolve) => graceSrv.httpServer.close(resolve));
    }
  });
});
