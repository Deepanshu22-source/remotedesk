const crypto = require('node:crypto');
const {
  generateDeviceId,
  normalizeDeviceId,
  isValidDeviceId,
  generatePin,
  isValidPin,
  isValidUnattendedPassword,
  verifyPin,
  verifySecretConstantTime,
  RateLimiter,
} = require('./auth');

class RoomManager {
  constructor(rateLimiterOptions) {
    /** @type {Map<string, { deviceId: string, pin: string, hostSocketId: string, hostName: string, platform: string, activeSessionId: string|null, pendingRequestIds: Set<string> }>} */
    this.hosts = new Map();
    /** @type {Map<string, string>} socketId -> deviceId */
    this.socketToHost = new Map();
    /** @type {Map<string, { requestId: string, deviceId: string, hostSocketId: string, controllerSocketId: string, controllerName: string, createdAt: number }>} */
    this.pendingRequests = new Map();
    /** @type {Map<string, { sessionId: string, deviceId: string, hostSocketId: string, controllerSocketId: string, allowControl: boolean, paused: boolean }>} */
    this.sessions = new Map();
    /** @type {Map<string, string>} socketId -> sessionId */
    this.socketToSession = new Map();

    this.rateLimiter = new RateLimiter(rateLimiterOptions);
    // Global per-IP limiter prevents enumerating active 9-digit Device IDs.
    this.ipLookupLimiter = new RateLimiter({
      maxFailures: 25,
      windowMs: 60_000,
      blockMs: 60_000,
    });
  }

  _allocateUniqueDeviceId(preferred) {
    const normalized = normalizeDeviceId(preferred || '');
    if (isValidDeviceId(normalized) && !this.hosts.has(normalized)) {
      return normalized;
    }
    let candidate = generateDeviceId();
    while (this.hosts.has(candidate)) {
      candidate = generateDeviceId();
    }
    return candidate;
  }

  registerHost(socketId, payload = {}) {
    // Clean up any previous registration for this socket.
    const existingDeviceId = this.socketToHost.get(socketId);
    if (existingDeviceId) {
      this.unregisterSocket(socketId);
    }

    const requestedId = normalizeDeviceId(payload.deviceId || '');
    const deviceId =
      isValidDeviceId(requestedId) && !this.hosts.has(requestedId)
        ? requestedId
        : this._allocateUniqueDeviceId();

    const pin = isValidPin(payload.pin) ? payload.pin : generatePin();
    const hostName = String(payload.hostName || 'Host Device').slice(0, 80);
    const platform = String(payload.hostPlatform || payload.platform || 'unknown').slice(0, 32);

    const unattendedEnabled =
      Boolean(payload.unattendedEnabled) && isValidUnattendedPassword(payload.unattendedPassword);
    const unattendedPassword = unattendedEnabled ? payload.unattendedPassword : null;
    const unattendedAllowControl = payload.unattendedAllowControl !== false;
    const isPro = Boolean(payload.hostIsPro);

    this.hosts.set(deviceId, {
      deviceId,
      pin,
      hostSocketId: socketId,
      hostName,
      platform,
      isPro,
      unattendedEnabled,
      unattendedPassword,
      unattendedAllowControl,
      activeSessionId: null,
      pendingRequestIds: new Set(),
    });
    this.socketToHost.set(socketId, deviceId);

    return { ok: true, deviceId, pin, unattendedEnabled };
  }

  updateHostUnattended(socketId, payload = {}) {
    const deviceId = this.socketToHost.get(socketId);
    if (!deviceId) return { ok: false, error: 'Host not registered' };
    const host = this.hosts.get(deviceId);
    if (!host) return { ok: false, error: 'Host room not found' };

    if (payload.hostIsPro !== undefined) {
      host.isPro = Boolean(payload.hostIsPro);
    }

    const enabled = Boolean(payload.enabled);
    if (enabled) {
      if (!isValidUnattendedPassword(payload.password)) {
        return { ok: false, error: 'Unattended password must be at least 8 characters' };
      }
      host.unattendedEnabled = true;
      host.unattendedPassword = payload.password;
      host.unattendedAllowControl = payload.allowControl !== false;
    } else {
      host.unattendedEnabled = false;
      host.unattendedPassword = null;
      host.unattendedAllowControl = false;
    }

    return { ok: true, unattendedEnabled: host.unattendedEnabled };
  }

