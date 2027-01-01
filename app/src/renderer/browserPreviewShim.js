/**
 * Safe browser-only shim for previewing the RemoteDesk Desktop UI at `/desktop/`.
 * Inside real Electron, `window.remoteDesk` is already injected by preload.js and this file is a no-op.
 */
(function initBrowserPreviewShim() {
  if (typeof window.remoteDesk !== 'undefined') {
    return;
  }

  const STORAGE_KEY = 'remotedesk.preview.settings.v1';

  function ensurePreviewInstallId() {
    const k = 'duo.preview.installId.v1';
    try {
      const existing = localStorage.getItem(k);
      if (existing && existing.length >= 16) return existing;
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      const id = 'inst_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      localStorage.setItem(k, id);
      return id;
    } catch {
      return 'inst_preview_fallback_1234567890';
    }
  }

  function defaultSettings() {
    return {
      signalingUrl: window.location.origin,
      deviceId: '',
      displayName: 'Preview Mac',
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
      installId: ensurePreviewInstallId(),
    };
  }

  function readSettings() {
    try {
      const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      return { ...defaultSettings(), ...parsed };
    } catch {
      return defaultSettings();
    }
  }

  function saveSettings(patch) {
    const next = { ...readSettings(), ...(patch || {}) };
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
    return next;
  }

  function makeMockThumb(title, subtitle, accent) {
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 180;
    const ctx = canvas.getContext('2d');

    const grad = ctx.createLinearGradient(0, 0, 320, 180);
    grad.addColorStop(0, '#0f172a');
    grad.addColorStop(1, '#1e293b');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 320, 180);

    // Mini window frame
    ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
    ctx.strokeStyle = accent;
    ctx.lineWidth = 2;
    ctx.fillRect(28, 24, 264, 126);
    ctx.strokeRect(28, 24, 264, 126);

    // Window dots
    ctx.fillStyle = '#ef4444';
    ctx.beginPath(); ctx.arc(42, 36, 3.5, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#f59e0b';
    ctx.beginPath(); ctx.arc(54, 36, 3.5, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#10b981';
    ctx.beginPath(); ctx.arc(66, 36, 3.5, 0, Math.PI * 2); ctx.fill();

    ctx.fillStyle = '#e8eefb';
    ctx.font = 'bold 14px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(title, 160, 88);

    ctx.fillStyle = '#93a4c7';
    ctx.font = '11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillText(subtitle, 160, 110);

    // Mini taskbar / dock bar
    ctx.fillStyle = 'rgba(255, 255, 255, 0.12)';
    ctx.fillRect(92, 160, 136, 10);

    return canvas.toDataURL('image/png');
  }

  let selected = null;

  window.remoteDesk = {
    getAppInfo: async () => ({
      name: 'Duo (Browser Preview)',
      version: '1.0.0',
      platform: 'darwin',
      arch: 'arm64',
      hostname: 'Preview-Mac',
      electronVersion: 'Browser Preview',
      nutJs: { ok: true, preview: true },
      isSmoke: false,
    }),
    getMobileInfo: async (params) => {
      const id = encodeURIComponent(params?.deviceId || '');
      try {
        const res = await fetch(`/api/mobile-info?deviceId=${id}`);
        if (res.ok) return await res.json();
      } catch {
        // fallback below
      }
      return {
        mobileUrl: `${window.location.origin}/${id ? `?id=${id}` : ''}`,
        lanIps: [],
        qrDataUrl: '',
      };
    },
    getSettings: async () => readSettings(),
    saveSettings: async (patch) => saveSettings(patch),
    openExternalUrl: async (url) => {
      try {
        const parsed = new URL(String(url || ''), window.location.origin);
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
          window.open(parsed.toString(), '_blank', 'noopener,noreferrer');
          return { ok: true };
        }
      } catch {
        // ignore
      }
      return { ok: false };
    },
    getPermissions: async () => ({
      platform: 'darwin',
      screen: 'granted',
      accessibility: true,
      microphone: 'granted',
    }),
    openPermissionSettings: async () => true,
    promptScreenPermission: async () => ({
      platform: 'darwin',
      screen: 'granted',
      accessibility: true,
      microphone: 'granted',
    }),
    checkScreenPermissionLive: async () => ({
      granted: true,
      status: 'granted',
      liveScreens: 1,
      accessibility: true,
    }),
    resetMacPermissions: async () => ({
      ok: true,
      permissions: {
        platform: 'darwin',
        screen: 'granted',
        accessibility: true,
        microphone: 'granted',
      },
    }),
    relaunchApp: async () => ({ ok: true }),
    requestMicAccess: async () => ({ granted: true, status: 'granted' }),
    listSources: async () => [
      {
        id: 'screen:0:0',
        displayId: '0',
        name: 'Main Display (Whole Desktop)',
        kind: 'screen',
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        thumbnail: makeMockThumb('Main Display', '1920 × 1080 · Browser Preview', '#3b82f6'),
      },
      {
        id: 'window:1:0',
        displayId: '',
        name: 'Sample App Window',
        kind: 'window',
        bounds: null,
        thumbnail: makeMockThumb('Sample App Window', 'View Only Preview', '#10b981'),
      },
    ],
    selectSource: async (src) => {
      selected = src;
      return { ok: true, selectedSource: selected };
    },
    setSystemAudio: async () => ({ ok: true }),
    readLocalClipboard: async () => {
      try { return await navigator.clipboard.readText(); } catch { return ''; }
    },
    writeLocalClipboard: async (text) => {
      try { await navigator.clipboard.writeText(String(text || '')); } catch { /* noop */ }
      return { ok: true };
    },
    readHostClipboard: async () => ({ ok: true, text: '' }),
    writeHostClipboard: async () => ({ ok: true }),
    fileBegin: async () => ({ ok: false, error: 'Use native Electron app for file saving' }),
    fileChunk: async () => ({ ok: false, error: 'Use native Electron app for file saving' }),
    fileFinish: async () => ({ ok: false, error: 'Use native Electron app for file saving' }),
    fileAbort: async () => ({ ok: true }),
    revealFile: async () => false,
    setLoginItem: async (enabled) => {
      saveSettings({ launchAtLogin: String(Boolean(enabled)) });
      return { ok: true, openAtLogin: Boolean(enabled), isPackaged: false };
    },
    getElevationStatus: async () => ({ platform: 'darwin', isAdmin: false, canElevate: false }),
    relaunchAsAdmin: async () => ({ ok: false, error: 'Desktop app only' }),
    listDisplayModes: async () => ({
      supported: true,
      current: { width: 1920, height: 1080, hiDpi: true },
      modes: [
        { width: 1920, height: 1080, hiDpi: true },
        { width: 1440, height: 900, hiDpi: true },
        { width: 1280, height: 720, hiDpi: false },
      ],
      hasOriginal: false,
    }),
    setDisplayMode: async () => ({ ok: true }),
    restoreDisplayMode: async () => ({ ok: true, restored: false }),
    setHostSessionState: () => {},
    setKeepAwake: async () => true,
    notifyUnattendedConnected: () => {},
    sendRemoteInput: () => {},
    notifyIncomingRequest: () => {},
    reportSmokeResult: () => {},
    onTrayAction: () => () => {},
    getUpdaterState: async () => ({
      status: 'up-to-date',
      currentVersion: '1.0.8',
      latestVersion: '1.0.8',
      percent: 0,
      error: '',
    }),
    checkForUpdates: async () => ({
      status: 'up-to-date',
      currentVersion: '1.0.8',
      latestVersion: '1.0.8',
      percent: 0,
      error: '',
    }),
    installUpdate: async () => ({ ok: false, error: 'Desktop app only' }),
    onUpdaterState: () => () => {},
  };

  function injectMobileSwitchLink() {
    const brandImg = document.getElementById('brandIconImg');
    if (brandImg) {
      brandImg.src = '/icon-192.png';
    }
    const actions = document.querySelector('.topbar-actions');
    if (!actions || document.getElementById('previewMobileLink')) return;
    const link = document.createElement('a');
    link.id = 'previewMobileLink';
    link.href = '/';
    link.className = 'btn btn-text btn-sm';
    link.style.textDecoration = 'none';
    link.textContent = 'Mobile View →';
    actions.insertBefore(link, actions.firstChild);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', injectMobileSwitchLink);
  } else {
    injectMobileSwitchLink();
  }
})();
