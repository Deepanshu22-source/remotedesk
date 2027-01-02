(function initDuoCheckout() {
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(window.location.search);
  const checkoutSessionId = params.get('cs') || '';
  const deviceId = params.get('deviceId') || '';
  const returnOrderId = params.get('order_id') || '';

  let selectedPlan = params.get('plan') === 'monthly' ? 'monthly' : 'yearly';
  let gatewayMode = 'production';
  let gatewayConfigured = true;
  let billingEnabled = true;
  let planPrices = { monthly: '₹199', yearly: '₹1,000' };

  function showAlert(msg, kind = 'err') {
    const el = $('checkoutAlert');
    if (!msg) {
      el.classList.add('hidden');
      el.textContent = '';
      return;
    }
    el.className = `alert ${kind}`;
    el.textContent = msg;
    el.classList.remove('hidden');
  }

  function updatePlanUI() {
    $('optMonthly').classList.toggle('selected', selectedPlan === 'monthly');
    $('optYearly').classList.toggle('selected', selectedPlan === 'yearly');
    const amountLabel = selectedPlan === 'monthly' ? planPrices.monthly : planPrices.yearly;
    $('btnPayNow').disabled = !billingEnabled;
    $('btnPayNow').textContent = billingEnabled
      ? `Pay ${amountLabel} with UPI / Card`
      : 'All Features Currently Free — No Payment Needed';
  }

  function showIssuedLicense(data) {
    $('checkoutFormCard').classList.add('hidden');
    $('paidSuccessCard').classList.remove('hidden');
    $('issuedLicenseKey').textContent = data.licenseKey;
    const expDate = data.expiresAt ? new Date(data.expiresAt).toLocaleDateString() : '';
    $('paidPlanSummary').textContent = `${data.planName || 'Duo Pro'} active${expDate ? ` through ${expDate}` : ''} (${data.daysRemaining || ''} days remaining).`;
    $('orderIdSummary').textContent = data.orderId ? `Order ID: ${data.orderId}` : '';

    try {
      localStorage.setItem('duo.pro.licenseKey.v1', data.licenseKey);
    } catch {
      // ignore storage errors
    }
  }

  async function verifyOrder(orderId) {
    showAlert('Verifying payment status with Cashfree…', 'warn');
    try {
      const res = await fetch(`/api/billing/order/${encodeURIComponent(orderId)}`);
      const data = await res.json();
      if (res.ok && data?.ok && data?.licenseKey) {
        showAlert('');
        showIssuedLicense(data);
        return;
      }
      showAlert(data?.error || 'Payment has not completed yet. If you paid via UPI, click Verify again in a few seconds.');
    } catch (err) {
      showAlert(`Could not verify order: ${err.message}`);
    }
  }

  $('optMonthly').addEventListener('click', () => {
    selectedPlan = 'monthly';
    updatePlanUI();
  });
  $('optYearly').addEventListener('click', () => {
    selectedPlan = 'yearly';
    updatePlanUI();
  });

  $('btnCopyLicense').addEventListener('click', async () => {
    const key = $('issuedLicenseKey').textContent.trim();
    if (!key) return;
    try {
      await navigator.clipboard.writeText(key);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = key;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand?.('copy');
      ta.remove();
    }
    $('btnCopyLicense').textContent = 'Copied License Key!';
    setTimeout(() => {
      $('btnCopyLicense').textContent = 'Copy License Key';
    }, 1800);
  });

  $('payForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    showAlert('');
    if (!gatewayConfigured) {
      showAlert('Cashfree payment keys are not configured on the server yet. Add CASHFREE_APP_ID and CASHFREE_SECRET_KEY in Render Environment Variables.');
      return;
    }

    const btn = $('btnPayNow');
    btn.disabled = true;
    const prevText = btn.textContent;
    btn.textContent = 'Opening secure Cashfree checkout…';

    try {
      const res = await fetch('/api/billing/create-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          planId: selectedPlan,
          customerName: $('custName').value.trim(),
          customerEmail: $('custEmail').value.trim(),
          customerPhone: $('custPhone').value.trim(),
          deviceId,
          checkoutSessionId,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.ok || !data?.paymentSessionId) {
        throw new Error(data?.error || 'Could not start Cashfree checkout.');
      }

      if (typeof window.Cashfree !== 'function') {
        throw new Error('Cashfree Checkout SDK failed to load. Check your internet connection and reload.');
      }

      const cashfree = window.Cashfree({
        mode: data.mode === 'production' ? 'production' : 'sandbox',
      });
      const result = await cashfree.checkout({
        paymentSessionId: data.paymentSessionId,
        redirectTarget: '_self',
      });
      if (result?.error) {
        throw new Error(result.error.message || 'Checkout was cancelled.');
      }
    } catch (err) {
      showAlert(err.message);
      btn.disabled = false;
      btn.textContent = prevText;
    }
  });

  $('recoverForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const oid = $('recoverOrderInput').value.trim();
    if (!oid) return;
    await verifyOrder(oid);
  });

  updatePlanUI();

  fetch('/api/billing/plans')
    .then((r) => (r.ok ? r.json() : null))
    .then((cfg) => {
      if (!cfg) return;
      gatewayMode = cfg.mode || 'production';
      gatewayConfigured = Boolean(cfg.configured);
      billingEnabled = cfg.billingEnabled !== false;
      const monthly = (cfg.plans || []).find((p) => p.id === 'monthly');
      const yearly = (cfg.plans || []).find((p) => p.id === 'yearly');
      if (monthly) {
        planPrices.monthly = monthly.priceLabel || `₹${monthly.amountInr}`;
        if ($('coMonthlyPrice')) $('coMonthlyPrice').textContent = planPrices.monthly;
        if ($('coMonthlyBadge')) $('coMonthlyBadge').textContent = monthly.badge || `${monthly.durationDays}-Day Pass`;
        if ($('coMonthlyNote')) $('coMonthlyNote').textContent = `One-time ${monthly.durationDays}-day pass · No auto-debit`;
      }
      if (yearly) {
        planPrices.yearly = yearly.priceLabel || `₹${yearly.amountInr}`;
        if ($('coYearlyPrice')) $('coYearlyPrice').textContent = planPrices.yearly;
        if ($('coYearlyBadge')) $('coYearlyBadge').textContent = yearly.badge || 'Best Value';
        if ($('coYearlyNote')) $('coYearlyNote').textContent = `Just ${yearly.perMonthLabel || '₹83'}/month · Full ${yearly.durationDays} days`;
      }
      updatePlanUI();
      const notice = $('gatewayNotice');
      if (!billingEnabled) {
        notice.className = 'alert ok';
        notice.textContent = 'All Duo Pro features are currently unlocked for free — no payment is required right now!';
        notice.classList.remove('hidden');
      } else if (!gatewayConfigured) {
        notice.textContent =
          'Payment gateway setup pending: Set CASHFREE_APP_ID and CASHFREE_SECRET_KEY on your Render server to accept live UPI & Card payments.';
        notice.classList.remove('hidden');
      } else if (gatewayMode === 'sandbox') {
        notice.textContent = 'Cashfree Sandbox (Test Mode) active — test UPI & test cards enabled.';
        notice.classList.remove('hidden');
      }
    })
    .catch(() => {});

  if (returnOrderId) {
    $('recoverOrderInput').value = returnOrderId;
    verifyOrder(returnOrderId);
  }
})();
