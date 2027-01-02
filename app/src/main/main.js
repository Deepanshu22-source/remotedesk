const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  app,
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  clipboard,
  desktopCapturer,
  globalShortcut,
  ipcMain,
  nativeImage,
  powerSaveBlocker,
  screen,
  session,
  shell,
  systemPreferences,
} = require('electron');
const { InputController } = require('./inputController');
const { FileReceiver } = require('./fileReceiver');
const { checkElevation, relaunchAsAdmin } = require('./elevation');
const { DisplayResizer } = require('./displayResizer');
const { AutoUpdater } = require('./autoUpdater');
const QRCode = require('qrcode');

function loadDefaultSignalingUrl() {
  if (process.env.REMOTE_DESK_SIGNALING_URL) {
    return process.env.REMOTE_DESK_SIGNALING_URL;
  }
  try {
    const raw = fs.readFileSync(path.join(__dirname, '..', '..', 'config.json'), 'utf8');
    const parsed = JSON.parse(raw);
    if (typeof parsed?.defaultSignalingUrl === 'string' && /^https?:\/\//i.test(parsed.defaultSignalingUrl)) {
      return parsed.defaultSignalingUrl;
    }
  } catch {
    // ignore missing/invalid config.json
  }
  return 'http://localhost:4000';
}

// Enable macOS ScreenCaptureKit loopback audio when supported by Electron/Chromium.
app.commandLine.appendSwitch('enable-features', 'MacLoopbackAudioForScreenShare');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

function getLanIpv4List() {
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

function buildMobileUrl(signalingUrl, deviceId, lanIps) {
  let baseUrl = signalingUrl || 'http://localhost:4000';
  try {
    const parsed = new URL(baseUrl);
    if (
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '0.0.0.0') &&
      lanIps.length > 0
    ) {
      parsed.hostname = lanIps[0];
    }
    parsed.pathname = '/';
    parsed.search = '';
    parsed.hash = '';
    // Intentionally never include the secret PIN in the QR URL.
    if (deviceId && /^\d{3}-\d{3}-\d{3}$/.test(deviceId)) {
      parsed.searchParams.set('id', deviceId);
    }
    return parsed.toString();
  } catch {
    return baseUrl;
  }
}

const IS_SMOKE = process.env.SMOKE_TEST === '1';
let smokeUserDataDir = '';
if (IS_SMOKE) {
  try {
    smokeUserDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'duo-smoke-userdata-'));
    app.setPath('userData', smokeUserDataDir);
  } catch {
    // ignore fallback
  }
}
const ASSETS_DIR = path.join(__dirname, '..', '..', 'assets');
const DEFAULT_SETTINGS = {
  signalingUrl: loadDefaultSignalingUrl(),
  deviceId: '',
  displayName: os.hostname() || 'My Computer',
  stunUrl: 'stun:stun.l.google.com:19302',
  turnUrl: '',
  turnUsername: '',
  turnCredential: '',
  keepAwake: 'true',
  unattendedEnabled: 'false',
  unattendedPassword: '',
  audioSource: 'loopback',
  allowDataSync: 'true',
  allowResolutionResize: 'true',
  launchAtLogin: 'false',
  autoStartHosting: 'false',
  autoCheckUpdates: 'true',
  licenseKey: '',
  installId: '',
};

let keepAwakeBlockerId = null;

function setKeepAwake(enabled) {
  if (enabled) {
    if (keepAwakeBlockerId === null || !powerSaveBlocker.isStarted(keepAwakeBlockerId)) {
      keepAwakeBlockerId = powerSaveBlocker.start('prevent-display-sleep');
    }
  } else if (keepAwakeBlockerId !== null) {
    try {
      powerSaveBlocker.stop(keepAwakeBlockerId);
    } catch {
      // ignore
    }
    keepAwakeBlockerId = null;
  }
  return keepAwakeBlockerId !== null;
}

