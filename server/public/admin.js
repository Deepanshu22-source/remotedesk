(function initDuoAdmin() {
  const $ = (id) => document.getElementById(id);
  const TOKEN_KEY = 'duo.admin.sessionToken.v1';

  let token = sessionStorage.getItem(TOKEN_KEY) || '';
  let isSetupMode = false;
  let currentConfig = null;

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showAuthError(msg) {
    const el = $('authAlert');
    if (!msg) {
      el.classList.add('hidden');
      el.textContent = '';
      return;
    }
    el.textContent = msg;
    el.classList.remove('hidden');
  }

  function showToast(msg, kind = 'ok') {
    const el = $('dashToast');
    if (!msg) {
      el.classList.add('hidden');
      return;
    }
    el.className = `alert ${kind}`;
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add('hidden'), 4500);
  }

  async function apiCall(path, options = {}) {
    const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const res = await fetch(path, { ...options, headers });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && token && path !== '/api/admin/login') {
      token = '';
      sessionStorage.removeItem(TOKEN_KEY);
      showLoginScreen();
    }
    return { res, data };
  }

  function renderMasterSwitch(cfg) {
    currentConfig = cfg;
    const enabled = Boolean(cfg?.billingEnabled);
    const pill = $('masterStatusPill');
    const btn = $('btnToggleBillingMaster');
    const desc = $('masterDesc');

    if (enabled) {
      pill.className = 'pill on';
      pill.textContent = 'PAYMENTS & PAYWALL ACTIVE';
      btn.className = 'btn btn-danger btn-lg';
      btn.textContent = 'Remove Payment (100% Free Mode)';
      desc.textContent =
        'Subscription popup and Pro limits are currently ON. Click "Remove Payment" to instantly hide the payment popup and unlock all Duo features for free across every device.';
    } else {
      pill.className = 'pill off';
      pill.textContent = 'PAYMENTS REMOVED — 100% FREE MODE';
      btn.className = 'btn btn-success btn-lg';
      btn.textContent = 'Turn Payment & Subscription ON';
      desc.textContent =
        'All payments and subscription popups are currently OFF — every user gets 100% free unlimited sessions, unattended access, file transfer, and voice. Click "Turn Payment & Subscription ON" anytime (e.g. after 4th Jan KYC) to re-enable.';
    }

    const monthly = (cfg?.plans || []).find((p) => p.id === 'monthly') || {};
    const yearly = (cfg?.plans || []).find((p) => p.id === 'yearly') || {};
    $('inpMonthlyPrice').value = monthly.amountInr ?? 199;
    $('inpMonthlyDays').value = monthly.durationDays ?? 30;
    $('inpYearlyPrice').value = yearly.amountInr ?? 1000;
    $('inpYearlyDays').value = yearly.durationDays ?? 365;
    $('inpFreeMins').value = cfg?.freeSessionMinutes ?? 5;
    $('inpMaxDevices').value = cfg?.maxDevicesPerLicense ?? 1;
  }

  function renderOverview(data) {
    if (data.config) {
      renderMasterSwitch(data.config);
    }
    const rt = data.realtime || {};
    const st = data.stats || {};
    $('statOnlineHosts').textContent = rt.activeHosts ?? 0;
    $('statLiveSessions').textContent = rt.activeSessions ?? 0;
    $('statActiveSubs').textContent = st.activeSubscriptions ?? 0;
    $('statPaidOrders').textContent = st.paidOrders ?? 0;
    $('statRevenue').textContent = `₹${Number(st.totalRevenueInr || 0).toLocaleString('en-IN')}`;
    $('statTotalSessions').textContent = st.totalSessions ?? 0;

    const tbody = $('subsTableBody');
    const subs = Array.isArray(data.subscriptions) ? data.subscriptions : [];
    if (subs.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" style="color:#9aa0a6;">No subscriptions recorded yet.</td></tr>';
      return;
    }

    tbody.innerHTML = subs
      .map((s) => {
        const custLabel = s.email
          ? `<strong>${escapeHtml(s.email)}</strong>${s.phone ? `<br/><span style="color:#9aa0a6;font-size:11.5px;">${escapeHtml(s.phone)}</span>` : ''}`
          : `<span style="color:#9aa0a6;">${escapeHtml(s.orderId || 'Manual Key')}</span>`;
        const expStr = s.expiresAt ? new Date(s.expiresAt).toLocaleDateString() : '—';
        const statusCls = s.status === 'active' ? 'active' : 'revoked';
        const devText = `${s.activeDevices || 0}/${s.maxDevices || 1}${s.boundDeviceSummary ? ` · ${escapeHtml(s.boundDeviceSummary)}` : ''}`;
        return `<tr>
          <td>${custLabel}</td>
          <td>${escapeHtml(s.planId)}</td>
          <td><span class="status-tag ${statusCls}">${escapeHtml(s.status)}</span></td>
          <td style="font-size:12px;">${devText}</td>
          <td>${escapeHtml(expStr)}</td>
          <td>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              <button type="button" class="btn btn-tonal btn-sm" data-sub="${escapeHtml(s.id)}" data-act="reset_devices">Reset Device</button>
              ${
                s.status === 'active'
                  ? `<button type="button" class="btn btn-danger btn-sm" data-sub="${escapeHtml(s.id)}" data-act="revoke">Revoke</button>`
                  : `<button type="button" class="btn btn-success btn-sm" data-sub="${escapeHtml(s.id)}" data-act="activate">Restore</button>`
              }
            </div>
          </td>
        </tr>`;
      })
      .join('');
  }

  async function loadDashboard() {
    const { res, data } = await apiCall('/api/admin/overview');
    if (!res.ok || !data?.ok) {
      return false;
    }
    $('adminAuthCard').classList.add('hidden');
    $('adminDashboard').classList.remove('hidden');
    $('btnAdminLogout').classList.remove('hidden');
    renderOverview(data);
    return true;
  }

  async function showLoginScreen() {
    $('adminDashboard').classList.add('hidden');
    $('btnAdminLogout').classList.add('hidden');
    $('adminAuthCard').classList.remove('hidden');

    try {
      const res = await fetch('/api/admin/status');
      const st = await res.json();
      isSetupMode = !st?.hasAdminPassword;
    } catch {
      isSetupMode = false;
    }

    if (isSetupMode) {
      $('authTitle').textContent = 'Create Your Duo Admin Password';
      $('authSubtitle').textContent =
        'First-time setup: Choose a private password (min 8 characters) to lock your Duo Admin Panel. It is encrypted with bcrypt inside your Supabase database.';
      $('lblAdminPw').textContent = 'Create Admin Password';
      $('confirmPwGroup').classList.remove('hidden');
      $('btnAuthSubmit').textContent = 'Create Password & Open Admin Panel';
    } else {
      $('authTitle').textContent = 'Duo Admin Sign In';
      $('authSubtitle').textContent =
        'Enter your admin password to toggle payments on/off, update plan pricing, and manage licenses.';
      $('lblAdminPw').textContent = 'Admin Password';
      $('confirmPwGroup').classList.add('hidden');
      $('btnAuthSubmit').textContent = 'Sign In';
    }
  }

  $('adminAuthForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    showAuthError('');
    const pw = $('adminPwInput').value;
    if (isSetupMode) {
      const confirmPw = $('adminPwConfirm').value;
      if (pw !== confirmPw) {
        showAuthError('Passwords do not match.');
        return;
      }
    }
    const btn = $('btnAuthSubmit');
    btn.disabled = true;
    try {
      const endpoint = isSetupMode ? '/api/admin/setup' : '/api/admin/login';
      const { res, data } = await apiCall(endpoint, {
        method: 'POST',
        body: JSON.stringify({ password: pw }),
      });
      if (!res.ok || !data?.ok || !data?.token) {
        showAuthError(data?.error || 'Authentication failed.');
        return;
      }
      token = data.token;
      sessionStorage.setItem(TOKEN_KEY, token);
      $('adminPwInput').value = '';
      $('adminPwConfirm').value = '';
      await loadDashboard();
    } finally {
      btn.disabled = false;
    }
  });

  $('btnAdminLogout').addEventListener('click', () => {
    token = '';
    sessionStorage.removeItem(TOKEN_KEY);
    showLoginScreen();
  });

  $('btnToggleBillingMaster').addEventListener('click', async () => {
    if (!currentConfig) return;
    const nextEnabled = !currentConfig.billingEnabled;
    const btn = $('btnToggleBillingMaster');
    btn.disabled = true;
    try {
      const { res, data } = await apiCall('/api/admin/settings', {
        method: 'POST',
        body: JSON.stringify({ billingEnabled: nextEnabled }),
      });
      if (!res.ok || !data?.ok) {
        showToast(data?.error || 'Failed to update payment mode.', 'err');
        return;
      }
      renderMasterSwitch(data.config);
      showToast(
        nextEnabled
          ? 'Payments & Subscription popup are now LIVE across all Duo apps!'
          : 'Payments REMOVED — Duo is now 100% Free across all devices with zero subscription popup!',
        'ok'
      );
    } finally {
      btn.disabled = false;
    }
  });

  $('pricingForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('btnSavePricing');
    btn.disabled = true;
    try {
      const payload = {
        billingEnabled: Boolean(currentConfig?.billingEnabled),
        monthlyPriceInr: Number($('inpMonthlyPrice').value),
        monthlyDays: Number($('inpMonthlyDays').value),
        yearlyPriceInr: Number($('inpYearlyPrice').value),
        yearlyDays: Number($('inpYearlyDays').value),
        freeSessionMinutes: Number($('inpFreeMins').value),
        maxDevicesPerLicense: Number($('inpMaxDevices').value),
      };
      const { res, data } = await apiCall('/api/admin/settings', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (!res.ok || !data?.ok) {
        showToast(data?.error || 'Could not save pricing.', 'err');
        return;
      }
      renderMasterSwitch(data.config);
      showToast('Saved new pricing & limits! All Duo apps and checkout pages updated live.', 'ok');
    } finally {
      btn.disabled = false;
    }
  });

  $('compForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const { res, data } = await apiCall('/api/admin/comp-license', {
      method: 'POST',
      body: JSON.stringify({
        planId: $('compPlan').value,
        email: $('compEmail').value.trim(),
      }),
    });
    if (!res.ok || !data?.ok) {
      showToast(data?.error || 'Failed to generate license key.', 'err');
      return;
    }
    $('compKeyText').textContent = data.licenseKey;
    $('compResultWrap').classList.remove('hidden');
    showToast(`Generated free ${data.planName} key!`, 'ok');
    loadDashboard();
  });

  $('btnCopyCompKey').addEventListener('click', async () => {
    const key = $('compKeyText').textContent.trim();
    if (!key) return;
    try {
      await navigator.clipboard.writeText(key);
      $('btnCopyCompKey').textContent = 'Copied!';
      setTimeout(() => {
        $('btnCopyCompKey').textContent = 'Copy Generated Key';
      }, 1500);
    } catch {
      // ignore
    }
  });

  $('btnRefreshSubs').addEventListener('click', () => loadDashboard());

  $('subsTableBody').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-sub]');
    if (!btn) return;
    const subId = btn.dataset.sub;
    const action = btn.dataset.act;
    btn.disabled = true;
    try {
      const { res, data } = await apiCall(`/api/admin/subscriptions/${encodeURIComponent(subId)}/action`, {
        method: 'POST',
        body: JSON.stringify({ action }),
      });
      if (!res.ok || !data?.ok) {
        showToast(data?.error || 'Action failed.', 'err');
        return;
      }
      showToast(
        action === 'reset_devices'
          ? 'Device lock cleared — customer can now activate on a new computer.'
          : `Subscription updated (${action}).`,
        'ok'
      );
      await loadDashboard();
    } finally {
      btn.disabled = false;
    }
  });

  if (token) {
    loadDashboard().then((ok) => {
      if (!ok) showLoginScreen();
    });
  } else {
    showLoginScreen();
  }
})();
