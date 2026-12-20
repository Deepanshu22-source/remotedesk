const crypto = require('node:crypto');

const DEFAULT_STUN_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

function parseTurnUrls(raw) {
  if (typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((u) => u.trim())
    .filter(Boolean);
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
        body: JSON.stringify({ ttl: 86400 }),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) {
        throw new Error(`Cloudflare TURN HTTP ${res.status}`);
      }
      const data = await res.json();
      const raw = data?.iceServers;
      const servers = Array.isArray(raw) ? raw : raw ? [raw] : [];
      if (servers.length > 0) {
        return { provider, iceServers: [...baseStun, ...servers] };
      }
    } catch (err) {
      console.warn('[ice] Cloudflare TURN credential fetch failed, falling back to STUN:', err.message);
    }
    return { provider: 'stun-only', iceServers: baseStun };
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
        return { provider, iceServers: [...baseStun, ...servers] };
      }
    } catch (err) {
      console.warn('[ice] Metered TURN credential fetch failed, falling back to STUN:', err.message);
    }
    return { provider: 'stun-only', iceServers: baseStun };
  }

  if (provider === 'coturn-hmac') {
    const urls = parseTurnUrls(env.TURN_URLS);
    const ttlSeconds = 86400;
    const expiry = Math.floor(Date.now() / 1000) + ttlSeconds;
    const username = `${expiry}:remotedesk`;
    const credential = crypto
      .createHmac('sha1', env.TURN_SECRET)
      .update(username)
      .digest('base64');
    return {
      provider,
      iceServers: [
        ...baseStun,
        {
          urls,
          username,
          credential,
        },
      ],
    };
  }

  if (provider === 'static-turn') {
    const urls = parseTurnUrls(env.TURN_URLS);
    return {
      provider,
      iceServers: [
        ...baseStun,
        {
          urls,
          username: env.TURN_USERNAME,
          credential: env.TURN_CREDENTIAL,
        },
      ],
    };
  }

  return { provider: 'stun-only', iceServers: baseStun };
}

module.exports = {
  DEFAULT_STUN_SERVERS,
  getTurnProviderName,
  resolveIceServers,
};
