const crypto = require('node:crypto');

const DEFAULT_STUN_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

const DEFAULT_TURN_TTL_SECONDS = 7200; // 2 hours
const MIN_TURN_TTL_SECONDS = 300;
const MAX_TURN_TTL_SECONDS = 86400;
const BLOCKED_PORT_53_RE = /:53(\?|$|\/)/i;

function parseTurnUrls(raw) {
  if (typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((u) => u.trim())
    .filter(Boolean);
}

/**
 * Resolves the TURN credential TTL (in seconds), clamped to [300, 86400].
 * Defaults to 7200s (2 hours) to limit bandwidth exposure on public servers.
 */
function resolveTurnTtlSeconds(env = process.env) {
  const parsed = Number(env.TURN_TTL_SECONDS);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_TURN_TTL_SECONDS;
  }
  return Math.max(MIN_TURN_TTL_SECONDS, Math.min(MAX_TURN_TTL_SECONDS, Math.round(parsed)));
}

/**
 * Normalizes ICE server entries, strips restricted port :53 URLs (which cause
 * Chromium / Android Chrome / Electron RTCPeerConnection to throw DOMException),
 * drops empty entries, and deduplicates identical (urls, username) pairs.
 */
function sanitizeIceServers(servers) {
  const list = Array.isArray(servers) ? servers : [];
  const out = [];
  const seen = new Set();

  for (const entry of list) {
    if (!entry || !entry.urls) continue;
    const rawUrls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
    const cleanUrls = rawUrls
      .map((u) => (typeof u === 'string' ? u.trim() : ''))
      .filter((u) => u && !BLOCKED_PORT_53_RE.test(u));

    if (cleanUrls.length === 0) continue;

    const username = typeof entry.username === 'string' ? entry.username : '';
    const key = `${cleanUrls.join(',')}|${username}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const normalized = {
      urls: cleanUrls.length === 1 ? cleanUrls[0] : cleanUrls,
    };
    if (entry.username !== undefined) normalized.username = entry.username;
    if (entry.credential !== undefined) normalized.credential = entry.credential;
    out.push(normalized);
  }

  return out;
}

/**
 * Returns the active TURN provider name based on environment configuration.
 */
function getTurnProviderName(env = process.env) {
  if (env.CLOUDFLARE_TURN_KEY_ID && env.CLOUDFLARE_TURN_API_TOKEN) {
    return 'cloudflare';
  }
  if (env.METERED_DOMAIN && env.METERED_API_KEY) {
    return 'metered';
  }
  if (parseTurnUrls(env.TURN_URLS).length > 0 && env.TURN_SECRET) {
    return 'coturn-hmac';
  }
  if (parseTurnUrls(env.TURN_URLS).length > 0 && env.TURN_USERNAME && env.TURN_CREDENTIAL) {
    return 'static-turn';
  }
  return 'stun-only';
}

/**
 * Resolves ICE servers (STUN + optional TURN credentials) for WebRTC peers.
 * Automatically falls back to base STUN servers if a managed TURN API fails.
 */
async function resolveIceServers(env = process.env) {
  const provider = getTurnProviderName(env);
  const baseStun = DEFAULT_STUN_SERVERS.map((s) => ({ ...s }));
  const ttl = resolveTurnTtlSeconds(env);

  if (provider === 'cloudflare') {
    const keyId = env.CLOUDFLARE_TURN_KEY_ID.trim();
    const token = env.CLOUDFLARE_TURN_API_TOKEN.trim();
    try {
      const url = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ttl }),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) {
        throw new Error(`Cloudflare TURN HTTP ${res.status}`);
      }
      const data = await res.json();
      const raw = data?.iceServers;
      const servers = Array.isArray(raw) ? raw : raw ? [raw] : [];
      const sanitized = sanitizeIceServers([...baseStun, ...servers]);
      if (servers.length > 0 && sanitized.length > baseStun.length) {
        return { provider, iceServers: sanitized };
      }
    } catch (err) {
      console.warn('[ice] Cloudflare TURN credential fetch failed, falling back to STUN:', err.message);
    }
    return { provider: 'stun-only', iceServers: sanitizeIceServers(baseStun) };
  }

  if (provider === 'metered') {
    const domain = env.METERED_DOMAIN.trim().replace(/^https?:\/\//, '').replace(/\/+$/, '');
    const apiKey = env.METERED_API_KEY.trim();
    try {
      const url = `https://${domain}/api/v1/turn/credentials?apiKey=${encodeURIComponent(apiKey)}`;
      const res = await fetch(url, {
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) {
        throw new Error(`Metered TURN HTTP ${res.status}`);
      }
      const servers = await res.json();
      if (Array.isArray(servers) && servers.length > 0) {
        const sanitized = sanitizeIceServers([...baseStun, ...servers]);
        return { provider, iceServers: sanitized };
      }
    } catch (err) {
      console.warn('[ice] Metered TURN credential fetch failed, falling back to STUN:', err.message);
    }
    return { provider: 'stun-only', iceServers: sanitizeIceServers(baseStun) };
  }

  if (provider === 'coturn-hmac') {
    const urls = parseTurnUrls(env.TURN_URLS);
    const expiry = Math.floor(Date.now() / 1000) + ttl;
    const username = `${expiry}:remotedesk`;
    const credential = crypto
      .createHmac('sha1', env.TURN_SECRET)
      .update(username)
      .digest('base64');
    return {
      provider,
      iceServers: sanitizeIceServers([
        ...baseStun,
        {
          urls,
          username,
          credential,
        },
      ]),
    };
  }

  if (provider === 'static-turn') {
    const urls = parseTurnUrls(env.TURN_URLS);
    return {
      provider,
      iceServers: sanitizeIceServers([
        ...baseStun,
        {
          urls,
          username: env.TURN_USERNAME,
          credential: env.TURN_CREDENTIAL,
        },
      ]),
    };
  }

  return { provider: 'stun-only', iceServers: sanitizeIceServers(baseStun) };
}

module.exports = {
  DEFAULT_STUN_SERVERS,
  getTurnProviderName,
  resolveTurnTtlSeconds,
  sanitizeIceServers,
  resolveIceServers,
};
