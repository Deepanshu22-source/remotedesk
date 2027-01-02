(function bootstrapApp() {
  const $ = (id) => document.getElementById(id);
  const SAVED_DEVICES_KEY = 'remotedesk.recentDevices.v1';

  let appInfo = null;
  let settings = null;
  let socket = null;
  let hostSession = null;
  let controllerSession = null;

  let allSources = [];
  let sourceFilterKind = 'screen';
  let selectedSource = null;
  let currentMobileUrl = '';
  let lastHostSavedFile = '';
  let lastControllerSavedFile = '';
  let didAutoStartHosting = false;
  let updateDismissedVersion = '';
  let currentUpdaterState = null;
  const BILLING_ENABLED_CACHE_KEY = 'duo.billingEnabled.cached.v1';
  let selectedSubPlan = 'yearly';
  let activeCheckoutSessionId = '';
  let didShowStartupSubPopup = false;
  let billingConfig = {
    loaded: false,
    billingEnabled: localStorage.getItem(BILLING_ENABLED_CACHE_KEY) === 'true',
    monthlyLabel: '₹199',
    monthlyBadge: '30-Day Pass',
    yearlyLabel: '₹1,000',
    yearlyBadge: 'Save 58%',
    yearlyMeta: 'Just ₹83/mo · 365 Days',
    freeSessionMinutes: 5,
    maxDevicesPerLicense: 1,
  };
  let subscriptionState = {
    isPro: false,
    planId: '',
    planName: 'Free Starter',
    expiresAt: 0,
    daysRemaining: 0,
    licenseKey: '',
  };

  function hasProAccess() {
    return Boolean(!billingConfig.billingEnabled || subscriptionState.isPro);
  }

  function applyBillingPublicConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return;
    billingConfig.loaded = true;
    billingConfig.billingEnabled = cfg.billingEnabled !== false;
    try {
      localStorage.setItem(BILLING_ENABLED_CACHE_KEY, String(billingConfig.billingEnabled));
    } catch {
      // ignore
    }
    billingConfig.freeSessionMinutes = Number(cfg.freeSessionMinutes ?? 5);
    billingConfig.maxDevicesPerLicense = Number(cfg.maxDevicesPerLicense || 1);
    const monthly = (cfg.plans || []).find((p) => p.id === 'monthly');
    const yearly = (cfg.plans || []).find((p) => p.id === 'yearly');
    if (monthly) {
      billingConfig.monthlyLabel = monthly.priceLabel || `₹${monthly.amountInr}`;
      billingConfig.monthlyBadge = monthly.badge || `${monthly.durationDays}-Day Pass`;
    }
    if (yearly) {
      billingConfig.yearlyLabel = yearly.priceLabel || `₹${yearly.amountInr}`;
      billingConfig.yearlyBadge = yearly.badge || 'Best Value';
      billingConfig.yearlyMeta = `Just ${yearly.perMonthLabel || '₹83'}/mo · ${yearly.durationDays || 365} Days`;
    }
    if (!billingConfig.billingEnabled) {
      $('subscriptionModal')?.classList.add('hidden');
    }
    renderSubscriptionUI();
  }

  async function refreshBillingConfigFromServer() {
    const baseUrl = String(settings?.signalingUrl || '').replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(baseUrl)) return;
    try {
      const res = await fetch(`${baseUrl}/api/billing/plans`);
      if (res.ok) {
        const cfg = await res.json();
        applyBillingPublicConfig(cfg);
      }
    } catch {
      // ignore offline error
    }
  }

  function parseLicensePreview(rawKey) {
    if (typeof rawKey !== 'string' || !rawKey.startsWith('DUO1.')) return null;
    const parts = rawKey.trim().split('.');
    if (parts.length !== 3) return null;
    try {
      const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
      const payload = JSON.parse(atob(b64 + pad));
      const expMs = Number(payload?.exp) * 1000;
      if (!Number.isFinite(expMs) || expMs <= Date.now()) return null;
      const planId = payload.p === 'yearly' ? 'yearly' : 'monthly';
      return {
        isPro: true,
        planId,
        planName: planId === 'yearly' ? 'Duo Pro Yearly' : 'Duo Pro Monthly',
        expiresAt: expMs,
        daysRemaining: Math.max(1, Math.ceil((expMs - Date.now()) / 86400000)),
        licenseKey: rawKey.trim(),
      };
    } catch {
      return null;
    }
  }

  function renderSubscriptionUI() {
    const pill = $('btnPlanBadge');
    if (pill) {
      if (!billingConfig.loaded || !billingConfig.billingEnabled) {
        pill.classList.add('hidden');
      } else {
        pill.classList.remove('hidden');
        if (subscriptionState.isPro) {
          pill.className = 'plan-pill pro';
          pill.textContent = `PRO · ${subscriptionState.daysRemaining}d`;
        } else {
          pill.className = 'plan-pill free';
          pill.textContent = 'Free · Upgrade';
        }
      }
    }

    if ($('subMonthlyTag')) $('subMonthlyTag').textContent = billingConfig.monthlyBadge;
    if ($('subMonthlyPrice')) $('subMonthlyPrice').textContent = billingConfig.monthlyLabel;
    if ($('subYearlyTag')) $('subYearlyTag').textContent = billingConfig.yearlyBadge;
    if ($('subYearlyPrice')) $('subYearlyPrice').textContent = billingConfig.yearlyLabel;
    if ($('subYearlyMeta')) $('subYearlyMeta').textContent = billingConfig.yearlyMeta;
    if ($('subDeviceLimitPerk')) {
      const d = billingConfig.maxDevicesPerLicense || 1;
      $('subDeviceLimitPerk').innerHTML = `<strong>${d === 1 ? '1-Device' : `${d}-Device`} Pro Lock</strong> (transferable anytime via <em>Deactivate This Device</em>)`;
    }

    const sTitle = $('lblSettingsPlanTitle');
    const sDesc = $('lblSettingsPlanDesc');
    const sBtn = $('btnSettingsOpenSubModal');
    if (sTitle && sDesc && sBtn) {
      if (!billingConfig.billingEnabled) {
        sTitle.textContent = 'Duo — All Features Free';
        sDesc.textContent = 'Unlimited remote sessions, unattended access, file transfer & two-way voice are currently free for all users.';
        sBtn.classList.add('hidden');
      } else if (subscriptionState.isPro) {
        sBtn.classList.remove('hidden');
        const expText = subscriptionState.expiresAt
          ? new Date(subscriptionState.expiresAt).toLocaleDateString()
          : '';
        sTitle.textContent = `${subscriptionState.planName} (Active)`;
        sDesc.textContent = `Valid through ${expText} (${subscriptionState.daysRemaining} days remaining). Unlimited sessions, unattended access, file transfer & voice unlocked.`;
        sBtn.textContent = 'Manage License';
        sBtn.className = 'btn btn-tonal btn-sm';
      } else {
        sBtn.classList.remove('hidden');
        sTitle.textContent = 'Duo Free Plan';
        const mins = billingConfig.freeSessionMinutes;
        sDesc.textContent = `Includes screen sharing${mins > 0 ? ` and ${mins}-minute test control sessions` : ''}. Upgrade for unlimited sessions, unattended access, file transfer & voice.`;
        sBtn.textContent = 'Upgrade to Pro';
        sBtn.className = 'btn btn-primary btn-sm';
      }
    }

    $('subActivePanel')?.classList.toggle('hidden', !subscriptionState.isPro);
    $('subUpgradePanel')?.classList.toggle('hidden', subscriptionState.isPro);
    if (subscriptionState.isPro) {
      if ($('subModalTitle')) $('subModalTitle').textContent = 'Duo Pro Subscription';
      if ($('subActivePlanName')) $('subActivePlanName').textContent = subscriptionState.planName;
      if ($('subActiveExpiry')) {
        const expStr = subscriptionState.expiresAt
          ? new Date(subscriptionState.expiresAt).toLocaleDateString()
          : '';
        const dMax = billingConfig.maxDevicesPerLicense || 1;
        $('subActiveExpiry').textContent = `Active until ${expStr} (${subscriptionState.daysRemaining} days remaining) · Locked to this device (1/${dMax}). Click "Deactivate This Device" below to move your license to another computer.`;
      }
      if ($('subActiveKeyPreview')) {
        $('subActiveKeyPreview').textContent = subscriptionState.licenseKey;
      }
      if ($('btnContinueFree')) $('btnContinueFree').textContent = 'Done';
    } else {
      if ($('subModalTitle')) $('subModalTitle').textContent = 'Upgrade to Duo Pro';
      if ($('btnContinueFree')) {
        const mins = billingConfig.freeSessionMinutes;
        $('btnContinueFree').textContent =
          mins > 0
            ? `Continue with Free Plan (Share Screen + ${mins}-Min Test)`
            : 'Continue with Free Plan';
      }
    }

    $('btnPlanMonthly')?.classList.toggle('selected', selectedSubPlan === 'monthly');
    $('btnPlanYearly')?.classList.toggle('selected', selectedSubPlan === 'yearly');
    const subBtn = $('btnSubscribeNow');
    if (subBtn) {
      subBtn.textContent =
        selectedSubPlan === 'monthly'
          ? `Subscribe with UPI / Card — ${billingConfig.monthlyLabel} / month`
          : `Subscribe with UPI / Card — ${billingConfig.yearlyLabel} / year`;
    }
  }

  function setSubModalStatus(text, kind = '') {
    const el = $('subModalStatus');
    if (!el) return;
    if (!text) {
      el.textContent = '';
      el.classList.add('hidden');
      return;
    }
    el.className = `sub-status-note${kind ? ` ${kind}` : ''}`;
    el.textContent = text;
    el.classList.remove('hidden');
  }

  function openSubscriptionModal(reasonText = '') {
    if (!billingConfig.billingEnabled) return;
    const modal = $('subscriptionModal');
    if (!modal) return;
    const reasonEl = $('subModalReason');
    if (reasonEl) {
      if (reasonText) {
        reasonEl.textContent = reasonText;
        reasonEl.classList.remove('hidden');
      } else {
        reasonEl.textContent = '';
        reasonEl.classList.add('hidden');
      }
    }
    setSubModalStatus('');
    renderSubscriptionUI();
    modal.classList.remove('hidden');
  }

  async function applyVerifiedLicense(data, rawInput = '') {
    const key = String(data?.licenseKey || rawInput || '').trim();
    if (!data?.valid && !data?.ok) return false;
    subscriptionState = {
      isPro: true,
      planId: data.planId || 'yearly',
      planName: data.planName || 'Duo Pro',
      expiresAt: Number(data.expiresAt) || 0,
      daysRemaining: Number(data.daysRemaining) || 30,
      licenseKey: key,
    };
    settings = await window.remoteDesk.saveSettings({ licenseKey: key });
    renderSubscriptionUI();
    if (hostSession?.getState().isHosting && socket?.connected) {
      hostSession.updateUnattended({
        enabled: $('chkUnattendedEnabled').checked,
        password: $('inputUnattendedPassword').value,
      }).catch(() => {});
    }
    return true;
  }

  function getDeviceBindMeta() {
    return {
      installToken: settings?.installId || '',
      deviceId: hostSession?.getState().deviceId || settings?.deviceId || '',
      deviceName: settings?.displayName || appInfo?.hostname || 'Duo Desktop',
      platform: appInfo?.platform || 'unknown',
    };
  }

  async function verifySavedLicenseWithServer() {
    const key = String(settings?.licenseKey || '').trim();
    if (!key) {
      subscriptionState = {
        isPro: false,
        planId: '',
        planName: 'Free Starter',
        expiresAt: 0,
        daysRemaining: 0,
        licenseKey: '',
      };
      renderSubscriptionUI();
      return false;
    }
    const baseUrl = String(settings?.signalingUrl || '').replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(baseUrl)) return subscriptionState.isPro;
    try {
      const res = await fetch(`${baseUrl}/api/billing/verify-license`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ licenseKey: key, ...getDeviceBindMeta() }),
      });
      const data = await res.json();
      if (data?.valid) {
        await applyVerifiedLicense(data, key);
        return true;
      }
      subscriptionState = {
        isPro: false,
        planId: '',
        planName: 'Free Starter',
        expiresAt: 0,
        daysRemaining: 0,
        licenseKey: '',
      };
      renderSubscriptionUI();
      return false;
    } catch {
      return subscriptionState.isPro;
    }
  }

  function shortcutLabel(kind) {
    const isMac = appInfo?.platform === 'darwin';
    if (kind === 'pause') return isMac ? '⌘⇧P' : 'Ctrl+Shift+P';
    return isMac ? '⌘⇧Esc' : 'Ctrl+Shift+Esc';
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }

  function formatDeviceId(raw) {
    const digits = String(raw || '').replace(/\D/g, '').slice(0, 9);
    if (digits.length <= 3) return digits;
    if (digits.length <= 6) return `${digits.slice(0, 3)}-${digits.slice(3)}`;
    return `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}`;
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function addLog(message) {
    const logEl = $('hostLog');
    if (!logEl) return;
    const row = document.createElement('div');
    row.className = 'log-entry';
    const time = new Date().toLocaleTimeString([], { hour12: false });
    row.innerHTML = `<span>[${time}]</span> <strong>${escapeHtml(message)}</strong>`;
    logEl.prepend(row);
    while (logEl.children.length > 50) {
      logEl.removeChild(logEl.lastChild);
    }
  }

  // Saved / Recent remote devices (localStorage)
  function loadSavedDevices() {
    try {
      const parsed = JSON.parse(localStorage.getItem(SAVED_DEVICES_KEY) || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function saveDevicesList(list) {
    try {
      localStorage.setItem(SAVED_DEVICES_KEY, JSON.stringify(list.slice(0, 20)));
    } catch {
      // ignore
    }
  }

  function upsertSavedDevice(deviceId, nickname) {
    const normalized = formatDeviceId(deviceId);
    if (!/^\d{3}-\d{3}-\d{3}$/.test(normalized)) return;
    const list = loadSavedDevices();
    const existing = list.find((d) => d.id === normalized);
    if (existing) {
      if (nickname) existing.name = nickname;
      existing.lastUsed = Date.now();
    } else {
      list.unshift({
        id: normalized,
        name: nickname || `Computer ${normalized.slice(-3)}`,
        lastUsed: Date.now(),
      });
    }
    list.sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0));
    saveDevicesList(list);
    renderSavedDevices();
  }

  function renderSavedDevices() {
    const container = $('savedDevicesList');
    if (!container) return;
    const list = loadSavedDevices();
    container.innerHTML = '';

    if (list.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = 'No saved devices yet. Connect to a computer or click "+ Add device".';
      container.appendChild(empty);
      return;
    }

    for (const dev of list) {
      const row = document.createElement('div');
      row.className = 'device-row';
      row.innerHTML = `
        <div class="device-row-main">
          <span class="device-row-name">${escapeHtml(dev.name)}</span>
          <span class="device-row-id">${escapeHtml(dev.id)}</span>
        </div>
        <div class="inline-actions">
          <button type="button" class="btn btn-primary btn-sm" data-connect="${escapeHtml(dev.id)}">Connect</button>
          <button type="button" class="btn btn-text btn-sm" data-remove="${escapeHtml(dev.id)}">Remove</button>
        </div>
      `;
      row.querySelector('[data-connect]').addEventListener('click', () => {
        $('inputTargetId').value = dev.id;
        switchView('support');
        $('inputTargetPin').focus();
      });
      row.querySelector('[data-remove]').addEventListener('click', () => {
        saveDevicesList(loadSavedDevices().filter((d) => d.id !== dev.id));
        renderSavedDevices();
      });
      container.appendChild(row);
    }
  }

  function switchView(viewName) {
    const views = {
      access: ['navAccess', 'viewAccess'],
      support: ['navSupport', 'viewSupport'],
      settings: ['navSettings', 'viewSettings'],
      guide: ['navGuide', 'viewGuide'],
    };
    for (const [key, [navId, pageId]] of Object.entries(views)) {
      const active = key === viewName;
      $(navId)?.classList.toggle('active', active);
      $(pageId)?.classList.toggle('active', active);
    }
  }

  function syncGuideUrls(rawBaseUrl) {
    const clean = String(rawBaseUrl || 'https://remotedesk-signal-server.onrender.com').replace(/\/+$/, '');
    if ($('deskGuideMacCmd')) {
      $('deskGuideMacCmd').textContent = `curl -fsSL ${clean}/install.sh | bash`;
    }
    if ($('deskGuideWinCmd')) {
      $('deskGuideWinCmd').textContent = `irm ${clean}/install.ps1 | iex`;
    }
  }

  async function populateAudioDevices() {
    const select = $('selectAudioSource');
    const saved = settings?.audioSource || 'loopback';
    select.innerHTML = '';
    const optLoop = document.createElement('option');
    optLoop.value = 'loopback';
    optLoop.textContent = 'System Audio (Auto Loopback)';
    select.appendChild(optLoop);
    const optMute = document.createElement('option');
    optMute.value = 'none';
    optMute.textContent = 'Muted (No Audio)';
    select.appendChild(optMute);
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      for (const d of devices) {
        if (d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default') {
          const opt = document.createElement('option');
          opt.value = `device:${d.deviceId}`;
          opt.textContent = d.label || `Audio Input (${d.deviceId.slice(0, 6)})`;
          select.appendChild(opt);
        }
      }
    } catch {
      // ignore
    }
    const exists = Array.from(select.options).some((o) => o.value === saved);
    select.value = exists ? saved : 'loopback';
  }

  async function refreshMobileQr() {
    try {
      const deviceId = hostSession?.getState().deviceId || settings?.deviceId || '';
      const info = await window.remoteDesk.getMobileInfo({
        signalingUrl: settings?.signalingUrl,
        deviceId,
      });
      currentMobileUrl = info.mobileUrl || '';
      $('mobileUrlText').textContent = currentMobileUrl;
      const img = $('mobileQrImg');
      if (info.qrDataUrl) {
        img.src = info.qrDataUrl;
        img.classList.remove('hidden');
      } else {
        img.classList.add('hidden');
      }
    } catch {
      // ignore
    }
  }

  function getIceServers() {
    const servers = [];
    if (settings?.stunUrl) {
      servers.push({ urls: settings.stunUrl });
    } else {
      servers.push({ urls: 'stun:stun.l.google.com:19302' });
    }
    if (settings?.turnUrl) {
      const turn = { urls: settings.turnUrl };
      if (settings.turnUsername) turn.username = settings.turnUsername;
      if (settings.turnCredential) turn.credential = settings.turnCredential;
      servers.push(turn);
    }
    return servers;
  }

  function setServerStatus(online, label) {
    const pill = $('serverStatusPill');
    pill.classList.toggle('online', online);
    pill.classList.toggle('offline', !online);
    $('serverStatusText').textContent = label || (online ? 'Online' : 'Offline');
  }

  async function refreshTurnRelayStatus(baseUrl) {
    const el = $('turnRelayStatusHint');
    if (!el || !baseUrl) return;
    try {
      const apiUrl = `${String(baseUrl).replace(/\/+$/, '')}/api/info`;
      const res = await fetch(apiUrl);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const info = await res.json();
      const provider = info?.turnProvider || 'stun-only';
      const labels = {
        cloudflare: 'Relay status: Cloudflare TURN active (global 4G/5G ready)',
        metered: 'Relay status: Metered TURN active (global 4G/5G ready)',
        'coturn-hmac': 'Relay status: Self-hosted Coturn (HMAC) active',
        'static-turn': 'Relay status: Static TURN relay active',
        'stun-only': 'Relay status: STUN-only (set CLOUDFLARE_TURN_KEY_ID on server for 4G/5G)',
      };
      el.textContent = labels[provider] || `Relay status: ${provider}`;
    } catch {
      el.textContent = 'Relay status: Unavailable (server offline)';
    }
  }

  async function refreshPermissions() {
    const status = await window.remoteDesk.getPermissions();
    if (status.platform !== 'darwin') {
      $('permissionBanner').classList.add('hidden');
      return;
    }
    const missing = [];
    if (status.screen !== 'granted') missing.push(`Screen Recording (${status.screen})`);
    if (!status.accessibility) missing.push('Accessibility');

    if (missing.length > 0) {
      $('permissionDetails').textContent = `Missing: ${missing.join(', ')}. Open System Settings to allow access.`;
      $('permissionBanner').classList.remove('hidden');
    } else {
      $('permissionBanner').classList.add('hidden');
    }
  }

  function updateSelectedSourceSummary() {
    const label = selectedSource
      ? `${selectedSource.name}${selectedSource.kind === 'window' ? ' (View Only)' : ''}`
      : 'None selected';
    $('selectedSourceSummary').textContent = label;
  }

  async function refreshSources() {
    try {
      allSources = await window.remoteDesk.listSources();
      if (!selectedSource) {
        selectedSource = allSources.find((s) => s.kind === 'screen') || allSources[0] || null;
      } else {
        const refreshed = allSources.find((s) => s.id === selectedSource.id);
        selectedSource = refreshed || allSources.find((s) => s.kind === sourceFilterKind) || allSources[0] || null;
      }
      if (selectedSource) {
        await window.remoteDesk.selectSource(selectedSource);
      }
      updateSelectedSourceSummary();
      renderSourceGrid();
    } catch (err) {
      addLog(`Could not list capture sources: ${err.message}`);
    }
  }

  function makePlaceholderThumb(name, bounds) {
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 180;
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = '#181a1f';
    ctx.fillRect(0, 0, 320, 180);

    // Subtle monitor frame
    ctx.strokeStyle = 'rgba(251, 191, 36, 0.45)';
    ctx.lineWidth = 2;
    ctx.strokeRect(24, 18, 272, 134);

    // Stand
    ctx.fillStyle = 'rgba(148, 163, 184, 0.3)';
    ctx.fillRect(142, 152, 36, 8);
    ctx.fillRect(122, 160, 76, 5);

    ctx.fillStyle = '#e8eaed';
    ctx.font = '600 13px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(String(name || 'Display').slice(0, 28), 160, 76);

    ctx.fillStyle = '#fbbf24';
    ctx.font = '500 11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillText('Allow Screen Recording to preview', 160, 98);

    if (bounds?.width && bounds?.height) {
      ctx.fillStyle = '#9aa0a6';
      ctx.font = '10px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      ctx.fillText(`${bounds.width} × ${bounds.height}`, 160, 118);
    }

    return canvas.toDataURL('image/png');
  }

  function renderSourceGrid() {
    const grid = $('sourceGrid');
    grid.innerHTML = '';
    const filtered = allSources.filter((s) => s.kind === sourceFilterKind);

    $('sourceHint').textContent =
      sourceFilterKind === 'screen'
        ? 'Select a display to share. Full control is only allowed for whole-desktop shares when you click Share (View + Control).'
        : 'Single-window sharing is strictly View Only so remote clicks cannot land on other apps.';

    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'field-hint';
      empty.textContent = `No ${sourceFilterKind === 'screen' ? 'screens' : 'windows'} found.`;
      grid.appendChild(empty);
      return;
    }

    for (const src of filtered) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = `source-card${selectedSource?.id === src.id ? ' selected' : ''}`;
      const thumbSrc = src.thumbnail || makePlaceholderThumb(src.name, src.bounds);
      const subText = src.permissionPending
        ? 'Screen Recording needed'
        : src.kind === 'screen' && src.bounds
          ? `${src.bounds.width}×${src.bounds.height}`
          : 'View Only';
      card.innerHTML = `
        <img class="source-thumb" src="${thumbSrc}" alt="${escapeHtml(src.name)}" />
        <div class="source-meta">
          <div class="source-title">${escapeHtml(src.name)}</div>
          <div class="source-sub">${escapeHtml(subText)}</div>
        </div>
      `;
      card.addEventListener('click', async () => {
        selectedSource = src;
        await window.remoteDesk.selectSource(src);
        updateSelectedSourceSummary();
        renderSourceGrid();
      });
      grid.appendChild(card);
    }
  }

  function updateHostUI() {
    const st = hostSession.getState();
    $('hostDeviceId').textContent = st.deviceId || '--- --- ---';
    $('hostPin').textContent = st.pin || '------';
    $('hostCodeArea').classList.toggle('hidden', !st.isHosting);

    $('accessDeviceName').textContent = settings?.displayName || 'This Computer';
    const knownId = st.deviceId || settings?.deviceId || '';
    $('accessDeviceId').textContent = knownId || 'Click Generate Code once to assign an ID';
    const accessBadge = $('accessOnlineBadge');
    accessBadge.textContent = st.isHosting ? (st.sessionActive ? 'In Session' : 'Online') : 'Offline';
    accessBadge.className = `badge ${st.isHosting ? 'badge-live' : 'badge-idle'}`;

    const toggleBtn = $('btnToggleHost');
    toggleBtn.textContent = st.isHosting ? 'Stop Sharing' : 'Generate Code';
    toggleBtn.classList.toggle('btn-danger', st.isHosting);
    toggleBtn.classList.toggle('btn-primary', !st.isHosting);

    const badge = $('hostStateBadge');
    $('btnHostSendFile').disabled = !st.sessionActive;
    if (st.sessionActive) {
      badge.textContent = st.paused ? 'Paused' : 'Sharing Live';
      badge.className = `badge ${st.paused ? 'badge-paused' : 'badge-live'}`;
    } else if (st.isHosting) {
      badge.textContent = 'Waiting for Peer';
      badge.className = 'badge badge-view';
    } else {
      badge.textContent = 'Ready';
      badge.className = 'badge badge-idle';
    }

    updateActiveBanner();
  }

  function updateControllerUI() {
    const st = controllerSession.getState();
    const badge = $('controllerStateBadge');
    const msg = $('controllerStatusMessage');

    if (st.sessionActive) {
      badge.classList.add('hidden');
      $('remoteStage').classList.remove('hidden');
      $('stagePeerName').textContent = st.peerName;
      $('stageControlBadge').textContent = st.allowControl ? 'Full Control' : 'View Only';
      $('stageControlBadge').className = `badge ${st.allowControl ? 'badge-control' : 'badge-view'}`;
      $('hostPausedOverlay').classList.toggle('hidden', !st.hostPaused);
      $('videoViewport').classList.toggle('control-active', st.allowControl && !st.hostPaused);
      $('btnSwapMods').classList.toggle('btn-toggle-active', Boolean(st.swapCtrlMeta));
      const isWinHost = st.hostPlatform === 'win32';
      const isAndroidHost = st.hostPlatform === 'android';
      $('androidNavRow')?.classList.toggle('hidden', !isAndroidHost);
      $('btnSwapMods').classList.toggle('hidden', isAndroidHost);
      $('btnSpecialCombo').textContent = isWinHost ? 'Task Mgr' : 'Spotlight';
      $('btnSendSuper').textContent = isWinHost ? '⊞ Win' : '⌘ Cmd';

      const audioBtn = $('btnToggleAudio');
      audioBtn.textContent = st.audioMuted ? 'Speaker Muted' : 'Speaker On';
      audioBtn.classList.toggle('btn-toggle-active', !st.audioMuted);

      const micBtn = $('btnToggleControllerMic');
      micBtn.textContent = st.micEnabled ? 'Mic On (Live)' : 'Mic Off';
      micBtn.classList.toggle('btn-mic-live', Boolean(st.micEnabled));

      const hostAudioLive = Boolean((st.remoteHasSystemAudio && !st.hostSystemAudioMuted) || st.hostMicEnabled);
      const fabSpeaker = $('btnStageFabSpeaker');
      if (fabSpeaker) {
        fabSpeaker.classList.toggle('active', !st.audioMuted);
        fabSpeaker.classList.toggle('has-activity', Boolean(st.audioMuted && hostAudioLive));
        fabSpeaker.title = st.audioMuted ? 'Unmute speaker' : 'Mute speaker';
        fabSpeaker.innerHTML = st.audioMuted
          ? '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><line x1="23" y1="9" x2="17" y2="15"></line><line x1="17" y1="9" x2="23" y2="15"></line></svg>'
          : '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path><path d="M19.07 4.93a10 10 0 0 1 0 14.14"></path></svg>';
      }
      const fabMic = $('btnStageFabMic');
      if (fabMic) {
        fabMic.classList.toggle('mic-live', Boolean(st.micEnabled));
        fabMic.title = st.micEnabled ? 'Turn mic off' : 'Turn mic on';
        fabMic.innerHTML = st.micEnabled
          ? '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"></path><path d="M19 10v2a7 7 0 0 1-14 0v-2"></path><line x1="12" y1="19" x2="12" y2="23"></line><line x1="8" y1="23" x2="16" y2="23"></line></svg>'
          : '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="1" y1="1" x2="23" y2="23"></line><path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6"></path><path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2a7 7 0 0 1-.11 1.23"></path><line x1="12" y1="19" x2="12" y2="23"></line><line x1="8" y1="23" x2="16" y2="23"></line></svg>';
      }

      const audioHint = $('stageAudioStatusHint');
      if (audioHint) {
        const notes = [];
        if (st.hostMicEnabled) notes.push('Host mic is ON');
        if (st.hostSpeakerMuted) notes.push('Host speaker is muted');
        if (!st.remoteHasSystemAudio) notes.push('No system audio captured');
        else if (st.hostSystemAudioMuted) notes.push('Host sound is muted');
        audioHint.textContent = notes.join(' · ');
        audioHint.classList.toggle('hidden', notes.length === 0);
      }

      renderRemoteScreensSelect(st.remoteScreens, st.activeScreenId);
      const qSel = $('selectStreamQuality');
      if (qSel && qSel.value !== (st.qualityPreset || 'auto')) {
        qSel.value = st.qualityPreset || 'auto';
      }
    } else {
      $('remoteStage').classList.add('hidden');
      $('remoteStage').classList.remove('drawer-open');
      if (st.awaitingApproval) {
        badge.textContent = 'Awaiting approval';
        badge.className = 'badge badge-paused';
        badge.classList.remove('hidden');
        $('btnConnect').disabled = true;
        $('btnCancelConnect').classList.remove('hidden');
        msg.className = 'status-message pending';
        msg.textContent = 'Waiting for the host computer to approve your request…';
        msg.classList.remove('hidden');
      } else {
        badge.classList.add('hidden');
        $('btnConnect').disabled = false;
        $('btnCancelConnect').classList.add('hidden');
      }
    }

    updateActiveBanner();
  }

  function renderRemoteScreensSelect(screens, activeId) {
    const sel = $('selectRemoteScreen');
    if (!Array.isArray(screens) || screens.length === 0) {
      sel.classList.add('hidden');
      return;
    }
    sel.classList.remove('hidden');
    sel.innerHTML = '';
    for (const s of screens) {
      const opt = document.createElement('option');
      opt.value = s.id;
      opt.textContent = s.width && s.height ? `${s.name} (${s.width}×${s.height})` : s.name;
      if (s.id === activeId) opt.selected = true;
      sel.appendChild(opt);
    }
  }

  function renderRemoteResolutionSelect(modes, current, hasOriginal) {
    const sel = $('selectRemoteResolution');
    if (!Array.isArray(modes) || modes.length === 0) {
      sel.classList.add('hidden');
      return;
    }
    sel.classList.remove('hidden');
    sel.innerHTML = '';
    for (const m of modes) {
      const opt = document.createElement('option');
      opt.value = `${m.width}x${m.height}@${m.hiDpi ? 1 : 0}`;
      opt.textContent = `${m.width}×${m.height}${m.hiDpi ? ' HiDPI' : ''}`;
      if (current && current.width === m.width && current.height === m.height && Boolean(current.hiDpi) === Boolean(m.hiDpi)) {
        opt.selected = true;
      }
      sel.appendChild(opt);
    }
    if (hasOriginal) {
      const rOpt = document.createElement('option');
      rOpt.value = '__restore__';
      rOpt.textContent = 'Restore Original';
      sel.appendChild(rOpt);
    }
  }

  function updateActiveBanner() {
    const banner = $('activeSessionBanner');
    const h = hostSession.getState();

    if (h.sessionActive) {
      banner.classList.remove('hidden');
      banner.classList.toggle('paused', h.paused);
      $('sessionBannerLabel').textContent = h.paused
        ? `Sharing paused with ${h.peerName}`
        : `Your desktop is shared with ${h.peerName}`;
      $('sessionModeBadge').textContent = h.allowControl ? 'Full Control' : 'View Only';
      $('sessionModeBadge').className = `badge ${h.allowControl ? 'badge-control' : 'badge-view'}`;

      const isWindow = selectedSource?.kind === 'window';
      const soundBtn = $('btnBannerAudioOut');
      if (soundBtn) {
        soundBtn.disabled = !h.hasSystemAudio;
        soundBtn.textContent = !h.hasSystemAudio
          ? 'No Sound'
          : (h.systemAudioMuted ? 'Sound Off' : 'Sound On');
        soundBtn.classList.toggle('btn-toggle-active', Boolean(h.hasSystemAudio && !h.systemAudioMuted && !h.paused));
      }
      const micBtn = $('btnBannerMic');
      if (micBtn) {
        micBtn.textContent = h.micEnabled ? 'Mic On' : 'Mic Off';
        micBtn.classList.toggle('btn-mic-live', Boolean(h.micEnabled));
      }
      const speakerBtn = $('btnBannerSpeaker');
      if (speakerBtn) {
        speakerBtn.textContent = h.speakerMuted ? 'Speaker Off' : (h.peerMicEnabled ? 'Speaker On · Live' : 'Speaker On');
        speakerBtn.classList.toggle('btn-toggle-active', Boolean(!h.speakerMuted && h.peerMicEnabled));
      }
      $('btnBannerToggleControl').classList.toggle('hidden', isWindow);
      $('btnBannerToggleControl').textContent = h.allowControl ? 'Switch to View Only' : 'Enable Control';
      $('btnBannerPause').classList.remove('hidden');
      $('btnBannerPause').textContent = h.paused
        ? `Resume (${shortcutLabel('pause')})`
        : `Pause (${shortcutLabel('pause')})`;
      $('btnBannerDisconnect').textContent = `Stop Sharing (${shortcutLabel('disconnect')})`;
      return;
    }

    banner.classList.add('hidden');
  }

  function connectSignaling(url) {
    if (socket) {
      socket.removeAllListeners();
      socket.disconnect();
    }

    setServerStatus(false, 'Connecting…');
    const connectStartedAt = Date.now();
    let wokeHealth = false;
    const baseUrl = String(url || '').replace(/\/+$/, '');
    const wakingTimer = setTimeout(() => {
      if (socket && !socket.connected) {
        setServerStatus(false, 'Waking server…');
        if (!wokeHealth && /^https?:\/\//i.test(baseUrl)) {
          wokeHealth = true;
          fetch(`${baseUrl}/health`).catch(() => {});
        }
      }
    }, 3500);
    socket = globalThis.io(url, {
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 4000,
    });

    socket.on('connect', () => {
      clearTimeout(wakingTimer);
      setServerStatus(true, 'Online');
      refreshTurnRelayStatus(url);
      if (activeCheckoutSessionId) {
        socket.emit('billing:watch-checkout', { checkoutSessionId: activeCheckoutSessionId });
      }
      refreshBillingConfigFromServer().catch(() => {});
      verifySavedLicenseWithServer().catch(() => {});
      if (!appInfo?.isSmoke && !didAutoStartHosting && settings?.autoStartHosting === 'true' && !hostSession?.getState().isHosting) {
        didAutoStartHosting = true;
        hostSession.startHosting(settings.deviceId).then(async (st) => {
          if (settings.keepAwake !== 'false') {
            await window.remoteDesk.setKeepAwake(true);
          }
          if (st.deviceId && st.deviceId !== settings.deviceId) {
            settings = await window.remoteDesk.saveSettings({ deviceId: st.deviceId });
          }
          updateHostUI();
          refreshMobileQr();
        }).catch((err) => addLog(`Auto-start hosting skipped: ${err.message}`));
      }
      if (appInfo?.isSmoke) {
        socket.emit(
          'host:register',
          { pin: '123456', hostName: 'Smoke Host', platform: appInfo.platform },
          async (ack) => {
            let mobileOk = false;
            try {
              const mobileInfo = await window.remoteDesk.getMobileInfo({
                signalingUrl: settings?.signalingUrl,
                deviceId: ack?.deviceId || '',
              });
              mobileOk = Boolean(
                mobileInfo?.mobileUrl &&
                mobileInfo?.qrDataUrl?.startsWith('data:image/png;base64,') &&
                !mobileInfo.mobileUrl.includes('123456')
              );
            } catch {
              mobileOk = false;
            }
            window.remoteDesk.reportSmokeResult({
              ok: Boolean(
                ack?.ok &&
                mobileOk &&
                typeof window.remoteDesk === 'object' &&
                typeof window.require === 'undefined'
              ),
              deviceId: ack?.deviceId || '',
              mobileOk,
              hasPreloadBridge: typeof window.remoteDesk === 'object',
              hasNodeRequire: typeof window.require !== 'undefined',
            });
          }
        );
      }
    });

    socket.on('disconnect', () => {
      setServerStatus(false, 'Offline');
      const el = $('turnRelayStatusHint');
      if (el) el.textContent = 'Relay status: Offline';
    });
    socket.on('billing:config-updated', (cfg) => {
      applyBillingPublicConfig(cfg);
    });
    socket.on('billing:activated', async (data) => {
      if (data?.licenseKey) {
        const baseUrl = String(settings?.signalingUrl || '').replace(/\/+$/, '');
        try {
          const bindRes = await fetch(`${baseUrl}/api/billing/verify-license`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ licenseKey: data.licenseKey, ...getDeviceBindMeta() }),
          });
          const bindJson = await bindRes.json();
          if (bindJson?.valid) {
            await applyVerifiedLicense(bindJson, data.licenseKey);
          } else {
            await applyVerifiedLicense({ ...data, valid: true }, data.licenseKey);
          }
        } catch {
          await applyVerifiedLicense({ ...data, valid: true }, data.licenseKey);
        }
        $('subModalReason')?.classList.add('hidden');
        setSubModalStatus('Payment verified! Duo Pro is now locked to this computer.', 'ok');
        addLog(`Activated ${data.planName || 'Duo Pro'} subscription.`);
      }
    });
    socket.on('connect_error', () => {
      const stillWaking = Date.now() - connectStartedAt < 45_000;
      setServerStatus(false, stillWaking ? 'Waking server…' : 'Unreachable');
      const el = $('turnRelayStatusHint');
      if (el) el.textContent = stillWaking ? 'Relay status: Waking cloud server…' : 'Relay status: Server unreachable';
    });

    if (hostSession) hostSession.setSocket(socket);
    if (controllerSession) controllerSession.setSocket(socket);
  }

  async function startHostingNow() {
    const st = await hostSession.startHosting(settings.deviceId);
    if (settings.keepAwake !== 'false') {
      await window.remoteDesk.setKeepAwake(true);
    }
    if (st.deviceId && st.deviceId !== settings.deviceId) {
      settings = await window.remoteDesk.saveSettings({ deviceId: st.deviceId });
    }
    updateHostUI();
    refreshMobileQr();
  }

  function openMacPermModal(hintText = '') {
    const modal = $('macPermModal');
    const hint = $('macPermModalHint');
    if (hint) {
      if (hintText) {
        hint.textContent = hintText;
        hint.classList.remove('hidden');
      } else {
        hint.textContent = '';
        hint.classList.add('hidden');
      }
    }
    modal?.classList.remove('hidden');
  }

  function bindUI() {
    // Subscription Modal & Plan Badge
    $('btnPlanBadge')?.addEventListener('click', () => openSubscriptionModal());
    $('btnSettingsOpenSubModal')?.addEventListener('click', () => openSubscriptionModal());
    $('btnDismissSubTop')?.addEventListener('click', () => $('subscriptionModal')?.classList.add('hidden'));
    $('btnContinueFree')?.addEventListener('click', () => $('subscriptionModal')?.classList.add('hidden'));
    $('btnPlanMonthly')?.addEventListener('click', () => {
      selectedSubPlan = 'monthly';
      renderSubscriptionUI();
    });
    $('btnPlanYearly')?.addEventListener('click', () => {
      selectedSubPlan = 'yearly';
      renderSubscriptionUI();
    });
    $('btnSubscribeNow')?.addEventListener('click', async () => {
      const baseUrl = String(settings?.signalingUrl || '').replace(/\/+$/, '');
      if (!/^https?:\/\//i.test(baseUrl)) {
        setSubModalStatus('Configure a valid Signaling Server URL in Settings first.', 'err');
        return;
      }
      const randBytes = new Uint8Array(12);
      crypto.getRandomValues(randBytes);
      activeCheckoutSessionId =
        'cs_' + Array.from(randBytes, (b) => b.toString(16).padStart(2, '0')).join('');
      if (socket?.connected) {
        socket.emit('billing:watch-checkout', { checkoutSessionId: activeCheckoutSessionId });
      }
      const knownDeviceId = hostSession?.getState().deviceId || settings?.deviceId || '';
      const checkoutUrl = `${baseUrl}/checkout?plan=${encodeURIComponent(selectedSubPlan)}&cs=${encodeURIComponent(activeCheckoutSessionId)}&deviceId=${encodeURIComponent(knownDeviceId)}`;
      await window.remoteDesk.openExternalUrl(checkoutUrl);
      setSubModalStatus(
        'Opened Cashfree checkout in your browser. Duo will unlock automatically once payment completes (or paste your License Key / Order ID below).',
        ''
      );
    });
    $('subActivateForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const raw = $('inputSubLicense')?.value.trim() || '';
      if (!raw) return;
      const baseUrl = String(settings?.signalingUrl || '').replace(/\/+$/, '');
      setSubModalStatus('Verifying license…');
      try {
        const res = await fetch(`${baseUrl}/api/billing/verify-license`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ licenseKey: raw, ...getDeviceBindMeta() }),
        });
        const data = await res.json();
        if (!res.ok || !data?.valid) {
          setSubModalStatus(data?.error || data?.reason || 'Invalid or expired License Key.', 'err');
          return;
        }
        await applyVerifiedLicense(data, data.licenseKey || raw);
        if ($('inputSubLicense')) $('inputSubLicense').value = '';
        $('subModalReason')?.classList.add('hidden');
        setSubModalStatus(`${data.planName || 'Duo Pro'} activated!`, 'ok');
        addLog(`Activated ${data.planName || 'Duo Pro'}.`);
      } catch (err) {
        setSubModalStatus(`Could not verify license: ${err.message}`, 'err');
      }
    });
    $('subRecoverEmailForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const email = $('inputRecoverEmail')?.value.trim() || '';
      const phone = $('inputRecoverPhone')?.value.trim() || '';
      if (!email || !phone) return;
      const baseUrl = String(settings?.signalingUrl || '').replace(/\/+$/, '');
      setSubModalStatus('Looking up your Duo Pro subscription…');
      try {
        const res = await fetch(`${baseUrl}/api/billing/recover`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, phone, ...getDeviceBindMeta() }),
        });
        const data = await res.json();
        if (!res.ok || !data?.ok || !data?.licenseKey) {
          setSubModalStatus(data?.error || 'Could not recover subscription.', 'err');
          return;
        }
        await applyVerifiedLicense(data, data.licenseKey);
        $('subModalReason')?.classList.add('hidden');
        setSubModalStatus(`${data.planName || 'Duo Pro'} recovered & bound to this computer!`, 'ok');
        addLog(`Recovered ${data.planName || 'Duo Pro'} subscription.`);
      } catch (err) {
        setSubModalStatus(`Recovery failed: ${err.message}`, 'err');
      }
    });
    $('btnCopyActiveLicense')?.addEventListener('click', () => {
      if (subscriptionState.licenseKey) {
        navigator.clipboard.writeText(subscriptionState.licenseKey).catch(() => {});
        setSubModalStatus('Copied License Key to clipboard.', 'ok');
      }
    });
    $('btnClearActiveLicense')?.addEventListener('click', async () => {
      const currentKey = subscriptionState.licenseKey || settings?.licenseKey || '';
      const baseUrl = String(settings?.signalingUrl || '').replace(/\/+$/, '');
      if (currentKey && /^https?:\/\//i.test(baseUrl)) {
        try {
          await fetch(`${baseUrl}/api/billing/deactivate-device`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ licenseKey: currentKey, installToken: settings?.installId || '' }),
          });
        } catch {
          // ignore offline error
        }
      }
      settings = await window.remoteDesk.saveSettings({ licenseKey: '' });
      subscriptionState = {
        isPro: false,
        planId: '',
        planName: 'Free Starter',
        expiresAt: 0,
        daysRemaining: 0,
        licenseKey: '',
      };
      renderSubscriptionUI();
      setSubModalStatus('Deactivated this device. You can now activate your License Key on another device.', 'ok');
    });

    // Left navigation rail
    $('navAccess').addEventListener('click', () => switchView('access'));
    $('navSupport').addEventListener('click', () => switchView('support'));
    $('navSettings').addEventListener('click', () => switchView('settings'));
    $('navGuide')?.addEventListener('click', () => switchView('guide'));
    $('btnOpenGuideInline')?.addEventListener('click', () => switchView('guide'));

    // Built-in Install Guide copy & browser buttons
    $('viewGuide')?.addEventListener('click', (e) => {
      const copyBtn = e.target.closest('button[data-guide-copy]');
      if (!copyBtn) return;
      const targetEl = $(copyBtn.getAttribute('data-guide-copy'));
      if (!targetEl) return;
      navigator.clipboard.writeText(targetEl.textContent.trim()).catch(() => {});
      const prev = copyBtn.textContent;
      copyBtn.textContent = 'Copied!';
      setTimeout(() => {
        copyBtn.textContent = prev;
      }, 1500);
    });
    const flashBtnText = (btn, msg = 'Copied!') => {
      if (!btn) return;
      const prev = btn.textContent;
      btn.textContent = msg;
      setTimeout(() => {
        btn.textContent = prev;
      }, 1600);
    };
    $('btnCopyGuideLink')?.addEventListener('click', (e) => {
      const base = String(settings?.signalingUrl || 'https://remotedesk-signal-server.onrender.com').replace(/\/+$/, '');
      navigator.clipboard.writeText(`${base}/guide`).catch(() => {});
      flashBtnText(e.currentTarget, 'Copied Guide Link!');
    });
    $('btnOpenGuideWeb')?.addEventListener('click', () => {
      const base = String(settings?.signalingUrl || 'https://remotedesk-signal-server.onrender.com').replace(/\/+$/, '');
      window.remoteDesk.openExternalUrl(`${base}/guide`);
    });
    $('btnCopyFriendMac')?.addEventListener('click', (e) => {
      const base = String(settings?.signalingUrl || 'https://remotedesk-signal-server.onrender.com').replace(/\/+$/, '');
      const text = [
        'Install Duo on your Mac (takes 15 seconds):',
        '1. Press Cmd + Space, type Terminal, and press Enter.',
        '2. Paste this command and press Enter:',
        `curl -fsSL ${base}/install.sh | bash`,
        '3. Allow Screen Recording & Accessibility, click "Generate Code" in Duo, and send me your 9-digit Access ID and 6-digit PIN.',
        `Full guide: ${base}/guide`,
      ].join('\n');
      navigator.clipboard.writeText(text).catch(() => {});
      flashBtnText(e.currentTarget, 'Copied Mac Steps!');
    });
    $('btnCopyFriendWin')?.addEventListener('click', (e) => {
      const base = String(settings?.signalingUrl || 'https://remotedesk-signal-server.onrender.com').replace(/\/+$/, '');
      const text = [
        'Install Duo on your Windows PC (takes 15 seconds):',
        '1. Press Win + X and click Terminal (or PowerShell).',
        '2. Paste this command and press Enter:',
        `irm ${base}/install.ps1 | iex`,
        '3. Once Duo opens, click "Generate Code" and send me your 9-digit Access ID and 6-digit PIN.',
        `Full guide: ${base}/guide`,
      ].join('\n');
      navigator.clipboard.writeText(text).catch(() => {});
      flashBtnText(e.currentTarget, 'Copied Windows Steps!');
    });

    // Source Picker Modal
    $('btnChangeSource').addEventListener('click', () => {
      refreshSources();
      $('sourcePickerModal').classList.remove('hidden');
    });
    $('btnCloseSourcePicker').addEventListener('click', () => $('sourcePickerModal').classList.add('hidden'));
    $('filterScreens').addEventListener('click', () => {
      sourceFilterKind = 'screen';
      $('filterScreens').classList.add('active');
      $('filterWindows').classList.remove('active');
      renderSourceGrid();
    });
    $('filterWindows').addEventListener('click', () => {
      sourceFilterKind = 'window';
      $('filterWindows').classList.add('active');
      $('filterScreens').classList.remove('active');
      renderSourceGrid();
    });
    $('btnRefreshSources').addEventListener('click', refreshSources);

    // Phone QR Modal
    $('btnOpenQrModal').addEventListener('click', async () => {
      await refreshMobileQr();
      $('qrModal').classList.remove('hidden');
    });
    $('btnCloseQrModal').addEventListener('click', () => $('qrModal').classList.add('hidden'));
    $('btnCopyMobileUrl').addEventListener('click', () => {
      if (currentMobileUrl) navigator.clipboard.writeText(currentMobileUrl).catch(() => {});
    });

    // Permissions
    $('btnResetMacPerms')?.addEventListener('click', async () => {
      const cur = await window.remoteDesk.getPermissions();
      const missingScreen = cur.screen !== 'granted';
      const missingAccess = !cur.accessibility;
      const mode = missingScreen && missingAccess ? 'all' : missingAccess ? 'accessibility' : 'screen';
      await window.remoteDesk.resetMacPermissions(mode);
      await refreshPermissions();
    });
    $('btnOpenScreenPerm').addEventListener('click', () => window.remoteDesk.openPermissionSettings('screen'));
    $('btnOpenAccessPerm').addEventListener('click', () => window.remoteDesk.openPermissionSettings('accessibility'));
    $('btnRestartAppBanner')?.addEventListener('click', () => window.remoteDesk.relaunchApp());
    $('btnRefreshPerms').addEventListener('click', async () => {
      await window.remoteDesk.checkScreenPermissionLive();
      await refreshPermissions();
      await refreshSources();
    });

    // macOS Permission Modal
    $('btnCloseMacPermModal')?.addEventListener('click', () => $('macPermModal')?.classList.add('hidden'));
    $('btnModalResetScreen')?.addEventListener('click', async () => {
      const cur = await window.remoteDesk.getPermissions();
      await window.remoteDesk.resetMacPermissions(!cur.accessibility ? 'all' : 'screen');
      const hint = $('macPermModalHint');
      if (hint) {
        hint.textContent = 'System Settings opened. Turn Duo ON in Screen Recording (and Accessibility), then click "2. Restart Duo" or "Check Again & Generate Code".';
        hint.classList.remove('hidden');
      }
    });
    $('btnModalRestartApp')?.addEventListener('click', () => window.remoteDesk.relaunchApp());
    $('btnModalRecheckHost')?.addEventListener('click', async () => {
      try {
        const live = await window.remoteDesk.checkScreenPermissionLive();
        await refreshPermissions();
        await refreshSources();
        if (live?.granted) {
          $('macPermModal')?.classList.add('hidden');
          await startHostingNow();
        } else {
          const hint = $('macPermModalHint');
          if (hint) {
            hint.textContent = 'macOS still reports Screen Recording off for this process — click "2. Restart Duo" after enabling the switch.';
            hint.classList.remove('hidden');
          }
        }
      } catch (err) {
        addLog(`Error: ${err.message}`);
      }
    });
    $('btnModalForceHost')?.addEventListener('click', async () => {
      $('macPermModal')?.classList.add('hidden');
      try {
        await startHostingNow();
      } catch (err) {
        addLog(`Error: ${err.message}`);
      }
      updateHostUI();
      refreshMobileQr();
    });

    // Host actions
    $('btnCopyDeviceId').addEventListener('click', () => {
      const id = hostSession.getState().deviceId;
      if (id) navigator.clipboard.writeText(id).catch(() => {});
    });
    $('btnAccessCopyId').addEventListener('click', () => {
      const id = hostSession.getState().deviceId || settings?.deviceId;
      if (id) navigator.clipboard.writeText(id).catch(() => {});
    });
    $('btnCopyPin').addEventListener('click', () => {
      const pin = hostSession.getState().pin;
      if (pin) navigator.clipboard.writeText(pin).catch(() => {});
    });
    $('btnRegeneratePin').addEventListener('click', () => hostSession.regeneratePin());

    $('btnToggleHost').addEventListener('click', async () => {
      try {
        if (hostSession.getState().isHosting) {
          await hostSession.stopHosting();
          await window.remoteDesk.setKeepAwake(false);
        } else {
          if (appInfo?.platform === 'darwin') {
            const live = await window.remoteDesk.checkScreenPermissionLive();
            await refreshPermissions();
            await refreshSources();
            if (!live?.granted) {
              openMacPermModal();
              return;
            }
          }
          await startHostingNow();
          return;
        }
      } catch (err) {
        addLog(`Error: ${err.message}`);
        alert(err.message);
      }
      updateHostUI();
      refreshMobileQr();
    });

    // Remote Access & Settings controls
    $('chkKeepAwake').addEventListener('change', async (e) => {
      const enabled = e.target.checked;
      settings = await window.remoteDesk.saveSettings({ keepAwake: String(enabled) });
      if (hostSession.getState().isHosting) {
        await window.remoteDesk.setKeepAwake(enabled);
      }
      addLog(enabled ? 'Keep-awake enabled while hosting.' : 'Keep-awake disabled.');
    });

    $('chkAllowDataSync').addEventListener('change', async (e) => {
      const enabled = e.target.checked;
      settings = await window.remoteDesk.saveSettings({ allowDataSync: String(enabled) });
      hostSession.syncDataAllowSetting();
      addLog(enabled ? 'Clipboard & File Transfer enabled.' : 'Clipboard & File Transfer disabled.');
    });

    $('chkAllowResize').addEventListener('change', async (e) => {
      const enabled = e.target.checked;
      settings = await window.remoteDesk.saveSettings({ allowResolutionResize: String(enabled) });
      hostSession.syncDataAllowSetting();
      if (hostSession.getState().sessionActive) hostSession.sendResolutionsList();
      addLog(enabled ? 'Remote display resize enabled.' : 'Remote display resize disabled.');
    });

    $('chkLaunchAtLogin').addEventListener('change', async (e) => {
      const enabled = e.target.checked;
      const res = await window.remoteDesk.setLoginItem(enabled);
      settings = await window.remoteDesk.saveSettings({ launchAtLogin: String(enabled) });
      addLog(enabled ? (res?.isPackaged ? 'Enabled Launch at OS login.' : 'Saved Launch at login preference.') : 'Disabled Launch at OS login.');
    });

    $('chkAutoStartHosting').addEventListener('change', async (e) => {
      const enabled = e.target.checked;
      settings = await window.remoteDesk.saveSettings({ autoStartHosting: String(enabled) });
      addLog(enabled ? 'Auto-start hosting enabled.' : 'Auto-start hosting disabled.');
    });

    $('chkAutoCheckUpdates')?.addEventListener('change', async (e) => {
      const enabled = e.target.checked;
      settings = await window.remoteDesk.saveSettings({ autoCheckUpdates: String(enabled) });
    });

    const triggerUpdateAction = async () => {
      if (currentUpdaterState?.status === 'available') {
        const res = await window.remoteDesk.installUpdate();
        if (!res?.ok && res?.error) {
          addLog(`Update error: ${res.error}`);
          renderUpdaterState({ ...(currentUpdaterState || {}), status: 'error', error: res.error });
        }
      } else {
        const next = await window.remoteDesk.checkForUpdates();
        updateDismissedVersion = '';
        renderUpdaterState(next);
      }
    };
    $('btnCheckUpdates')?.addEventListener('click', triggerUpdateAction);
    $('btnBannerInstallUpdate')?.addEventListener('click', async () => {
      const res = await window.remoteDesk.installUpdate();
      if (!res?.ok && res?.error) {
        addLog(`Update error: ${res.error}`);
        renderUpdaterState({ ...(currentUpdaterState || {}), status: 'error', error: res.error });
      }
    });
    $('btnBannerDismissUpdate')?.addEventListener('click', () => {
      if (currentUpdaterState?.latestVersion) {
        updateDismissedVersion = currentUpdaterState.latestVersion;
      }
      $('updateBanner')?.classList.add('hidden');
    });

    $('btnRelaunchAdmin').addEventListener('click', async () => {
      const res = await window.remoteDesk.relaunchAsAdmin();
      if (!res?.ok) addLog(`Elevation failed: ${res?.error || 'cancelled'}`);
    });

    $('selectAudioSource').addEventListener('change', async (e) => {
      settings = await window.remoteDesk.saveSettings({ audioSource: e.target.value });
      addLog(`Desktop audio set to ${e.target.options[e.target.selectedIndex]?.textContent || e.target.value}`);
    });

    $('btnHostSendFile').addEventListener('click', () => $('hostFileInput').click());
    $('hostFileInput').addEventListener('change', (e) => {
      if (e.target.files?.length) hostSession.sendFiles(e.target.files);
      e.target.value = '';
    });
    $('btnHostRevealFile').addEventListener('click', () => {
      if (lastHostSavedFile) window.remoteDesk.revealFile(lastHostSavedFile);
    });

    $('btnSaveUnattended').addEventListener('click', async () => {
      const enabled = $('chkUnattendedEnabled').checked;
      const password = $('inputUnattendedPassword').value;
      if (enabled && !hasProAccess()) {
        $('chkUnattendedEnabled').checked = false;
        openSubscriptionModal(`Unattended remote access is a Duo Pro feature (${billingConfig.monthlyLabel}/month or ${billingConfig.yearlyLabel}/year).`);
        return;
      }
      if (enabled && password.length < 8) {
        $('unattendedHint').textContent = 'Password must be at least 8 characters.';
        return;
      }
      const res = await hostSession.updateUnattended({ enabled, password });
      if (!res?.ok) {
        $('unattendedHint').textContent = res?.error || 'Could not update unattended settings.';
        return;
      }
      settings = await window.remoteDesk.saveSettings({
        unattendedEnabled: String(enabled),
        unattendedPassword: enabled ? password : '',
      });
      $('unattendedHint').textContent = enabled
        ? 'Enabled: your own devices can connect using this password (a visible notification still appears).'
        : 'Off by default. When active, a visible notification and status strip still appear whenever a device connects.';
    });

    // Saved devices form
    $('btnToggleAddDevice').addEventListener('click', () => {
      $('addDeviceForm').classList.toggle('hidden');
    });
    $('inputSaveDeviceId').addEventListener('input', (e) => {
      e.target.value = formatDeviceId(e.target.value);
    });
    $('addDeviceForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const name = $('inputSaveDeviceName').value.trim();
      const id = $('inputSaveDeviceId').value.trim();
      if (!/^\d{3}-\d{3}-\d{3}$/.test(formatDeviceId(id))) return;
      upsertSavedDevice(id, name);
      $('inputSaveDeviceName').value = '';
      $('inputSaveDeviceId').value = '';
      $('addDeviceForm').classList.add('hidden');
    });

    // Approval Modal
    $('btnApproveControl').addEventListener('click', () => {
      $('approvalModal').classList.add('hidden');
      hostSession.respondToRequest(true, true);
    });
    $('btnApproveViewOnly').addEventListener('click', () => {
      $('approvalModal').classList.add('hidden');
      hostSession.respondToRequest(true, false);
    });
    $('btnDeclineRequest').addEventListener('click', () => {
      $('approvalModal').classList.add('hidden');
      hostSession.respondToRequest(false, false);
    });

    // Active Host Banner
    $('btnBannerAudioOut').addEventListener('click', () => hostSession.toggleSystemAudio());
    $('btnBannerMic').addEventListener('click', async () => {
      const res = await hostSession.toggleMic();
      if (!res?.ok && res?.error) {
        addLog(res.error);
        alert(res.error);
      }
    });
    $('btnBannerSpeaker').addEventListener('click', () => hostSession.toggleSpeaker());
    $('btnBannerPause').addEventListener('click', () => hostSession.togglePause());
    $('btnBannerToggleControl').addEventListener('click', () => hostSession.toggleAllowControl());
    $('btnBannerDisconnect').addEventListener('click', () => {
      if (hostSession.getState().sessionActive) {
        hostSession.disconnectSession('Host stopped sharing');
      }
    });

    // Controller connect form
    $('inputTargetId').addEventListener('input', (e) => {
      e.target.value = formatDeviceId(e.target.value);
    });
    $('btnTogglePinVisibility').addEventListener('click', () => {
      const input = $('inputTargetPin');
      const showing = input.type === 'text';
      input.type = showing ? 'password' : 'text';
      $('btnTogglePinVisibility').textContent = showing ? 'Show' : 'Hide';
    });

    $('connectForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const deviceId = $('inputTargetId').value.trim();
      const secret = $('inputTargetPin').value.trim();
      if (secret && !/^\d{6}$/.test(secret) && !hasProAccess()) {
        openSubscriptionModal('Connecting with an unattended password requires Duo Pro (6-digit one-time PIN support sessions include a free test).');
        return;
      }
      const msg = $('controllerStatusMessage');
      msg.className = 'status-message pending';
      msg.textContent = 'Sending request…';
      msg.classList.remove('hidden');
      try {
        await controllerSession.requestConnect({
          deviceId,
          secret,
          pin: secret,
          controllerName: $('inputControllerName').value.trim() || settings.displayName,
        });
        upsertSavedDevice(deviceId);
      } catch (err) {
        msg.className = 'status-message error';
        msg.textContent = err.message;
        if (err?.code === 'PRO_REQUIRED') {
          openSubscriptionModal(err.message);
        }
      }
      updateControllerUI();
    });

    $('btnCancelConnect').addEventListener('click', () => {
      controllerSession.cancelRequest();
      const msg = $('controllerStatusMessage');
      msg.className = 'status-message';
      msg.textContent = 'Request cancelled.';
      msg.classList.remove('hidden');
      updateControllerUI();
    });

    // Remote Stage Drawer
    $('btnDrawerToggle').addEventListener('click', () => {
      $('remoteStage').classList.toggle('drawer-open');
    });
    $('btnSwapMods').addEventListener('click', () => controllerSession.toggleSwapCtrlMeta());
    $('btnAndroidBack')?.addEventListener('click', () => controllerSession.sendAndroidNav('back'));
    $('btnAndroidHome')?.addEventListener('click', () => controllerSession.sendAndroidNav('home'));
    $('btnAndroidRecents')?.addEventListener('click', () => controllerSession.sendAndroidNav('recents'));
    $('btnAndroidNotifs')?.addEventListener('click', () => controllerSession.sendAndroidNav('notifications'));
    $('selectRemoteScreen').addEventListener('change', (e) => {
      controllerSession.requestSwitchScreen(e.target.value);
    });
    $('selectRemoteResolution').addEventListener('change', (e) => {
      const val = e.target.value;
      if (val === '__restore__') {
        controllerSession.requestRestoreResolution();
        return;
      }
      const match = val.match(/^(\d+)x(\d+)@(0|1)$/);
      if (match) {
        controllerSession.requestSetResolution({
          width: Number(match[1]),
          height: Number(match[2]),
          hiDpi: match[3] === '1',
        });
      }
    });
    $('selectStreamQuality')?.addEventListener('change', (e) => {
      controllerSession.setQualityPreset(e.target.value);
    });
    $('btnToggleAudio').addEventListener('click', () => controllerSession.toggleAudioMute());
    $('btnStageFabSpeaker')?.addEventListener('click', () => controllerSession.toggleAudioMute());
    const handleControllerMicToggle = async () => {
      if (!controllerSession.getState().micEnabled && !hasProAccess()) {
        openSubscriptionModal(`Two-way voice microphone is a Duo Pro feature (${billingConfig.monthlyLabel}/month or ${billingConfig.yearlyLabel}/year).`);
        return;
      }
      const res = await controllerSession.toggleMic();
      if (!res?.ok && res?.error) {
        addLog(res.error);
        const hint = $('stageAudioStatusHint');
        if (hint) {
          hint.textContent = res.error;
          hint.classList.remove('hidden');
        }
      }
    };
    $('btnToggleControllerMic')?.addEventListener('click', handleControllerMicToggle);
    $('btnStageFabMic')?.addEventListener('click', handleControllerMicToggle);
    $('chkAutoClipboard').addEventListener('change', (e) => controllerSession.setAutoSyncClipboard(e.target.checked));
    $('btnClipPull').addEventListener('click', () => controllerSession.pullRemoteClipboard());
    $('btnClipPush').addEventListener('click', () => controllerSession.pushLocalClipboard());
    $('btnClipCopyLocal').addEventListener('click', async () => {
      const txt = $('clipboardTextArea').value;
      if (txt) await window.remoteDesk.writeLocalClipboard(txt);
    });

    $('btnSendFile').addEventListener('click', () => {
      if (!hasProAccess()) {
        openSubscriptionModal(`File transfer is a Duo Pro feature (${billingConfig.monthlyLabel}/month or ${billingConfig.yearlyLabel}/year).`);
        return;
      }
      $('controllerFileInput').click();
    });
    $('controllerFileInput').addEventListener('change', (e) => {
      if (e.target.files?.length) controllerSession.sendFiles(e.target.files);
      e.target.value = '';
    });
    $('btnControllerRevealFile').addEventListener('click', () => {
      if (lastControllerSavedFile) window.remoteDesk.revealFile(lastControllerSavedFile);
    });

    const vp = $('videoViewport');
    vp.addEventListener('dragover', (e) => {
      if (controllerSession.getState().sessionActive && e.dataTransfer?.types?.includes('Files')) {
        e.preventDefault();
        vp.classList.add('drop-active');
      }
    });
    vp.addEventListener('dragleave', () => vp.classList.remove('drop-active'));
    vp.addEventListener('drop', (e) => {
      vp.classList.remove('drop-active');
      if (controllerSession.getState().sessionActive && e.dataTransfer?.files?.length) {
        e.preventDefault();
        if (!hasProAccess()) {
          openSubscriptionModal(`File transfer is a Duo Pro feature (${billingConfig.monthlyLabel}/month or ${billingConfig.yearlyLabel}/year).`);
          return;
        }
        $('remoteStage').classList.add('drawer-open');
        controllerSession.sendFiles(e.dataTransfer.files);
      }
    });

    $('btnSendSuper').addEventListener('click', () => {
      controllerSession.sendKeyTap('MetaLeft', [], { swapCtrlMeta: false });
    });
    $('btnSwitchApp').addEventListener('click', () => {
      const isWinHost = controllerSession.getState().hostPlatform === 'win32';
      controllerSession.sendKeyTap('Tab', [isWinHost ? 'AltLeft' : 'MetaLeft'], { swapCtrlMeta: false });
    });
    $('btnSpecialCombo').addEventListener('click', () => {
      const isWinHost = controllerSession.getState().hostPlatform === 'win32';
      if (isWinHost) {
        controllerSession.sendKeyTap('Escape', ['ControlLeft', 'ShiftLeft'], { swapCtrlMeta: false });
      } else {
        controllerSession.sendKeyTap('Space', ['MetaLeft'], { swapCtrlMeta: false });
      }
    });
    $('btnReleaseKeys').addEventListener('click', () => controllerSession.releaseAllKeys());
    $('btnFullscreen').addEventListener('click', () => {
      const stage = $('remoteStage');
      if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
      } else {
        stage.requestFullscreen().catch(() => {});
      }
    });
    $('btnStageDisconnect').addEventListener('click', () => {
      controllerSession.disconnect('Controller disconnected');
    });

    // Settings Form
    $('settingsForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const prevUrl = settings.signalingUrl;
      settings = await window.remoteDesk.saveSettings({
        signalingUrl: $('cfgSignalingUrl').value,
        displayName: $('cfgDisplayName').value,
        stunUrl: $('cfgStunUrl').value,
        turnUrl: $('cfgTurnUrl').value,
        turnUsername: $('cfgTurnUser').value,
        turnCredential: $('cfgTurnPass').value,
      });
      $('inputControllerName').value = settings.displayName;
      $('accessDeviceName').textContent = settings.displayName;
      syncGuideUrls(settings.signalingUrl);
      if (settings.signalingUrl !== prevUrl) {
        if (hostSession.getState().isHosting) await hostSession.stopHosting();
        connectSignaling(settings.signalingUrl);
      }
      refreshMobileQr();
      addLog('Settings saved.');
    });

    // Tray & global shortcut actions
    window.remoteDesk.onTrayAction((action) => {
      if (action === 'pause-toggle' && hostSession.getState().sessionActive) {
        hostSession.togglePause();
      } else if (action === 'disconnect') {
        if (hostSession.getState().sessionActive) {
          hostSession.disconnectSession('Disconnected via global shortcut / tray');
        } else if (controllerSession.getState().sessionActive) {
          controllerSession.disconnect('Disconnected via global shortcut / tray');
        }
      }
    });
  }

  function renderUpdaterState(st) {
    if (!st) return;
    currentUpdaterState = st;
    const versionLabel = $('lblCurrentVersion');
    const statusLabel = $('lblUpdateStatus');
    const checkBtn = $('btnCheckUpdates');
    const banner = $('updateBanner');
    const bannerText = $('updateBannerText');
    const progressWrap = $('updateProgressWrap');
    const progressFill = $('updateProgressFill');
    const installBtn = $('btnBannerInstallUpdate');
    const dismissBtn = $('btnBannerDismissUpdate');

    if (versionLabel) {
      versionLabel.textContent = `Duo v${st.currentVersion || appInfo?.version || '1.0.0'}`;
    }

    const busy = st.status === 'checking' || st.status === 'downloading' || st.status === 'installing';
    if (checkBtn) {
      checkBtn.disabled = busy;
      if (st.status === 'available') {
        checkBtn.textContent = `Update to v${st.latestVersion}`;
        checkBtn.className = 'btn btn-primary btn-sm';
      } else if (st.status === 'checking') {
        checkBtn.textContent = 'Checking…';
        checkBtn.className = 'btn btn-tonal btn-sm';
      } else if (st.status === 'downloading') {
        checkBtn.textContent = `Downloading ${st.percent || 0}%`;
        checkBtn.className = 'btn btn-tonal btn-sm';
      } else if (st.status === 'installing') {
        checkBtn.textContent = 'Installing…';
        checkBtn.className = 'btn btn-tonal btn-sm';
      } else {
        checkBtn.textContent = 'Check for Updates';
        checkBtn.className = 'btn btn-tonal btn-sm';
      }
    }

    if (statusLabel) {
      if (st.status === 'available') {
        statusLabel.textContent = `Update v${st.latestVersion} is ready. Click to download, verify SHA-256, and restart.`;
      } else if (st.status === 'checking') {
        statusLabel.textContent = 'Checking GitHub Releases for updates…';
      } else if (st.status === 'downloading') {
        statusLabel.textContent = `Downloading v${st.latestVersion}: ${st.percent || 0}%`;
      } else if (st.status === 'installing') {
        statusLabel.textContent = `Verifying & installing v${st.latestVersion} — Duo will restart automatically.`;
      } else if (st.status === 'up-to-date') {
        statusLabel.textContent = `You're up to date (v${st.currentVersion}).`;
      } else if (st.status === 'error') {
        statusLabel.textContent = st.error || 'Could not check for updates.';
      } else {
        statusLabel.textContent = 'Checks GitHub Releases automatically without interrupting active sessions.';
      }
    }

    if (!banner) return;
    const showBanner =
      (st.status === 'available' && updateDismissedVersion !== st.latestVersion) ||
      st.status === 'downloading' ||
      st.status === 'installing';
    banner.classList.toggle('hidden', !showBanner);
    if (!showBanner) return;

    if (st.status === 'available') {
      bannerText.textContent = `Duo v${st.latestVersion} is available (you have v${st.currentVersion}).`;
      progressWrap?.classList.add('hidden');
      installBtn?.classList.remove('hidden');
      if (installBtn) {
        installBtn.disabled = false;
        installBtn.textContent = 'Update & Restart';
      }
      dismissBtn?.classList.remove('hidden');
    } else if (st.status === 'downloading') {
      bannerText.textContent = `Downloading v${st.latestVersion}… ${st.percent || 0}%`;
      progressWrap?.classList.remove('hidden');
      if (progressFill) progressFill.style.width = `${st.percent || 0}%`;
      installBtn?.classList.add('hidden');
      dismissBtn?.classList.add('hidden');
    } else if (st.status === 'installing') {
      bannerText.textContent = `Verifying & installing v${st.latestVersion} — restarting…`;
      progressWrap?.classList.remove('hidden');
      if (progressFill) progressFill.style.width = '100%';
      installBtn?.classList.add('hidden');
      dismissBtn?.classList.add('hidden');
    }
  }

  async function init() {
    appInfo = await window.remoteDesk.getAppInfo();
    settings = await window.remoteDesk.getSettings();

    $('inputControllerName').value = settings.displayName;
    $('cfgSignalingUrl').value = settings.signalingUrl;
    $('cfgDisplayName').value = settings.displayName;
    $('cfgStunUrl').value = settings.stunUrl;
    $('cfgTurnUrl').value = settings.turnUrl;
    $('cfgTurnUser').value = settings.turnUsername;
    $('cfgTurnPass').value = settings.turnCredential;

    $('chkKeepAwake').checked = settings.keepAwake !== 'false';
    $('chkAllowDataSync').checked = settings.allowDataSync !== 'false';
    $('chkAllowResize').checked = settings.allowResolutionResize !== 'false';
    $('chkLaunchAtLogin').checked = settings.launchAtLogin === 'true';
    $('chkAutoStartHosting').checked = settings.autoStartHosting === 'true';
    if ($('chkAutoCheckUpdates')) {
      $('chkAutoCheckUpdates').checked = settings.autoCheckUpdates !== 'false';
    }
    $('chkUnattendedEnabled').checked = settings.unattendedEnabled === 'true';
    $('inputUnattendedPassword').value = settings.unattendedPassword || '';

    hostSession = new window.HostSession({
      socket: null,
      getIceServers,
      getSelectedSource: () => selectedSource,
      getScreenSources: () => allSources.filter((s) => s.kind === 'screen'),
      getDisplayName: () => settings.displayName,
      getHostPlatform: () => appInfo?.platform || 'unknown',
      getUnattendedConfig: () => ({
        enabled: $('chkUnattendedEnabled').checked,
        password: $('inputUnattendedPassword').value,
      }),
      getAudioMode: () => $('selectAudioSource').value || 'loopback',
      getAllowDataSync: () => $('chkAllowDataSync').checked,
      getAllowResolutionResize: () => $('chkAllowResize').checked,
      getSignalingUrl: () => settings?.signalingUrl || '',
      getLicenseKey: () => subscriptionState.licenseKey || settings?.licenseKey || '',
      getInstallToken: () => settings?.installId || '',
      onLog: addLog,
      onEvent: (eventName, payload) => {
        if (eventName === 'incoming-request') {
          const isWindow = selectedSource?.kind === 'window';
          $('approvalPeerName').textContent = payload.controllerName;
          $('approvalSourceLabel').textContent = selectedSource?.name || 'Screen';
          $('btnApproveControl').classList.toggle('hidden', isWindow);
          $('approvalWindowWarning').classList.toggle('hidden', !isWindow);
          $('approvalModal').classList.remove('hidden');
        } else if (eventName === 'request-cancelled') {
          $('approvalModal').classList.add('hidden');
        } else if (eventName === 'screen-switched' && payload) {
          selectedSource = payload;
          updateSelectedSourceSummary();
          renderSourceGrid();
        } else if (eventName === 'file-progress') {
          const pct = payload.total > 0 ? Math.round((payload.transferred / payload.total) * 100) : 100;
          const el = $('hostTransferStatus');
          el.classList.remove('hidden');
          el.textContent = `${payload.direction === 'send' ? 'Sending' : 'Receiving'} ${payload.name} (${pct}%)`;
          return;
        } else if (eventName === 'file-received') {
          lastHostSavedFile = payload.savedPath || '';
          const el = $('hostTransferStatus');
          el.classList.remove('hidden');
          el.textContent = `Saved ${payload.name} (${formatBytes(payload.size)})`;
          $('btnHostRevealFile').classList.toggle('hidden', !lastHostSavedFile);
          return;
        } else if (eventName === 'file-sent') {
          const el = $('hostTransferStatus');
          el.classList.remove('hidden');
          el.textContent = `Sent ${payload.name} (${formatBytes(payload.size)})`;
          return;
        } else if (eventName === 'capture-error') {
          if (appInfo?.platform === 'darwin') {
            openMacPermModal(`Screen capture failed: ${payload?.message || 'Permission required'}`);
          }
        }
        updateHostUI();
      },
    });

    controllerSession = new window.ControllerSession({
      socket: null,
      getIceServers,
      getLocalPlatform: () => appInfo?.platform || 'unknown',
      getLicenseKey: () => subscriptionState.licenseKey || settings?.licenseKey || '',
      getInstallToken: () => settings?.installId || '',
      videoEl: $('remoteVideo'),
      viewportEl: $('videoViewport'),
      onEvent: (eventName, payload) => {
        const msg = $('controllerStatusMessage');
        if (eventName === 'rejected') {
          msg.className = 'status-message error';
          msg.textContent = payload.reason;
          msg.classList.remove('hidden');
        } else if (eventName === 'session-ended') {
          msg.className = 'status-message';
          msg.textContent = `Session ended: ${payload.reason}`;
          msg.classList.remove('hidden');
          $('stageStats').textContent = '— FPS · — ms';
          if (payload?.code === 'FREE_LIMIT_REACHED' && !hasProAccess()) {
            openSubscriptionModal(payload.reason);
          }
        } else if (eventName === 'stats') {
          const fpsText = payload.fps != null ? `${payload.fps} FPS` : '— FPS';
          const rttText = payload.rttMs != null ? `${payload.rttMs} ms` : (payload.usingFallback ? 'Relay' : '— ms');
          $('stageStats').textContent = `${fpsText} · ${rttText}`;
          return;
        } else if (eventName === 'error') {
          msg.className = 'status-message error';
          msg.textContent = payload.message;
          msg.classList.remove('hidden');
        } else if (eventName === 'screens-updated') {
          renderRemoteScreensSelect(payload.screens, payload.activeScreenId);
          return;
        } else if (eventName === 'resolutions-updated') {
          renderRemoteResolutionSelect(payload.modes, payload.current, payload.hasOriginal);
          return;
        } else if (eventName === 'clipboard-received') {
          $('clipboardTextArea').value = payload;
          return;
        } else if (eventName === 'file-progress') {
          const pct = payload.total > 0 ? Math.round((payload.transferred / payload.total) * 100) : 100;
          $('controllerTransferBar').classList.remove('hidden');
          $('controllerTransferText').textContent = `${payload.direction === 'send' ? 'Sending' : 'Receiving'} ${payload.name} (${pct}%)`;
          $('btnControllerRevealFile').classList.add('hidden');
          return;
        } else if (eventName === 'file-received') {
          lastControllerSavedFile = payload.savedPath || '';
          $('controllerTransferBar').classList.remove('hidden');
          $('controllerTransferText').textContent = `Saved ${payload.name}`;
          $('btnControllerRevealFile').classList.toggle('hidden', !lastControllerSavedFile);
          return;
        } else if (eventName === 'file-sent') {
          $('controllerTransferBar').classList.remove('hidden');
          $('controllerTransferText').textContent = `Sent ${payload.name}`;
          return;
        } else if (eventName === 'file-error') {
          $('controllerTransferBar').classList.remove('hidden');
          $('controllerTransferText').textContent = `Error: ${payload.message}`;
          return;
        }
        updateControllerUI();
      },
    });

    const localPreview = parseLicensePreview(settings.licenseKey);
    if (localPreview) {
      subscriptionState = localPreview;
    }

    bindUI();
    syncGuideUrls(settings.signalingUrl);
    renderSubscriptionUI();
    renderSavedDevices();
    updateHostUI();
    updateControllerUI();

    if (window.remoteDesk.onUpdaterState) {
      window.remoteDesk.onUpdaterState(renderUpdaterState);
    }
    if (window.remoteDesk.getUpdaterState) {
      window.remoteDesk.getUpdaterState().then(renderUpdaterState).catch(() => {});
    }

    if (!appInfo.isSmoke) {
      await refreshPermissions();
      setInterval(() => {
        if (!$('permissionBanner')?.classList.contains('hidden')) {
          refreshPermissions();
        }
      }, 3000);
      await refreshSources();
      await refreshMobileQr();
      await populateAudioDevices();
      try {
        const elev = await window.remoteDesk.getElevationStatus();
        if (elev?.platform === 'win32') {
          $('winElevationRow').classList.remove('hidden');
          $('winAdminBadge').classList.toggle('hidden', !elev.isAdmin);
          $('btnRelaunchAdmin').classList.toggle('hidden', elev.isAdmin);
        }
      } catch {
        // ignore
      }
    }

    connectSignaling(settings.signalingUrl);
    if (!appInfo.isSmoke) {
      Promise.all([refreshBillingConfigFromServer(), verifySavedLicenseWithServer()]).finally(() => {
        if (
          !didShowStartupSubPopup &&
          billingConfig.loaded &&
          billingConfig.billingEnabled &&
          !subscriptionState.isPro &&
          $('approvalModal')?.classList.contains('hidden') &&
          $('macPermModal')?.classList.contains('hidden')
        ) {
          didShowStartupSubPopup = true;
          openSubscriptionModal();
        }
      });
    }
    addLog(`Duo ready (${appInfo.platform} ${appInfo.arch}).`);
  }

  init();
})();