let mainWindow = null;
let tray = null;
let isQuitting = false;
let selectedSource = null;
let hostState = {
  hosting: false,
  active: false,
  allowControl: false,
  paused: false,
  allowDataSync: true,
  allowResolutionResize: true,
  peerName: '',
};
let shareSystemAudio = true;
let downloadsDir = '';
let hostFileReceiver = null;
let controllerFileReceiver = null;
const APP_BUNDLE_ID = 'com.remotedesktop.app';
let liveScreenCaptureVerified = false;
const displayResizer = new DisplayResizer();
let autoUpdater = null;

function execFileAsync(cmd, args = []) {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: String(stdout || ''),
          stderr: String(stderr || (err ? err.message : '')),
        });
      });
    } catch (err) {
      resolve({ ok: false, stdout: '', stderr: String(err?.message || err) });
    }
  });
}

function canHostResizeDisplay() {
  return Boolean(
    hostState.active &&
    hostState.allowControl &&
    !hostState.paused &&
    hostState.allowResolutionResize &&
    selectedSource?.kind !== 'window'
  );
}

function canHostSyncData() {
  return Boolean(
    hostState.active &&
    hostState.allowControl &&
    !hostState.paused &&
    hostState.allowDataSync &&
    selectedSource?.kind !== 'window'
  );
}

function getFileReceiver(role) {
  if (role === 'host') {
    return canHostSyncData() ? hostFileReceiver : null;
  }
  if (role === 'controller') {
    return controllerFileReceiver;
  }
  return null;
}

const inputController = new InputController();
let nutLoadResult = { ok: false, error: 'not loaded yet' };

function getSettingsPath() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function readSettings() {
  let parsed = {};
  try {
    const raw = fs.readFileSync(getSettingsPath(), 'utf8');
    parsed = JSON.parse(raw) || {};
  } catch {
    parsed = {};
  }
  const diskMerged = { ...DEFAULT_SETTINGS, ...parsed };
  let needsDiskHeal = false;
  if (
    !process.env.REMOTE_DESK_SIGNALING_URL &&
    /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/i.test(String(diskMerged.signalingUrl || '')) &&
    DEFAULT_SETTINGS.signalingUrl !== 'http://localhost:4000'
  ) {
    diskMerged.signalingUrl = DEFAULT_SETTINGS.signalingUrl;
    needsDiskHeal = true;
  }
  if (!diskMerged.installId || typeof diskMerged.installId !== 'string' || diskMerged.installId.length < 16) {
    diskMerged.installId = `inst_${crypto.randomBytes(16).toString('hex')}`;
    needsDiskHeal = true;
  }
  if (needsDiskHeal && !IS_SMOKE) {
    try {
      const filePath = getSettingsPath();
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, JSON.stringify(diskMerged, null, 2), 'utf8');
    } catch {
      // ignore read-only test dir
    }
  }
  const merged = { ...diskMerged };
  if (process.env.REMOTE_DESK_SIGNALING_URL) {
    merged.signalingUrl = process.env.REMOTE_DESK_SIGNALING_URL;
  }
  return merged;
}