  updateHostPin(socketId, pin) {
    const deviceId = this.socketToHost.get(socketId);
    if (!deviceId) return { ok: false, error: 'Host not registered' };
    if (!isValidPin(pin)) return { ok: false, error: 'PIN must be 6 digits' };
    const host = this.hosts.get(deviceId);
    if (!host) return { ok: false, error: 'Host room not found' };
    host.pin = pin;
    return { ok: true, pin };
  }

  isHostRegistered(socketId, deviceId) {
    if (!deviceId || typeof deviceId !== 'string') return false;
    return this.hosts.get(deviceId)?.hostSocketId === socketId;
  }

  requestConnect(controllerSocketId, clientIp, payload = {}, opts = {}) {
    const controllerIsPro = Boolean(opts.controllerIsPro);
    const enforceProUnattended = Boolean(opts.enforceProUnattended);
    const deviceId = normalizeDeviceId(payload.deviceId || '');
    const secret =
      typeof payload.secret === 'string'
        ? payload.secret.trim()
        : typeof payload.pin === 'string'
          ? payload.pin.trim()
          : '';
    const controllerName = String(payload.controllerName || 'Controller').slice(0, 80);

    if (!isValidDeviceId(deviceId)) {
      return { ok: false, code: 'INVALID_ID', error: 'Invalid Device ID format (expected XXX-XXX-XXX)' };
    }

    const ipLimit = this.ipLookupLimiter.check(clientIp, '__lookup__');
    if (!ipLimit.allowed) {
      const waitSec = Math.ceil(ipLimit.retryAfterMs / 1000);
      return {
        ok: false,
        code: 'RATE_LIMITED',
        error: `Too many connection attempts from this network. Try again in ${waitSec}s.`,
        retryAfterMs: ipLimit.retryAfterMs,
      };
    }

    const limit = this.rateLimiter.check(clientIp, deviceId);
    if (!limit.allowed) {
      const waitSec = Math.ceil(limit.retryAfterMs / 1000);
      return {
        ok: false,
        code: 'RATE_LIMITED',
        error: `Too many failed attempts. Try again in ${waitSec}s.`,
        retryAfterMs: limit.retryAfterMs,
      };
    }

    const host = this.hosts.get(deviceId);
    if (!host) {
      this.ipLookupLimiter.recordFailure(clientIp, '__lookup__');
      return { ok: false, code: 'HOST_NOT_FOUND', error: 'Host is offline or Device ID not found' };
    }

    if (host.hostSocketId === controllerSocketId) {
      return { ok: false, code: 'SELF_CONNECT', error: 'Cannot connect to your own host session' };
    }

    const pinMatch = isValidPin(secret) && verifyPin(host.pin, secret);
    const unattendedMatch = Boolean(
      host.unattendedEnabled &&
      host.unattendedPassword &&
      isValidUnattendedPassword(secret) &&
      verifySecretConstantTime(host.unattendedPassword, secret)
    );

    if (!pinMatch && !unattendedMatch) {
      this.ipLookupLimiter.recordFailure(clientIp, '__lookup__');
      const result = this.rateLimiter.recordFailure(clientIp, deviceId);
      if (result.blocked) {
        const waitSec = Math.ceil(result.retryAfterMs / 1000);
        return {
          ok: false,
          code: 'RATE_LIMITED',
          error: `Too many failed attempts. Locked for ${waitSec}s.`,
          retryAfterMs: result.retryAfterMs,
        };
      }
      return {
        ok: false,
        code: 'INVALID_PIN',
        error: `Incorrect PIN or password (${result.remaining} attempt${result.remaining === 1 ? '' : 's'} remaining)`,
      };
    }

    if (host.activeSessionId) {
      return { ok: false, code: 'HOST_BUSY', error: 'Host is currently in another active session' };
    }

    if (this.socketToSession.has(controllerSocketId)) {
      return { ok: false, code: 'CONTROLLER_BUSY', error: 'You are already in an active session' };
    }

    // Cancel any existing pending request from the same controller socket.
    for (const [reqId, req] of this.pendingRequests.entries()) {
      if (req.controllerSocketId === controllerSocketId) {
        this.pendingRequests.delete(reqId);
        const prevHost = this.hosts.get(req.deviceId);
        if (prevHost) prevHost.pendingRequestIds.delete(reqId);
      }
    }

    this.rateLimiter.reset(clientIp, deviceId);
    const isProSession = Boolean(controllerIsPro || host.isPro);

    if (unattendedMatch) {
      if (enforceProUnattended && !isProSession) {
        return {
          ok: false,
          code: 'PRO_REQUIRED',
          error: 'Duo Pro subscription is required for unattended remote access (₹199/mo or ₹1,000/yr).',
        };
      }
      const sessionId = crypto.randomUUID();
      const session = {
        sessionId,
        deviceId: host.deviceId,
        hostSocketId: host.hostSocketId,
        controllerSocketId,
        allowControl: Boolean(host.unattendedAllowControl),
        paused: false,
        hostPlatform: host.platform,
        autoApproved: true,
        isPro: isProSession,
        hostRejoinToken: crypto.randomBytes(24).toString('hex'),
        controllerRejoinToken: crypto.randomBytes(24).toString('hex'),
        disconnectedRoles: new Set(),
      };

      host.activeSessionId = sessionId;
      this.sessions.set(sessionId, session);
      this.socketToSession.set(session.hostSocketId, sessionId);
      this.socketToSession.set(session.controllerSocketId, sessionId);

      const supersededRequests = [];
      for (const pendingId of Array.from(host.pendingRequestIds)) {
        const pending = this.pendingRequests.get(pendingId);
        if (pending) {
          supersededRequests.push(pending);
          this.pendingRequests.delete(pendingId);
        }
        host.pendingRequestIds.delete(pendingId);
      }

      return {
        ok: true,
        autoApproved: true,
        session,
        host,
        controllerName,
        supersededRequests,
      };
    }

    const requestId = crypto.randomUUID();
    const request = {
      requestId,
      deviceId,
      hostSocketId: host.hostSocketId,
      controllerSocketId,
      controllerName,
      isProSession,
      createdAt: Date.now(),
    };
    this.pendingRequests.set(requestId, request);
    host.pendingRequestIds.add(requestId);

    return { ok: true, autoApproved: false, request, host };
  }

