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
      // 1. KYC & Checkout pages must all render HTTP 200 with ₹199 & ₹1,000 plans.
      for (const route of ['/checkout', '/pricing', '/terms', '/privacy', '/refund']) {
        const r = await fetch(`${baseUrl}${route}`);
        assert.equal(r.status, 200, `Expected 200 on ${route}`);
        const html = await r.text();
        assert.match(html, /Duo/);
      }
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
});
