const crypto = require('node:crypto');

const DEVICE_ID_RE = /^\d{3}-\d{3}-\d{3}$/;
const PIN_RE = /^\d{6}$/;

/**
 * Generates a cryptographically random 9-digit Device ID formatted as XXX-XXX-XXX.
 */
function generateDeviceId() {
  const num = crypto.randomInt(100000000, 1000000000).toString();
  return `${num.slice(0, 3)}-${num.slice(3, 6)}-${num.slice(6, 9)}`;
}

/**
 * Normalizes a user-entered Device ID (allows spaces or raw 9 digits).
 */
function normalizeDeviceId(input) {
  if (typeof input !== 'string') return '';
  const digits = input.replace(/[\s-]/g, '');
  if (!/^\d{9}$/.test(digits)) return '';
  return `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6, 9)}`;
}

function isValidDeviceId(id) {
  return typeof id === 'string' && DEVICE_ID_RE.test(id);
}

/**
 * Generates a cryptographically random 6-digit numeric PIN.
 */
function generatePin() {
  return crypto.randomInt(0, 1000000).toString().padStart(6, '0');
}

function isValidPin(pin) {
  return typeof pin === 'string' && PIN_RE.test(pin);
}

function isValidUnattendedPassword(pw) {
  return typeof pw === 'string' && pw.length >= 8 && pw.length <= 128;
}

/**
 * Constant-time comparison using SHA-256 digests so secrets of arbitrary length
 * do not leak length via timingSideChannel or throw RangeError.
 */
function verifySecretConstantTime(expected, candidate) {
  if (typeof expected !== 'string' || typeof candidate !== 'string') {
    return false;
  }
  const digestA = crypto.createHash('sha256').update(expected, 'utf8').digest();
  const digestB = crypto.createHash('sha256').update(candidate, 'utf8').digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

/**
 * Constant-time PIN verification to avoid timing side-channels.
 */
function verifyPin(expected, candidate) {
  if (typeof expected !== 'string' || typeof candidate !== 'string') {
    return false;
  }
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(candidate, 'utf8');
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

/**
 * Brute-force rate limiter tracking failed PIN attempts per (clientIp, deviceId).
 * Blocks after `maxFailures` within `windowMs` for `blockMs`.
 */
class RateLimiter {
  constructor({ maxFailures = 5, windowMs = 60_000, blockMs = 60_000 } = {}) {
    this.maxFailures = maxFailures;
    this.windowMs = windowMs;
    this.blockMs = blockMs;
    this.entries = new Map();
  }

  _key(ip, deviceId) {
    return `${ip || 'unknown'}::${deviceId || 'unknown'}`;
  }

  _prune(entry, now) {
    if (!entry) return null;
    if (entry.blockedUntil && entry.blockedUntil <= now) {
      entry.blockedUntil = 0;
      entry.failures = [];
    }
    entry.failures = entry.failures.filter((ts) => now - ts < this.windowMs);
    if (entry.failures.length === 0 && !entry.blockedUntil) {
      return null;
    }
    return entry;
  }

  check(ip, deviceId, now = Date.now()) {
    const key = this._key(ip, deviceId);
    const entry = this._prune(this.entries.get(key), now);
    if (!entry) {
      this.entries.delete(key);
      return { allowed: true, retryAfterMs: 0 };
    }
    if (entry.blockedUntil > now) {
      return { allowed: false, retryAfterMs: entry.blockedUntil - now };
    }
    return { allowed: true, retryAfterMs: 0 };
  }

  recordFailure(ip, deviceId, now = Date.now()) {
    const key = this._key(ip, deviceId);
    const entry = this._prune(this.entries.get(key), now) || {
      failures: [],
      blockedUntil: 0,
    };
    entry.failures.push(now);
    if (entry.failures.length >= this.maxFailures) {
      entry.blockedUntil = now + this.blockMs;
    }
    this.entries.set(key, entry);
    return {
      blocked: entry.blockedUntil > now,
      remaining: Math.max(0, this.maxFailures - entry.failures.length),
      retryAfterMs: entry.blockedUntil > now ? entry.blockedUntil - now : 0,
    };
  }

  reset(ip, deviceId) {
    this.entries.delete(this._key(ip, deviceId));
  }

  sweep(now = Date.now()) {
    for (const [key, entry] of this.entries.entries()) {
      if (!this._prune(entry, now)) {
        this.entries.delete(key);
      }
    }
  }

  clear() {
    this.entries.clear();
  }
}

module.exports = {
  generateDeviceId,
  normalizeDeviceId,
  isValidDeviceId,
  generatePin,
  isValidPin,
  isValidUnattendedPassword,
  verifyPin,
  verifySecretConstantTime,
  RateLimiter,
};