  respondRequest(hostSocketId, payload = {}) {
    const { requestId, accepted, allowControl } = payload;
    const request = this.pendingRequests.get(requestId);
    if (!request) {
      return { ok: false, error: 'Connection request not found or expired' };
    }
    if (request.hostSocketId !== hostSocketId) {
      return { ok: false, error: 'Not authorized to respond to this request' };
    }

    this.pendingRequests.delete(requestId);
    const host = this.hosts.get(request.deviceId);
    if (host) host.pendingRequestIds.delete(requestId);

    if (!accepted) {
      return { ok: true, accepted: false, request };
    }

    if (!host || host.activeSessionId) {
      return { ok: false, error: 'Host already has an active session' };
    }

    if (this.socketToSession.has(request.controllerSocketId)) {
      return { ok: false, error: 'Controller already has an active session' };
    }

    const sessionId = crypto.randomUUID();
    const session = {
      sessionId,
      deviceId: host.deviceId,
      hostSocketId: host.hostSocketId,
      controllerSocketId: request.controllerSocketId,
      allowControl: Boolean(allowControl),
      paused: false,
      hostPlatform: host.platform,
      autoApproved: false,
      isPro: Boolean(request.isProSession || host.isPro),
      hostRejoinToken: crypto.randomBytes(24).toString('hex'),
      controllerRejoinToken: crypto.randomBytes(24).toString('hex'),
      disconnectedRoles: new Set(),
    };

    host.activeSessionId = sessionId;
    this.sessions.set(sessionId, session);
    this.socketToSession.set(session.hostSocketId, sessionId);
    this.socketToSession.set(session.controllerSocketId, sessionId);

    // Reject any other queued requests for this host.
    const supersededRequests = [];
    for (const pendingId of Array.from(host.pendingRequestIds)) {
      const pending = this.pendingRequests.get(pendingId);
      if (pending) {
        supersededRequests.push(pending);
        this.pendingRequests.delete(pendingId);
      }
      host.pendingRequestIds.delete(pendingId);
    }

    return { ok: true, accepted: true, session, request, supersededRequests };
  }

