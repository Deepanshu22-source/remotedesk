const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { Server } = require('socket.io');
const { RoomManager } = require('./rooms');
const { RateLimiter } = require('./auth');
const { getTurnProviderName, resolveIceServers } = require('./ice');
const { BillingManager } = require('./billing');
const { SupabaseStore } = require('./supabaseStore');
const { registerLegalRoutes } = require('./legalPages');

function getLanAddresses() {
  const interfaces = os.networkInterfaces();
  const preferred = [];
  const others = [];
  for (const [name, addrs] of Object.entries(interfaces)) {
    if (!Array.isArray(addrs)) continue;
    for (const addr of addrs) {
      if (addr.family === 'IPv4' && !addr.internal) {
        if (/^(en0|en1|wlan0|wifi)/i.test(name)) {
          preferred.push(addr.address);
        } else {
          others.push(addr.address);
        }
      }
    }
  }
  return [...preferred, ...others];
}

function loadEnvFileIfPresent(envPath = path.join(__dirname, '..', '.env')) {
  if (!fs.existsSync(envPath)) return false;
  try {
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line;
      const eq = cleaned.indexOf('=');
      if (eq <= 0) continue;
      const key = cleaned.slice(0, eq).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
      if (process.env[key] !== undefined) continue;
      let val = cleaned.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      process.env[key] = val;
    }
    return true;
  } catch {
    return false;
  }
}

function getClientIp(socket) {
  const forwarded = socket.handshake.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return socket.handshake.address || 'unknown';
}