function writeSettings(patch) {
  const current = readSettings();
  const next = { ...current };
  const allowedKeys = Object.keys(DEFAULT_SETTINGS);
  for (const key of allowedKeys) {
    if (typeof patch?.[key] === 'string') {
      next[key] = patch[key].trim().slice(0, 500);
    }
  }
  const filePath = getSettingsPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

function getPermissionStatus() {
  if (process.platform !== 'darwin') {
    return {
      platform: process.platform,
      screen: 'granted',
      accessibility: true,
      microphone: 'granted',
    };
  }
  let screenStatus = 'unknown';
  try {
    screenStatus = systemPreferences.getMediaAccessStatus('screen');
  } catch {
    screenStatus = 'unknown';
  }
  if (screenStatus !== 'granted' && liveScreenCaptureVerified) {
    screenStatus = 'granted';
  }
  let accessibility = false;
  try {
    accessibility = systemPreferences.isTrustedAccessibilityClient(false);
  } catch {
    accessibility = false;
  }
  let microphone = 'unknown';
  try {
    microphone = systemPreferences.getMediaAccessStatus('microphone');
  } catch {
    microphone = 'unknown';
  }
  return {
    platform: process.platform,
    screen: screenStatus,
    accessibility,
    microphone,
  };
}

async function openPermissionSettings(kind) {
  if (process.platform !== 'darwin') return false;
  if (kind === 'accessibility') {
    try {
      if (!systemPreferences.isTrustedAccessibilityClient(false)) {
        systemPreferences.isTrustedAccessibilityClient(true);
      }
    } catch {
      // ignore
    }
  }
  const urls = {
    screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
    accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
    microphone: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
  };
  const target = urls[kind];
  if (!target) return false;
  const res = await execFileAsync('/usr/bin/open', [target]);
  if (!res.ok) {
    await execFileAsync('/usr/bin/open', ['-b', 'com.apple.systempreferences']);
    shell.openExternal(target).catch(() => {});
  }
  return true;
}

async function checkScreenPermissionLive() {
  if (process.platform !== 'darwin') {
    return { granted: true, status: 'granted', liveScreens: 1, accessibility: true };
  }
  let mediaStatus = 'unknown';
  try {
    mediaStatus = systemPreferences.getMediaAccessStatus('screen');
  } catch {
    mediaStatus = 'unknown';
  }
  let liveScreens = 0;
  try {
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: 32, height: 20 },
      fetchWindowIcons: false,
    });
    liveScreens = Array.isArray(sources)
      ? sources.filter((s) => s?.id?.startsWith('screen:')).length
      : 0;
  } catch {
    liveScreens = 0;
  }
  liveScreenCaptureVerified = liveScreens > 0;
  const granted = mediaStatus === 'granted' || liveScreens > 0;
  return {
    granted,
    status: granted ? 'granted' : mediaStatus,
    liveScreens,
    accessibility: getPermissionStatus().accessibility,
  };
}

function loadTrayIcon(active) {
  const file = active
    ? 'trayActive.png'
    : process.platform === 'darwin'
      ? 'trayTemplate.png'
      : 'trayIdleWin.png';
  const fullPath = path.join(ASSETS_DIR, file);
  const img = nativeImage.createFromPath(fullPath);
  if (!active && process.platform === 'darwin') {
    img.setTemplateImage(true);
  }
  return img;
}

