(function initMobileController() {
  const $ = (id) => document.getElementById(id);
  const SENTINEL = '\u200B';
  const STORAGE_KEY = 'remotedesk.mobile.prefs.v1';
  const LICENSE_STORAGE_KEY = 'duo.pro.licenseKey.v1';
  const INSTALL_ID_STORAGE_KEY = 'duo.installId.v1';

  function getMobInstallToken() {
    try {
      const existing = localStorage.getItem(INSTALL_ID_STORAGE_KEY);
      if (existing && existing.length >= 16) return existing;
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      const created = 'inst_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      localStorage.setItem(INSTALL_ID_STORAGE_KEY, created);
      return created;
    } catch {
      return 'inst_web_fallback_000000000000';
    }
  }

  const CHAR_TO_KEY_TAP = {
    '-': { code: 'Minus', shift: false },
    '_': { code: 'Minus', shift: true },
    '=': { code: 'Equal', shift: false },
    '+': { code: 'Equal', shift: true },
    '[': { code: 'BracketLeft', shift: false },
    '{': { code: 'BracketLeft', shift: true },
    ']': { code: 'BracketRight', shift: false },
    '}': { code: 'BracketRight', shift: true },
    '\\': { code: 'Backslash', shift: false },
    '|': { code: 'Backslash', shift: true },
    ';': { code: 'Semicolon', shift: false },
    ':': { code: 'Semicolon', shift: true },
    "'": { code: 'Quote', shift: false },
    '"': { code: 'Quote', shift: true },
    '`': { code: 'Backquote', shift: false },
    '~': { code: 'Backquote', shift: true },
    ',': { code: 'Comma', shift: false },
    '<': { code: 'Comma', shift: true },
    '.': { code: 'Period', shift: false },
    '>': { code: 'Period', shift: true },
    '/': { code: 'Slash', shift: false },
    '?': { code: 'Slash', shift: true },
    ' ': { code: 'Space', shift: false },
  };
  const SHIFTED_DIGITS = {
    '!': 'Digit1', '@': 'Digit2', '#': 'Digit3', '$': 'Digit4', '%': 'Digit5',
    '^': 'Digit6', '&': 'Digit7', '*': 'Digit8', '(': 'Digit9', ')': 'Digit0',
  };

  function charToKeyTap(char) {
    if (typeof char !== 'string' || char.length !== 1) return null;
    if (char >= 'a' && char <= 'z') return { code: `Key${char.toUpperCase()}`, shift: false };
    if (char >= 'A' && char <= 'Z') return { code: `Key${char}`, shift: true };
    if (char >= '0' && char <= '9') return { code: `Digit${char}`, shift: false };
    if (SHIFTED_DIGITS[char]) return { code: SHIFTED_DIGITS[char], shift: true };
    return CHAR_TO_KEY_TAP[char] || null;
  }

  function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
  }

  function formatDeviceId(raw) {
    const digits = String(raw || '').replace(/\D/g, '').slice(0, 9);
    if (digits.length <= 3) return digits;
    if (digits.length <= 6) return `${digits.slice(0, 3)}-${digits.slice(3)}`;
    return `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}`;
  }

  function loadPrefs() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    } catch {
      return {};
    }
  }

  function savePrefs() {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          name: $('inputName').value.trim(),
          deviceId: $('inputDeviceId').value.trim(),
          stun: $('cfgStun').value.trim(),
          turn: $('cfgTurn').value.trim(),
          turnUser: $('cfgTurnUser').value.trim(),
          turnPass: $('cfgTurnPass').value,
        })
      );
    } catch {
      // ignore storage errors
    }
  }

  // State
  let socket = null;
  let pc = null;
  let pendingIceCandidates = [];
  let remoteMediaStream = null;
  let usingFallback = false;
  let fallbackWidth = 1280;
  let fallbackHeight = 720;
  let fallbackFrameCount = 0;
  let fallbackObjectUrl = '';
  let dataChannel = null;
  let fastControlChannel = null;
  let qualityPreset = 'auto';
  let fileChannel = null;
  let sessionId = null;
  let rejoinToken = '';
  let keepWarmTimer = null;
  let hostName = 'Host';
  let hostPlatform = 'unknown';
  let swapCtrlMeta = false;
  let sessionIceServers = null;
  let allowControl = false;
  let hostPaused = false;
  let awaitingApproval = false;
  let remoteHasAudio = false;
  let remoteHasSystemAudio = false;
  let hostSystemAudioMuted = false;
  let hostMicEnabled = false;
  let hostSpeakerMuted = false;
  let audioMuted = true;
  let micStream = null;
  let micTrack = null;
  let micEnabled = false;
  let micToggling = false;
  let audioTransceiver = null;
  let relayPlayer = null;
  let relayCapturer = null;
  let audioRelaySeq = 0;
  let remoteScreens = [];
  let activeScreenId = '';
  let remoteResolutions = [];
  let remoteCurrentRes = null;
  let remoteHasOriginalRes = false;
  let wakeLock = null;
  let statsTimer = null;
  let lastFrames = 0;
  let lastStatsAt = 0;
  const heldPhysicalKeys = new Set();
  const MAX_BROWSER_RX_BYTES = 250 * 1024 * 1024;
  const CHUNK_SIZE = 16 * 1024;
  let browserRx = null;
  let fileSendQueue = [];
  let fileSending = false;
  const receivedObjectUrls = [];
  let selectedMobPlan = 'yearly';
  let mobCheckoutSessionId = '';
  let didShowStartupMobPopup = false;
  let mobBillingCfg = {
    loaded: false,
    billingEnabled: false,
    monthlyLabel: '₹199',
    monthlyBadge: '30-Day Pass',
    yearlyLabel: '₹1,000',
    yearlyBadge: 'Save 58%',
    freeSessionMinutes: 5,
    maxDevicesPerLicense: 1,
  };
  let mobSub = {
    isPro: false,
    planName: 'Free Plan',
    expiresAt: 0,
    daysRemaining: 0,
    licenseKey: '',
  };

  function hasMobProAccess() {
    return Boolean(!mobBillingCfg.billingEnabled || mobSub.isPro);
  }

  function applyMobBillingConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return;
    mobBillingCfg.loaded = true;
    mobBillingCfg.billingEnabled = cfg.billingEnabled !== false;
    mobBillingCfg.freeSessionMinutes = Number(cfg.freeSessionMinutes ?? 5);
    mobBillingCfg.maxDevicesPerLicense = Number(cfg.maxDevicesPerLicense || 1);
    const monthly = (cfg.plans || []).find((p) => p.id === 'monthly');
    const yearly = (cfg.plans || []).find((p) => p.id === 'yearly');
    if (monthly) {
      mobBillingCfg.monthlyLabel = monthly.priceLabel || `₹${monthly.amountInr}`;
      mobBillingCfg.monthlyBadge = monthly.badge || `${monthly.durationDays}-Day Pass`;
    }
    if (yearly) {
      mobBillingCfg.yearlyLabel = yearly.priceLabel || `₹${yearly.amountInr}`;
      mobBillingCfg.yearlyBadge = yearly.badge || 'Best Value';
    }
    if (!mobBillingCfg.billingEnabled) {
      $('mobileSubModal')?.classList.add('hidden');
    }
    renderMobSubUI();
  }

  async function refreshMobBillingConfig() {
    try {
      const res = await fetch('/api/billing/plans');
      if (res.ok) {
        applyMobBillingConfig(await res.json());
      }
    } catch {
      // ignore
    }
  }

  function parseMobLicensePreview(rawKey) {
    if (typeof rawKey !== 'string' || !rawKey.startsWith('DUO1.')) return null;
    const parts = rawKey.trim().split('.');
    if (parts.length !== 3) return null;
    try {
      const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
      const payload = JSON.parse(atob(b64 + pad));
      const expMs = Number(payload?.exp) * 1000;
      if (!Number.isFinite(expMs) || expMs <= Date.now()) return null;
      const isYearly = payload.p === 'yearly';
      return {
        isPro: true,
        planName: isYearly ? 'Duo Pro Yearly' : 'Duo Pro Monthly',
        expiresAt: expMs,
        daysRemaining: Math.max(1, Math.ceil((expMs - Date.now()) / 86400000)),
        licenseKey: rawKey.trim(),
      };
    } catch {
      return null;
    }
  }

  function renderMobSubUI() {
    const pill = $('btnMobilePlanBadge');
    if (pill) {
      if (!mobBillingCfg.loaded || !mobBillingCfg.billingEnabled) {
        pill.classList.add('hidden');
      } else {
        pill.classList.remove('hidden');
        pill.className = mobSub.isPro ? 'plan-pill pro' : 'plan-pill free';
        pill.textContent = mobSub.isPro ? `PRO · ${mobSub.daysRemaining}d` : 'Free · Upgrade';
      }
    }
    if ($('mobMonthlyTag')) $('mobMonthlyTag').textContent = mobBillingCfg.monthlyBadge;
    if ($('mobMonthlyPrice')) $('mobMonthlyPrice').textContent = mobBillingCfg.monthlyLabel;
    if ($('mobYearlyTag')) $('mobYearlyTag').textContent = mobBillingCfg.yearlyBadge;
    if ($('mobYearlyPrice')) $('mobYearlyPrice').textContent = mobBillingCfg.yearlyLabel;
    if ($('mobDevicePerk')) {
      const d = mobBillingCfg.maxDevicesPerLicense || 1;
      $('mobDevicePerk').textContent = `${d === 1 ? '1-Device' : `${d}-Device`} Pro License (transferable anytime via Deactivate)`;
    }
    $('mobSubActiveBox')?.classList.toggle('hidden', !mobSub.isPro);
    $('mobSubUpgradeBox')?.classList.toggle('hidden', mobSub.isPro);
    if (mobSub.isPro) {
      if ($('mobSubTitle')) $('mobSubTitle').textContent = 'Duo Pro Subscription';
      if ($('mobSubActivePlan')) $('mobSubActivePlan').textContent = `${mobSub.planName} (Active)`;
      if ($('mobSubActiveExp')) {
        const expStr = mobSub.expiresAt ? new Date(mobSub.expiresAt).toLocaleDateString() : '';
        $('mobSubActiveExp').textContent = `Valid until ${expStr} (${mobSub.daysRemaining} days remaining).`;
      }
      if ($('mobSubActiveKey')) $('mobSubActiveKey').textContent = mobSub.licenseKey;
    } else {
      if ($('mobSubTitle')) $('mobSubTitle').textContent = 'Upgrade to Duo Pro';
    }
    $('btnMobPlanMonthly')?.classList.toggle('selected', selectedMobPlan === 'monthly');
    $('btnMobPlanYearly')?.classList.toggle('selected', selectedMobPlan === 'yearly');
    if ($('btnMobSubscribeNow')) {
      $('btnMobSubscribeNow').textContent =
        selectedMobPlan === 'monthly'
          ? `Subscribe with UPI / Card — ${mobBillingCfg.monthlyLabel} / month`
          : `Subscribe with UPI / Card — ${mobBillingCfg.yearlyLabel} / year`;
    }
    if ($('btnMobContinueFree') && !mobSub.isPro) {
      const mins = mobBillingCfg.freeSessionMinutes;
      $('btnMobContinueFree').textContent =
        mins > 0 ? `Continue with Free Plan (${mins}-Min Test Sessions)` : 'Continue with Free Plan';
    }
  }

  function setMobSubStatus(text, kind = '') {
    const el = $('mobSubStatus');
    if (!el) return;
    if (!text) {
      el.textContent = '';
      el.classList.add('hidden');
      return;
    }
    el.className = `sub-status-msg${kind ? ` ${kind}` : ''}`;
    el.textContent = text;
    el.classList.remove('hidden');
  }

  function openMobSubModal(reason = '') {
    if (!mobBillingCfg.billingEnabled) return;
    const modal = $('mobileSubModal');
    if (!modal) return;
    const rEl = $('mobSubReason');
    if (rEl) {
      if (reason) {
        rEl.textContent = reason;
        rEl.classList.remove('hidden');
      } else {
        rEl.textContent = '';
        rEl.classList.add('hidden');
      }
    }
    setMobSubStatus('');
    renderMobSubUI();
    modal.classList.remove('hidden');
  }

  function getMobBindMeta() {
    return {
      installToken: getMobInstallToken(),
      deviceName: $('inputName')?.value.trim() || 'Duo Web Browser',
      platform: /Android/i.test(navigator.userAgent || '') ? 'android-web' : 'web',
    };
  }

  async function verifyStoredMobLicense() {
    let saved = '';
    try {
      saved = (localStorage.getItem(LICENSE_STORAGE_KEY) || '').trim();
    } catch {
      saved = '';
    }
    if (!saved) {
      mobSub = { isPro: false, planName: 'Free Plan', expiresAt: 0, daysRemaining: 0, licenseKey: '' };
      renderMobSubUI();
      return false;
    }
    const preview = parseMobLicensePreview(saved);
    if (preview) {
      mobSub = preview;
      renderMobSubUI();
    }
    try {
      const res = await fetch('/api/billing/verify-license', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ licenseKey: saved, ...getMobBindMeta() }),
      });
      const data = await res.json();
      if (res.ok && data?.valid) {
        const key = String(data.licenseKey || saved).trim();
        mobSub = {
          isPro: true,
          planName: data.planName || 'Duo Pro',
          expiresAt: Number(data.expiresAt) || 0,
          daysRemaining: Number(data.daysRemaining) || 30,
          licenseKey: key,
        };
        try { localStorage.setItem(LICENSE_STORAGE_KEY, key); } catch { /* noop */ }
        renderMobSubUI();
        return true;
      }
      mobSub = { isPro: false, planName: 'Free Plan', expiresAt: 0, daysRemaining: 0, licenseKey: '' };
      renderMobSubUI();
      return false;
    } catch {
      return mobSub.isPro;
    }
  }

  // Touch & zoom state
  let inputMode = 'trackpad'; // 'trackpad' | 'direct'
  let dragLock = false;
  let cursorX = 0.5;
  let cursorY = 0.5;
  let zoomScale = 1.0;
  let panX = 0;
  let panY = 0;
  let lastMoveSentAt = 0;
  let lastTapAt = 0;
  let longPressTimer = null;
  let touchDragging = false;
  const stickyMods = new Set();

  const activePointers = new Map();
  let singleStart = null;
  let lastPinch = null;
  let pinchMoved = false;
  let twoFingerStartAt = 0;

  function canSendInput() {
    return Boolean(
      sessionId &&
      allowControl &&
      !hostPaused &&
      ((dataChannel && dataChannel.readyState === 'open') || Boolean(socket && socket.connected))
    );
  }

  function sendControl(payload) {
    if (!canSendInput()) return;
    if (
      (payload.type === 'mousemove' || payload.type === 'wheel') &&
      fastControlChannel &&
      fastControlChannel.readyState === 'open'
    ) {
      try {
        fastControlChannel.send(JSON.stringify(payload));
        return;
      } catch {
        // fall through to reliable channel
      }
    }
    if (dataChannel && dataChannel.readyState === 'open') {
      try {
        dataChannel.send(JSON.stringify(payload));
        return;
      } catch {
        // fall through to socket relay
      }
    }
    if (sessionId && socket?.connected) {
      socket.emit('webrtc:fallback-control', { sessionId, payload });
    }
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

  function renderHostCombos() {
    const group = $('hostComboGroup');
    if (!group) return;
    if (hostPlatform === 'win32') {
      group.innerHTML = [
        '<button type="button" class="key-btn combo" data-combo="MetaLeft">⊞ Win</button>',
        '<button type="button" class="key-btn combo" data-combo="AltLeft+Tab">Alt+Tab</button>',
        '<button type="button" class="key-btn combo" data-combo="ControlLeft+ShiftLeft+Escape">Task Mgr</button>',
        '<button type="button" class="key-btn combo" data-combo="ControlLeft+KeyC">Ctrl+C</button>',
        '<button type="button" class="key-btn combo" data-combo="ControlLeft+KeyV">Ctrl+V</button>',
        '<button type="button" class="key-btn combo" data-combo="ControlLeft+KeyZ">Ctrl+Z</button>',
        '<button type="button" class="key-btn combo" data-combo="AltLeft+F4">Alt+F4</button>',
      ].join('');
    } else {
      group.innerHTML = [
        '<button type="button" class="key-btn combo" data-combo="MetaLeft+Space">⌘Space</button>',
        '<button type="button" class="key-btn combo" data-combo="MetaLeft+Tab">⌘Tab</button>',
        '<button type="button" class="key-btn combo" data-combo="MetaLeft+KeyC">⌘C</button>',
        '<button type="button" class="key-btn combo" data-combo="MetaLeft+KeyV">⌘V</button>',
        '<button type="button" class="key-btn combo" data-combo="MetaLeft+KeyZ">⌘Z</button>',
        '<button type="button" class="key-btn combo" data-combo="MetaLeft+KeyW">⌘W</button>',
      ].join('');
    }
  }

  function releasePhysicalKeys() {
    const canSendDc = Boolean(dataChannel && dataChannel.readyState === 'open');
    const canSendRelay = Boolean(!canSendDc && sessionId && socket?.connected);
    if (!canSendDc && !canSendRelay) {
      heldPhysicalKeys.clear();
      return;
    }
    const sendRaw = (obj) => {
      if (canSendDc) {
        try {
          dataChannel.send(JSON.stringify(obj));
        } catch {
          // noop
        }
      } else if (canSendRelay) {
        socket.emit('webrtc:fallback-control', { sessionId, payload: obj });
      }
    };
    for (const code of heldPhysicalKeys) {
      sendRaw({ type: 'keyup', code, swapCtrlMeta });
    }
    heldPhysicalKeys.clear();
    sendRaw({ type: 'release-all' });
  }

  function getIceServers() {
    const stun = $('cfgStun').value.trim() || 'stun:stun.l.google.com:19302';
    const servers = [{ urls: stun }];
    const turnUrl = $('cfgTurn').value.trim();
    if (turnUrl) {
      const entry = { urls: turnUrl };
      const u = $('cfgTurnUser').value.trim();
      const p = $('cfgTurnPass').value;
      if (u) entry.username = u;
      if (p) entry.credential = p;
      servers.push(entry);
    }
    return servers;
  }

  // Computes rendered video rect inside the unzoomed viewport (object-fit: contain).
  function getVideoContentRect() {
    const videoEl = $('remoteVideo');
    const viewport = $('videoViewport');
    const vw = viewport.clientWidth;
    const vh = viewport.clientHeight;
    const vidW = usingFallback ? fallbackWidth : videoEl.videoWidth;
    const vidH = usingFallback ? fallbackHeight : videoEl.videoHeight;
    if (!vw || !vh) return null;
    if (!vidW || !vidH) return { left: 0, top: 0, width: vw, height: vh };

    const containerAspect = vw / vh;
    const videoAspect = vidW / vidH;
    let rw = vw;
    let rh = vh;
    let ox = 0;
    let oy = 0;
    if (videoAspect > containerAspect) {
      rh = vw / videoAspect;
      oy = (vh - rh) / 2;
    } else {
      rw = vh * videoAspect;
      ox = (vw - rw) / 2;
    }
    return { left: ox, top: oy, width: rw, height: rh };
  }

  function clientToNormalized(clientX, clientY) {
    const viewport = $('videoViewport');
    const vpRect = viewport.getBoundingClientRect();
    const content = getVideoContentRect();
    if (!content) return null;

    // Undo CSS transform translate(panX, panY) scale(zoomScale)
    const unzoomedX = (clientX - vpRect.left - panX) / zoomScale;
    const unzoomedY = (clientY - vpRect.top - panY) / zoomScale;

    const lx = unzoomedX - content.left;
    const ly = unzoomedY - content.top;
    if (lx < 0 || lx > content.width || ly < 0 || ly > content.height) {
      return null;
    }
    return {
      x: clamp(lx / content.width, 0, 1),
      y: clamp(ly / content.height, 0, 1),
    };
  }

  function clampPan() {
    const vp = $('videoViewport');
    const vw = vp.clientWidth;
    const vh = vp.clientHeight;
    const minX = vw - vw * zoomScale;
    const minY = vh - vh * zoomScale;
    panX = clamp(panX, Math.min(0, minX), 0);
    panY = clamp(panY, Math.min(0, minY), 0);
  }

  function applyZoomAndCursor() {
    clampPan();
    $('zoomLayer').style.transform = `translate(${panX}px, ${panY}px) scale(${zoomScale})`;
    $('btnZoomReset').textContent = `${zoomScale.toFixed(1)}×`;

    const cursorEl = $('virtualCursor');
    const showCursor = inputMode === 'trackpad' && Boolean(sessionId) && !hostPaused;
    cursorEl.classList.toggle('hidden', !showCursor);
    if (!showCursor) return;

    const content = getVideoContentRect();
    if (!content) return;
    const ux = content.left + cursorX * content.width;
    const uy = content.top + cursorY * content.height;
    const sx = panX + ux * zoomScale;
    const sy = panY + uy * zoomScale;
    cursorEl.style.transform = `translate(${sx}px, ${sy}px)`;
  }

  function nudgePanForCursor() {
    if (zoomScale <= 1.02) return;
    const vp = $('videoViewport');
    const vw = vp.clientWidth;
    const vh = vp.clientHeight;
    const content = getVideoContentRect();
    if (!content) return;
    const margin = 36;
    const sx = panX + (content.left + cursorX * content.width) * zoomScale;
    const sy = panY + (content.top + cursorY * content.height) * zoomScale;

    if (sx < margin) panX += margin - sx;
    else if (sx > vw - margin) panX -= sx - (vw - margin);
    if (sy < margin) panY += margin - sy;
    else if (sy > vh - margin) panY -= sy - (vh - margin);
    clampPan();
  }

  function resetZoom() {
    zoomScale = 1.0;
    panX = 0;
    panY = 0;
    applyZoomAndCursor();
  }

  function setStatus(text, kind = '') {
    const el = $('statusMsg');
    el.className = `status-msg${kind ? ` ${kind}` : ''}`;
    el.textContent = text;
    el.classList.toggle('hidden', !text);
  }

  function isWebRtcConnected() {
    return Boolean(
      pc &&
      (pc.connectionState === 'connected' || pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed')
    );
  }

  function sendSessionSignal(payload) {
    if (!sessionId) return;
    if (dataChannel && dataChannel.readyState === 'open') {
      try {
        dataChannel.send(JSON.stringify(payload));
        return;
      } catch {
        // fall through to socket relay
      }
    }
    if (socket?.connected) {
      socket.emit('webrtc:fallback-control', { sessionId, payload });
    }
  }

  function sendViewerAudioState() {
    sendSessionSignal({
      type: 'viewer-audio-state',
      listening: !audioMuted,
      micEnabled: Boolean(micEnabled),
    });
  }

  function toggleSpeaker() {
    audioMuted = !audioMuted;
    const vid = $('remoteVideo');
    vid.muted = audioMuted;
    if (!relayPlayer && window.RemoteDeskAudio) {
      relayPlayer = new window.RemoteDeskAudio.PcmStreamPlayer({ muted: audioMuted });
    }
    relayPlayer?.setMuted(audioMuted);
    if (!audioMuted) {
      relayPlayer?.unlock();
      vid.play().catch(() => {});
    }
    sendViewerAudioState();
    updateStageUI();
  }

  async function toggleMic() {
    if (!sessionId || micToggling) return;
    micToggling = true;
    try {
      if (micEnabled || micStream) {
        micEnabled = false;
        if (relayCapturer) {
          relayCapturer.destroy();
          relayCapturer = null;
        }
        if (audioTransceiver?.sender) {
          try { await audioTransceiver.sender.replaceTrack(null); } catch { /* noop */ }
        }
        if (micStream) {
          for (const t of micStream.getTracks()) {
            try { t.stop(); } catch { /* noop */ }
          }
          micStream = null;
        }
        micTrack = null;
        sendViewerAudioState();
        updateStageUI();
        return;
      }

      if (!hasMobProAccess()) {
        openMobSubModal(`Two-way voice microphone is a Duo Pro feature (${mobBillingCfg.monthlyLabel}/month or ${mobBillingCfg.yearlyLabel}/year).`);
        return;
      }

      const hintEl = $('mobileAudioHint');
      if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
        if (hintEl) {
          hintEl.textContent = 'Microphone requires HTTPS (open the Render https:// link on mobile or iPad).';
          hintEl.classList.remove('hidden');
        }
        $('remoteStage').classList.add('drawer-open');
        return;
      }

      const activeSessionId = sessionId;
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
        if (hintEl) {
          hintEl.textContent = `Mic blocked: ${err.message}`;
          hintEl.classList.remove('hidden');
        }
        $('remoteStage').classList.add('drawer-open');
        return;
      }

      if (!sessionId || sessionId !== activeSessionId) {
        for (const t of stream.getTracks()) {
          try { t.stop(); } catch { /* noop */ }
        }
        return;
      }

      micStream = stream;
      micTrack = stream.getAudioTracks()[0] || null;
      if (!micTrack) {
        for (const t of stream.getTracks()) t.stop();
        micStream = null;
        return;
      }

      micTrack.addEventListener('ended', () => {
        if (micEnabled && micStream === stream) {
          micEnabled = false;
          micTrack = null;
          micStream = null;
          if (relayCapturer) {
            relayCapturer.destroy();
            relayCapturer = null;
          }
          sendViewerAudioState();
          updateStageUI();
        }
      });

      if (audioTransceiver?.sender) {
        try { await audioTransceiver.sender.replaceTrack(micTrack); } catch { /* noop */ }
      }

      if (window.RemoteDeskAudio) {
        if (relayCapturer) relayCapturer.destroy();
        relayCapturer = new window.RemoteDeskAudio.PcmChunkCapturer({
          stream,
          shouldCapture: () => Boolean(
            sessionId &&
            socket?.connected &&
            micEnabled &&
            !isWebRtcConnected() &&
            !hostSpeakerMuted
          ),
          onChunk: ({ pcm16, sampleRate }) => {
            if (!sessionId || !socket?.connected) return;
            audioRelaySeq += 1;
            socket.emit('webrtc:fallback-audio', {
              sessionId,
              seq: audioRelaySeq,
              sampleRate,
              pcm16: window.RemoteDeskAudio.encodePcm16Base64(pcm16),
            });
          },
        });
      }

      // Recover iOS/iPadOS playback after audio session switches to PlayAndRecord.
      relayPlayer?.unlock();
      $('remoteVideo').muted = audioMuted;
      $('remoteVideo').play().catch(() => {});

      micEnabled = true;
      sendViewerAudioState();
      updateStageUI();
    } finally {
      micToggling = false;
    }
  }

  function updateStageUI() {
    const active = Boolean(sessionId);
    document.body.classList.toggle('in-session', active);
    $('connectScreen').classList.toggle('hidden', active);
    $('remoteStage').classList.toggle('hidden', !active);

    if (!active) {
      $('btnConnect').disabled = awaitingApproval;
      $('btnCancel').classList.toggle('hidden', !awaitingApproval);
      return;
    }

    $('stageHostName').textContent = hostName;
    const badge = $('stageBadge');
    if (hostPaused) {
      badge.textContent = 'Paused';
      badge.className = 'badge paused';
    } else if (allowControl) {
      badge.textContent = 'Control';
      badge.className = 'badge control';
    } else {
      badge.textContent = 'View Only';
      badge.className = 'badge view';
    }

    $('pausedOverlay').classList.toggle('hidden', !hostPaused);
    $('mobileAndroidNavRow')?.classList.toggle('hidden', hostPlatform !== 'android');
    $('btnSwapMods').classList.toggle('active', swapCtrlMeta);
    const audioBtn = $('btnAudioToggle');
    audioBtn.textContent = audioMuted ? 'Speaker Muted' : 'Speaker On';
    audioBtn.classList.toggle('active', !audioMuted);

    const micBtn = $('btnMicToggle');
    if (micBtn) {
      micBtn.textContent = micEnabled ? 'Mic On (Live)' : 'Mic Off (Tap to Talk)';
      micBtn.classList.toggle('mic-live', micEnabled);
    }

    const hostAudioLive = Boolean((remoteHasSystemAudio && !hostSystemAudioMuted) || hostMicEnabled);
    const fabSpeaker = $('btnFabSpeaker');
    if (fabSpeaker) {
      fabSpeaker.classList.toggle('active', !audioMuted);
      fabSpeaker.classList.toggle('has-activity', audioMuted && hostAudioLive);
      fabSpeaker.innerHTML = audioMuted
        ? '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><line x1="23" y1="9" x2="17" y2="15"></line><line x1="17" y1="9" x2="23" y2="15"></line></svg>'
        : '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path><path d="M19.07 4.93a10 10 0 0 1 0 14.14"></path></svg>';
    }
    const fabMic = $('btnFabMic');
    if (fabMic) {
      fabMic.classList.toggle('mic-live', micEnabled);
      fabMic.innerHTML = micEnabled
        ? '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"></path><path d="M19 10v2a7 7 0 0 1-14 0v-2"></path><line x1="12" y1="19" x2="12" y2="23"></line><line x1="8" y1="23" x2="16" y2="23"></line></svg>'
        : '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="1" y1="1" x2="23" y2="23"></line><path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6"></path><path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2a7 7 0 0 1-.11 1.23"></path><line x1="12" y1="19" x2="12" y2="23"></line><line x1="8" y1="23" x2="16" y2="23"></line></svg>';
    }

    const hintEl = $('mobileAudioHint');
    if (hintEl) {
      const notes = [];
      if (hostMicEnabled) notes.push('Host mic is ON');
      if (hostSpeakerMuted) notes.push('Host speaker is muted');
      if (remoteHasSystemAudio && hostSystemAudioMuted) notes.push('Host sound muted');
      hintEl.textContent = notes.join(' · ');
      hintEl.classList.toggle('hidden', notes.length === 0);
    }
    renderScreenSelect();
    renderResSelect();
    $('btnModeToggle').textContent = inputMode === 'trackpad' ? 'Trackpad' : 'Direct';
    $('btnModeToggle').classList.toggle('active', inputMode === 'trackpad');
    $('btnDragLock').classList.toggle('warn-active', dragLock);
    applyZoomAndCursor();
  }

  function renderScreenSelect() {
    const sel = $('stageScreenSelect');
    if (!sel) return;
    if (!Array.isArray(remoteScreens) || remoteScreens.length <= 1) {
      sel.classList.add('hidden');
      return;
    }
    sel.classList.remove('hidden');
    sel.innerHTML = '';
    for (const s of remoteScreens) {
      const opt = document.createElement('option');
      opt.value = s.id;
      opt.textContent = s.name;
      if (s.id === activeScreenId) opt.selected = true;
      sel.appendChild(opt);
    }
  }

  function renderResSelect() {
    const sel = $('stageResSelect');
    if (!sel) return;
    if (!Array.isArray(remoteResolutions) || remoteResolutions.length === 0) {
      sel.classList.add('hidden');
      return;
    }
    sel.classList.remove('hidden');
    sel.innerHTML = '';
    for (const m of remoteResolutions) {
      const opt = document.createElement('option');
      opt.value = `${m.width}x${m.height}@${m.hiDpi ? 1 : 0}`;
      opt.textContent = `${m.width}×${m.height}`;
      if (remoteCurrentRes && remoteCurrentRes.width === m.width && remoteCurrentRes.height === m.height) {
        opt.selected = true;
      }
      sel.appendChild(opt);
    }
    if (remoteHasOriginalRes) {
      const rOpt = document.createElement('option');
      rOpt.value = '__restore__';
      rOpt.textContent = 'Restore';
      sel.appendChild(rOpt);
    }
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }

  function waitFileDrain(ch) {
    if (ch.bufferedAmount <= 1024 * 1024) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(t);
        ch.removeEventListener('bufferedamountlow', finish);
        resolve();
      };
      const t = setTimeout(finish, 50);
      ch.addEventListener('bufferedamountlow', finish, { once: true });
    });
  }

  function enqueueBrowserFiles(fileList) {
    if (!fileChannel || (fileChannel.readyState !== 'open' && fileChannel.readyState !== 'connecting')) {
      $('mobileFileProgress').textContent = 'File channel not ready';
      return;
    }
    for (const f of Array.from(fileList || [])) {
      fileSendQueue.push(f);
    }
    if (fileChannel.readyState === 'open') {
      drainBrowserFileQueue();
    } else {
      $('mobileFileProgress').textContent = 'Waiting for file channel…';
    }
  }

  async function drainBrowserFileQueue() {
    if (fileSending || !fileChannel || fileChannel.readyState !== 'open') return;
    fileSending = true;
    try {
      while (fileSendQueue.length > 0 && fileChannel && fileChannel.readyState === 'open') {
        const file = fileSendQueue.shift();
        const id = (crypto.randomUUID && crypto.randomUUID()) || `mf-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        fileChannel.send(JSON.stringify({ type: 'file-start', id, name: file.name, size: file.size }));
        let offset = 0;
        while (offset < file.size) {
          await waitFileDrain(fileChannel);
          const buf = await file.slice(offset, offset + CHUNK_SIZE).arrayBuffer();
          fileChannel.send(buf);
          offset += buf.byteLength;
          const pct = file.size > 0 ? Math.round((offset / file.size) * 100) : 100;
          $('mobileFileProgress').textContent = `Sending ${file.name} (${pct}%)`;
        }
        fileChannel.send(JSON.stringify({ type: 'file-end', id }));
        $('mobileFileProgress').textContent = `Sent ${file.name}`;
      }
    } catch (err) {
      $('mobileFileProgress').textContent = `Send error: ${err.message}`;
    } finally {
      fileSending = false;
    }
  }

  function handleFileChannelMessage(data) {
    if (typeof data === 'string') {
      let msg;
      try { msg = JSON.parse(data); } catch { return; }
      if (msg.type === 'file-start') {
        if ((Number(msg.size) || 0) > MAX_BROWSER_RX_BYTES) {
          browserRx = null;
          $('mobileFileProgress').textContent = `File too large for browser (${formatBytes(msg.size)})`;
          return;
        }
        browserRx = {
          id: msg.id,
          name: String(msg.name || 'file'),
          total: Number(msg.size) || 0,
          received: 0,
          chunks: [],
        };
        $('mobileFileProgress').textContent = `Receiving ${browserRx.name} (0%)`;
        return;
      }
      if (msg.type === 'file-end' && browserRx && browserRx.id === msg.id) {
        const blob = new Blob(browserRx.chunks);
        const url = URL.createObjectURL(blob);
        receivedObjectUrls.push(url);
        const row = document.createElement('div');
        row.className = 'received-file-row';
        const span = document.createElement('span');
        span.textContent = `${browserRx.name} (${formatBytes(browserRx.received)})`;
        const a = document.createElement('a');
        a.href = url;
        a.download = browserRx.name;
        a.textContent = 'Save';
        row.appendChild(span);
        row.appendChild(a);
        $('mobileReceivedFiles').prepend(row);
        $('mobileFileProgress').textContent = `Received ${browserRx.name}`;
        $('remoteStage').classList.add('drawer-open');
        browserRx = null;
        return;
      }
      if (msg.type === 'file-error') {
        $('mobileFileProgress').textContent = msg.message || 'Transfer rejected by host';
      }
      return;
    }

    if (data instanceof ArrayBuffer && browserRx) {
      if (browserRx.received + data.byteLength > MAX_BROWSER_RX_BYTES) {
        browserRx = null;
        $('mobileFileProgress').textContent = 'File exceeded browser limit';
        return;
      }
      browserRx.chunks.push(data);
      browserRx.received += data.byteLength;
      const pct = browserRx.total > 0 ? Math.round((browserRx.received / browserRx.total) * 100) : 100;
      $('mobileFileProgress').textContent = `Receiving ${browserRx.name} (${pct}%)`;
    }
  }

  async function requestWakeLock() {
    try {
      if ('wakeLock' in navigator && !wakeLock) {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
      }
    } catch {
      // unsupported or denied
    }
  }

  function releaseWakeLock() {
    if (wakeLock) {
      wakeLock.release().catch(() => {});
      wakeLock = null;
    }
  }

  function startStats() {
    stopStats();
    lastFrames = 0;
    lastStatsAt = performance.now();
    statsTimer = setInterval(async () => {
      if (!pc) return;
      try {
        const report = await pc.getStats();
        let fps = null;
        let rtt = null;
        report.forEach((stat) => {
          if (stat.type === 'inbound-rtp' && stat.kind === 'video') {
            const now = performance.now();
            const frames = Number(stat.framesDecoded) || 0;
            const dt = (now - lastStatsAt) / 1000;
            if (dt > 0.25 && frames >= lastFrames) {
              fps = Math.round((frames - lastFrames) / dt);
            }
            lastFrames = frames;
            lastStatsAt = now;
          }
          if (stat.type === 'candidate-pair' && stat.state === 'succeeded' && stat.currentRoundTripTime != null) {
            rtt = Math.round(stat.currentRoundTripTime * 1000);
          }
        });
        const relayFps = fallbackFrameCount;
        fallbackFrameCount = 0;
        const fpsLabel = fps != null ? `${fps} FPS` : (usingFallback ? `${relayFps} FPS` : '— FPS');
        const netLabel = rtt != null ? `${rtt} ms` : (usingFallback ? 'Relay' : '— ms');
        $('stageStats').textContent = `${fpsLabel} · ${netLabel}`;
      } catch {
        // ignore
      }
    }, 1000);
  }

  function stopStats() {
    if (statsTimer) {
      clearInterval(statsTimer);
      statsTimer = null;
    }
    $('stageStats').textContent = '— FPS · — ms';
  }

  function clearStickyMods() {
    stickyMods.clear();
    document.querySelectorAll('.key-btn.mod').forEach((btn) => btn.classList.remove('active'));
  }

  function handleControlMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'screens-list') {
      remoteScreens = Array.isArray(msg.screens) ? msg.screens : [];
      activeScreenId = msg.activeScreenId || '';
      renderScreenSelect();
    } else if (msg.type === 'resolutions-list') {
      remoteResolutions = Array.isArray(msg.modes) ? msg.modes : [];
      remoteCurrentRes = msg.current || null;
      remoteHasOriginalRes = Boolean(msg.hasOriginal);
      renderResSelect();
    } else if (msg.type === 'audio-status') {
      remoteHasAudio = Boolean(msg.hasAudio);
      if (msg.hasSystemAudio !== undefined) remoteHasSystemAudio = Boolean(msg.hasSystemAudio);
      if (msg.systemAudioMuted !== undefined) hostSystemAudioMuted = Boolean(msg.systemAudioMuted);
      if (msg.hostMicEnabled !== undefined) hostMicEnabled = Boolean(msg.hostMicEnabled);
      if (msg.hostSpeakerMuted !== undefined) hostSpeakerMuted = Boolean(msg.hostSpeakerMuted);
      updateStageUI();
    } else if (msg.type === 'clipboard-data' && typeof msg.text === 'string') {
      $('clipInput').value = msg.text;
    }
  }

  function setupPeerConnection() {
    pc = new RTCPeerConnection({ iceServers: sessionIceServers || getIceServers() });
    remoteMediaStream = new MediaStream();

    pc.ontrack = (event) => {
      const videoEl = $('remoteVideo');
      if (!remoteMediaStream.getTracks().includes(event.track)) {
        remoteMediaStream.addTrack(event.track);
      }
      if (event.track.kind === 'audio') {
        remoteHasAudio = true;
        updateStageUI();
      } else if (event.track.kind === 'video' && event.receiver) {
        try {
          if ('playoutDelayHint' in event.receiver) event.receiver.playoutDelayHint = 0;
          if ('jitterBufferTarget' in event.receiver) event.receiver.jitterBufferTarget = 0;
        } catch {
          // ignore unsupported receiver hints
        }
      }
      videoEl.defaultMuted = true;
      videoEl.muted = audioMuted;
      videoEl.playsInline = true;
      if (videoEl.srcObject !== remoteMediaStream) {
        videoEl.srcObject = remoteMediaStream;
      }
      if (videoEl.paused) {
        const playPromise = videoEl.play();
        if (playPromise && typeof playPromise.catch === 'function') {
          playPromise.then(() => {
            $('tapToPlayBtn').classList.add('hidden');
          }).catch(() => {
            if (!usingFallback) {
              $('tapToPlayBtn').classList.remove('hidden');
            }
          });
        }
      }
    };

    pc.ondatachannel = (event) => {
      if (event.channel.label === 'input-fast') {
        fastControlChannel = event.channel;
        return;
      }
      if (event.channel.label === 'control') {
        dataChannel = event.channel;
        dataChannel.onopen = () => {
          sendViewerAudioState();
        };
        dataChannel.onmessage = (msgEvent) => {
          if (typeof msgEvent.data !== 'string') return;
          let msg;
          try { msg = JSON.parse(msgEvent.data); } catch { return; }
          handleControlMessage(msg);
        };
        return;
      }
      if (event.channel.label === 'files') {
        fileChannel = event.channel;
        fileChannel.binaryType = 'arraybuffer';
        try { fileChannel.bufferedAmountLowThreshold = 256 * 1024; } catch { /* noop */ }
        fileChannel.addEventListener('open', drainBrowserFileQueue);
        fileChannel.onmessage = (msgEvent) => handleFileChannelMessage(msgEvent.data);
      }
    };

    pc.onicecandidate = (event) => {
      if (event.candidate && sessionId && socket?.connected) {
        socket.emit('webrtc:ice-candidate', {
          sessionId,
          candidate: event.candidate.toJSON(),
        });
      }
    };

    pc.onconnectionstatechange = () => {
      const st = pc?.connectionState;
      if (st === 'connected') {
        const vid = $('remoteVideo');
        if (vid.videoWidth > 0 && !vid.paused) {
          usingFallback = false;
          vid.classList.remove('hidden');
          $('fallbackCanvasImg')?.classList.add('hidden');
          $('tapToPlayBtn').classList.add('hidden');
        }
      } else if (st === 'closed') {
        if (sessionId) disconnect('Connection closed');
      }
    };

    startStats();
    requestWakeLock();
  }

  function cleanupSession() {
    releasePhysicalKeys();
    stopStats();
    releaseWakeLock();
    clearStickyMods();
    clearLongPress();

    sessionId = null;
    rejoinToken = '';
    if (keepWarmTimer) {
      clearInterval(keepWarmTimer);
      keepWarmTimer = null;
    }
    hostPlatform = 'unknown';
    swapCtrlMeta = false;
    sessionIceServers = null;
    pendingIceCandidates = [];
    awaitingApproval = false;
    allowControl = false;
    hostPaused = false;
    remoteHasAudio = false;
    remoteHasSystemAudio = false;
    hostSystemAudioMuted = false;
    hostMicEnabled = false;
    hostSpeakerMuted = false;
    audioMuted = true;
    micEnabled = false;
    micToggling = false;
    audioTransceiver = null;
    if (relayCapturer) {
      relayCapturer.destroy();
      relayCapturer = null;
    }
    if (relayPlayer) {
      relayPlayer.destroy();
      relayPlayer = null;
    }
    if (micStream) {
      for (const t of micStream.getTracks()) {
        try { t.stop(); } catch { /* noop */ }
      }
      micStream = null;
    }
    micTrack = null;
    usingFallback = false;
    fallbackFrameCount = 0;
    remoteMediaStream = null;
    remoteScreens = [];
    activeScreenId = '';
    remoteResolutions = [];
    remoteCurrentRes = null;
    remoteHasOriginalRes = false;
    browserRx = null;
    fileSendQueue = [];
    while (receivedObjectUrls.length > 0) {
      URL.revokeObjectURL(receivedObjectUrls.pop());
    }
    $('mobileReceivedFiles').innerHTML = '';
    $('mobileFileProgress').textContent = '';
    dragLock = false;
    touchDragging = false;
    activePointers.clear();
    singleStart = null;
    lastPinch = null;
    resetZoom();

    if (fileChannel) {
      try { fileChannel.close(); } catch { /* noop */ }
      fileChannel = null;
    }
    if (fastControlChannel) {
      try { fastControlChannel.close(); } catch { /* noop */ }
      fastControlChannel = null;
    }
    if (dataChannel) {
      try { dataChannel.close(); } catch { /* noop */ }
      dataChannel = null;
    }
    qualityPreset = 'auto';
    const qSel = $('stageQualitySelect');
    if (qSel) qSel.value = 'auto';
    if (fallbackObjectUrl) {
      try { URL.revokeObjectURL(fallbackObjectUrl); } catch { /* noop */ }
      fallbackObjectUrl = '';
    }
    if (pc) {
      try { pc.close(); } catch { /* noop */ }
      pc = null;
    }
    $('remoteVideo').srcObject = null;
    $('remoteVideo').muted = true;
    $('remoteVideo').classList.remove('hidden');
    const fbImg = $('fallbackCanvasImg');
    if (fbImg) {
      fbImg.removeAttribute('src');
      fbImg.classList.add('hidden');
    }
    $('tapToPlayBtn').classList.add('hidden');
    $('textBar').classList.add('hidden');
    $('clipDrawer').classList.add('hidden');
    $('fileDrawer').classList.add('hidden');
    $('softKeyBridge').blur();
  }

  function disconnect(reason = 'Disconnected from phone') {
    if (sessionId && socket?.connected) {
      socket.emit('session:end', { reason });
    }
    cleanupSession();
    setStatus(reason);
    updateStageUI();
  }

  function connectSocket() {
    const connectStartedAt = Date.now();
    let wokeHealth = false;
    const wakingTimer = setTimeout(() => {
      if (socket && !socket.connected) {
        $('serverPill').className = 'pill offline';
        $('serverPillText').textContent = 'Waking server…';
        if (!wokeHealth) {
          wokeHealth = true;
          fetch('/health').catch(() => {});
        }
      }
    }, 3500);
    socket = window.io({
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 4000,
    });

    socket.on('connect', () => {
      clearTimeout(wakingTimer);
      $('serverPill').className = 'pill online';
      $('serverPillText').textContent = 'Online';
      if (mobCheckoutSessionId) {
        socket.emit('billing:watch-checkout', { checkoutSessionId: mobCheckoutSessionId });
      }
      if (sessionId && rejoinToken) {
        socket.emit('session:rejoin', { sessionId, role: 'controller', rejoinToken }, (ack) => {
          if (!ack?.ok && !isWebRtcConnected() && sessionId) {
            cleanupSession();
            setStatus('Session expired while offline', 'error');
            updateStageUI();
          }
        });
      }
    });

    socket.on('disconnect', () => {
      $('serverPill').className = 'pill offline';
      $('serverPillText').textContent = 'Offline';
    });

    socket.on('connect_error', () => {
      const stillWaking = Date.now() - connectStartedAt < 45_000;
      $('serverPill').className = 'pill offline';
      $('serverPillText').textContent = stillWaking ? 'Waking server…' : 'Unreachable';
    });

    socket.on('controller:awaiting-approval', () => {
      awaitingApproval = true;
      setStatus('Waiting for approval on your Mac…', 'pending');
      updateStageUI();
    });

    socket.on('controller:rejected', (data) => {
      awaitingApproval = false;
      setStatus(data?.reason || 'Connection declined by Mac.', 'error');
      updateStageUI();
    });

    socket.on('session:approved', (data) => {
      if (data?.role !== 'controller') return;
      awaitingApproval = false;
      sessionId = data.sessionId;
      rejoinToken = String(data.rejoinToken || '');
      if (keepWarmTimer) clearInterval(keepWarmTimer);
      keepWarmTimer = setInterval(() => {
        if (sessionId) fetch('/health').catch(() => {});
      }, 240_000);
      hostName = data.peerName || 'Host';
      hostPlatform = data.hostPlatform || 'unknown';
      sessionIceServers = mergeIceServers(getIceServers(), data.iceServers);
      const ua = navigator.userAgent || '';
      const isBrowserMac = /mac/i.test(navigator.platform || '') && !(/iPad|iPhone|iPod/i.test(ua) || (navigator.maxTouchPoints > 1));
      swapCtrlMeta = hostPlatform !== 'unknown' && isBrowserMac !== (hostPlatform === 'darwin');
      allowControl = Boolean(data.allowControl);
      hostPaused = false;
      cursorX = 0.5;
      cursorY = 0.5;
      renderHostCombos();
      resetZoom();
      setupPeerConnection();
      updateStageUI();
    });

    socket.on('webrtc:offer', async (data) => {
      if (!pc || data?.sessionId !== sessionId || !data?.sdp) return;
      try {
        await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
        while (pendingIceCandidates.length > 0 && pc) {
          const candidate = pendingIceCandidates.shift();
          try {
            await pc.addIceCandidate(new RTCIceCandidate(candidate));
          } catch {
            // ignore stale candidates
          }
        }
        const audioTr = pc.getTransceivers().find(
          (t) => t.receiver?.track?.kind === 'audio' || t.sender?.track?.kind === 'audio'
        );
        if (audioTr) {
          audioTransceiver = audioTr;
          try { audioTr.direction = 'sendrecv'; } catch { /* noop */ }
          if (micEnabled && micTrack) {
            await audioTr.sender.replaceTrack(micTrack).catch(() => {});
          }
        }
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        socket.emit('webrtc:answer', {
          sessionId,
          sdp: pc.localDescription.toJSON(),
        });
      } catch (err) {
        setStatus(`WebRTC error: ${err.message}`, 'error');
      }
    });

    socket.on('webrtc:ice-candidate', async (data) => {
      if (data?.sessionId !== sessionId || !data?.candidate) return;
      if (!pc || !pc.remoteDescription || !pc.remoteDescription.type) {
        if (pendingIceCandidates.length < 64) {
          pendingIceCandidates.push(data.candidate);
        }
        return;
      }
      try {
        await pc.addIceCandidate(new RTCIceCandidate(data.candidate));
      } catch {
        // ignore stale candidates
      }
    });

    socket.on('webrtc:fallback-frame', (data) => {
      if (!sessionId || data?.sessionId !== sessionId) return;
      const hasBinary = data.frame instanceof ArrayBuffer || ArrayBuffer.isView(data.frame);
      const hasDataUrl = typeof data.dataUrl === 'string';
      if (!hasBinary && !hasDataUrl) return;
      if (socket?.connected) {
        socket.emit('webrtc:fallback-ack', { sessionId, seq: data.seq });
      }
      const vid = $('remoteVideo');
      const webrtcActive = Boolean(vid.videoWidth > 0 && !vid.paused && pc?.connectionState === 'connected');
      if (webrtcActive) {
        if (usingFallback) {
          usingFallback = false;
          vid.classList.remove('hidden');
          $('fallbackCanvasImg')?.classList.add('hidden');
          $('tapToPlayBtn').classList.add('hidden');
        }
        return;
      }
      usingFallback = true;
      fallbackWidth = Number(data.width) || 1280;
      fallbackHeight = Number(data.height) || 720;
      fallbackFrameCount += 1;
      const fbImg = $('fallbackCanvasImg');
      if (fbImg) {
        if (hasBinary) {
          const mime = data.mime === 'image/webp' ? 'image/webp' : 'image/jpeg';
          const blob = new Blob([data.frame], { type: mime });
          const nextUrl = URL.createObjectURL(blob);
          const prevUrl = fallbackObjectUrl;
          fallbackObjectUrl = nextUrl;
          fbImg.src = nextUrl;
          if (prevUrl) {
            try { URL.revokeObjectURL(prevUrl); } catch { /* noop */ }
          }
        } else {
          if (fallbackObjectUrl) {
            try { URL.revokeObjectURL(fallbackObjectUrl); } catch { /* noop */ }
            fallbackObjectUrl = '';
          }
          fbImg.src = data.dataUrl;
        }
        fbImg.classList.remove('hidden');
      }
      vid.classList.add('hidden');
      $('tapToPlayBtn').classList.add('hidden');
      applyZoomAndCursor();
    });

    socket.on('webrtc:fallback-control', (data) => {
      if (!sessionId || data?.sessionId !== sessionId || !data?.payload) return;
      handleControlMessage(data.payload);
    });

    socket.on('webrtc:fallback-audio', (data) => {
      if (!sessionId || data?.sessionId !== sessionId) return;
      if (audioMuted || isWebRtcConnected()) return;
      if (!relayPlayer && window.RemoteDeskAudio) {
        relayPlayer = new window.RemoteDeskAudio.PcmStreamPlayer({ muted: audioMuted });
      }
      relayPlayer?.playChunk({
        pcm16: data.pcm16,
        sampleRate: data.sampleRate || 16000,
      });
    });

    socket.on('host:session-state', (data) => {
      if (!sessionId || data?.sessionId !== sessionId) return;
      if (typeof data.paused === 'boolean') hostPaused = data.paused;
      if (typeof data.allowControl === 'boolean') allowControl = data.allowControl;
      updateStageUI();
    });

    socket.on('session:ended', (data) => {
      if (!sessionId || (data?.sessionId && data.sessionId !== sessionId)) return;
      cleanupSession();
      setStatus(`Session ended: ${data?.reason || 'Host disconnected'}`);
      updateStageUI();
      if (data?.code === 'FREE_LIMIT_REACHED' && !hasMobProAccess()) {
        openMobSubModal(data.reason);
      }
    });

    socket.on('billing:config-updated', (cfg) => {
      applyMobBillingConfig(cfg);
    });

    socket.on('billing:activated', async (data) => {
      if (data?.licenseKey) {
        try { localStorage.setItem(LICENSE_STORAGE_KEY, data.licenseKey); } catch { /* noop */ }
        try {
          await fetch('/api/billing/verify-license', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ licenseKey: data.licenseKey, ...getMobBindMeta() }),
          });
        } catch {
          // ignore
        }
        mobSub = {
          isPro: true,
          planName: data.planName || 'Duo Pro',
          expiresAt: Number(data.expiresAt) || 0,
          daysRemaining: Number(data.daysRemaining) || 30,
          licenseKey: data.licenseKey,
        };
        $('mobSubReason')?.classList.add('hidden');
        renderMobSubUI();
        setMobSubStatus('Payment verified! Duo Pro is now locked to this device.', 'ok');
      }
    });
  }

  function clearLongPress() {
    if (longPressTimer) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    }
  }

  function sendThrottledMove(x, y) {
    const now = performance.now();
    if (now - lastMoveSentAt < 16) return;
    lastMoveSentAt = now;
    sendControl({ type: 'mousemove', x, y });
  }

  function bindTouchGestures() {
    const vp = $('videoViewport');

    vp.addEventListener('pointerdown', (e) => {
      if (!sessionId) return;

      // Desktop browser mouse or Apple Pencil: direct mousedown with exact coords.
      if (e.pointerType === 'mouse' || e.pointerType === 'pen') {
        if (e.pointerType === 'mouse') vp.focus();
        const pt = clientToNormalized(e.clientX, e.clientY);
        if (!pt || !canSendInput()) return;
        e.preventDefault();
        cursorX = pt.x;
        cursorY = pt.y;
        sendControl({ type: 'mousedown', button: e.button || 0, x: pt.x, y: pt.y });
        return;
      }

      try {
        vp.setPointerCapture(e.pointerId);
      } catch {
        // iPadOS WebKit may throw for synthetic or cancelled touch pointers
      }
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (activePointers.size === 1) {
        const directPt = inputMode === 'direct' ? clientToNormalized(e.clientX, e.clientY) : null;
        if (inputMode === 'direct' && directPt) {
          cursorX = directPt.x;
          cursorY = directPt.y;
          sendControl({ type: 'mousemove', x: cursorX, y: cursorY });
        }

        singleStart = {
          id: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          lastX: e.clientX,
          lastY: e.clientY,
          startTime: performance.now(),
          moved: false,
          longPressed: false,
        };

        if (dragLock && canSendInput()) {
          touchDragging = true;
          sendControl({ type: 'mousedown', button: 0, x: cursorX, y: cursorY });
        } else {
          clearLongPress();
          longPressTimer = setTimeout(() => {
            if (singleStart && !singleStart.moved && activePointers.size === 1 && canSendInput()) {
              singleStart.longPressed = true;
              navigator.vibrate?.(25);
              sendControl({ type: 'click', button: 2, x: cursorX, y: cursorY });
            }
          }, 450);
        }
      } else if (activePointers.size === 2) {
        clearLongPress();
        if (touchDragging) {
          touchDragging = false;
          sendControl({ type: 'mouseup', button: 0, x: cursorX, y: cursorY });
        }
        const pts = Array.from(activePointers.values());
        lastPinch = {
          dist: Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y),
          midX: (pts[0].x + pts[1].x) / 2,
          midY: (pts[0].y + pts[1].y) / 2,
        };
        twoFingerStartAt = performance.now();
        pinchMoved = false;
      }
    });

    vp.addEventListener('pointermove', (e) => {
      // Desktop browser mouse or Apple Pencil hover / drag.
      if (e.pointerType === 'mouse' || e.pointerType === 'pen') {
        if (!canSendInput()) return;
        const pt = clientToNormalized(e.clientX, e.clientY);
        if (!pt) return;
        cursorX = pt.x;
        cursorY = pt.y;
        sendThrottledMove(pt.x, pt.y);
        return;
      }

      if (!activePointers.has(e.pointerId)) return;
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (activePointers.size === 1 && singleStart && e.pointerId === singleStart.id) {
        const dx = e.clientX - singleStart.lastX;
        const dy = e.clientY - singleStart.lastY;
        const travel = Math.hypot(e.clientX - singleStart.startX, e.clientY - singleStart.startY);
        if (travel > 9) {
          singleStart.moved = true;
          clearLongPress();
        }
        singleStart.lastX = e.clientX;
        singleStart.lastY = e.clientY;

        if (inputMode === 'trackpad') {
          const content = getVideoContentRect();
          if (content) {
            const sensitivity = 1.25 / zoomScale;
            cursorX = clamp(cursorX + (dx * sensitivity) / content.width, 0, 1);
            cursorY = clamp(cursorY + (dy * sensitivity) / content.height, 0, 1);
            nudgePanForCursor();
            applyZoomAndCursor();
            sendThrottledMove(cursorX, cursorY);
          }
        } else {
          const pt = clientToNormalized(e.clientX, e.clientY);
          if (pt) {
            cursorX = pt.x;
            cursorY = pt.y;
            sendThrottledMove(cursorX, cursorY);
          }
        }
        return;
      }

      if (activePointers.size === 2 && lastPinch) {
        const pts = Array.from(activePointers.values());
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        const midX = (pts[0].x + pts[1].x) / 2;
        const midY = (pts[0].y + pts[1].y) / 2;
        const distDelta = dist - lastPinch.dist;
        const panDx = midX - lastPinch.midX;
        const panDy = midY - lastPinch.midY;

        if (Math.hypot(panDx, panDy) > 3 || Math.abs(distDelta) > 3) {
          pinchMoved = true;
        }

        const isPinching = Math.abs(distDelta) > 6;
        if (inputMode === 'trackpad' && !isPinching && canSendInput() && zoomScale <= 1.05) {
          // Two-finger parallel scroll in Trackpad mode
          sendControl({ type: 'wheel', deltaX: -panDx * 2, deltaY: -panDy * 2 });
        } else {
          // Pinch zoom & pan around midpoint
          const vpRect = vp.getBoundingClientRect();
          const relX = midX - vpRect.left;
          const relY = midY - vpRect.top;
          const prevScale = zoomScale;
          const factor = lastPinch.dist > 0 ? dist / lastPinch.dist : 1;
          zoomScale = clamp(zoomScale * factor, 1.0, 4.0);
          const ratio = zoomScale / prevScale;
          panX = relX - (relX - panX) * ratio + panDx;
          panY = relY - (relY - panY) * ratio + panDy;
          applyZoomAndCursor();
        }

        lastPinch = { dist, midX, midY };
      }
    });

    function onPointerEnd(e) {
      if (e.pointerType === 'mouse' || e.pointerType === 'pen') {
        if (!canSendInput()) return;
        const pt = clientToNormalized(e.clientX, e.clientY);
        if (!pt) return;
        e.preventDefault();
        sendControl({ type: 'mouseup', button: e.button || 0, x: pt.x, y: pt.y });
        return;
      }

      if (!activePointers.has(e.pointerId)) return;
      activePointers.delete(e.pointerId);

      if (activePointers.size === 0 && singleStart && e.pointerId === singleStart.id) {
        clearLongPress();
        if (touchDragging) {
          touchDragging = false;
          sendControl({ type: 'mouseup', button: 0, x: cursorX, y: cursorY });
        } else if (!singleStart.moved && !singleStart.longPressed && canSendInput()) {
          const dt = performance.now() - singleStart.startTime;
          if (dt < 260) {
            const now = performance.now();
            const isDouble = now - lastTapAt < 300;
            lastTapAt = isDouble ? 0 : now;
            sendControl({ type: 'click', button: 0, double: isDouble, x: cursorX, y: cursorY });
          }
        }
        singleStart = null;
      }

      if (activePointers.size < 2 && lastPinch) {
        if (!pinchMoved && performance.now() - twoFingerStartAt < 260 && canSendInput()) {
          // Two-finger quick tap -> Right click
          sendControl({ type: 'click', button: 2, x: cursorX, y: cursorY });
        }
        lastPinch = null;
        singleStart = null;
      }
    }

    vp.addEventListener('pointerup', onPointerEnd);
    vp.addEventListener('pointercancel', onPointerEnd);
    // Stop iPadOS Safari from hijacking 1-finger pan or 2-finger pinch zoom inside active session.
    vp.addEventListener('touchstart', (e) => { if (sessionId) e.preventDefault(); }, { passive: false });
    vp.addEventListener('touchmove', (e) => { if (sessionId) e.preventDefault(); }, { passive: false });
    vp.addEventListener('gesturestart', (e) => { if (sessionId) e.preventDefault(); }, { passive: false });
    vp.addEventListener('gesturechange', (e) => { if (sessionId) e.preventDefault(); }, { passive: false });
    vp.addEventListener('contextmenu', (e) => {
      if (canSendInput()) e.preventDefault();
    });
    vp.addEventListener('wheel', (e) => {
      if (!canSendInput()) return;
      e.preventDefault();
      sendControl({ type: 'wheel', deltaX: e.deltaX, deltaY: e.deltaY });
    }, { passive: false });
    vp.addEventListener('keydown', (e) => {
      if (!canSendInput() || e.key === 'Unidentified' || e.keyCode === 229 || !e.code) return;
      e.preventDefault();
      heldPhysicalKeys.add(e.code);
      sendControl({ type: 'keydown', code: e.code, swapCtrlMeta });
    });
    vp.addEventListener('keyup', (e) => {
      if (!canSendInput() || e.key === 'Unidentified' || e.keyCode === 229 || !e.code) return;
      e.preventDefault();
      heldPhysicalKeys.delete(e.code);
      sendControl({ type: 'keyup', code: e.code, swapCtrlMeta });
    });
    window.addEventListener('blur', releasePhysicalKeys);
  }

  function sendKeyTap(code, explicitMods = null, opts = {}) {
    if (!canSendInput()) return;
    const mods = explicitMods ? [...explicitMods] : Array.from(stickyMods);
    sendControl({
      type: 'keytap',
      code,
      modifiers: mods,
      swapCtrlMeta: opts.swapCtrlMeta === undefined ? false : Boolean(opts.swapCtrlMeta),
    });
    if (!explicitMods && stickyMods.size > 0) {
      clearStickyMods();
    }
  }

  function bindSoftKeyboardBridge() {
    const bridge = $('softKeyBridge');
    bridge.value = SENTINEL;

    bridge.addEventListener('focus', () => {
      if (!bridge.value) bridge.value = SENTINEL;
    });

    bridge.addEventListener('input', (e) => {
      const val = bridge.value;
      const inputType = e.inputType || '';

      if (inputType === 'deleteContentBackward' || val.length === 0) {
        sendKeyTap('Backspace');
      } else if (inputType === 'insertLineBreak' || inputType === 'insertParagraph') {
        sendKeyTap('Enter');
      } else {
        const added = val.replace(new RegExp(SENTINEL, 'g'), '');
        if (added.length > 0) {
          if (stickyMods.size > 0 && added.length === 1) {
            const tap = charToKeyTap(added);
            if (tap) {
              const mods = Array.from(stickyMods);
              if (tap.shift && !mods.includes('ShiftLeft') && !mods.includes('ShiftRight')) {
                mods.push('ShiftLeft');
              }
              sendKeyTap(tap.code, mods);
              clearStickyMods();
            } else {
              sendControl({ type: 'text', text: added });
              clearStickyMods();
            }
          } else {
            sendControl({ type: 'text', text: added });
          }
        }
      }

      bridge.value = SENTINEL;
    });

    bridge.addEventListener('keydown', (e) => {
      // Handle physical / Bluetooth keyboards cleanly (skip Android Gboard keyCode 229 / Unidentified).
      if (e.key === 'Unidentified' || e.keyCode === 229 || !e.code) return;
      if (e.key === 'Enter' || e.key === 'Backspace' || e.key === 'Tab' || e.key === 'Escape' || e.key.startsWith('Arrow')) {
        e.preventDefault();
        sendKeyTap(e.code);
      }
    });
  }

  function bindUI() {
    $('inputDeviceId').addEventListener('input', (e) => {
      e.target.value = formatDeviceId(e.target.value);
    });

    $('btnTogglePin').addEventListener('click', () => {
      const input = $('inputPin');
      const showing = input.type === 'text';
      input.type = showing ? 'password' : 'text';
      $('btnTogglePin').textContent = showing ? 'Show' : 'Hide';
    });

    $('btnMobileDrawerToggle')?.addEventListener('click', () => {
      $('remoteStage').classList.toggle('drawer-open');
    });

    $('btnToggleKeyTray')?.addEventListener('click', () => {
      $('floatingKeyTray')?.classList.toggle('hidden');
    });

    $('btnSwapMods').addEventListener('click', () => {
      releasePhysicalKeys();
      swapCtrlMeta = !swapCtrlMeta;
      updateStageUI();
    });
    $('btnMobAndroidBack')?.addEventListener('click', () => sendControl({ type: 'android-nav', action: 'back' }));
    $('btnMobAndroidHome')?.addEventListener('click', () => sendControl({ type: 'android-nav', action: 'home' }));
    $('btnMobAndroidRecents')?.addEventListener('click', () => sendControl({ type: 'android-nav', action: 'recents' }));

    $('btnAudioToggle').addEventListener('click', toggleSpeaker);
    $('btnFabSpeaker')?.addEventListener('click', toggleSpeaker);
    $('btnMicToggle')?.addEventListener('click', toggleMic);
    $('btnFabMic')?.addEventListener('click', toggleMic);

    $('stageScreenSelect').addEventListener('change', (e) => {
      sendControl({ type: 'switch-screen', screenId: e.target.value });
      resetZoom();
    });

    $('stageResSelect').addEventListener('change', (e) => {
      const val = e.target.value;
      if (val === '__restore__') {
        sendControl({ type: 'restore-resolution' });
        return;
      }
      const match = val.match(/^(\d+)x(\d+)@(0|1)$/);
      if (match) {
        sendControl({
          type: 'set-resolution',
          width: Number(match[1]),
          height: Number(match[2]),
          hiDpi: match[3] === '1',
        });
      }
    });

    $('btnClipToggle').addEventListener('click', () => {
      $('fileDrawer').classList.add('hidden');
      $('clipDrawer').classList.toggle('hidden');
    });
    $('btnClipClose').addEventListener('click', () => $('clipDrawer').classList.add('hidden'));
    $('btnClipPull').addEventListener('click', () => sendControl({ type: 'clipboard-pull' }));
    $('btnClipSend').addEventListener('click', () => {
      const txt = $('clipInput').value;
      if (txt) sendControl({ type: 'clipboard-push', text: txt });
    });
    $('btnClipCopy').addEventListener('click', async () => {
      const input = $('clipInput');
      try {
        await navigator.clipboard.writeText(input.value);
      } catch {
        // Fallback for plain HTTP LAN origins where navigator.clipboard is restricted.
        input.select();
        document.execCommand?.('copy');
      }
    });

    $('btnFileToggle').addEventListener('click', () => {
      $('clipDrawer').classList.add('hidden');
      $('fileDrawer').classList.toggle('hidden');
    });
    $('btnFileClose').addEventListener('click', () => $('fileDrawer').classList.add('hidden'));
    $('btnMobilePlanBadge')?.addEventListener('click', () => openMobSubModal());
    $('btnMobSubClose')?.addEventListener('click', () => $('mobileSubModal')?.classList.add('hidden'));
    $('btnMobContinueFree')?.addEventListener('click', () => $('mobileSubModal')?.classList.add('hidden'));
    $('btnMobPlanMonthly')?.addEventListener('click', () => {
      selectedMobPlan = 'monthly';
      renderMobSubUI();
    });
    $('btnMobPlanYearly')?.addEventListener('click', () => {
      selectedMobPlan = 'yearly';
      renderMobSubUI();
    });
    $('btnMobSubscribeNow')?.addEventListener('click', () => {
      const bytes = new Uint8Array(12);
      crypto.getRandomValues(bytes);
      mobCheckoutSessionId = 'cs_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      if (socket?.connected) {
        socket.emit('billing:watch-checkout', { checkoutSessionId: mobCheckoutSessionId });
      }
      window.location.href = `/checkout?plan=${encodeURIComponent(selectedMobPlan)}&cs=${encodeURIComponent(mobCheckoutSessionId)}`;
    });
    $('mobActivateForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const raw = $('mobLicenseInput')?.value.trim() || '';
      if (!raw) return;
      setMobSubStatus('Verifying license…');
      try {
        const res = await fetch('/api/billing/verify-license', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ licenseKey: raw, ...getMobBindMeta() }),
        });
        const data = await res.json();
        if (!res.ok || !data?.valid) {
          setMobSubStatus(data?.error || data?.reason || 'Invalid or expired License Key.', 'err');
          return;
        }
        const key = String(data.licenseKey || raw).trim();
        try { localStorage.setItem(LICENSE_STORAGE_KEY, key); } catch { /* noop */ }
        mobSub = {
          isPro: true,
          planName: data.planName || 'Duo Pro',
          expiresAt: Number(data.expiresAt) || 0,
          daysRemaining: Number(data.daysRemaining) || 30,
          licenseKey: key,
        };
        if ($('mobLicenseInput')) $('mobLicenseInput').value = '';
        $('mobSubReason')?.classList.add('hidden');
        renderMobSubUI();
        setMobSubStatus(`${mobSub.planName} activated!`, 'ok');
      } catch (err) {
        setMobSubStatus(`Could not verify license: ${err.message}`, 'err');
      }
    });
    $('mobRecoverForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const email = $('mobRecoverEmail')?.value.trim() || '';
      const phone = $('mobRecoverPhone')?.value.trim() || '';
      if (!email || !phone) return;
      setMobSubStatus('Recovering your Duo Pro subscription…');
      try {
        const res = await fetch('/api/billing/recover', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, phone, ...getMobBindMeta() }),
        });
        const data = await res.json();
        if (!res.ok || !data?.ok || !data?.licenseKey) {
          setMobSubStatus(data?.error || 'Could not recover subscription.', 'err');
          return;
        }
        try { localStorage.setItem(LICENSE_STORAGE_KEY, data.licenseKey); } catch { /* noop */ }
        mobSub = {
          isPro: true,
          planName: data.planName || 'Duo Pro',
          expiresAt: Number(data.expiresAt) || 0,
          daysRemaining: Number(data.daysRemaining) || 30,
          licenseKey: data.licenseKey,
        };
        $('mobSubReason')?.classList.add('hidden');
        renderMobSubUI();
        setMobSubStatus(`${mobSub.planName} recovered & locked to this device!`, 'ok');
      } catch (err) {
        setMobSubStatus(`Recovery failed: ${err.message}`, 'err');
      }
    });
    $('btnMobCopyKey')?.addEventListener('click', async () => {
      if (!mobSub.licenseKey) return;
      try { await navigator.clipboard.writeText(mobSub.licenseKey); } catch { /* noop */ }
      setMobSubStatus('Copied License Key!', 'ok');
    });
    $('btnMobClearKey')?.addEventListener('click', async () => {
      const prevKey = mobSub.licenseKey;
      if (prevKey) {
        try {
          await fetch('/api/billing/deactivate-device', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ licenseKey: prevKey, installToken: getMobInstallToken() }),
          });
        } catch {
          // ignore
        }
      }
      try { localStorage.removeItem(LICENSE_STORAGE_KEY); } catch { /* noop */ }
      mobSub = { isPro: false, planName: 'Free Plan', expiresAt: 0, daysRemaining: 0, licenseKey: '' };
      renderMobSubUI();
      setMobSubStatus('Deactivated this device. You can now activate your key on another computer.', 'ok');
    });

    $('btnMobileSendFile').addEventListener('click', () => {
      if (!hasMobProAccess()) {
        openMobSubModal(`File transfer is a Duo Pro feature (${mobBillingCfg.monthlyLabel}/month or ${mobBillingCfg.yearlyLabel}/year).`);
        return;
      }
      $('mobileFileInput').click();
    });
    $('mobileFileInput').addEventListener('change', (e) => {
      if (e.target.files?.length) enqueueBrowserFiles(e.target.files);
      e.target.value = '';
    });

    const stageVp = $('videoViewport');
    stageVp.addEventListener('dragover', (e) => {
      if (sessionId && e.dataTransfer?.types?.includes('Files')) {
        e.preventDefault();
        stageVp.classList.add('drop-active');
      }
    });
    stageVp.addEventListener('dragleave', () => stageVp.classList.remove('drop-active'));
    stageVp.addEventListener('drop', (e) => {
      stageVp.classList.remove('drop-active');
      if (sessionId && e.dataTransfer?.files?.length) {
        e.preventDefault();
        if (!hasMobProAccess()) {
          openMobSubModal(`File transfer is a Duo Pro feature (${mobBillingCfg.monthlyLabel}/month or ${mobBillingCfg.yearlyLabel}/year).`);
          return;
        }
        $('remoteStage').classList.add('drawer-open');
        enqueueBrowserFiles(e.dataTransfer.files);
      }
    });

    $('connectForm').addEventListener('submit', (e) => {
      e.preventDefault();
      if (!socket?.connected) {
        setStatus('Server is offline. Check your internet connection.', 'error');
        return;
      }
      savePrefs();
      const deviceId = $('inputDeviceId').value.trim();
      const secret = $('inputPin').value.trim();
      if (secret && !/^\d{6}$/.test(secret) && !hasMobProAccess()) {
        openMobSubModal('Connecting via unattended password requires Duo Pro (6-digit one-time PIN support sessions include a free test).');
        return;
      }
      const controllerName = $('inputName').value.trim() || 'Remote Browser';
      setStatus('Connecting to host…', 'pending');

      socket.emit(
        'controller:request-connect',
        {
          deviceId,
          secret,
          pin: secret,
          controllerName,
          licenseKey: mobSub.licenseKey,
          installToken: getMobInstallToken(),
          platform: 'web',
        },
        (ack) => {
          if (!ack?.ok) {
            setStatus(ack?.error || 'Could not connect.', 'error');
            awaitingApproval = false;
            if (ack?.code === 'PRO_REQUIRED') {
              openMobSubModal(ack.error);
            }
          } else if (ack.status === 'approved') {
            awaitingApproval = false;
          } else {
            awaitingApproval = true;
            setStatus('Waiting for approval on the host computer…', 'pending');
          }
          updateStageUI();
        }
      );
    });

    $('btnCancel').addEventListener('click', () => {
      awaitingApproval = false;
      if (socket?.connected) {
        socket.emit('controller:cancel-request');
      }
      setStatus('Request cancelled.');
      updateStageUI();
    });

    $('btnZoomReset').addEventListener('click', resetZoom);

    $('btnFullscreen').addEventListener('click', async () => {
      const stage = $('remoteStage');
      try {
        if (document.fullscreenElement) {
          await document.exitFullscreen();
          screen.orientation?.unlock?.();
        } else {
          await stage.requestFullscreen();
          await screen.orientation?.lock?.('landscape').catch(() => {});
        }
      } catch {
        // unsupported on some browsers
      }
      setTimeout(applyZoomAndCursor, 150);
    });

    $('btnDisconnect').addEventListener('click', () => disconnect('Disconnected from phone'));
    $('stageQualitySelect')?.addEventListener('change', (e) => {
      const val = e.target.value;
      qualityPreset = val === 'fast' || val === 'sharp' ? val : 'auto';
      sendSessionSignal({ type: 'set-quality', preset: qualityPreset });
    });

    $('tapToPlayBtn').addEventListener('click', () => {
      $('remoteVideo').play().then(() => {
        $('tapToPlayBtn').classList.add('hidden');
      }).catch(() => {});
    });

    // Bottom Dock
    $('btnModeToggle').addEventListener('click', () => {
      inputMode = inputMode === 'trackpad' ? 'direct' : 'trackpad';
      updateStageUI();
    });

    $('btnLeftClick').addEventListener('click', () => {
      if (canSendInput()) sendControl({ type: 'click', button: 0, x: cursorX, y: cursorY });
    });

    $('btnRightClick').addEventListener('click', () => {
      if (canSendInput()) sendControl({ type: 'click', button: 2, x: cursorX, y: cursorY });
    });

    $('btnDragLock').addEventListener('click', () => {
      dragLock = !dragLock;
      if (!dragLock && touchDragging) {
        touchDragging = false;
        sendControl({ type: 'mouseup', button: 0, x: cursorX, y: cursorY });
      }
      updateStageUI();
    });

    const openSoftKeyboard = (e) => {
      if (e) e.preventDefault();
      $('floatingKeyTray')?.classList.toggle('hidden');
      const bridge = $('softKeyBridge');
      bridge.value = SENTINEL;
      try {
        bridge.focus({ preventScroll: true });
      } catch {
        bridge.focus();
      }
    };
    let lastKbdTouchAt = 0;
    $('btnKeyboard').addEventListener('touchend', (e) => {
      lastKbdTouchAt = Date.now();
      openSoftKeyboard(e);
    }, { passive: false });
    $('btnKeyboard').addEventListener('click', (e) => {
      if (Date.now() - lastKbdTouchAt < 400) return;
      openSoftKeyboard(e);
    });

    $('btnTextToggle').addEventListener('click', () => {
      $('remoteStage').classList.remove('drawer-open');
      const bar = $('textBar');
      bar.classList.toggle('hidden');
      if (!bar.classList.contains('hidden')) {
        $('textBarInput').focus();
      }
    });

    const submitTextBar = (withEnter) => {
      const input = $('textBarInput');
      const val = input.value;
      if (val && canSendInput()) {
        sendControl({ type: 'text', text: val });
      }
      if (withEnter && canSendInput()) {
        sendControl({ type: 'keytap', code: 'Enter' });
      }
      input.value = '';
    };
    $('btnTextSend').addEventListener('click', () => submitTextBar(false));
    $('btnTextSendEnter').addEventListener('click', () => submitTextBar(true));
    $('btnTextClose').addEventListener('click', () => $('textBar').classList.add('hidden'));
    $('textBarInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submitTextBar(true);
      }
    });

    // Mac Quick-Key Strip
    $('keyStrip').addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      if (btn.dataset.mod) {
        const mod = btn.dataset.mod;
        if (stickyMods.has(mod)) {
          stickyMods.delete(mod);
          btn.classList.remove('active');
        } else {
          stickyMods.add(mod);
          btn.classList.add('active');
        }
        return;
      }
      if (btn.dataset.key) {
        sendKeyTap(btn.dataset.key);
        return;
      }
      if (btn.dataset.combo) {
        const parts = btn.dataset.combo.split('+');
        const keyCode = parts.pop();
        sendKeyTap(keyCode, parts);
      }
    });

    const onRemoteVideoReady = () => {
      const vid = $('remoteVideo');
      if (vid.videoWidth > 0 && !vid.paused) {
        usingFallback = false;
        vid.classList.remove('hidden');
        $('fallbackCanvasImg')?.classList.add('hidden');
        $('tapToPlayBtn').classList.add('hidden');
      }
      applyZoomAndCursor();
    };
    $('remoteVideo').addEventListener('loadedmetadata', onRemoteVideoReady);
    $('remoteVideo').addEventListener('playing', onRemoteVideoReady);
    window.addEventListener('resize', applyZoomAndCursor);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && sessionId) {
        requestWakeLock();
      }
    });
  }

  function init() {
    const prefs = loadPrefs();
    const params = new URLSearchParams(window.location.search);
    const idFromUrl = params.get('id');

    $('inputDeviceId').value = formatDeviceId(idFromUrl || prefs.deviceId || '');
    const ua = navigator.userAgent || '';
    const isIPad = /iPad/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1);
    const isIPhone = /iPhone|iPod/i.test(ua);
    const isAndroid = /Android/i.test(ua);
    const defaultName = isIPad
      ? 'iPad'
      : isIPhone
        ? 'iPhone'
        : isAndroid
          ? 'Android Phone'
          : 'Web Browser';
    $('inputName').value = prefs.name || defaultName;
    if (isIPad || isIPhone || isAndroid) {
      $('mobileHostHint')?.classList.remove('hidden');
    }
    $('cfgStun').value = prefs.stun || 'stun:stun.l.google.com:19302';
    $('cfgTurn').value = prefs.turn || '';
    $('cfgTurnUser').value = prefs.turnUser || '';
    $('cfgTurnPass').value = prefs.turnPass || '';

    const desktopLink = $('desktopPreviewLink');
    const isWindowsVisitor = /Win/i.test(ua);
    const isMacDesktopVisitor = !isWindowsVisitor && !isAndroid && !isIPad && !isIPhone;
    const macTip = $('macGatekeeperTip');
    const macQuickInstall = $('macQuickInstall');
    const macInstallCmdEl = $('macInstallCmd');
    const copyMacInstallBtn = $('btnCopyMacInstall');
    if (macTip && !isMacDesktopVisitor) {
      macTip.classList.add('hidden');
    }
    if (isMacDesktopVisitor) {
      if (macInstallCmdEl) {
        macInstallCmdEl.textContent = `curl -fsSL ${window.location.origin}/install.sh | bash`;
      }
      macQuickInstall?.classList.remove('hidden');
    }
    if (copyMacInstallBtn) {
      copyMacInstallBtn.addEventListener('click', async () => {
        const cmd = macInstallCmdEl?.textContent || `curl -fsSL ${window.location.origin}/install.sh | bash`;
        try {
          await navigator.clipboard.writeText(cmd);
        } catch {
          const ta = document.createElement('textarea');
          ta.value = cmd;
          document.body.appendChild(ta);
          ta.select();
          document.execCommand?.('copy');
          ta.remove();
        }
        copyMacInstallBtn.textContent = 'Copied';
        setTimeout(() => { copyMacInstallBtn.textContent = 'Copy'; }, 1500);
      });
    }
    const winQuickInstall = $('winQuickInstall');
    const winSmartScreenTip = $('winSmartScreenTip');
    const winPsCmdEl = $('winPsCmd');
    const copyWinPsBtn = $('btnCopyWinPs');
    const btnPortableDl = $('btnDownloadPortable');
    if (isWindowsVisitor) {
      if (winPsCmdEl) {
        winPsCmdEl.textContent = `irm ${window.location.origin}/install.ps1 | iex`;
      }
      winQuickInstall?.classList.remove('hidden');
      winSmartScreenTip?.classList.remove('hidden');
      btnPortableDl?.classList.remove('hidden');
    }
    if (copyWinPsBtn) {
      copyWinPsBtn.addEventListener('click', async () => {
        const cmd = winPsCmdEl?.textContent || `irm ${window.location.origin}/install.ps1 | iex`;
        try {
          await navigator.clipboard.writeText(cmd);
        } catch {
          const ta = document.createElement('textarea');
          ta.value = cmd;
          document.body.appendChild(ta);
          ta.select();
          document.execCommand?.('copy');
          ta.remove();
        }
        copyWinPsBtn.textContent = 'Copied';
        setTimeout(() => { copyWinPsBtn.textContent = 'Copy'; }, 1500);
      });
    }
    const copyMacFixBtn = $('btnCopyMacFix');
    if (copyMacFixBtn) {
      copyMacFixBtn.addEventListener('click', async () => {
        const cmd = $('macFixCmd')?.textContent || 'xattr -cr /Applications/Duo.app && open -a Duo';
        try {
          await navigator.clipboard.writeText(cmd);
        } catch {
          const ta = document.createElement('textarea');
          ta.value = cmd;
          document.body.appendChild(ta);
          ta.select();
          document.execCommand?.('copy');
          ta.remove();
        }
        copyMacFixBtn.textContent = 'Copied';
        setTimeout(() => { copyMacFixBtn.textContent = 'Copy'; }, 1500);
      });
    }
    const btnPrimaryDl = $('btnDownloadPrimary');
    const linkAltDl = $('linkDownloadAlt');
    const linkApkDl = $('linkDownloadApk');
    const linkAllRel = $('linkAllReleases');

    function applyDownloadLinks(downloads) {
      if (!btnPrimaryDl || !linkAltDl || !downloads) return;
      if (isAndroid) {
        btnPrimaryDl.href = downloads.apkUrl || linkApkDl?.href || '';
        btnPrimaryDl.textContent = 'Download for Android (.apk)';
        linkAltDl.href = downloads.winUrl;
        linkAltDl.textContent = 'Windows (.exe)';
        if (linkApkDl) {
          linkApkDl.href = downloads.macUrl;
          linkApkDl.textContent = 'macOS (.dmg)';
        }
      } else if (isWindowsVisitor) {
        btnPrimaryDl.classList.remove('btn-tonal');
        btnPrimaryDl.classList.add('btn-primary');
        btnPrimaryDl.href = downloads.winUrl;
        btnPrimaryDl.textContent = 'Download for Windows — 1-Click Installer (.exe)';
        if (btnPortableDl) {
          btnPortableDl.href = downloads.winPortableUrl || '/win-portable';
          btnPortableDl.classList.remove('hidden');
        }
        linkAltDl.href = downloads.macUrl;
        linkAltDl.textContent = 'macOS (.dmg)';
        if (linkApkDl && downloads.apkUrl) {
          linkApkDl.href = downloads.apkUrl;
          linkApkDl.textContent = 'Android (.apk)';
        }
      } else {
        if (isMacDesktopVisitor) {
          btnPrimaryDl.classList.remove('btn-tonal');
          btnPrimaryDl.classList.add('btn-primary');
        }
        btnPrimaryDl.href = downloads.macUrl;
        btnPrimaryDl.textContent = 'Download for macOS (.dmg)';
        linkAltDl.href = downloads.winUrl;
        linkAltDl.textContent = 'Windows (.exe)';
        if (linkApkDl && downloads.apkUrl) {
          linkApkDl.href = downloads.apkUrl;
          linkApkDl.textContent = 'Android (.apk)';
        }
      }
      if (linkAllRel && downloads.releasesUrl) {
        linkAllRel.href = downloads.releasesUrl;
      }
    }

    if (btnPrimaryDl && linkAltDl) {
      applyDownloadLinks({
        macUrl: btnPrimaryDl.href,
        winUrl: linkAltDl.href,
        winPortableUrl: btnPortableDl?.href || '/win-portable',
        apkUrl: linkApkDl?.href || '',
        releasesUrl: linkAllRel?.href || '',
      });
    }

    // Register minimal Service Worker + wire 1-tap Chrome Android PWA install prompt.
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
    let deferredInstallPrompt = null;
    const installPwaBtn = $('btnInstallPwa');
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredInstallPrompt = e;
      installPwaBtn?.classList.remove('hidden');
    });
    installPwaBtn?.addEventListener('click', async () => {
      if (!deferredInstallPrompt) return;
      deferredInstallPrompt.prompt();
      try { await deferredInstallPrompt.userChoice; } catch { /* noop */ }
      deferredInstallPrompt = null;
      installPwaBtn.classList.add('hidden');
    });

    fetch('/api/info')
      .then((res) => (res.ok ? res.json() : null))
      .then((info) => {
        if (desktopLink && info && info.desktopPreview) {
          desktopLink.classList.remove('hidden');
        }
        if (info && info.downloads) {
          applyDownloadLinks(info.downloads);
        }
      })
      .catch(() => {});

    bindUI();
    renderMobSubUI();
    Promise.all([refreshMobBillingConfig(), verifyStoredMobLicense()]).finally(() => {
      if (
        !didShowStartupMobPopup &&
        mobBillingCfg.loaded &&
        mobBillingCfg.billingEnabled &&
        !mobSub.isPro &&
        !idFromUrl
      ) {
        didShowStartupMobPopup = true;
        openMobSubModal();
      }
    });
    bindTouchGestures();
    bindSoftKeyboardBridge();
    connectSocket();
    updateStageUI();
  }

  init();
})();