  getRelayTarget(senderSocketId, sessionId) {
    const activeSessionId = this.socketToSession.get(senderSocketId);
    if (!activeSessionId || (sessionId && sessionId !== activeSessionId)) {
      return null;
    }
    const session = this.sessions.get(activeSessionId);
    if (!session) return null;

    if (senderSocketId === session.hostSocketId) {
      return { session, targetSocketId: session.controllerSocketId, senderRole: 'host' };
    }
    if (senderSocketId === session.controllerSocketId) {
      return { session, targetSocketId: session.hostSocketId, senderRole: 'controller' };
    }
    return null;
  }

  updateSessionState(hostSocketId, payload = {}) {
    const sessionId = this.socketToSession.get(hostSocketId);
    if (!sessionId) return null;
    const session = this.sessions.get(sessionId);
    if (!session || session.hostSocketId !== hostSocketId) return null;

    if (typeof payload.paused === 'boolean') session.paused = payload.paused;
    if (typeof payload.allowControl === 'boolean') session.allowControl = payload.allowControl;
    return session;
  }

  endSessionBySocket(socketId) {
    const sessionId = this.socketToSession.get(socketId);
    if (!sessionId) return null;
    return this._destroySession(sessionId, socketId);
  }

  _destroySession(sessionId, endedBySocketId) {
    const session = this.sessions.get(sessionId);
    if (!session) return null;

    this.sessions.delete(sessionId);
    this.socketToSession.delete(session.hostSocketId);
    this.socketToSession.delete(session.controllerSocketId);

    const host = this.hosts.get(session.deviceId);
    if (host && host.activeSessionId === sessionId) {
      host.activeSessionId = null;
    }

    const peerSocketId =
      endedBySocketId === session.hostSocketId
        ? session.controllerSocketId
        : session.hostSocketId;

    return { session, peerSocketId };
  }

  unregisterSocket(socketId) {
    const events = {
      endedSession: null,
      cancelledRequests: [],
    };

    const ended = this.endSessionBySocket(socketId);
    if (ended) {
      events.endedSession = ended;
    }

    // Cancel pending requests initiated by or directed to this socket.
    for (const [reqId, req] of this.pendingRequests.entries()) {
      if (req.hostSocketId === socketId || req.controllerSocketId === socketId) {
        this.pendingRequests.delete(reqId);
        const host = this.hosts.get(req.deviceId);
        if (host) host.pendingRequestIds.delete(reqId);
        events.cancelledRequests.push(req);
      }
    }

    const deviceId = this.socketToHost.get(socketId);
    if (deviceId) {
      this.socketToHost.delete(socketId);
      const host = this.hosts.get(deviceId);
      if (host && host.hostSocketId === socketId) {
        this.hosts.delete(deviceId);
      }
    }

    return events;
  }

  markSocketDisconnected(socketId) {
    const sessionId = this.socketToSession.get(socketId);
    if (!sessionId) {
      return { gracePending: false, ...this.unregisterSocket(socketId) };
    }
    const session = this.sessions.get(sessionId);
    if (!session) {
      return { gracePending: false, ...this.unregisterSocket(socketId) };
    }

    const cancelledRequests = [];
    for (const [reqId, req] of this.pendingRequests.entries()) {
      if (req.hostSocketId === socketId || req.controllerSocketId === socketId) {
        this.pendingRequests.delete(reqId);
        const host = this.hosts.get(req.deviceId);
        if (host) host.pendingRequestIds.delete(reqId);
        cancelledRequests.push(req);
      }
    }

    const role = session.hostSocketId === socketId ? 'host' : 'controller';
    const peerSocketId = role === 'host' ? session.controllerSocketId : session.hostSocketId;
    session.disconnectedRoles.add(role);

    return {
      gracePending: true,
      sessionId,
      role,
      oldSocketId: socketId,
      peerSocketId,
      cancelledRequests,
    };
  }