function updateTrayUI() {
  if (!tray) return;
  tray.setImage(loadTrayIcon(hostState.active));

  let tooltip = 'Duo — Idle';
  if (hostState.active) {
    tooltip = hostState.paused
      ? `Duo — Paused (${hostState.peerName || 'Peer'})`
      : `Duo — Connected (Live: ${hostState.peerName || 'Peer'})`;
  } else if (hostState.hosting) {
    tooltip = 'Duo — Hosting (Waiting for Peer)';
  }
  tray.setToolTip(tooltip);

  const menu = Menu.buildFromTemplate([
    {
      label: hostState.active
        ? hostState.paused
          ? `Paused — ${hostState.peerName || 'Remote Peer'}`
          : `Connected (Live) — ${hostState.peerName || 'Remote Peer'}`
        : hostState.hosting
          ? 'Duo — Hosting (Waiting for Peer)'
          : 'Duo — Ready (No Active Session)',
      enabled: false,
    },
    { type: 'separator' },
    {
      label: 'Show Window',
      click: () => {
        if (!mainWindow) return;
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      },
    },
    {
      label: hostState.paused ? 'Resume Screen Sharing' : 'Pause / Blank Screen',
      enabled: hostState.active,
      accelerator: 'CommandOrControl+Shift+P',
      click: () => {
        mainWindow?.webContents.send('tray:action', 'pause-toggle');
      },
    },
    {
      label: 'Disconnect Active Session',
      enabled: hostState.active,
      accelerator: 'CommandOrControl+Shift+Escape',
      click: () => {
        mainWindow?.webContents.send('tray:action', 'disconnect');
      },
    },
    { type: 'separator' },
    {
      label: autoUpdater?.getState().status === 'available'
        ? `Install Update v${autoUpdater.getState().latestVersion}…`
        : 'Check for Updates…',
      click: () => {
        if (mainWindow) {
          if (mainWindow.isMinimized()) mainWindow.restore();
          mainWindow.show();
          mainWindow.focus();
        }
        if (autoUpdater?.getState().status === 'available') {
          autoUpdater.downloadAndInstall().catch(() => {});
        } else {
          autoUpdater?.checkForUpdates().catch(() => {});
        }
      },
    },
    {
      label: 'Quit Duo',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

function updateGlobalShortcuts() {
  globalShortcut.unregisterAll();
  if (!hostState.active) return;

  try {
    globalShortcut.register('CommandOrControl+Shift+P', () => {
      mainWindow?.webContents.send('tray:action', 'pause-toggle');
    });
  } catch {
    // ignore if taken by OS
  }

  try {
    globalShortcut.register('CommandOrControl+Shift+Escape', () => {
      mainWindow?.webContents.send('tray:action', 'disconnect');
    });
  } catch {
    // ignore if taken by OS
  }
}

function setupDisplayMediaHandler() {
  session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    try {
      let target = null;
      if (selectedSource?.id) {
        const sources = await desktopCapturer.getSources({
          types: ['screen', 'window'],
          thumbnailSize: { width: 1, height: 1 },
        });
        target = sources.find(
          (s) =>
            s.id === selectedSource.id ||
            (selectedSource.displayId && String(s.display_id) === String(selectedSource.displayId))
        ) || null;
      }
      if (!target) {
        const screens = await desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: { width: 1, height: 1 },
        });
        target = screens[0] || null;
      }
      if (!target) {
        callback({});
        return;
      }
      const response = { video: target };
      if (request?.audioRequested && shareSystemAudio && selectedSource?.kind !== 'window') {
        response.audio = 'loopback';
      }
      callback(response);
    } catch {
      callback({});
    }
  });
}