function createSignalingServer(options = {}) {
  const corsOrigin = options.corsOrigin || process.env.CORS_ORIGIN || '*';
  const app = express();
  app.set('trust proxy', 1);
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self' https://sdk.cashfree.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://*.cashfree.com; media-src 'self' blob: mediastream:; connect-src 'self' ws: wss: http: https:; frame-src 'self' https://*.cashfree.com; form-action 'self' https://*.cashfree.com; worker-src 'self'; manifest-src 'self'; frame-ancestors 'self'"
    );
    next();
  });
  const httpServer = http.createServer(app);
  const io = new Server(httpServer, {
    cors: {
      origin: corsOrigin,
      methods: ['GET', 'POST'],
    },
    maxHttpBufferSize: 5e6,
    pingInterval: 20000,
    pingTimeout: 25000,
  });

  const rooms = new RoomManager(options.rateLimiter);
  const billingEnv = options.billingEnv || process.env;
  const dbStore =
    options.dbStore ||
    new SupabaseStore({
      env: billingEnv,
      enabled: options.supabaseEnabled,
      fetchImpl: options.supabaseFetch,
    });
  const billing =
    options.billing ||
    new BillingManager({
      env: billingEnv,
      fetchImpl: options.billingFetch,
      storePath: options.billingStorePath,
      dbStore,
    });
  const baseEnforceProUnattended =
    options.enforceProUnattended !== undefined
      ? Boolean(options.enforceProUnattended)
      : Boolean(
          billingEnv.NODE_ENV === 'production' ||
          billingEnv.ENFORCE_PRO_BILLING === 'true' ||
          billing.isGatewayConfigured()
        );
  const isProEnforcedNow = () => billing.isBillingEnabled() && baseEnforceProUnattended;
  const getFreeSessionLimitMsNow = () => {
    if (!billing.isBillingEnabled()) return 0;
    if (options.freeSessionLimitMs !== undefined) return Number(options.freeSessionLimitMs);
    if (billingEnv.FREE_SESSION_LIMIT_MS !== undefined) return Number(billingEnv.FREE_SESSION_LIMIT_MS) || 0;
    return billing.getFreeSessionLimitMs();
  };
  const adminLoginLimiter = new RateLimiter({
    maxFailures: 5,
    windowMs: 60_000,
    blockMs: 60_000,
  });
  const ipSocketCounts = new Map();
  const maxSocketsPerIp = Number(options.maxSocketsPerIp || process.env.MAX_SOCKETS_PER_IP) || 30;
  const sessionGraceMs = Number(options.sessionGraceMs ?? process.env.SESSION_GRACE_MS) || 25_000;
  const graceTimers = new Map();
  const sessionLimitTimers = new Map();
  const clearSessionLimitTimer = (sessionId) => {
    const timer = sessionLimitTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      sessionLimitTimers.delete(sessionId);
    }
  };
  const clearAllSessionLimitTimers = () => {
    for (const timer of sessionLimitTimers.values()) {
      clearTimeout(timer);
    }
    sessionLimitTimers.clear();
  };
  const clearSessionGraceTimers = (sessionId) => {
    clearSessionLimitTimer(sessionId);
    for (const role of ['host', 'controller']) {
      const key = `${sessionId}:${role}`;
      const timer = graceTimers.get(key);
      if (timer) {
        clearTimeout(timer);
        graceTimers.delete(key);
      }
    }
  };
  const scheduleFreeSessionTimer = (session) => {
    clearSessionLimitTimer(session.sessionId);
    const limitMs = getFreeSessionLimitMsNow();
    if (session.isPro || !billing.isBillingEnabled() || !limitMs || limitMs <= 0) return;
    const minsLabel = Math.max(1, Math.round(limitMs / 60000));
    const timer = setTimeout(() => {
      sessionLimitTimers.delete(session.sessionId);
      if (!billing.isBillingEnabled()) return;
      const live = rooms.sessions.get(session.sessionId);
      if (!live) return;
      rooms._destroySession(live.sessionId, live.controllerSocketId);
      const payload = {
        sessionId: live.sessionId,
        code: 'FREE_LIMIT_REACHED',
        reason: `Free ${minsLabel}-minute test session ended. Upgrade to Duo Pro for unlimited sessions.`,
      };
      dbStore.logSessionEnd({ sessionId: live.sessionId, reason: 'FREE_LIMIT_REACHED' });
      io.to(live.hostSocketId).emit('session:ended', payload);
      io.to(live.controllerSocketId).emit('session:ended', payload);
    }, limitMs);
    timer.unref?.();
    sessionLimitTimers.set(session.sessionId, timer);
  };

  if (dbStore.isEnabled()) {
    billing.syncSettingsFromDb().catch(() => {});
  }
  const settingsSyncTimer = setInterval(() => {
    if (dbStore.isEnabled()) {
      billing.syncSettingsFromDb().catch(() => {});
    }
  }, 45_000);
  settingsSyncTimer.unref?.();
  const pruneTimer = setInterval(() => {
    const { expiredRequests } = rooms.pruneStale();
    for (const req of expiredRequests) {
      io.to(req.hostSocketId).emit('host:request-cancelled', { requestId: req.requestId });
      io.to(req.controllerSocketId).emit('controller:rejected', {
        requestId: req.requestId,
        reason: 'Connection request timed out',
      });
    }
  }, 30_000);
  pruneTimer.unref?.();
  httpServer.on('close', () => {
    clearInterval(pruneTimer);
    clearInterval(settingsSyncTimer);
    for (const timer of graceTimers.values()) {
      clearTimeout(timer);
    }
    graceTimers.clear();
    clearAllSessionLimitTimers();
  });

  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      ...rooms.getStats(),
      uptimeSeconds: Math.round(process.uptime()),
    });
  });

  const desktopRendererDir = path.join(__dirname, '..', '..', 'app', 'src', 'renderer');
  const hasDesktopPreview = process.env.NODE_ENV !== 'production' && fs.existsSync(desktopRendererDir);
  const repoReleasesUrl =
    process.env.PUBLIC_RELEASES_URL || 'https://github.com/Deepanshu22-source/remotedesk/releases/latest';
  const defaultMacDownloadUrl =
    process.env.PUBLIC_DOWNLOAD_MAC_URL ||
    'https://github.com/Deepanshu22-source/remotedesk/releases/latest/download/Duo-Mac.dmg';
  const defaultMacZipDownloadUrl =
    process.env.PUBLIC_DOWNLOAD_MAC_ZIP_URL ||
    'https://github.com/Deepanshu22-source/remotedesk/releases/latest/download/Duo-Mac.zip';
  const defaultWinDownloadUrl =
    process.env.PUBLIC_DOWNLOAD_WIN_URL ||
    'https://github.com/Deepanshu22-source/remotedesk/releases/latest/download/Duo-Windows-Setup.exe';
  const defaultWinPortableDownloadUrl =
    process.env.PUBLIC_DOWNLOAD_WIN_PORTABLE_URL ||
    'https://github.com/Deepanshu22-source/remotedesk/releases/latest/download/Duo-Windows-Portable.exe';
  const defaultChecksumsUrl =
    process.env.PUBLIC_DOWNLOAD_CHECKSUMS_URL ||
    'https://github.com/Deepanshu22-source/remotedesk/releases/latest/download/SHA256SUMS.txt';
  const defaultApkDownloadUrl =
    process.env.PUBLIC_DOWNLOAD_ANDROID_URL ||
    'https://github.com/Deepanshu22-source/remotedesk/releases/latest/download/Duo-Android.apk';
  const localDmgPath = path.join(__dirname, '..', '..', 'app', 'dist', 'Duo-1.0.0-arm64.dmg');
  const localExePath = path.join(__dirname, '..', '..', 'app', 'dist', 'Duo Setup 1.0.0.exe');
  const hasLocalDmg = fs.existsSync(localDmgPath);
  const hasLocalExe = fs.existsSync(localExePath);

  if (hasLocalDmg) {
    app.get('/downloads/mac', (_req, res) => {
      res.download(localDmgPath, 'Duo-Mac.dmg');
    });
  }
  if (hasLocalExe) {
    app.get('/downloads/win', (_req, res) => {
      res.download(localExePath, 'Duo-Windows-Setup.exe');
    });
  }

  app.get('/win', (_req, res) => {
    res.redirect(302, hasLocalExe ? '/downloads/win' : defaultWinDownloadUrl);
  });
  app.get('/win-portable', (_req, res) => {
    res.redirect(302, defaultWinPortableDownloadUrl);
  });
  app.get('/mac', (_req, res) => {
    res.redirect(302, hasLocalDmg ? '/downloads/mac' : defaultMacDownloadUrl);
  });
  app.get('/mac-zip', (_req, res) => {
    res.redirect(302, defaultMacZipDownloadUrl);
  });
  app.get('/android', (_req, res) => {
    res.redirect(302, defaultApkDownloadUrl);
  });

  app.get('/install.sh', (_req, res) => {
    const safeZipUrl = defaultMacZipDownloadUrl.replace(/'/g, "'\\''");
    const safeSumsUrl = defaultChecksumsUrl.replace(/'/g, "'\\''");
    const script = [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      '',
      'if [ "$(uname -s)" != "Darwin" ]; then',
      '  echo "Error: /install.sh is for macOS. On Windows use /install.ps1." >&2',
      '  exit 1',
      'fi',
      '',
      `ZIP_URL='${safeZipUrl}'`,
      `SUMS_URL='${safeSumsUrl}'`,
      'TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/duo-install.XXXXXX")"',
      'trap \'rm -rf "$TMP_DIR"\' EXIT',
      '',
      'echo "==> Downloading Duo for macOS..."',
      '/usr/bin/curl -fL --retry 2 -o "$TMP_DIR/Duo-Mac.zip" "$ZIP_URL"',
      '/usr/bin/curl -fsSL --retry 2 -o "$TMP_DIR/SHA256SUMS.txt" "$SUMS_URL"',
      '',
      'EXPECTED="$(awk \'$2 == "Duo-Mac.zip" || $2 == "*Duo-Mac.zip" { print tolower($1); exit }\' "$TMP_DIR/SHA256SUMS.txt")"',
      'if [ -z "$EXPECTED" ]; then',
      '  echo "Error: Could not find SHA-256 entry for Duo-Mac.zip in SHA256SUMS.txt." >&2',
      '  exit 1',
      'fi',
      '',
      'ACTUAL="$(/usr/bin/shasum -a 256 "$TMP_DIR/Duo-Mac.zip" | awk \'{ print tolower($1) }\')"',
      'if [ "$ACTUAL" != "$EXPECTED" ]; then',
      '  echo "Error: SHA-256 verification failed! Expected $EXPECTED, got $ACTUAL." >&2',
      '  exit 1',
      'fi',
      'echo "==> SHA-256 verified ($ACTUAL)."',
      '',
      'mkdir -p "$TMP_DIR/extracted"',
      '/usr/bin/ditto -x -k "$TMP_DIR/Duo-Mac.zip" "$TMP_DIR/extracted"',
      'STAGED_APP="$(find "$TMP_DIR/extracted" -maxdepth 2 -name "*.app" | head -n 1)"',
      'if [ -z "$STAGED_APP" ]; then',
      '  echo "Error: Extracted archive did not contain Duo.app." >&2',
      '  exit 1',
      'fi',
      '',
      '/usr/bin/xattr -cr "$STAGED_APP" 2>/dev/null || true',
      '/usr/bin/codesign --verify --deep --strict "$STAGED_APP"',
      '',
      'osascript -e \'tell application "Duo" to quit\' 2>/dev/null || true',
      'osascript -e \'tell application "RemoteDesk" to quit\' 2>/dev/null || true',
      'pkill -x Duo 2>/dev/null || true',
      'pkill -x RemoteDesk 2>/dev/null || true',
      '',
      'echo "==> Installing to /Applications/Duo.app..."',
      'if [ -w "/Applications" ]; then',
      '  rm -rf "/Applications/Duo.app" "/Applications/RemoteDesk.app"',
      '  /usr/bin/ditto "$STAGED_APP" "/Applications/Duo.app"',
      '  /usr/bin/xattr -cr "/Applications/Duo.app" 2>/dev/null || true',
      'else',
      '  echo "==> Administrator password required to write to /Applications:"',
      '  sudo rm -rf "/Applications/Duo.app" "/Applications/RemoteDesk.app"',
      '  sudo /usr/bin/ditto "$STAGED_APP" "/Applications/Duo.app"',
      '  sudo /usr/bin/xattr -cr "/Applications/Duo.app" 2>/dev/null || true',
      'fi',
      '',
      'echo "==> Launching Duo..."',
      '/usr/bin/open -a "/Applications/Duo.app"',
      'echo "==> Done! Duo is installed in /Applications/Duo.app."',
      '',
    ].join('\n');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).send(script);
  });

  app.get('/install.ps1', (_req, res) => {
    const safeExeUrl = defaultWinDownloadUrl.replace(/'/g, "''");
    const safeSumsUrl = defaultChecksumsUrl.replace(/'/g, "''");
    const script = [
      "$ErrorActionPreference = 'Stop'",
      '[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12',
      `$exeUrl = '${safeExeUrl}'`,
      `$sumsUrl = '${safeSumsUrl}'`,
      "$tmpDir = Join-Path $env:TEMP ('Duo-Install-' + [guid]::NewGuid().ToString('N'))",
      'New-Item -ItemType Directory -Path $tmpDir | Out-Null',
      "$exePath = Join-Path $tmpDir 'Duo-Windows-Setup.exe'",
      "$sumsPath = Join-Path $tmpDir 'SHA256SUMS.txt'",
      'try {',
      "  Write-Host 'Downloading Duo for Windows...' -ForegroundColor Cyan",
      '  Invoke-WebRequest -Uri $exeUrl -OutFile $exePath -UseBasicParsing',
      '  Invoke-WebRequest -Uri $sumsUrl -OutFile $sumsPath -UseBasicParsing',
      "  $match = Get-Content -Path $sumsPath | Where-Object { $_ -match '^([a-fA-F0-9]{64})\\s+\\*?Duo-Windows-Setup\\.exe$' } | Select-Object -First 1",
      '  if (-not $match) {',
      "    throw 'Could not find SHA-256 entry for Duo-Windows-Setup.exe in SHA256SUMS.txt.'",
      '  }',
      '  $expected = ($Matches[1]).ToLowerInvariant()',
      '  $actual = (Get-FileHash -Path $exePath -Algorithm SHA256).Hash.ToLowerInvariant()',
      '  if ($actual -ne $expected) {',
      "    throw \"SHA-256 verification failed! Expected $expected, got $actual.\"",
      '  }',
      "  Write-Host 'SHA-256 verified. Installing and launching Duo...' -ForegroundColor Green",
      '  Unblock-File -Path $exePath -ErrorAction SilentlyContinue',
      '  Start-Process -FilePath $exePath -Wait',
      '} finally {',
      '  Remove-Item -Path $tmpDir -Recurse -Force -ErrorAction SilentlyContinue',
      '}',
      '',
    ].join('\r\n');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).send(script);
  });

  app.get('/api/info', (_req, res) => {
    res.json({
      service: 'Duo Signaling Server',
      health: '/health',
      lanAddresses: getLanAddresses(),
      turnProvider: getTurnProviderName(options.iceEnv || process.env),
      desktopPreview: hasDesktopPreview,
      billing: billing.getPublicConfig(),
      downloads: {
        macUrl: hasLocalDmg ? '/downloads/mac' : defaultMacDownloadUrl,
        macZipUrl: defaultMacZipDownloadUrl,
        winUrl: hasLocalExe ? '/downloads/win' : defaultWinDownloadUrl,
        winPortableUrl: defaultWinPortableDownloadUrl,
        apkUrl: defaultApkDownloadUrl,
        releasesUrl: repoReleasesUrl,
      },
    });
  });

  const billingJsonParser = express.json({
    limit: '256kb',
    verify: (req, _res, buf) => {
      req.rawBody = buf.toString('utf8');
    },
  });

  const resolvePublicBaseUrl = (req) => {
    const rawFwdHost = req.headers['x-forwarded-host'];
    const fwdHost =
      typeof rawFwdHost === 'string' && rawFwdHost.trim()
        ? rawFwdHost.split(',')[0].trim()
        : '';
    const hostHeader = fwdHost || req.get('host') || 'localhost:4000';
    const rawFwdProto = req.headers['x-forwarded-proto'];
    const fwdProto = typeof rawFwdProto === 'string' ? rawFwdProto.split(',')[0].trim() : '';
    const protocol = fwdProto === 'https' || req.protocol === 'https' ? 'https' : 'http';
    return `${protocol}://${hostHeader}`;
  };

  registerLegalRoutes(app, billingEnv, () => billing.getPublicConfig());

  app.get('/checkout', (_req, res) => {
    res.sendFile(path.join(__dirname, '..', 'public', 'checkout.html'));
  });

  app.get('/admin', (_req, res) => {
    res.sendFile(path.join(__dirname, '..', 'public', 'admin.html'));
  });

  const requireAdminAuth = (req, res) => {
    const authHeader = String(req.headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const verified = billing.verifyAdminToken(token);
    if (!verified.ok) {
      res.status(401).json({ ok: false, code: 'UNAUTHORIZED', error: 'Admin session expired or unauthorized.' });
      return null;
    }
    return verified.adminPassword;
  };

  app.get('/api/admin/status', async (_req, res) => {
    const status = await billing.getAdminStatus();
    res.json(status);
  });

  app.post('/api/admin/setup', billingJsonParser, async (req, res) => {
    const ip = req.ip || 'unknown';
    const check = adminLoginLimiter.check(ip, 'admin');
    if (!check.allowed) {
      res.status(429).json({ ok: false, error: 'Too many attempts. Try again in 1 minute.' });
      return;
    }
    const result = await billing.setupAdminPassword(req.body?.password);
    if (!result.ok) {
      adminLoginLimiter.recordFailure(ip, 'admin');
      res.status(400).json(result);
      return;
    }
    adminLoginLimiter.reset(ip, 'admin');
    res.json(result);
  });

  app.post('/api/admin/login', billingJsonParser, async (req, res) => {
    const ip = req.ip || 'unknown';
    const check = adminLoginLimiter.check(ip, 'admin');
    if (!check.allowed) {
      res.status(429).json({ ok: false, error: 'Too many failed login attempts. Wait 60 seconds.' });
      return;
    }
    const result = await billing.loginAdmin(req.body?.password);
    if (!result.ok) {
      adminLoginLimiter.recordFailure(ip, 'admin');
      res.status(401).json(result);
      return;
    }
    adminLoginLimiter.reset(ip, 'admin');
    res.json(result);
  });

  app.post('/api/admin/change-password', billingJsonParser, async (req, res) => {
    const adminPw = requireAdminAuth(req, res);
    if (adminPw === null) return;
    const result = await billing.changeAdminPassword(adminPw, req.body?.newPassword);
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.get('/api/admin/overview', async (req, res) => {
    const adminPw = requireAdminAuth(req, res);
    if (adminPw === null) return;
    const overview = await billing.getAdminOverview(adminPw);
    if (!overview?.ok) {
      res.status(overview?.code === 'UNAUTHORIZED' ? 401 : 400).json(overview);
      return;
    }
    res.json({
      ...overview,
      realtime: rooms.getStats(),
    });
  });

  app.post('/api/admin/settings', billingJsonParser, async (req, res) => {
    const adminPw = requireAdminAuth(req, res);
    if (adminPw === null) return;
    const updated = await billing.updateAdminSettings(adminPw, req.body || {});
    if (!updated.ok) {
      res.status(updated.code === 'UNAUTHORIZED' ? 401 : 400).json(updated);
      return;
    }
    if (!billing.isBillingEnabled() || getFreeSessionLimitMsNow() <= 0) {
      clearAllSessionLimitTimers();
    }
    io.emit('billing:config-updated', updated.config);
    res.json(updated);
  });

  app.post('/api/admin/comp-license', billingJsonParser, async (req, res) => {
    const adminPw = requireAdminAuth(req, res);
    if (adminPw === null) return;
    const comp = await billing.issueCompLicense({
      planId: req.body?.planId,
      email: req.body?.email,
      phone: req.body?.phone,
      fullName: req.body?.fullName,
    });
    res.json(comp);
  });

  app.post('/api/admin/subscriptions/:id/action', billingJsonParser, async (req, res) => {
    const adminPw = requireAdminAuth(req, res);
    if (adminPw === null) return;
    const result = await billing.adminManageSubscription(adminPw, req.params.id, req.body?.action);
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.get('/api/billing/plans', (_req, res) => {
    res.json(billing.getPublicConfig());
  });

  app.post('/api/billing/create-order', billingJsonParser, async (req, res) => {
    const result = await billing.createCheckoutOrder({
      planId: req.body?.planId,
      customerName: req.body?.customerName,
      customerEmail: req.body?.customerEmail,
      customerPhone: req.body?.customerPhone,
      deviceId: req.body?.deviceId,
      checkoutSessionId: req.body?.checkoutSessionId,
      returnBaseUrl: resolvePublicBaseUrl(req),
    });
    res.status(result.ok ? 200 : result.code === 'GATEWAY_NOT_CONFIGURED' ? 503 : 400).json(result);
  });

  app.get('/api/billing/order/:orderId', async (req, res) => {
    const result = await billing.verifyOrderAndIssueLicense(req.params.orderId);
    if (result.ok && result.checkoutSessionId) {
      io.to(`billing:${result.checkoutSessionId}`).emit('billing:activated', result);
    }
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/billing/verify-license', billingJsonParser, async (req, res) => {
    const rawInput = String(req.body?.licenseKey || req.body?.orderId || '').trim();
    const installToken = String(req.body?.installToken || '').trim();
    const deviceId = String(req.body?.deviceId || '').trim();
    const deviceName = String(req.body?.deviceName || 'Duo Device').trim();
    const platform = String(req.body?.platform || 'unknown').trim();

    let keyToVerify = rawInput;
    if (/^duo_[a-z0-9_-]{6,80}$/i.test(rawInput)) {
      const orderRes = await billing.verifyOrderAndIssueLicense(rawInput);
      if (!orderRes.ok) {
        res.status(400).json({ ok: false, valid: false, tier: 'free', error: orderRes.error });
        return;
      }
      keyToVerify = orderRes.licenseKey;
    }

    const bound = await billing.verifyAndBindDevice({
      licenseKey: keyToVerify,
      installToken,
      deviceId,
      deviceName,
      platform,
    });
    res.status(bound.valid ? 200 : bound.code === 'DEVICE_LIMIT_REACHED' || bound.code === 'LICENSE_REVOKED' ? 403 : 200).json(bound);
  });

  app.post('/api/billing/deactivate-device', billingJsonParser, async (req, res) => {
    const result = await billing.deactivateDevice({
      licenseKey: req.body?.licenseKey,
      installToken: req.body?.installToken,
    });
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/billing/recover', billingJsonParser, async (req, res) => {
    const result = await billing.recoverLicenseByEmailPhone({
      email: req.body?.email,
      phone: req.body?.phone,
      installToken: req.body?.installToken,
      deviceId: req.body?.deviceId,
      deviceName: req.body?.deviceName,
      platform: req.body?.platform,
    });
    res.status(result.ok ? 200 : result.code === 'DEVICE_LIMIT_REACHED' ? 403 : 400).json(result);
  });

  app.post('/api/billing/cashfree-webhook', billingJsonParser, async (req, res) => {
    const signature = req.headers['x-webhook-signature'];
    const timestamp = req.headers['x-webhook-timestamp'];
    const rawBody = typeof req.rawBody === 'string' ? req.rawBody : '';
    if (!billing.verifyWebhookSignature(rawBody, timestamp, signature)) {
      res.status(401).json({ ok: false, error: 'Invalid Cashfree webhook signature' });
      return;
    }
    const orderId = req.body?.data?.order?.order_id;
    if (orderId) {
      const issued = await billing.verifyOrderAndIssueLicense(orderId);
      if (issued.ok && issued.checkoutSessionId) {
        io.to(`billing:${issued.checkoutSessionId}`).emit('billing:activated', issued);
      }
    }
    res.status(200).json({ ok: true });
  });

  app.get('/api/mobile-info', async (req, res) => {
    const lanIps = getLanAddresses();
    const deviceId = typeof req.query.deviceId === 'string' ? req.query.deviceId.trim() : '';
    const rawFwdHost = req.headers['x-forwarded-host'];
    const fwdHost = typeof rawFwdHost === 'string' && rawFwdHost.trim()
      ? rawFwdHost.split(',')[0].trim()
      : '';
    const hostHeader = fwdHost || req.get('host') || 'localhost:4000';
    const isLoopback = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(hostHeader);
    const portPart = hostHeader.includes(':') ? hostHeader.split(':').pop() : '';
    const baseHost = isLoopback && lanIps[0]
      ? `${lanIps[0]}${portPart ? `:${portPart}` : ''}`
      : hostHeader;
    const rawFwdProto = req.headers['x-forwarded-proto'];
    const fwdProto = typeof rawFwdProto === 'string' ? rawFwdProto.split(',')[0].trim() : '';
    const protocol = (fwdProto === 'https' || req.protocol === 'https') ? 'https' : 'http';
    const mobileUrl = `${protocol}://${baseHost}/${/^\d{3}-\d{3}-\d{3}$/.test(deviceId) ? `?id=${encodeURIComponent(deviceId)}` : ''}`;
    let qrDataUrl = '';
    try {
      const QRCode = require('qrcode');
      qrDataUrl = await QRCode.toDataURL(mobileUrl, {
        margin: 1,
        width: 180,
        color: { dark: '#e8eefb', light: '#202124' },
      });
    } catch {
      qrDataUrl = '';
    }
    res.json({ mobileUrl, lanIps, qrDataUrl });
  });

  if (hasDesktopPreview) {
    app.get('/node_modules/socket.io-client/dist/socket.io.min.js', (_req, res) => {
      res.redirect('/socket.io/socket.io.js');
    });
    app.use('/desktop', express.static(desktopRendererDir));
  }

  app.use(express.static(path.join(__dirname, '..', 'public')));

  io.on('connection', (socket) => {
    const clientIp = getClientIp(socket);
    const activeForIp = ipSocketCounts.get(clientIp) || 0;
    if (activeForIp >= maxSocketsPerIp) {
      socket.emit('connect_error_msg', { error: 'Too many simultaneous connections from your network.' });
      socket.disconnect(true);
      return;
    }
    ipSocketCounts.set(clientIp, activeForIp + 1);

    socket.on('billing:watch-checkout', (payload, ack) => {
      const cs = String(payload?.checkoutSessionId || '')
        .replace(/[^a-zA-Z0-9_-]/g, '')
        .slice(0, 64);
      if (cs.length >= 8) {
        socket.join(`billing:${cs}`);
      }
      if (typeof ack === 'function') ack({ ok: cs.length >= 8 });
    });

    socket.on('billing:verify', async (payload, ack) => {
      const verified = await billing.verifyAndBindDevice({
        licenseKey: payload?.licenseKey,
        installToken: payload?.installToken,
        deviceId: payload?.deviceId,
        deviceName: payload?.deviceName,
        platform: payload?.platform,
      });
      if (typeof ack === 'function') ack(verified);
    });

    socket.on('host:register', async (payload, ack) => {
      let hostIsPro = false;
      if (payload?.licenseKey) {
        const check = await billing.verifyAndBindDevice({
          licenseKey: payload.licenseKey,
          installToken: payload.installToken,
          deviceId: payload.deviceId,
          deviceName: payload.hostName,
          platform: payload.hostPlatform || payload.platform,
        });
        hostIsPro = Boolean(check.valid);
      }
      const result = rooms.registerHost(socket.id, { ...(payload || {}), hostIsPro });
      if (typeof ack === 'function') ack(result);
    });

    socket.on('host:update-pin', (payload, ack) => {
      const result = rooms.updateHostPin(socket.id, payload?.pin);
      if (typeof ack === 'function') ack(result);
    });

    socket.on('host:update-unattended', async (payload, ack) => {
      let hostIsPro = !billing.isBillingEnabled();
      let proCheckError = '';
      if (!hostIsPro && payload?.licenseKey) {
        const check = await billing.verifyAndBindDevice({
          licenseKey: payload.licenseKey,
          installToken: payload.installToken,
          deviceId: rooms.socketToHost.get(socket.id) || '',
          deviceName: payload.hostName || 'Duo Host',
          platform: payload.platform || 'unknown',
        });
        hostIsPro = Boolean(check.valid);
        if (!hostIsPro) proCheckError = check.error || '';
      }
      if (isProEnforcedNow() && Boolean(payload?.enabled) && !hostIsPro) {
        if (typeof ack === 'function') {
          ack({
            ok: false,
            code: 'PRO_REQUIRED',
            error: proCheckError || 'Duo Pro subscription is required to enable unattended remote access.',
          });
        }
        return;
      }
      const result = rooms.updateHostUnattended(socket.id, { ...(payload || {}), hostIsPro });
      if (typeof ack === 'function') ack(result);
    });

    socket.on('host:heartbeat', (payload, ack) => {
      const registered = rooms.isHostRegistered(socket.id, payload?.deviceId);
      if (typeof ack === 'function') ack({ ok: true, registered });
    });

    socket.on('host:unregister', (payloadOrAck, maybeAck) => {
      const ack = typeof payloadOrAck === 'function' ? payloadOrAck : maybeAck;
      const events = rooms.unregisterSocket(socket.id);
      if (events.endedSession) {
        clearSessionGraceTimers(events.endedSession.session.sessionId);
        io.to(events.endedSession.peerSocketId).emit('session:ended', {
          sessionId: events.endedSession.session.sessionId,
          reason: 'Host stopped hosting',
        });
      }
      for (const req of events.cancelledRequests) {
        if (req.controllerSocketId !== socket.id) {
          io.to(req.controllerSocketId).emit('controller:rejected', {
            requestId: req.requestId,
            reason: 'Host stopped hosting',
          });
        }
      }
      if (typeof ack === 'function') ack({ ok: true });
    });

    socket.on('controller:request-connect', async (payload, ack) => {
      let controllerIsPro = !billing.isBillingEnabled();
      let licenseError = '';
      if (!controllerIsPro && payload?.licenseKey) {
        const check = await billing.verifyAndBindDevice({
          licenseKey: payload.licenseKey,
          installToken: payload.installToken,
          deviceName: payload.controllerName || 'Duo Controller',
          platform: payload.platform || 'unknown',
        });
        controllerIsPro = Boolean(check.valid);
        if (!controllerIsPro) licenseError = check.error || '';
      }
      const result = rooms.requestConnect(socket.id, clientIp, payload, {
        controllerIsPro,
        enforceProUnattended: isProEnforcedNow(),
      });
      if (!result.ok) {
        if (result.code === 'PRO_REQUIRED' && licenseError) {
          result.error = licenseError;
        }
        if (typeof ack === 'function') ack(result);
        return;
      }

      if (result.autoApproved) {
        const { session, host, controllerName, supersededRequests } = result;
        const { iceServers } = await resolveIceServers(options.iceEnv || process.env);

        if (!rooms.sessions.has(session.sessionId)) {
          if (typeof ack === 'function') ack({ ok: false, error: 'Session closed during handshake' });
          return;
        }

        const effectivePro = Boolean(session.isPro || !billing.isBillingEnabled());
        session.isPro = effectivePro;
        scheduleFreeSessionTimer(session);
        const limitNow = getFreeSessionLimitMsNow();
        const tier = effectivePro ? 'pro' : 'free';
        const maxDurationMs = effectivePro || limitNow <= 0 ? null : limitNow;
        dbStore.logSessionStart({
          sessionId: session.sessionId,
          hostDeviceId: session.deviceId,
          hostPlatform: session.hostPlatform,
          tier,
          autoApproved: true,
        });

        io.to(session.hostSocketId).emit('session:approved', {
          sessionId: session.sessionId,
          role: 'host',
          allowControl: session.allowControl,
          peerName: controllerName,
          hostPlatform: session.hostPlatform,
          autoApproved: true,
          tier,
          maxDurationMs,
          rejoinToken: session.hostRejoinToken,
          iceServers,
        });
        io.to(session.controllerSocketId).emit('session:approved', {
          sessionId: session.sessionId,
          role: 'controller',
          allowControl: session.allowControl,
          peerName: host.hostName || 'Host',
          hostPlatform: session.hostPlatform,
          autoApproved: true,
          tier,
          maxDurationMs,
          rejoinToken: session.controllerRejoinToken,
          iceServers,
        });

        for (const other of supersededRequests) {
          io.to(other.controllerSocketId).emit('controller:rejected', {
            requestId: other.requestId,
            reason: 'Host started an unattended session',
          });
        }

        if (typeof ack === 'function') {
          ack({ ok: true, status: 'approved', sessionId: session.sessionId });
        }
        return;
      }

      const { request } = result;
      io.to(request.hostSocketId).emit('host:incoming-request', {
        requestId: request.requestId,
        controllerName: request.controllerName,
        controllerSocketId: request.controllerSocketId,
      });

      socket.emit('controller:awaiting-approval', {
        requestId: request.requestId,
        deviceId: request.deviceId,
      });

      if (typeof ack === 'function') {
        ack({ ok: true, requestId: request.requestId, status: 'awaiting-approval' });
      }
    });

    socket.on('controller:cancel-request', (payloadOrAck, maybeAck) => {
      const ack = typeof payloadOrAck === 'function' ? payloadOrAck : maybeAck;
      const cancelled = rooms.cancelPendingByController(socket.id);
      for (const req of cancelled) {
        io.to(req.hostSocketId).emit('host:request-cancelled', {
          requestId: req.requestId,
        });
      }
      if (typeof ack === 'function') {
        ack({ ok: true, cancelled: cancelled.length });
      }
    });

    socket.on('host:respond-request', async (payload, ack) => {
      const result = rooms.respondRequest(socket.id, payload);
      if (!result.ok) {
        if (typeof ack === 'function') ack(result);
        return;
      }

      if (!result.accepted) {
        io.to(result.request.controllerSocketId).emit('controller:rejected', {
          requestId: result.request.requestId,
          reason: 'Host declined the connection request',
        });
        if (typeof ack === 'function') ack({ ok: true, accepted: false });
        return;
      }

      const { session, request, supersededRequests } = result;
      const { iceServers } = await resolveIceServers(options.iceEnv || process.env);

      if (!rooms.sessions.has(session.sessionId)) {
        if (typeof ack === 'function') ack({ ok: false, error: 'Session closed during handshake' });
        return;
      }

      const effectivePro = Boolean(session.isPro || !billing.isBillingEnabled());
      session.isPro = effectivePro;
      scheduleFreeSessionTimer(session);
      const limitNow = getFreeSessionLimitMsNow();
      const tier = effectivePro ? 'pro' : 'free';
      const maxDurationMs = effectivePro || limitNow <= 0 ? null : limitNow;
      dbStore.logSessionStart({
        sessionId: session.sessionId,
        hostDeviceId: session.deviceId,
        hostPlatform: session.hostPlatform,
        tier,
        autoApproved: false,
      });

      io.to(session.hostSocketId).emit('session:approved', {
        sessionId: session.sessionId,
        role: 'host',
        allowControl: session.allowControl,
        peerName: request.controllerName,
        hostPlatform: session.hostPlatform,
        autoApproved: false,
        tier,
        maxDurationMs,
        rejoinToken: session.hostRejoinToken,
        iceServers,
      });
      io.to(session.controllerSocketId).emit('session:approved', {
        sessionId: session.sessionId,
        role: 'controller',
        allowControl: session.allowControl,
        peerName: rooms.hosts.get(session.deviceId)?.hostName || 'Host',
        hostPlatform: session.hostPlatform,
        autoApproved: false,
        tier,
        maxDurationMs,
        rejoinToken: session.controllerRejoinToken,
        iceServers,
      });

      for (const other of supersededRequests) {
        io.to(other.controllerSocketId).emit('controller:rejected', {
          requestId: other.requestId,
          reason: 'Host accepted another session',
        });
      }

      if (typeof ack === 'function') {
        ack({ ok: true, accepted: true, sessionId: session.sessionId });
      }
    });

    socket.on('webrtc:offer', (payload) => {
      const target = rooms.getRelayTarget(socket.id, payload?.sessionId);
      if (!target || target.senderRole !== 'host' || !payload?.sdp) return;
      io.to(target.targetSocketId).emit('webrtc:offer', {
        sessionId: target.session.sessionId,
        sdp: payload.sdp,
      });
    });

    socket.on('webrtc:answer', (payload) => {
      const target = rooms.getRelayTarget(socket.id, payload?.sessionId);
      if (!target || target.senderRole !== 'controller' || !payload?.sdp) return;
      io.to(target.targetSocketId).emit('webrtc:answer', {
        sessionId: target.session.sessionId,
        sdp: payload.sdp,
      });
    });

    socket.on('webrtc:ice-candidate', (payload) => {
      const target = rooms.getRelayTarget(socket.id, payload?.sessionId);
      if (!target || !payload?.candidate) return;
      io.to(target.targetSocketId).emit('webrtc:ice-candidate', {
        sessionId: target.session.sessionId,
        candidate: payload.candidate,
      });
    });

    socket.on('webrtc:fallback-frame', (payload) => {
      const target = rooms.getRelayTarget(socket.id, payload?.sessionId);
      if (!target || target.senderRole !== 'host') return;
      const width = Number(payload?.width) || 1280;
      const height = Number(payload?.height) || 720;
      const seq = Number(payload?.seq) || 0;
      const hasBinary = Buffer.isBuffer(payload?.frame) || payload?.frame instanceof Uint8Array;
      if (hasBinary) {
        const byteLen = payload.frame.byteLength || payload.frame.length || 0;
        if (byteLen <= 0 || byteLen > 1_500_000) return;
        const mime = payload.mime === 'image/webp' ? 'image/webp' : 'image/jpeg';
        io.to(target.targetSocketId).volatile.emit('webrtc:fallback-frame', {
          sessionId: target.session.sessionId,
          seq,
          width,
          height,
          mime,
          frame: payload.frame,
        });
        return;
      }
      if (typeof payload?.dataUrl !== 'string' || payload.dataUrl.length > 2_500_000) return;
      io.to(target.targetSocketId).volatile.emit('webrtc:fallback-frame', {
        sessionId: target.session.sessionId,
        seq,
        width,
        height,
        dataUrl: payload.dataUrl,
      });
    });

    socket.on('webrtc:fallback-ack', (payload) => {
      const target = rooms.getRelayTarget(socket.id, payload?.sessionId);
      if (!target || target.senderRole !== 'controller') return;
      io.to(target.targetSocketId).emit('webrtc:fallback-ack', {
        sessionId: target.session.sessionId,
        seq: Number(payload?.seq) || 0,
      });
    });

    socket.on('webrtc:fallback-control', (payload) => {
      const target = rooms.getRelayTarget(socket.id, payload?.sessionId);
      if (!target || !payload?.payload || typeof payload.payload !== 'object' || Array.isArray(payload.payload)) return;
      let serialized = '';
      try {
        serialized = JSON.stringify(payload.payload);
      } catch {
        return;
      }
      if (serialized.length > 131_072) return;
      io.to(target.targetSocketId).emit('webrtc:fallback-control', {
        sessionId: target.session.sessionId,
        payload: payload.payload,
      });
    });

    socket.on('webrtc:fallback-audio', (payload) => {
      const target = rooms.getRelayTarget(socket.id, payload?.sessionId);
      if (!target || typeof payload?.pcm16 !== 'string') return;
      if (payload.pcm16.length > 32_768) return;
      const sampleRate = Number(payload.sampleRate) || 16000;
      if (sampleRate < 8000 || sampleRate > 48000) return;
      io.to(target.targetSocketId).volatile.emit('webrtc:fallback-audio', {
        sessionId: target.session.sessionId,
        seq: Number(payload.seq) || 0,
        sampleRate,
        pcm16: payload.pcm16,
      });
    });

    socket.on('host:session-state', (payload) => {
      const session = rooms.updateSessionState(socket.id, payload);
      if (!session) return;
      io.to(session.controllerSocketId).emit('host:session-state', {
        sessionId: session.sessionId,
        paused: session.paused,
        allowControl: session.allowControl,
      });
    });

    socket.on('session:rejoin', (payload, ack) => {
      const res = rooms.rejoinSession(socket.id, payload);
      if (res.ok) {
        const key = `${res.sessionId}:${res.role}`;
        const timer = graceTimers.get(key);
        if (timer) {
          clearTimeout(timer);
          graceTimers.delete(key);
        }
      }
      if (typeof ack === 'function') ack(res);
    });

    socket.on('session:end', (payload) => {
      const ended = rooms.endSessionBySocket(socket.id);
      if (!ended) return;
      clearSessionGraceTimers(ended.session.sessionId);
      const reason = String(payload?.reason || 'Peer disconnected').slice(0, 120);
      dbStore.logSessionEnd({ sessionId: ended.session.sessionId, reason });
      io.to(ended.peerSocketId).emit('session:ended', {
        sessionId: ended.session.sessionId,
        reason,
      });
    });

    socket.on('disconnect', () => {
      const count = ipSocketCounts.get(clientIp) || 1;
      if (count <= 1) ipSocketCounts.delete(clientIp);
      else ipSocketCounts.set(clientIp, count - 1);

      const events = rooms.markSocketDisconnected(socket.id);
      if (events.gracePending) {
        const key = `${events.sessionId}:${events.role}`;
        const existing = graceTimers.get(key);
        if (existing) clearTimeout(existing);
        const timer = setTimeout(() => {
          graceTimers.delete(key);
          const expired = rooms.expireDisconnectedSocket(events.sessionId, events.role, events.oldSocketId);
          if (expired) {
            io.to(expired.peerSocketId).emit('session:ended', {
              sessionId: expired.session.sessionId,
              reason: 'Peer connection lost',
            });
          }
        }, sessionGraceMs);
        timer.unref?.();
        graceTimers.set(key, timer);
      } else if (events.endedSession) {
        clearSessionGraceTimers(events.endedSession.session.sessionId);
        io.to(events.endedSession.peerSocketId).emit('session:ended', {
          sessionId: events.endedSession.session.sessionId,
          reason: 'Peer disconnected',
        });
      }
      for (const req of events.cancelledRequests) {
        if (req.hostSocketId !== socket.id) {
          io.to(req.hostSocketId).emit('host:request-cancelled', {
            requestId: req.requestId,
          });
        }
        if (req.controllerSocketId !== socket.id) {
          io.to(req.controllerSocketId).emit('controller:rejected', {
            requestId: req.requestId,
            reason: 'Host disconnected',
          });
        }
      }
    });
  });

  return { app, httpServer, io, rooms, billing, dbStore };
}

if (require.main === module) {
  loadEnvFileIfPresent();
  const port = Number(process.env.PORT) || 4000;
  const host = process.env.BIND_HOST || '0.0.0.0';
  const { httpServer } = createSignalingServer();
  httpServer.listen(port, host, () => {
    console.log(`Duo signaling server listening on http://localhost:${port}`);
    console.log(`TURN relay mode: ${getTurnProviderName(process.env)}`);
    const lanIps = getLanAddresses();
    for (const ip of lanIps) {
      console.log(`Mobile / LAN controller URL: http://${ip}:${port}`);
    }
  });
}

module.exports = { createSignalingServer, getLanAddresses, loadEnvFileIfPresent };