  rejoinSession(newSocketId, payload = {}) {
    const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : '';
    const role = payload?.role === 'host' || payload?.role === 'controller' ? payload.role : '';
    const rejoinToken = typeof payload?.rejoinToken === 'string' ? payload.rejoinToken : '';
    if (!sessionId || !role || !rejoinToken) {
      return { ok: false, error: 'Missing rejoin credentials' };
    }
    const session = this.sessions.get(sessionId);
    if (!session) {
      return { ok: false, error: 'Session no longer active' };
    }
    const expectedToken = role === 'host' ? session.hostRejoinToken : session.controllerRejoinToken;
    if (!expectedToken || !verifySecretConstantTime(expectedToken, rejoinToken)) {
      return { ok: false, error: 'Invalid rejoin token' };
    }

    const oldSocketId = role === 'host' ? session.hostSocketId : session.controllerSocketId;
    if (oldSocketId && oldSocketId !== newSocketId) {
      this.socketToSession.delete(oldSocketId);
    }

    if (role === 'host') {
      session.hostSocketId = newSocketId;
      const host = this.hosts.get(session.deviceId);
      if (host) {
        if (oldSocketId && oldSocketId !== newSocketId) {
          this.socketToHost.delete(oldSocketId);
        }
        host.hostSocketId = newSocketId;
        this.socketToHost.set(newSocketId, session.deviceId);
      }
    } else {
      session.controllerSocketId = newSocketId;
    }

    this.socketToSession.set(newSocketId, sessionId);
    session.disconnectedRoles.delete(role);

    return {
      ok: true,
      sessionId,
      role,
      allowControl: session.allowControl,
      paused: session.paused,
    };
  }

  expireDisconnectedSocket(sessionId, role, oldSocketId) {
    const session = this.sessions.get(sessionId);
    if (!session || !session.disconnectedRoles.has(role)) return null;
    const currentSocketId = role === 'host' ? session.hostSocketId : session.controllerSocketId;
    if (currentSocketId !== oldSocketId) return null;

    const ended = this._destroySession(sessionId, oldSocketId);
    if (role === 'host') {
      const host = this.hosts.get(session.deviceId);
      if (host && host.hostSocketId === oldSocketId) {
        this.socketToHost.delete(oldSocketId);
        this.hosts.delete(session.deviceId);
      }
    }
    return ended;
  }

  cancelPendingByController(controllerSocketId) {
    const cancelled = [];
    for (const [reqId, req] of this.pendingRequests.entries()) {
      if (req.controllerSocketId === controllerSocketId) {
        this.pendingRequests.delete(reqId);
        const host = this.hosts.get(req.deviceId);
        if (host) host.pendingRequestIds.delete(reqId);
        cancelled.push(req);
      }
    }
    return cancelled;
  }

  pruneStale(now = Date.now(), maxAgeMs = 120_000) {
    this.rateLimiter.sweep(now);
    this.ipLookupLimiter.sweep(now);
    const expiredRequests = [];
    for (const [reqId, req] of this.pendingRequests.entries()) {
      if (now - req.createdAt > maxAgeMs) {
        this.pendingRequests.delete(reqId);
        const host = this.hosts.get(req.deviceId);
        if (host) host.pendingRequestIds.delete(reqId);
        expiredRequests.push(req);
      }
    }
    return { expiredRequests };
  }

  getStats() {
    return {
      activeHosts: this.hosts.size,
      activeSessions: this.sessions.size,
      pendingRequests: this.pendingRequests.size,
    };
  }
}

module.exports = { RoomManager };
