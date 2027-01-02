const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { io: ioClient } = require('socket.io-client');
const { BillingManager } = require('../src/billing');
const { createSignalingServer } = require('../src/index');

function connectClient(url) {
  return new Promise((resolve, reject) => {
    const socket = ioClient(url, { transports: ['websocket'], forceNew: true });
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}

function emitAck(socket, event, payload) {
  return new Promise((resolve) => socket.emit(event, payload, resolve));
}

function waitForEvent(socket, event, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${event}`)), timeoutMs);
    socket.once(event, (data) => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

describe('Cashfree billing, license verification, KYC pages & Pro gating', () => {
  it('issues and verifies Monthly (₹199 / 30d) and Yearly (₹1,000 / 365d) signed licenses and rejects tampering/expiry', () => {
    const bm = new BillingManager({
      env: { CASHFREE_APP_ID: 'TEST_APP_123', CASHFREE_SECRET_KEY: 'cfsk_ma_test_secret_abc12345' },
      storePath: null,
    });
    assert.equal(bm.getMode(), 'sandbox');
    assert.equal(bm.isGatewayConfigured(), true);

    const now = Date.UTC(2027, 0, 1, 12, 0, 0);
    const monthly = bm.issueLicenseKey({
      planId: 'monthly',
      orderId: 'duo_monthly_1001',
      email: 'rahul@example.com',
      issuedAtMs: now,
    });
    assert.match(monthly.licenseKey, /^DUO1\./);

    const checkM = bm.verifyLicenseKey(monthly.licenseKey, now + 1000);
    assert.equal(checkM.valid, true);
    assert.equal(checkM.tier, 'pro');
    assert.equal(checkM.planId, 'monthly');
    assert.equal(checkM.daysRemaining, 30);

    const yearly = bm.issueLicenseKey({
      planId: 'yearly',
      orderId: 'duo_yearly_1002',
      email: 'priya@example.com',
      issuedAtMs: now,
    });
    const checkY = bm.verifyLicenseKey(yearly.licenseKey, now + 1000);
    assert.equal(checkY.valid, true);
    assert.equal(checkY.planId, 'yearly');
    assert.equal(checkY.daysRemaining, 365);

    // Tampering payload or signature must fail verification.
    const tampered = `${yearly.licenseKey.slice(0, -3)}XYZ`;
    assert.equal(bm.verifyLicenseKey(tampered, now + 1000).valid, false);

    // Expired license must return valid: false, expired: true.
    const afterYear = now + 366 * 24 * 60 * 60 * 1000;
    const expired = bm.verifyLicenseKey(yearly.licenseKey, afterYear);
    assert.equal(expired.valid, false);
    assert.equal(expired.expired, true);
  });

  it('creates Cashfree orders, verifies webhooks with raw body HMAC, pushes live activation, and enforces Pro limits', async () => {
    const cfSecret = 'cfsk_ma_test_supersecret_998877';
    const fakeOrders = new Map();

    const mockFetch = async (url, init = {}) => {
      if (init.method === 'POST' && url.endsWith('/pg/orders')) {
        assert.equal(init.headers['x-api-version'], '2023-08-01');
        assert.equal(init.headers['x-client-id'], 'TEST_CF_APP');
        assert.equal(init.headers['x-client-secret'], cfSecret);
        const body = JSON.parse(init.body);
        fakeOrders.set(body.order_id, {
          ...body,
          order_status: 'PAID',
          created_at: '2027-01-01T12:00:00Z',
        });
        return {
          ok: true,
          status: 200,
          json: async () => ({
            cf_order_id: '991122',
            order_id: body.order_id,
            order_amount: body.order_amount,
            order_currency: 'INR',
            payment_session_id: `session_${body.order_id}`,
          }),
        };
      }
      if ((!init.method || init.method === 'GET') && url.includes('/pg/orders/')) {
        const orderId = decodeURIComponent(url.split('/pg/orders/')[1]);
        const found = fakeOrders.get(orderId);
        if (!found) {
          return { ok: false, status: 404, json: async () => ({ message: 'Order not found' }) };
        }
        return { ok: true, status: 200, json: async () => found };
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const srv = createSignalingServer({
      corsOrigin: '*',
      billingEnv: {
        CASHFREE_APP_ID: 'TEST_CF_APP',
        CASHFREE_SECRET_KEY: cfSecret,
        CASHFREE_ENV: 'sandbox',
        SUPPORT_EMAIL: 'billing@duo.example.com',
      },
      billingFetch: mockFetch,
      billingStorePath: null,
      enforceProUnattended: true,
      freeSessionLimitMs: 140,
    });
    await new Promise((resolve) => srv.httpServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${srv.httpServer.address().port}`;

    const host = await connectClient(baseUrl);
    const controller = await connectClient(baseUrl);
    try {
      // 1. KYC, Install Guide & Checkout pages must all render HTTP 200 with ₹199 & ₹1,000 plans.
      for (const route of ['/guide', '/guide.js', '/checkout', '/pricing', '/terms', '/privacy', '/refund']) {
        const r = await fetch(`${baseUrl}${route}`);
        assert.equal(r.status, 200, `Expected 200 on ${route}`);
        const text = await r.text();
        assert.ok(text.length > 50);
      }
      const guideHtml = await (await fetch(`${baseUrl}/guide`)).text();
      assert.match(guideHtml, /install\.sh/);
      assert.match(guideHtml, /install\.ps1/);
      const pricingHtml = await (await fetch(`${baseUrl}/pricing`)).text();
      assert.match(pricingHtml, /₹199/);
      assert.match(pricingHtml, /₹1,000/);

      // 2. Watch checkout session on Socket.io & create ₹1,000 Yearly order.
      const csId = 'cs_test_live_unlock_12345';
      const watchAck = await emitAck(controller, 'billing:watch-checkout', { checkoutSessionId: csId });
      assert.equal(watchAck.ok, true);

      const createRes = await fetch(`${baseUrl}/api/billing/create-order`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          planId: 'yearly',
          customerName: 'Deepanshu',
          customerEmail: 'deepanshu@example.com',
          customerPhone: '+91 98765 43210',
          checkoutSessionId: csId,
        }),
      });
      assert.equal(createRes.status, 200);
      const created = await createRes.json();
      assert.equal(created.ok, true);
      assert.equal(created.plan.amountInr, 1000);
      assert.match(created.paymentSessionId, /^session_duo_yearly_/);

      // 3. Invalid webhook signature must return 401.
      const webhookPayload = JSON.stringify({
        type: 'PAYMENT_SUCCESS_WEBHOOK',
        data: {
          order: { order_id: created.orderId, order_amount: 1000.0 },
          payment: { payment_status: 'SUCCESS' },
        },
      });
      const badHook = await fetch(`${baseUrl}/api/billing/cashfree-webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-webhook-timestamp': '1798800000000',
          'x-webhook-signature': 'invalid_sig',
        },
        body: webhookPayload,
      });
      assert.equal(badHook.status, 401);

      // 4. Valid Cashfree HMAC-SHA256 webhook pushes `billing:activated` in real time!
      const ts = '1798800000000';
      const validSig = crypto
        .createHmac('sha256', cfSecret)
        .update(`${ts}${webhookPayload}`)
        .digest('base64');

      const activatedPromise = waitForEvent(controller, 'billing:activated');
      const goodHook = await fetch(`${baseUrl}/api/billing/cashfree-webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-webhook-timestamp': ts,
          'x-webhook-signature': validSig,
        },
        body: webhookPayload,
      });
      assert.equal(goodHook.status, 200);
      const pushed = await activatedPromise;
      assert.equal(pushed.planId, 'yearly');
      assert.match(pushed.licenseKey, /^DUO1\./);

      // 5. Verify license endpoint accepts BOTH the License Key and the Order ID.
      const verifyByOrder = await (
        await fetch(`${baseUrl}/api/billing/verify-license`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ licenseKey: created.orderId }),
        })
      ).json();
      assert.equal(verifyByOrder.valid, true);
      assert.equal(verifyByOrder.licenseKey, pushed.licenseKey);

      // 6. Free session allows 1-time PIN sharing & auto-expires after freeSessionLimitMs.
      const reg = await emitAck(host, 'host:register', {
        pin: '121212',
        hostName: 'Free Host',
      });
      const incomingP = waitForEvent(host, 'host:incoming-request');
      await emitAck(controller, 'controller:request-connect', {
        deviceId: reg.deviceId,
        pin: '121212',
        controllerName: 'Free Tester',
      });
      const incoming = await incomingP;
      const ctrlApprovedFreeP = waitForEvent(controller, 'session:approved');
      const freeLimitEndedP = waitForEvent(controller, 'session:ended', 1500);
      await emitAck(host, 'host:respond-request', {
        requestId: incoming.requestId,
        accepted: true,
        allowControl: true,
      });
      const freeApproved = await ctrlApprovedFreeP;
      assert.equal(freeApproved.tier, 'free');
      assert.equal(freeApproved.maxDurationMs, 140);

      const freeEnded = await freeLimitEndedP;
      assert.equal(freeEnded.code, 'FREE_LIMIT_REACHED');

      // 7. Enabling unattended access without Pro fails with PRO_REQUIRED; succeeds with Pro licenseKey.
      const deniedUnattended = await emitAck(host, 'host:update-unattended', {
        enabled: true,
        password: 'MyStrongPassword99',
      });
      assert.equal(deniedUnattended.ok, false);
      assert.equal(deniedUnattended.code, 'PRO_REQUIRED');

      const allowedUnattended = await emitAck(host, 'host:update-unattended', {
        enabled: true,
        password: 'MyStrongPassword99',
        licenseKey: pushed.licenseKey,
      });
      assert.equal(allowedUnattended.ok, true);

      // Pro session gets tier === 'pro' and maxDurationMs === null (does not expire at 140ms!).
      const proApprovedP = waitForEvent(controller, 'session:approved');
      const proConn = await emitAck(controller, 'controller:request-connect', {
        deviceId: reg.deviceId,
        secret: 'MyStrongPassword99',
        controllerName: 'Pro Laptop',
        licenseKey: pushed.licenseKey,
      });
      assert.equal(proConn.ok, true);
      const proApproved = await proApprovedP;
      assert.equal(proApproved.tier, 'pro');
      assert.equal(proApproved.maxDurationMs, null);

      let endedPrematurely = false;
      controller.once('session:ended', () => {
        endedPrematurely = true;
      });
      await new Promise((r) => setTimeout(r, 220));
      assert.equal(endedPrematurely, false);
    } finally {
      host.disconnect();
      controller.disconnect();
      srv.io.close();
      await new Promise((resolve) => srv.httpServer.close(resolve));
    }
  });

  it('enforces Supabase single-device lock (max 1 device), owner deactivation, and email+phone recovery', async () => {
    const cfSecret = 'cfsk_ma_test_single_device_lock_secret';
    const subscriptionsDb = new Map(); // licenseKey -> { planId, email, phone, boundToken, boundName }

    const mockSupabaseFetch = async (url, init = {}) => {
      assert.match(url, /\/functions\/v1\/duo-db$/);
      const { action, params } = JSON.parse(init.body);

      if (action === 'fulfill_paid_order') {
        subscriptionsDb.set(params.p_license_key, {
          planId: params.p_plan_id,
          email: params.p_email.toLowerCase(),
          phone: params.p_phone,
          boundToken: '',
          boundName: '',
        });
        return { ok: true, status: 200, json: async () => ({ ok: true, registered: true }) };
      }

      if (action === 'activate_or_check_device') {
        const key = params.p_license_key;
        const tok = params.p_install_token;
        if (!tok || tok.length < 12) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: false, code: 'MISSING_DEVICE_TOKEN', error: 'Device token required' }),
          };
        }
        if (!subscriptionsDb.has(key)) {
          subscriptionsDb.set(key, {
            planId: params.p_plan_id,
            email: '',
            phone: '',
            boundToken: '',
            boundName: '',
          });
        }
        const sub = subscriptionsDb.get(key);
        if (!sub.boundToken || sub.boundToken === tok) {
          sub.boundToken = tok;
          sub.boundName = params.p_device_name || 'Device 1';
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, bound: true, activeDevices: 1, maxDevices: 1 }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: false,
            code: 'DEVICE_LIMIT_REACHED',
            boundDeviceName: sub.boundName,
            error: `Locked to ${sub.boundName} (1-device limit).`,
          }),
        };
      }

      if (action === 'deactivate_device') {
        const sub = subscriptionsDb.get(params.p_license_key);
        if (!sub || sub.boundToken !== params.p_install_token) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: false, error: 'Not the bound device' }),
          };
        }
        sub.boundToken = '';
        sub.boundName = '';
        return { ok: true, status: 200, json: async () => ({ ok: true, released: true }) };
      }

      if (action === 'recover_by_email_phone') {
        const match = Array.from(subscriptionsDb.entries()).find(
          ([, v]) => v.email === params.p_email.toLowerCase() && v.phone === params.p_phone
        );
        if (!match) {
          return { ok: true, status: 200, json: async () => ({ ok: false, code: 'NOT_FOUND', error: 'Not found' }) };
        }
        const [licKey, sub] = match;
        if (sub.boundToken && sub.boundToken !== params.p_install_token) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: false,
              code: 'DEVICE_LIMIT_REACHED',
              error: `Already active on ${sub.boundName}`,
            }),
          };
        }
        sub.boundToken = params.p_install_token;
        sub.boundName = params.p_device_name || 'Recovered Device';
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, licenseKey: licKey, planId: sub.planId }),
        };
      }

      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };

    const mockCashfreeFetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        cf_order_id: '777888',
        order_id: 'duo_yearly_locktest1',
        order_amount: 1000.0,
        order_status: 'PAID',
        created_at: '2027-01-01T12:00:00Z',
        customer_details: {
          customer_email: 'owner@example.com',
          customer_phone: '9876543210',
          customer_name: 'Owner',
        },
        order_tags: { plan: 'yearly' },
      }),
    });

    const srv = createSignalingServer({
      corsOrigin: '*',
      billingEnv: {
        CASHFREE_APP_ID: 'TEST_APP',
        CASHFREE_SECRET_KEY: cfSecret,
        CASHFREE_ENV: 'sandbox',
      },
      billingFetch: mockCashfreeFetch,
      billingStorePath: null,
      supabaseEnabled: true,
      supabaseFetch: mockSupabaseFetch,
      enforceProUnattended: true,
    });
    await new Promise((resolve) => srv.httpServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${srv.httpServer.address().port}`;

    const host = await connectClient(baseUrl);
    const friendCtrl = await connectClient(baseUrl);
    try {
      // Fulfill paid order -> stored in Supabase with max_devices = 1.
      const orderRes = await (await fetch(`${baseUrl}/api/billing/order/duo_yearly_locktest1`)).json();
      assert.equal(orderRes.ok, true);
      const licenseKey = orderRes.licenseKey;

      // 1. Device A activates license -> succeeds (1/1 bound).
      const devAToken = 'inst_owner_macbook_111122223333';
      const devARes = await fetch(`${baseUrl}/api/billing/verify-license`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          licenseKey,
          installToken: devAToken,
          deviceName: 'Owner MacBook',
          platform: 'darwin',
        }),
      });
      assert.equal(devARes.status, 200);
      const devAData = await devARes.json();
      assert.equal(devAData.valid, true);
      assert.equal(devAData.activeDevices, 1);

      // 2. Device B (friend) tries to activate the SAME key -> rejected with 403 DEVICE_LIMIT_REACHED!
      const devBToken = 'inst_friend_windows_444455556666';
      const devBRes = await fetch(`${baseUrl}/api/billing/verify-license`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          licenseKey,
          installToken: devBToken,
          deviceName: 'Friend PC',
          platform: 'win32',
        }),
      });
      assert.equal(devBRes.status, 403);
      const devBData = await devBRes.json();
      assert.equal(devBData.valid, false);
      assert.equal(devBData.code, 'DEVICE_LIMIT_REACHED');

      // 3. Device B cannot hijack via Email + Phone recovery while Device A is bound.
      const blockedRecover = await fetch(`${baseUrl}/api/billing/recover`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'owner@example.com',
          phone: '9876543210',
          installToken: devBToken,
          deviceName: 'Friend PC',
        }),
      });
      assert.equal(blockedRecover.status, 403);

      // 4. Device B also cannot bypass the 1-device lock on Socket.io unattended host settings.
      await emitAck(friendCtrl, 'host:register', { pin: '334455', hostName: 'Friend Host' });
      const friendUnattended = await emitAck(friendCtrl, 'host:update-unattended', {
        enabled: true,
        password: 'FriendPassword99',
        licenseKey,
        installToken: devBToken,
      });
      assert.equal(friendUnattended.ok, false);
      assert.equal(friendUnattended.code, 'PRO_REQUIRED');

      // 5. Device B cannot deactivate Device A's lock (wrong installToken).
      const spoofDeact = await fetch(`${baseUrl}/api/billing/deactivate-device`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ licenseKey, installToken: devBToken }),
      });
      assert.equal(spoofDeact.status, 400);

      // 6. Owner Device A deactivates its own device -> releases slot, allowing transfer to new PC!
      const ownerDeact = await fetch(`${baseUrl}/api/billing/deactivate-device`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ licenseKey, installToken: devAToken }),
      });
      assert.equal(ownerDeact.status, 200);

      const newPcRecover = await fetch(`${baseUrl}/api/billing/recover`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'owner@example.com',
          phone: '9876543210',
          installToken: devBToken,
          deviceName: 'Owner New Windows PC',
          platform: 'win32',
        }),
      });
      assert.equal(newPcRecover.status, 200);
      const recovered = await newPcRecover.json();
      assert.equal(recovered.ok, true);
      assert.equal(recovered.licenseKey, licenseKey);
    } finally {
      host.disconnect();
      friendCtrl.disconnect();
      srv.io.close();
      await new Promise((resolve) => srv.httpServer.close(resolve));
    }
  });

  it('supports /admin password setup, 1-click payment toggle, live price updates, and comp Pro keys', async () => {
    const cfSecret = 'cfsk_ma_test_admin_dynamic_pricing';
    let lastCreatedAmount = 0;

    const srv = createSignalingServer({
      corsOrigin: '*',
      billingEnv: {
        CASHFREE_APP_ID: 'TEST_ADMIN_CF',
        CASHFREE_SECRET_KEY: cfSecret,
        CASHFREE_ENV: 'sandbox',
      },
      billingFetch: async (_url, init = {}) => {
        const body = JSON.parse(init.body);
        lastCreatedAmount = body.order_amount;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            cf_order_id: '888111',
            order_id: body.order_id,
            order_amount: body.order_amount,
            payment_session_id: `session_${body.order_id}`,
          }),
        };
      },
      billingStorePath: null,
      supabaseEnabled: false,
      enforceProUnattended: true,
    });
    await new Promise((resolve) => srv.httpServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${srv.httpServer.address().port}`;

    const host = await connectClient(baseUrl);
    const ctrl = await connectClient(baseUrl);
    try {
      // 1. /admin page serves HTML cleanly and status starts without password.
      const adminPage = await fetch(`${baseUrl}/admin`);
      assert.equal(adminPage.status, 200);
      const st0 = await (await fetch(`${baseUrl}/api/admin/status`)).json();
      assert.equal(st0.hasAdminPassword, false);

      // 2. Unauthenticated admin settings call must fail with 401.
      const unauth = await fetch(`${baseUrl}/api/admin/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ billingEnabled: false }),
      });
      assert.equal(unauth.status, 401);

      // 3. First-time setup creates password & rejects second setup call.
      const setupRes = await (
        await fetch(`${baseUrl}/api/admin/setup`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: 'MyAdminSecretPassword!' }),
        })
      ).json();
      assert.equal(setupRes.ok, true);
      assert.ok(setupRes.token);

      const secondSetup = await fetch(`${baseUrl}/api/admin/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'AttackerOverwritePassword!' }),
      });
      assert.equal(secondSetup.status, 400);

      // 4. 1-Click "Remove Payment" (billingEnabled: false) broadcasts live & unlocks unattended access without a license!
      const cfgBroadcastP = waitForEvent(ctrl, 'billing:config-updated');
      const disableRes = await (
        await fetch(`${baseUrl}/api/admin/settings`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${setupRes.token}`,
          },
          body: JSON.stringify({ billingEnabled: false }),
        })
      ).json();
      assert.equal(disableRes.ok, true);
      assert.equal(disableRes.config.billingEnabled, false);
      const liveCfg = await cfgBroadcastP;
      assert.equal(liveCfg.billingEnabled, false);

      const reg = await emitAck(host, 'host:register', { pin: '565656', hostName: 'Free Mode Host' });
      const freeUnattended = await emitAck(host, 'host:update-unattended', {
        enabled: true,
        password: 'FreeModeUnattended88',
      });
      assert.equal(freeUnattended.ok, true);

      const ctrlApprovedP = waitForEvent(ctrl, 'session:approved');
      const freeAutoConnect = await emitAck(ctrl, 'controller:request-connect', {
        deviceId: reg.deviceId,
        secret: 'FreeModeUnattended88',
        controllerName: 'Friend Mac',
      });
      assert.equal(freeAutoConnect.ok, true);
      const approved = await ctrlApprovedP;
      assert.equal(approved.tier, 'pro');
      assert.equal(approved.maxDurationMs, null);
      ctrl.emit('session:end', { reason: 'done' });
      await waitForEvent(host, 'session:ended');

      // 5. Re-enable payments & update dynamic pricing (Monthly ₹149, Yearly ₹799) -> reflected on /pricing & Cashfree orders!
      const enableRes = await (
        await fetch(`${baseUrl}/api/admin/settings`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${setupRes.token}`,
          },
          body: JSON.stringify({
            billingEnabled: true,
            monthlyPriceInr: 149,
            yearlyPriceInr: 799,
            freeSessionMinutes: 10,
          }),
        })
      ).json();
      assert.equal(enableRes.ok, true);
      assert.equal(enableRes.config.billingEnabled, true);

      const pricingHtml = await (await fetch(`${baseUrl}/pricing`)).text();
      assert.match(pricingHtml, /₹149/);
      assert.match(pricingHtml, /₹799/);

      const newOrder = await (
        await fetch(`${baseUrl}/api/billing/create-order`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            planId: 'monthly',
            customerName: 'Buyer',
            customerEmail: 'buyer@example.com',
            customerPhone: '9876543210',
          }),
        })
      ).json();
      assert.equal(newOrder.ok, true);
      assert.equal(lastCreatedAmount, 149);

      // 6. Generate a 1-click free Owner comp Pro key.
      const compRes = await (
        await fetch(`${baseUrl}/api/admin/comp-license`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${setupRes.token}`,
          },
          body: JSON.stringify({ planId: 'yearly', email: 'vip@example.com' }),
        })
      ).json();
      assert.equal(compRes.ok, true);
      assert.match(compRes.licenseKey, /^DUO1\./);
      assert.equal(srv.billing.verifyLicenseKey(compRes.licenseKey).valid, true);
    } finally {
      host.disconnect();
      ctrl.disconnect();
      srv.io.close();
      await new Promise((resolve) => srv.httpServer.close(resolve));
    }
  });
});