function createTray() {
  if (IS_SMOKE) return;
  try {
    tray = new Tray(loadTrayIcon(false));
    tray.on('click', () => {
      if (mainWindow && !mainWindow.isVisible()) {
        mainWindow.show();
        mainWindow.focus();
      }
    });
    updateTrayUI();
  } catch {
    // Headless or unsupported tray environment
  }
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1140,
    height: 780,
    minWidth: 880,
    minHeight: 620,
    show: !IS_SMOKE,
    title: 'Duo',
    backgroundColor: '#202124',
    icon: path.join(ASSETS_DIR, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  // Note: Intentionally do NOT call win.setContentProtection(true).
  // RemoteDesk stays transparent and visible in the OS UI and screen sharing.

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  mainWindow.on('close', (event) => {
    if (!isQuitting && !IS_SMOKE && (hostState.active || hostState.hosting)) {
      // Keep running visibly in menu bar/tray while hosting or in an active session.
      event.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  if (IS_SMOKE) {
    mainWindow.webContents.on('console-message', (event) => {
      const level = event?.level;
      const message = event?.message;
      if (level === 'error' || (typeof level === 'number' && level >= 3)) {
        console.error(`[SMOKE_CONSOLE_ERROR] ${message}`);
      }
    });
    mainWindow.webContents.on('render-process-gone', (_event, details) => {
      console.error(`[SMOKE_RENDERER_GONE] ${JSON.stringify(details)}`);
      app.exit(1);
    });
  }
}

function registerIpcHandlers() {
  ipcMain.handle('app:info', () => ({
    name: app.getName(),
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    hostname: os.hostname(),
    electronVersion: process.versions.electron,
    nutJs: nutLoadResult,
    isSmoke: IS_SMOKE,
  }));

  ipcMain.handle('app:mobile-info', async (_event, params) => {
    const lanIps = getLanIpv4List();
    const signalingUrl = String(params?.signalingUrl || readSettings().signalingUrl || '');
    const deviceId = String(params?.deviceId || '').trim();
    const mobileUrl = buildMobileUrl(signalingUrl, deviceId, lanIps);
    let qrDataUrl = '';
    try {
      qrDataUrl = await QRCode.toDataURL(mobileUrl, {
        margin: 1,
        width: 180,
        color: {
          dark: '#e8eefb',
          light: '#202124',
        },
      });
    } catch {
      qrDataUrl = '';
    }
    return { mobileUrl, lanIps, qrDataUrl };
  });

  ipcMain.handle('settings:get', () => readSettings());
  ipcMain.handle('settings:save', (_event, patch) => writeSettings(patch));
  ipcMain.handle('billing:open-external', async (_event, rawUrl) => {
    try {
      const parsed = new URL(String(rawUrl || ''));
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        return { ok: false, error: 'Blocked non-HTTP checkout URL' };
      }
      await shell.openExternal(parsed.toString());
      return { ok: true };
    } catch {
      return { ok: false, error: 'Invalid checkout URL' };
    }
  });

  ipcMain.handle('permissions:status', () => getPermissionStatus());
  ipcMain.handle('permissions:open', (_event, kind) => openPermissionSettings(kind));
  ipcMain.handle('permissions:check-screen-live', () => checkScreenPermissionLive());
  ipcMain.handle('permissions:reset-mac', async (_event, kind = 'all') => {
    if (process.platform !== 'darwin') {
      return { ok: true, permissions: getPermissionStatus() };
    }
    const mode = kind === 'screen' || kind === 'accessibility' ? kind : 'all';
    if (mode === 'screen' || mode === 'all') {
      liveScreenCaptureVerified = false;
      await execFileAsync('/usr/bin/tccutil', ['reset', 'ScreenCapture', APP_BUNDLE_ID]);
      try {
        await desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: { width: 32, height: 20 },
          fetchWindowIcons: false,
        });
      } catch {
        // expected until user turns the switch back ON
      }
    }
    if (mode === 'accessibility' || mode === 'all') {
      await execFileAsync('/usr/bin/tccutil', ['reset', 'Accessibility', APP_BUNDLE_ID]);
      try {
        systemPreferences.isTrustedAccessibilityClient(true);
      } catch {
        // ignore
      }
    }
    await openPermissionSettings(mode === 'accessibility' ? 'accessibility' : 'screen');
    return { ok: true, permissions: getPermissionStatus() };
  });
  ipcMain.handle('app:relaunch', () => {
    app.relaunch();
    isQuitting = true;
    setTimeout(() => app.exit(0), 80);
    return { ok: true };
  });
  ipcMain.handle('permissions:prompt-screen', async () => {
    if (process.platform === 'darwin') {
      try {
        await desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: { width: 1, height: 1 },
        });
      } catch {
        // macOS may reject while permission is denied; return current status below.
      }
    }
    return getPermissionStatus();
  });
  ipcMain.handle('permissions:request-mic', async () => {
    if (process.platform !== 'darwin') {
      return { granted: true, status: 'granted' };
    }
    try {
      const status = systemPreferences.getMediaAccessStatus('microphone');
      if (status === 'granted') {
        return { granted: true, status: 'granted' };
      }
      if (status === 'not-determined') {
        const granted = await systemPreferences.askForMediaAccess('microphone');
        return { granted: Boolean(granted), status: granted ? 'granted' : 'denied' };
      }
      return { granted: false, status };
    } catch {
      return { granted: false, status: 'unknown' };
    }
  });

  ipcMain.handle('capture:list-sources', async () => {
    const displays = screen.getAllDisplays();
    let sources = [];
    try {
      sources = await desktopCapturer.getSources({
        types: ['screen', 'window'],
        thumbnailSize: { width: 320, height: 180 },
        fetchWindowIcons: false,
      });
    } catch {
      sources = [];
    }

    let screenIndex = 0;
    const mapped = sources.map((src) => {
      const isScreen = src.id.startsWith('screen:');
      let bounds = null;
      if (isScreen) {
        const display =
          displays.find((d) => String(d.id) === String(src.display_id)) ||
          displays[screenIndex] ||
          displays[0] ||
          screen.getPrimaryDisplay();
        screenIndex += 1;
        bounds = display.bounds;
      }
      return {
        id: src.id,
        name: src.name,
        displayId: src.display_id || '',
        kind: isScreen ? 'screen' : 'window',
        bounds,
        thumbnail: src.thumbnail ? src.thumbnail.toDataURL() : '',
      };
    });

    if (mapped.some((s) => s.kind === 'screen')) {
      liveScreenCaptureVerified = true;
    } else {
      const fallbackScreens = displays.map((d, idx) => ({
        id: `screen:${d.id ?? idx}:0`,
        name: idx === 0 ? 'Main Display' : `Display ${idx + 1}`,
        displayId: String(d.id ?? ''),
        kind: 'screen',
        bounds: d.bounds,
        thumbnail: '',
        permissionPending: true,
      }));
      return [...fallbackScreens, ...mapped];
    }

    return mapped;
  });

  ipcMain.handle('capture:select-source', (_event, sourceInfo) => {
    if (!sourceInfo || typeof sourceInfo.id !== 'string') {
      selectedSource = null;
      inputController.setDisplayBounds(null);
      return { ok: false };
    }
    selectedSource = {
      id: sourceInfo.id,
      displayId: String(sourceInfo.displayId || ''),
      kind: sourceInfo.kind === 'window' ? 'window' : 'screen',
      name: String(sourceInfo.name || ''),
      bounds: sourceInfo.bounds || null,
    };
    inputController.setDisplayBounds(selectedSource.kind === 'screen' ? selectedSource.bounds : null);
    return { ok: true, selectedSource };
  });

  ipcMain.handle('capture:set-audio', (_event, enabled) => {
    shareSystemAudio = Boolean(enabled);
    return { ok: true, shareSystemAudio };
  });

  ipcMain.handle('clipboard:local-read', () => clipboard.readText().slice(0, 65536));
  ipcMain.handle('clipboard:local-write', (_event, text) => {
    if (typeof text === 'string') {
      clipboard.writeText(text.slice(0, 65536));
    }
    return { ok: true };
  });

  ipcMain.handle('host:clipboard-read', () => {
    if (!canHostSyncData()) return { ok: false, text: '' };
    return { ok: true, text: clipboard.readText().slice(0, 65536) };
  });

  ipcMain.handle('host:clipboard-write', (_event, text) => {
    if (!canHostSyncData() || typeof text !== 'string') return { ok: false };
    clipboard.writeText(text.slice(0, 65536));
    return { ok: true };
  });

  ipcMain.handle('files:begin', (_event, params) => {
    const rx = getFileReceiver(params?.role);
    if (!rx) return { ok: false, error: 'File transfer blocked by Host settings or pause state' };
    return rx.begin({ id: params.id, name: params.name, size: params.size });
  });

  ipcMain.handle('files:chunk', async (_event, params) => {
    const rx = getFileReceiver(params?.role);
    if (!rx) return { ok: false, error: 'File transfer blocked' };
    return rx.writeChunk({ id: params.id, chunk: params.chunk });
  });

  ipcMain.handle('files:finish', async (_event, params) => {
    const rx = getFileReceiver(params?.role);
    if (!rx) return { ok: false, error: 'File transfer blocked' };
    return rx.finish({ id: params.id });
  });

  ipcMain.handle('files:abort', (_event, params) => {
    const rx = params?.role === 'host' ? hostFileReceiver : controllerFileReceiver;
    if (!rx) return { ok: false };
    return { ok: rx.abort(params?.id) };
  });

  ipcMain.handle('files:reveal', (_event, savedPath) => {
    if (!downloadsDir || typeof savedPath !== 'string') return false;
    const resolved = path.resolve(savedPath);
    const allowedRoot = path.resolve(downloadsDir) + path.sep;
    if (!resolved.startsWith(allowedRoot)) return false;
    shell.showItemInFolder(resolved);
    return true;
  });

  ipcMain.handle('app:set-login-item', (_event, enabled) => {
    const openAtLogin = Boolean(enabled);
    writeSettings({ launchAtLogin: String(openAtLogin) });
    if (app.isPackaged) {
      try {
        app.setLoginItemSettings({ openAtLogin, openAsHidden: false });
      } catch {
        // ignore if unsupported by OS environment
      }
    }
    return { ok: true, openAtLogin, isPackaged: app.isPackaged };
  });

  ipcMain.handle('elevation:status', () => checkElevation());
  ipcMain.handle('elevation:relaunch', async () => {
    const args = process.argv.slice(1);
    const res = await relaunchAsAdmin({ execPath: process.execPath, args });
    if (res.ok) {
      isQuitting = true;
      setTimeout(() => app.quit(), 150);
    }
    return res;
  });

  ipcMain.handle('display:list-modes', () => displayResizer.listModes());
  ipcMain.handle('display:set-mode', async (_event, mode) => {
    if (!canHostResizeDisplay()) {
      return { ok: false, error: 'Display resize blocked by Host settings or pause state' };
    }
    return displayResizer.applyMode(mode);
  });
  ipcMain.handle('display:restore', () => displayResizer.restoreOriginal());

  ipcMain.handle('updater:get-state', () =>
    autoUpdater ? autoUpdater.getState() : { status: 'idle', currentVersion: app.getVersion() }
  );
  ipcMain.handle('updater:check', () =>
    autoUpdater ? autoUpdater.checkForUpdates() : { status: 'idle', currentVersion: app.getVersion() }
  );
  ipcMain.handle('updater:install', () =>
    autoUpdater ? autoUpdater.downloadAndInstall() : { ok: false, error: 'Updater unavailable' }
  );

  ipcMain.on('host:session-state', (_event, next) => {
    const wasActive = hostState.active;
    const isWindowShare = selectedSource?.kind === 'window';
    hostState = {
      hosting: Boolean(next?.hosting),
      active: Boolean(next?.active),
      // Single-window sharing is always strictly view-only.
      allowControl: Boolean(next?.allowControl) && !isWindowShare,
      paused: Boolean(next?.paused),
      allowDataSync: next?.allowDataSync !== false,
      allowResolutionResize: next?.allowResolutionResize !== false,
      peerName: String(next?.peerName || '').slice(0, 80),
    };
    inputController.setSessionState(hostState);
    if (!canHostSyncData()) {
      hostFileReceiver?.abortAll();
    }
    if (wasActive && !hostState.active) {
      displayResizer.restoreOriginal().catch(() => {});
    }
    updateTrayUI();
    updateGlobalShortcuts();

    if (process.platform === 'darwin' && app.dock) {
      app.dock.setBadge(hostState.active ? (hostState.paused ? '⏸' : '●') : '');
    }
  });

  ipcMain.on('remote-input', (_event, payload) => {
    // Hard gate enforced in main process regardless of renderer state.
    if (!hostState.active || !hostState.allowControl || hostState.paused) return;
    if (selectedSource?.kind === 'window') return;
    inputController.handleEvent(payload);
  });

  ipcMain.handle('host:keep-awake', (_event, enabled) => setKeepAwake(Boolean(enabled)));

  ipcMain.on('host:unattended-connected', (_event, info) => {
    const name = String(info?.controllerName || 'Your remote device').slice(0, 80);
    if (Notification.isSupported()) {
      const note = new Notification({
        title: 'Duo — Remote Session Connected',
        body: `${name} connected using your unattended password. Press ${process.platform === 'darwin' ? 'Cmd+Shift+Esc' : 'Ctrl+Shift+Esc'} anytime to disconnect.`,
      });
      note.on('click', () => {
        if (mainWindow) {
          if (mainWindow.isMinimized()) mainWindow.restore();
          mainWindow.show();
          mainWindow.focus();
        }
      });
      note.show();
    }
  });

  ipcMain.on('host:incoming-request', (_event, info) => {
    const name = String(info?.controllerName || 'Someone').slice(0, 80);
    if (Notification.isSupported()) {
      const note = new Notification({
        title: 'Duo — Connection Request',
        body: `${name} is requesting to view your screen. Open Duo to approve or decline.`,
      });
      note.on('click', () => {
        if (mainWindow) {
          if (mainWindow.isMinimized()) mainWindow.restore();
          mainWindow.show();
          mainWindow.focus();
        }
      });
      note.show();
    }
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  ipcMain.on('smoke:result', (_event, result) => {
    if (!IS_SMOKE) return;
    console.log(`SMOKE_RESULT:${JSON.stringify({ ...result, nutJs: nutLoadResult })}`);
    const exitCode = result?.ok && nutLoadResult.ok ? 0 : 1;
    setTimeout(() => app.exit(exitCode), 100);
  });
}

app.whenReady().then(() => {
  downloadsDir = path.join(app.getPath('downloads'), 'Duo');
  hostFileReceiver = new FileReceiver({ baseDir: downloadsDir });
  controllerFileReceiver = new FileReceiver({ baseDir: downloadsDir });
  nutLoadResult = inputController.load();
  autoUpdater = new AutoUpdater({
    currentVersion: app.getVersion(),
    isPackaged: app.isPackaged,
    tempRoot: app.getPath('temp'),
    onStateChange: (state) => {
      mainWindow?.webContents.send('updater:state', state);
      updateTrayUI();
    },
    requestQuitAndInstall: () => {
      isQuitting = true;
      setTimeout(() => app.quit(), 120);
    },
  });
  setupDisplayMediaHandler();
  registerIpcHandlers();
  createTray();
  createMainWindow();

  if (!IS_SMOKE) {
    setTimeout(() => {
      if (readSettings().autoCheckUpdates !== 'false') {
        autoUpdater?.checkForUpdates().catch(() => {});
      }
    }, 4000);
    const updateTimer = setInterval(() => {
      if (readSettings().autoCheckUpdates !== 'false') {
        autoUpdater?.checkForUpdates().catch(() => {});
      }
    }, 4 * 60 * 60 * 1000);
    updateTimer.unref?.();
  }

  screen.on('display-metrics-changed', () => {
    if (selectedSource?.kind === 'screen') {
      const displays = screen.getAllDisplays();
      const match =
        displays.find((d) => String(d.id) === String(selectedSource.displayId)) ||
        displays[0] ||
        screen.getPrimaryDisplay();
      selectedSource.bounds = match.bounds;
      inputController.setDisplayBounds(match.bounds);
    }
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    } else if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  });
});

app.on('before-quit', () => {
  isQuitting = true;
  setKeepAwake(false);
  displayResizer.restoreOriginal().catch(() => {});
  hostFileReceiver?.abortAll();
  controllerFileReceiver?.abortAll();
  inputController.setSessionState({ active: false, allowControl: false, paused: false });
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  if (smokeUserDataDir) {
    try {
      fs.rmSync(smokeUserDataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' || IS_SMOKE) {
    app.quit();
  }
});
