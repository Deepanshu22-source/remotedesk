const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const CASHFREE_API_VERSION = '2023-08-01';
const LICENSE_PREFIX = 'DUO1';
const DAY_MS = 24 * 60 * 60 * 1000;

const PLANS = Object.freeze({
  monthly: Object.freeze({
    id: 'monthly',
    name: 'Duo Pro Monthly',
    amountInr: 199,
    currency: 'INR',
    durationDays: 30,
    priceLabel: '₹199',
    periodLabel: '/ month',
    badge: '30-Day Pass',
    description: 'Unlimited remote sessions, unattended access, file transfer & two-way voice for 30 days.',
  }),
  yearly: Object.freeze({
    id: 'yearly',
    name: 'Duo Pro Yearly',
    amountInr: 1000,
    currency: 'INR',
    durationDays: 365,
    priceLabel: '₹1,000',
    periodLabel: '/ year',
    badge: 'Save 58%',
    description: 'Full Duo Pro access across Mac, Windows, Android & Web for 365 days (just ₹83/mo).',
  }),
});

function base64UrlEncode(bufOrStr) {
  const buf = Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(String(bufOrStr), 'utf8');
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlDecode(str) {
  const normalized = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + pad, 'base64');
}

function maskEmail(email) {
  const clean = String(email || '').trim().toLowerCase();
  const at = clean.indexOf('@');
  if (at <= 0) return '';
  const local = clean.slice(0, at);
  const domain = clean.slice(at + 1);
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}${'*'.repeat(Math.max(2, local.length - visible.length))}@${domain}`;
}

function sanitizePhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) {
    return digits.slice(2);
  }
  if (digits.length === 11 && digits.startsWith('0')) {
    return digits.slice(1);
  }
  return digits;
}

function isValidEmail(email) {
  const s = String(email || '').trim();
  return s.length >= 5 && s.length <= 160 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
}

function resolveCashfreeMode(env = process.env) {
  const explicit = String(env.CASHFREE_ENV || '').trim().toLowerCase();
  if (explicit === 'production' || explicit === 'prod' || explicit === 'live') {
    return 'production';
  }
  if (explicit === 'sandbox' || explicit === 'test') {
    return 'sandbox';
  }
  const secret = String(env.CASHFREE_SECRET_KEY || '');
  const appId = String(env.CASHFREE_APP_ID || '');
  if (/(_test_|^TEST)/i.test(secret) || /^TEST/i.test(appId)) {
    return 'sandbox';
  }
  if (/(_prod_)/i.test(secret)) {
    return 'production';
  }
  return env.NODE_ENV === 'production' ? 'production' : 'sandbox';
}

function resolveLicenseSecret(env = process.env) {
  if (typeof env.LICENSE_SIGNING_SECRET === 'string' && env.LICENSE_SIGNING_SECRET.trim().length >= 16) {
    return env.LICENSE_SIGNING_SECRET.trim();
  }
  if (typeof env.CASHFREE_SECRET_KEY === 'string' && env.CASHFREE_SECRET_KEY.trim().length >= 8) {
    return crypto
      .createHmac('sha256', env.CASHFREE_SECRET_KEY.trim())
      .update('duo-pro-license-signing-v1')
      .digest('hex');
  }
  return 'duo-dev-fallback-license-secret-change-in-prod';
}

class BillingManager {
  constructor(options = {}) {
    this.env = options.env || process.env;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.db = options.dbStore || null;
    this.storePath =
      options.storePath !== undefined
        ? options.storePath
        : path.join(__dirname, '..', 'data', 'subscriptions.json');
    /** @type {Map<string, { orderId: string, planId: string, checkoutSessionId: string, deviceId: string, email: string, phone: string, fullName: string, createdAt: number }>} */
    this.pendingOrders = new Map();
    /** @type {Map<string, { orderId: string, planId: string, licenseKey: string, expiresAt: number, issuedAt: number, emailMasked: string, checkoutSessionId: string }>} */
    this.paidOrders = new Map();
    /** @type {Map<string, { expiresAt: number, cachedUntil: number, activeDevices: number, maxDevices: number }>} */
    this.deviceBindingCache = new Map();
    this._loadStore();
  }

  _loadStore() {
    if (!this.storePath) return;
    try {
      if (!fs.existsSync(this.storePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.storePath, 'utf8'));
      if (Array.isArray(parsed?.paidOrders)) {
        for (const item of parsed.paidOrders) {
          if (item?.orderId && item?.licenseKey) {
            this.paidOrders.set(item.orderId, item);
          }
        }
      }
    } catch {
      // ignore corrupt or unreadable cache file
    }
  }

  _saveStore() {
    if (!this.storePath) return;
    try {
      fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
      const entries = Array.from(this.paidOrders.values()).slice(-2000);
      fs.writeFileSync(this.storePath, JSON.stringify({ paidOrders: entries }, null, 2), 'utf8');
    } catch {
      // ephemeral filesystem fallback — deterministic signed tokens still work
    }
  }

  getMode() {
    return resolveCashfreeMode(this.env);
  }

  getApiBaseUrl() {
    return this.getMode() === 'production'
      ? 'https://api.cashfree.com/pg'
      : 'https://sandbox.cashfree.com/pg';
  }

  isGatewayConfigured() {
    const appId = String(this.env.CASHFREE_APP_ID || '').trim();
    const secret = String(this.env.CASHFREE_SECRET_KEY || '').trim();
    return Boolean(appId && secret);
  }

  getPublicConfig() {
    return {
      gateway: 'cashfree',
      configured: this.isGatewayConfigured(),
      mode: this.getMode(),
      freeSessionMinutes: 5,
      maxDevicesPerLicense: 1,
      database: this.db?.getPublicStatus ? this.db.getPublicStatus() : { enabled: false },
      plans: Object.values(PLANS),
    };
  }

  issueLicenseKey({ planId, orderId, email = '', issuedAtMs = Date.now() }) {
    const plan = PLANS[planId] || PLANS.monthly;
    const iatSec = Math.floor(issuedAtMs / 1000);
    const expSec = iatSec + plan.durationDays * 24 * 60 * 60;
    const payload = {
      v: 1,
      p: plan.id,
      iat: iatSec,
      exp: expSec,
      oid: String(orderId || '').slice(0, 64),
      em: maskEmail(email),
    };
    const encodedPayload = base64UrlEncode(JSON.stringify(payload));
    const sigBuf = crypto
      .createHmac('sha256', resolveLicenseSecret(this.env))
      .update(`${LICENSE_PREFIX}.${encodedPayload}`)
      .digest()
      .subarray(0, 24);
    const encodedSig = base64UrlEncode(sigBuf);
    const licenseKey = `${LICENSE_PREFIX}.${encodedPayload}.${encodedSig}`;
    return {
      licenseKey,
      planId: plan.id,
      planName: plan.name,
      issuedAt: iatSec * 1000,
      expiresAt: expSec * 1000,
      emailMasked: payload.em,
    };
  }

  verifyLicenseKey(rawKey, nowMs = Date.now()) {
    if (typeof rawKey !== 'string') {
      return { valid: false, tier: 'free', reason: 'No license key provided' };
    }
    const trimmed = rawKey.trim();
    if (!trimmed) {
      return { valid: false, tier: 'free', reason: 'Empty license key' };
    }
    const parts = trimmed.split('.');
    if (parts.length !== 3 || parts[0] !== LICENSE_PREFIX) {
      return { valid: false, tier: 'free', reason: 'Invalid license key format' };
    }
    const [, encodedPayload, encodedSig] = parts;
    let actualSig;
    try {
      actualSig = base64UrlDecode(encodedSig);
    } catch {
      return { valid: false, tier: 'free', reason: 'Malformed license signature' };
    }
    const expectedSig = crypto
      .createHmac('sha256', resolveLicenseSecret(this.env))
      .update(`${LICENSE_PREFIX}.${encodedPayload}`)
      .digest()
      .subarray(0, 24);

    if (actualSig.length !== expectedSig.length || !crypto.timingSafeEqual(actualSig, expectedSig)) {
      return { valid: false, tier: 'free', reason: 'License signature verification failed' };
    }

    let payload;
    try {
      payload = JSON.parse(base64UrlDecode(encodedPayload).toString('utf8'));
    } catch {
      return { valid: false, tier: 'free', reason: 'Malformed license payload' };
    }

    const plan = PLANS[payload?.p];
    const expMs = Number(payload?.exp) * 1000;
    const iatMs = Number(payload?.iat) * 1000;
    if (!plan || !Number.isFinite(expMs) || !Number.isFinite(iatMs)) {
      return { valid: false, tier: 'free', reason: 'Corrupt license fields' };
    }
    if (expMs <= nowMs) {
      return {
        valid: false,
        expired: true,
        tier: 'free',
        planId: plan.id,
        planName: plan.name,
        expiresAt: expMs,
        reason: 'Your Duo Pro pass has expired. Renew to continue.',
      };
    }

    const daysRemaining = Math.max(1, Math.ceil((expMs - nowMs) / DAY_MS));
    return {
      valid: true,
      tier: 'pro',
      planId: plan.id,
      planName: plan.name,
      issuedAt: iatMs,
      expiresAt: expMs,
      daysRemaining,
      orderId: String(payload.oid || ''),
      emailMasked: String(payload.em || ''),
    };
  }

  verifyWebhookSignature(rawBody, timestamp, signature) {
    if (!this.isGatewayConfigured()) return false;
    if (typeof rawBody !== 'string' || !timestamp || typeof signature !== 'string') {
      return false;
    }
    const secret = String(this.env.CASHFREE_SECRET_KEY || '').trim();
    const computed = crypto
      .createHmac('sha256', secret)
      .update(`${timestamp}${rawBody}`)
      .digest('base64');
    const a = Buffer.from(computed, 'utf8');
    const b = Buffer.from(signature.trim(), 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  async createCheckoutOrder({
    planId,
    customerName,
    customerEmail,
    customerPhone,
    deviceId = '',
    checkoutSessionId = '',
    returnBaseUrl,
  }) {
    const plan = PLANS[planId];
    if (!plan) {
      return { ok: false, code: 'INVALID_PLAN', error: 'Invalid subscription plan selected.' };
    }
    const email = String(customerEmail || '').trim().toLowerCase();
    if (!isValidEmail(email)) {
      return { ok: false, code: 'INVALID_EMAIL', error: 'Please enter a valid email address.' };
    }
    const phone = sanitizePhone(customerPhone);
    if (!/^\d{10}$/.test(phone)) {
      return { ok: false, code: 'INVALID_PHONE', error: 'Please enter a valid 10-digit mobile number.' };
    }
    const name = String(customerName || email.split('@')[0] || 'Duo Customer')
      .trim()
      .slice(0, 80);

    if (!this.isGatewayConfigured()) {
      return {
        ok: false,
        code: 'GATEWAY_NOT_CONFIGURED',
        error: 'Cashfree keys (CASHFREE_APP_ID and CASHFREE_SECRET_KEY) are not set on the server yet.',
      };
    }

    const orderId = `duo_${plan.id}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const customerId = `cust_${crypto.createHash('sha256').update(email).digest('hex').slice(0, 18)}`;
    const cleanBase = String(returnBaseUrl || '').replace(/\/+$/, '');
    const safeCs = String(checkoutSessionId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
    const returnUrl = `${cleanBase}/checkout?order_id={order_id}${safeCs ? `&cs=${encodeURIComponent(safeCs)}` : ''}`;
    const notifyUrl = /^https:\/\//i.test(cleanBase)
      ? `${cleanBase}/api/billing/cashfree-webhook`
      : undefined;

    const orderMeta = { return_url: returnUrl };
    if (notifyUrl) orderMeta.notify_url = notifyUrl;

    const body = {
      order_id: orderId,
      order_amount: Number(plan.amountInr.toFixed(2)),
      order_currency: 'INR',
      order_note: `${plan.name} (${plan.durationDays} days)`,
      customer_details: {
        customer_id: customerId,
        customer_name: name,
        customer_email: email,
        customer_phone: phone,
      },
      order_meta: orderMeta,
      order_tags: {
        plan: plan.id,
        device_id: String(deviceId || '').slice(0, 32),
        cs: safeCs,
      },
    };

    let cfRes;
    try {
      cfRes = await this.fetchImpl(`${this.getApiBaseUrl()}/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-version': CASHFREE_API_VERSION,
          'x-client-id': String(this.env.CASHFREE_APP_ID).trim(),
          'x-client-secret': String(this.env.CASHFREE_SECRET_KEY).trim(),
        },
        body: JSON.stringify(body),
      });
    } catch (err) {
      return {
        ok: false,
        code: 'GATEWAY_UNREACHABLE',
        error: `Could not reach Cashfree API: ${err.message}`,
      };
    }

    let cfData = null;
    try {
      cfData = await cfRes.json();
    } catch {
      cfData = null;
    }

    if (!cfRes.ok || !cfData?.payment_session_id) {
      return {
        ok: false,
        code: 'CASHFREE_ORDER_ERROR',
        error: cfData?.message || `Cashfree rejected order creation (HTTP ${cfRes.status}).`,
      };
    }

    this.pendingOrders.set(orderId, {
      orderId,
      planId: plan.id,
      checkoutSessionId: safeCs,
      deviceId: String(deviceId || '').slice(0, 32),
      email,
      phone,
      fullName: name,
      createdAt: Date.now(),
    });
    if (this.pendingOrders.size > 2000) {
      const oldestKey = this.pendingOrders.keys().next().value;
      if (oldestKey) this.pendingOrders.delete(oldestKey);
    }

    if (this.db?.isEnabled()) {
      this.db
        .recordPendingOrder({
          orderId: cfData.order_id || orderId,
          cfOrderId: String(cfData.cf_order_id || ''),
          planId: plan.id,
          amountInr: plan.amountInr,
          email,
          phone,
          fullName: name,
          checkoutSessionId: safeCs,
        })
        .catch(() => {});
    }

    return {
      ok: true,
      orderId: cfData.order_id || orderId,
      paymentSessionId: cfData.payment_session_id,
      mode: this.getMode(),
      plan,
    };
  }

  async verifyOrderAndIssueLicense(orderId) {
    const cleanOrderId = String(orderId || '').trim();
    if (!/^duo_[a-z0-9_-]{6,80}$/i.test(cleanOrderId)) {
      return { ok: false, code: 'INVALID_ORDER_ID', error: 'Invalid Duo Order ID format.' };
    }

    const cached = this.paidOrders.get(cleanOrderId);
    if (cached) {
      const check = this.verifyLicenseKey(cached.licenseKey);
      return {
        ok: true,
        status: 'PAID',
        orderId: cleanOrderId,
        licenseKey: cached.licenseKey,
        planId: cached.planId,
        planName: PLANS[cached.planId]?.name || 'Duo Pro',
        expiresAt: cached.expiresAt,
        daysRemaining: check.daysRemaining || 0,
        emailMasked: cached.emailMasked || '',
        checkoutSessionId: cached.checkoutSessionId || '',
      };
    }

    if (!this.isGatewayConfigured()) {
      return {
        ok: false,
        code: 'GATEWAY_NOT_CONFIGURED',
        error: 'Cashfree gateway is not configured on this server.',
      };
    }

    let cfRes;
    try {
      cfRes = await this.fetchImpl(`${this.getApiBaseUrl()}/orders/${encodeURIComponent(cleanOrderId)}`, {
        method: 'GET',
        headers: {
          'x-api-version': CASHFREE_API_VERSION,
          'x-client-id': String(this.env.CASHFREE_APP_ID).trim(),
          'x-client-secret': String(this.env.CASHFREE_SECRET_KEY).trim(),
        },
      });
    } catch (err) {
      return {
        ok: false,
        code: 'GATEWAY_UNREACHABLE',
        error: `Could not verify order with Cashfree: ${err.message}`,
      };
    }

    let cfOrder = null;
    try {
      cfOrder = await cfRes.json();
    } catch {
      cfOrder = null;
    }

    if (!cfRes.ok || !cfOrder) {
      return {
        ok: false,
        code: 'ORDER_NOT_FOUND',
        error: cfOrder?.message || 'Order not found.',
      };
    }

    const status = String(cfOrder.order_status || 'ACTIVE').toUpperCase();
    if (status !== 'PAID') {
      return {
        ok: false,
        code: 'ORDER_NOT_PAID',
        status,
        orderId: cleanOrderId,
        error:
          status === 'ACTIVE'
            ? 'Payment is still pending completion.'
            : `Order status is ${status}.`,
      };
    }

    const paidAmount = Number(cfOrder.order_amount) || 0;
    const pending = this.pendingOrders.get(cleanOrderId);
    const taggedPlan = cfOrder.order_tags?.plan || pending?.planId;
    let planId = taggedPlan === 'yearly' || paidAmount >= PLANS.yearly.amountInr ? 'yearly' : 'monthly';
    if (paidAmount < PLANS.monthly.amountInr) {
      return {
        ok: false,
        code: 'AMOUNT_MISMATCH',
        error: 'Paid order amount is below the minimum Duo Pro plan price.',
      };
    }
    if (planId === 'yearly' && paidAmount < PLANS.yearly.amountInr) {
      planId = 'monthly';
    }

    const createdMs = cfOrder.created_at ? Date.parse(cfOrder.created_at) : NaN;
    const issuedAtMs = Number.isFinite(createdMs) ? createdMs : pending?.createdAt || Date.now();
    const email = cfOrder.customer_details?.customer_email || pending?.email || '';
    const phone = sanitizePhone(cfOrder.customer_details?.customer_phone || pending?.phone || '');
    const fullName = cfOrder.customer_details?.customer_name || pending?.fullName || '';
    const checkoutSessionId = String(cfOrder.order_tags?.cs || pending?.checkoutSessionId || '');

    const issued = this.issueLicenseKey({
      planId,
      orderId: cleanOrderId,
      email,
      issuedAtMs,
    });

    if (this.db?.isEnabled()) {
      await this.db.fulfillPaidOrder({
        orderId: cleanOrderId,
        cfOrderId: String(cfOrder.cf_order_id || ''),
        planId: issued.planId,
        amountInr: paidAmount,
        email,
        phone,
        fullName,
        licenseKey: issued.licenseKey,
        issuedAtMs: issued.issuedAt,
        expiresAtMs: issued.expiresAt,
        checkoutSessionId,
      });
    }

    const record = {
      orderId: cleanOrderId,
      planId: issued.planId,
      licenseKey: issued.licenseKey,
      issuedAt: issued.issuedAt,
      expiresAt: issued.expiresAt,
      emailMasked: issued.emailMasked,
      checkoutSessionId,
    };
    this.paidOrders.set(cleanOrderId, record);
    this.pendingOrders.delete(cleanOrderId);
    this._saveStore();

    const verified = this.verifyLicenseKey(issued.licenseKey);
    return {
      ok: true,
      status: 'PAID',
      orderId: cleanOrderId,
      licenseKey: issued.licenseKey,
      planId: issued.planId,
      planName: issued.planName,
      expiresAt: issued.expiresAt,
      daysRemaining: verified.daysRemaining || PLANS[issued.planId].durationDays,
      emailMasked: issued.emailMasked,
      checkoutSessionId,
    };
  }

  _cacheKey(licenseKey, installToken) {
    return crypto
      .createHash('sha256')
      .update(`${String(licenseKey || '').trim()}|${String(installToken || '').trim()}`)
      .digest('hex');
  }

  async verifyAndBindDevice({
    licenseKey,
    installToken = '',
    deviceId = '',
    deviceName = 'Duo Device',
    platform = 'unknown',
  }) {
    const cleanKey = String(licenseKey || '').trim();
    const verified = this.verifyLicenseKey(cleanKey);
    if (!verified.valid) {
      return { ok: false, ...verified, licenseKey: '' };
    }

    if (!this.db?.isEnabled()) {
      return {
        ok: true,
        ...verified,
        licenseKey: cleanKey,
        activeDevices: 1,
        maxDevices: 1,
      };
    }

    const cleanToken = String(installToken || '').trim();
    const ck = this._cacheKey(cleanKey, cleanToken);
    const cached = this.deviceBindingCache.get(ck);
    const now = Date.now();
    if (cached && cached.cachedUntil > now && cached.expiresAt > now) {
      return {
        ok: true,
        ...verified,
        licenseKey: cleanKey,
        activeDevices: cached.activeDevices,
        maxDevices: cached.maxDevices,
      };
    }

    const dbRes = await this.db.activateOrCheckDevice({
      licenseKey: cleanKey,
      installToken: cleanToken,
      deviceId,
      deviceName,
      platform,
      planId: verified.planId,
      issuedAtMs: verified.issuedAt,
      expiresAtMs: verified.expiresAt,
    });

    if (dbRes?.networkError) {
      // Fail-open briefly only if Supabase edge network blips, since HMAC signature is already verified.
      return {
        ok: true,
        ...verified,
        licenseKey: cleanKey,
        activeDevices: 1,
        maxDevices: 1,
      };
    }

    if (!dbRes?.ok) {
      this.deviceBindingCache.delete(ck);
      return {
        ok: false,
        valid: false,
        tier: 'free',
        code: dbRes?.code || 'DEVICE_LOCK_REJECTED',
        boundDeviceName: dbRes?.boundDeviceName || '',
        error: dbRes?.error || 'Could not activate license on this device.',
        reason: dbRes?.error || 'Could not activate license on this device.',
        licenseKey: '',
      };
    }

    this.deviceBindingCache.set(ck, {
      expiresAt: verified.expiresAt,
      cachedUntil: now + 45_000,
      activeDevices: Number(dbRes.activeDevices) || 1,
      maxDevices: Number(dbRes.maxDevices) || 1,
    });
    if (this.deviceBindingCache.size > 4000) {
      const oldest = this.deviceBindingCache.keys().next().value;
      if (oldest) this.deviceBindingCache.delete(oldest);
    }

    return {
      ok: true,
      ...verified,
      licenseKey: cleanKey,
      activeDevices: Number(dbRes.activeDevices) || 1,
      maxDevices: Number(dbRes.maxDevices) || 1,
    };
  }

  async deactivateDevice({ licenseKey, installToken }) {
    const cleanKey = String(licenseKey || '').trim();
    const cleanToken = String(installToken || '').trim();
    const verified = this.verifyLicenseKey(cleanKey);
    if (!verified.valid && !verified.expired) {
      return { ok: false, error: 'Invalid license key.' };
    }
    this.deviceBindingCache.delete(this._cacheKey(cleanKey, cleanToken));
    if (!this.db?.isEnabled()) {
      return { ok: true, released: true };
    }
    return this.db.deactivateDevice({
      licenseKey: cleanKey,
      installToken: cleanToken,
    });
  }

  async recoverLicenseByEmailPhone({
    email,
    phone,
    installToken,
    deviceId = '',
    deviceName = 'Duo Device',
    platform = 'unknown',
  }) {
    if (!this.db?.isEnabled()) {
      return {
        ok: false,
        code: 'DB_DISABLED',
        error: 'Database recovery is not enabled on this server.',
      };
    }
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanPhone = sanitizePhone(phone);
    if (!isValidEmail(cleanEmail) || !/^\d{10}$/.test(cleanPhone)) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        error: 'Enter the valid email address and 10-digit mobile number used during checkout.',
      };
    }
    const dbRes = await this.db.recoverByEmailPhone({
      email: cleanEmail,
      phone: cleanPhone,
      installToken: String(installToken || '').trim(),
      deviceId,
      deviceName,
      platform,
    });
    if (!dbRes?.ok || !dbRes?.licenseKey) {
      return {
        ok: false,
        code: dbRes?.code || 'NOT_FOUND',
        error: dbRes?.error || 'No active Duo Pro subscription found for that email and phone.',
      };
    }
    const verified = this.verifyLicenseKey(dbRes.licenseKey);
    if (!verified.valid) {
      return {
        ok: false,
        code: 'LICENSE_EXPIRED',
        error: verified.reason || 'Recovered subscription has expired.',
      };
    }
    this.deviceBindingCache.set(this._cacheKey(dbRes.licenseKey, installToken), {
      expiresAt: verified.expiresAt,
      cachedUntil: Date.now() + 45_000,
      activeDevices: 1,
      maxDevices: 1,
    });
    return {
      ok: true,
      valid: true,
      ...verified,
      licenseKey: dbRes.licenseKey,
      activeDevices: 1,
      maxDevices: 1,
    };
  }
}

module.exports = {
  PLANS,
  BillingManager,
  resolveCashfreeMode,
  sanitizePhone,
};
