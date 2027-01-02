const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const CASHFREE_API_VERSION = '2023-08-01';
const LICENSE_PREFIX = 'DUO1';
const DAY_MS = 24 * 60 * 60 * 1000;
const ADMIN_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

function formatInr(amount) {
  const n = Math.max(1, Math.round(Number(amount) || 0));
  return `₹${n.toLocaleString('en-IN')}`;
}

function buildPlansFromSettings(s) {
  const monthlyPrice = Math.max(1, Math.round(Number(s?.monthlyPriceInr) || 199));
  const monthlyDays = Math.max(1, Math.round(Number(s?.monthlyDays) || 30));
  const yearlyPrice = Math.max(1, Math.round(Number(s?.yearlyPriceInr) || 1000));
  const yearlyDays = Math.max(1, Math.round(Number(s?.yearlyDays) || 365));
  const annualized = monthlyPrice * 12;
  const savePct = annualized > yearlyPrice ? Math.round((1 - yearlyPrice / annualized) * 100) : 0;
  const perMonthEq = Math.max(1, Math.round(yearlyPrice / 12));

  return {
    monthly: {
      id: 'monthly',
      name: 'Duo Pro Monthly',
      amountInr: monthlyPrice,
      currency: 'INR',
      durationDays: monthlyDays,
      priceLabel: formatInr(monthlyPrice),
      periodLabel: '/ month',
      badge: `${monthlyDays}-Day Pass`,
      description: `Unlimited remote sessions, unattended access, file transfer & two-way voice for ${monthlyDays} days.`,
    },
    yearly: {
      id: 'yearly',
      name: 'Duo Pro Yearly',
      amountInr: yearlyPrice,
      currency: 'INR',
      durationDays: yearlyDays,
      priceLabel: formatInr(yearlyPrice),
      periodLabel: '/ year',
      badge: savePct > 0 ? `Save ${savePct}%` : `${yearlyDays}-Day Pass`,
      perMonthLabel: formatInr(perMonthEq),
      description: `Full Duo Pro access for ${yearlyDays} days (just ${formatInr(perMonthEq)}/mo).`,
    },
  };
}

const PLANS = Object.freeze(buildPlansFromSettings({}));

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

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function constantTimeStringEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function hashPasswordLocal(password, saltHex) {
  const salt = saltHex || crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password || ''), salt, 32).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPasswordLocal(password, stored) {
  if (typeof stored !== 'string' || !stored.includes(':')) return false;
  const [salt, expectedHex] = stored.split(':');
  if (!salt || !expectedHex) return false;
  const actualHex = crypto.scryptSync(String(password || ''), salt, 32).toString('hex');
  return constantTimeStringEqual(actualHex, expectedHex);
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
    this.adminSessionKey = crypto.randomBytes(32);
    this.localAdminPasswordHash = '';
    this.settings = {
      billingEnabled:
        options.billingEnabled !== undefined
          ? Boolean(options.billingEnabled)
          : this.env.BILLING_ENABLED !== 'false',
      monthlyPriceInr: clampInt(options.monthlyPriceInr ?? this.env.MONTHLY_PRICE_INR, 1, 500000, 199),
      monthlyDays: clampInt(options.monthlyDays ?? this.env.MONTHLY_DAYS, 1, 3650, 30),
      yearlyPriceInr: clampInt(options.yearlyPriceInr ?? this.env.YEARLY_PRICE_INR, 1, 1000000, 1000),
      yearlyDays: clampInt(options.yearlyDays ?? this.env.YEARLY_DAYS, 1, 3650, 365),
      freeSessionMinutes: clampInt(
        options.freeSessionMinutes ?? this.env.FREE_SESSION_MINUTES,
        0,
        1440,
        5
      ),
      maxDevicesPerLicense: clampInt(
        options.maxDevicesPerLicense ?? this.env.MAX_DEVICES_PER_LICENSE,
        1,
        10,
        1
      ),
      hasAdminPassword: Boolean(String(this.env.ADMIN_PASSWORD || '').trim()),
    };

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
      if (parsed?.settings && typeof parsed.settings === 'object') {
        this._applyLocalSettings(parsed.settings);
      }
      if (typeof parsed?.localAdminPasswordHash === 'string' && parsed.localAdminPasswordHash) {
        this.localAdminPasswordHash = parsed.localAdminPasswordHash;
        this.settings.hasAdminPassword = true;
      }
    } catch {
      // ignore corrupt cache file
    }
  }

  _saveStore() {
    if (!this.storePath) return;
    try {
      fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
      const entries = Array.from(this.paidOrders.values()).slice(-2000);
      fs.writeFileSync(
        this.storePath,
        JSON.stringify(
          {
            settings: this.settings,
            localAdminPasswordHash: this.localAdminPasswordHash,
            paidOrders: entries,
          },
          null,
          2
        ),
        'utf8'
      );
    } catch {
      // ephemeral filesystem fallback
    }
  }

  _applyLocalSettings(raw = {}) {
    if (typeof raw.billingEnabled === 'boolean') {
      this.settings.billingEnabled = raw.billingEnabled;
    }
    if (raw.monthlyPriceInr !== undefined) {
      this.settings.monthlyPriceInr = clampInt(raw.monthlyPriceInr, 1, 500000, this.settings.monthlyPriceInr);
    }
    if (raw.monthlyDays !== undefined) {
      this.settings.monthlyDays = clampInt(raw.monthlyDays, 1, 3650, this.settings.monthlyDays);
    }
    if (raw.yearlyPriceInr !== undefined) {
      this.settings.yearlyPriceInr = clampInt(raw.yearlyPriceInr, 1, 1000000, this.settings.yearlyPriceInr);
    }
    if (raw.yearlyDays !== undefined) {
      this.settings.yearlyDays = clampInt(raw.yearlyDays, 1, 3650, this.settings.yearlyDays);
    }
    if (raw.freeSessionMinutes !== undefined) {
      this.settings.freeSessionMinutes = clampInt(raw.freeSessionMinutes, 0, 1440, this.settings.freeSessionMinutes);
    }
    if (raw.maxDevicesPerLicense !== undefined) {
      this.settings.maxDevicesPerLicense = clampInt(
        raw.maxDevicesPerLicense,
        1,
        10,
        this.settings.maxDevicesPerLicense
      );
    }
    if (typeof raw.hasAdminPassword === 'boolean') {
      this.settings.hasAdminPassword =
        raw.hasAdminPassword ||
        Boolean(String(this.env.ADMIN_PASSWORD || '').trim()) ||
        Boolean(this.localAdminPasswordHash);
    }
  }

  async syncSettingsFromDb() {
    if (!this.db?.isEnabled()) return this.settings;
    const res = await this.db.getAppSettings();
    if (res?.ok) {
      this._applyLocalSettings(res);
    }
    return this.settings;
  }

  isBillingEnabled() {
    return Boolean(this.settings.billingEnabled);
  }

  getFreeSessionLimitMs() {
    if (!this.isBillingEnabled()) return 0;
    return Math.max(0, Math.round(Number(this.settings.freeSessionMinutes || 0) * 60 * 1000));
  }

  getPlansMap() {
    return buildPlansFromSettings(this.settings);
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
    const plansMap = this.getPlansMap();
    const dbStatus = this.db?.getPublicStatus ? this.db.getPublicStatus() : { enabled: false };
    return {
      billingEnabled: this.isBillingEnabled(),
      gateway: 'cashfree',
      configured: this.isGatewayConfigured(),
      mode: this.getMode(),
      freeSessionMinutes: this.settings.freeSessionMinutes,
      maxDevicesPerLicense: this.settings.maxDevicesPerLicense,
      database: {
        ...dbStatus,
        maxDevicesPerLicense: this.settings.maxDevicesPerLicense,
      },
      plans: Object.values(plansMap),
    };
  }

  async getAdminStatus() {
    if (this.db?.isEnabled()) {
      await this.syncSettingsFromDb();
    }
    const envHasPw = Boolean(String(this.env.ADMIN_PASSWORD || '').trim());
    return {
      ok: true,
      hasAdminPassword: Boolean(envHasPw || this.settings.hasAdminPassword || this.localAdminPasswordHash),
      envPasswordConfigured: envHasPw,
      billingEnabled: this.isBillingEnabled(),
    };
  }

  issueAdminToken(verifiedPassword) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.adminSessionKey, iv);
    const payload = JSON.stringify({
      pw: String(verifiedPassword || ''),
      exp: Date.now() + ADMIN_TOKEN_TTL_MS,
    });
    const enc = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `adm1.${base64UrlEncode(iv)}.${base64UrlEncode(enc)}.${base64UrlEncode(tag)}`;
  }

  verifyAdminToken(rawToken) {
    if (typeof rawToken !== 'string' || !rawToken.startsWith('adm1.')) {
      return { ok: false };
    }
    const parts = rawToken.trim().split('.');
    if (parts.length !== 4) return { ok: false };
    try {
      const iv = base64UrlDecode(parts[1]);
      const enc = base64UrlDecode(parts[2]);
      const tag = base64UrlDecode(parts[3]);
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.adminSessionKey, iv);
      decipher.setAuthTag(tag);
      const decoded = JSON.parse(Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8'));
      if (!decoded || Number(decoded.exp) <= Date.now()) {
        return { ok: false };
      }
      return { ok: true, adminPassword: String(decoded.pw || '') };
    } catch {
      return { ok: false };
    }
  }

  async setupAdminPassword(password) {
    const clean = String(password || '').trim();
    if (clean.length < 8) {
      return { ok: false, code: 'TOO_SHORT', error: 'Admin password must be at least 8 characters.' };
    }
    const envPw = String(this.env.ADMIN_PASSWORD || '').trim();
    if (envPw) {
      return { ok: false, code: 'ALREADY_SET', error: 'ADMIN_PASSWORD is already configured on the server.' };
    }
    if (this.db?.isEnabled()) {
      const res = await this.db.setupAdminPassword(clean);
      if (!res?.ok) return res;
      this.settings.hasAdminPassword = true;
      return { ok: true, token: this.issueAdminToken(clean), config: this.getPublicConfig() };
    }
    if (this.localAdminPasswordHash) {
      return { ok: false, code: 'ALREADY_SET', error: 'Admin password is already configured.' };
    }
    this.localAdminPasswordHash = hashPasswordLocal(clean);
    this.settings.hasAdminPassword = true;
    this._saveStore();
    return { ok: true, token: this.issueAdminToken(clean), config: this.getPublicConfig() };
  }

  async loginAdmin(password) {
    const clean = String(password || '');
    const envPw = String(this.env.ADMIN_PASSWORD || '').trim();
    if (envPw) {
      if (!constantTimeStringEqual(clean, envPw)) {
        return { ok: false, code: 'INVALID_PASSWORD', error: 'Incorrect admin password.' };
      }
      if (this.db?.isEnabled() && !this.settings.hasAdminPassword) {
        await this.db.setupAdminPassword(envPw).catch(() => {});
      }
      await this.syncSettingsFromDb();
      return { ok: true, token: this.issueAdminToken(clean), config: this.getPublicConfig() };
    }

    if (this.db?.isEnabled()) {
      const res = await this.db.verifyAdminPassword(clean);
      if (!res?.ok || !res?.valid) {
        return {
          ok: false,
          code: res?.code || 'INVALID_PASSWORD',
          error: res?.error || 'Incorrect admin password.',
        };
      }
      this.settings.hasAdminPassword = true;
      await this.syncSettingsFromDb();
      return { ok: true, token: this.issueAdminToken(clean), config: this.getPublicConfig() };
    }

    if (!this.localAdminPasswordHash) {
      return { ok: false, code: 'NOT_SETUP', error: 'Create your admin password first.' };
    }
    if (!verifyPasswordLocal(clean, this.localAdminPasswordHash)) {
      return { ok: false, code: 'INVALID_PASSWORD', error: 'Incorrect admin password.' };
    }
    return { ok: true, token: this.issueAdminToken(clean), config: this.getPublicConfig() };
  }

  async changeAdminPassword(adminPassword, newPassword) {
    const cleanNew = String(newPassword || '').trim();
    if (cleanNew.length < 8) {
      return { ok: false, error: 'New password must be at least 8 characters.' };
    }
    if (String(this.env.ADMIN_PASSWORD || '').trim()) {
      return {
        ok: false,
        error: 'ADMIN_PASSWORD is set via Render Environment Variables — update it there.',
      };
    }
    if (this.db?.isEnabled()) {
      const res = await this.db.changeAdminPassword(adminPassword, cleanNew);
      if (!res?.ok) return res;
      return { ok: true, token: this.issueAdminToken(cleanNew) };
    }
    if (!verifyPasswordLocal(adminPassword, this.localAdminPasswordHash)) {
      return { ok: false, error: 'Current admin password is incorrect.' };
    }
    this.localAdminPasswordHash = hashPasswordLocal(cleanNew);
    this._saveStore();
    return { ok: true, token: this.issueAdminToken(cleanNew) };
  }

  async updateAdminSettings(adminPassword, patch = {}) {
    const next = {
      billingEnabled:
        typeof patch.billingEnabled === 'boolean'
          ? patch.billingEnabled
          : this.settings.billingEnabled,
      monthlyPriceInr: clampInt(patch.monthlyPriceInr, 1, 500000, this.settings.monthlyPriceInr),
      monthlyDays: clampInt(patch.monthlyDays, 1, 3650, this.settings.monthlyDays),
      yearlyPriceInr: clampInt(patch.yearlyPriceInr, 1, 1000000, this.settings.yearlyPriceInr),
      yearlyDays: clampInt(patch.yearlyDays, 1, 3650, this.settings.yearlyDays),
      freeSessionMinutes: clampInt(
        patch.freeSessionMinutes,
        0,
        1440,
        this.settings.freeSessionMinutes
      ),
      maxDevicesPerLicense: clampInt(
        patch.maxDevicesPerLicense,
        1,
        10,
        this.settings.maxDevicesPerLicense
      ),
    };

    if (this.db?.isEnabled()) {
      const dbRes = await this.db.updateAppSettings({
        adminPassword,
        ...next,
      });
      if (!dbRes?.ok) {
        return {
          ok: false,
          code: dbRes?.code || 'DB_UPDATE_FAILED',
          error: dbRes?.error || 'Failed to save settings to database.',
        };
      }
      this._applyLocalSettings(dbRes);
    } else {
      this._applyLocalSettings(next);
      this._saveStore();
    }

    this.deviceBindingCache.clear();
    return {
      ok: true,
      config: this.getPublicConfig(),
    };
  }

  async getAdminOverview(adminPassword) {
    if (this.db?.isEnabled()) {
      const res = await this.db.getAdminOverview(adminPassword, 60);
      if (!res?.ok) return res;
      return {
        ok: true,
        config: this.getPublicConfig(),
        stats: res.stats || {},
        subscriptions: res.subscriptions || [],
      };
    }

    const subs = Array.from(this.paidOrders.values())
      .slice(-60)
      .reverse()
      .map((item) => ({
        id: item.orderId,
        orderId: item.orderId,
        planId: item.planId,
        status: item.expiresAt > Date.now() ? 'active' : 'expired',
        maxDevices: this.settings.maxDevicesPerLicense,
        issuedAt: new Date(item.issuedAt || Date.now()).toISOString(),
        expiresAt: new Date(item.expiresAt || Date.now()).toISOString(),
        email: item.emailMasked || '',
        phone: '',
        fullName: '',
        activeDevices: 0,
        boundDeviceSummary: '',
      }));
    return {
      ok: true,
      config: this.getPublicConfig(),
      stats: {
        totalCustomers: subs.length,
        paidOrders: subs.length,
        totalRevenueInr: 0,
        activeSubscriptions: subs.filter((s) => s.status === 'active').length,
        boundDevices: 0,
        totalSessions: 0,
      },
      subscriptions: subs,
    };
  }

  async adminManageSubscription(adminPassword, subscriptionId, action) {
    this.deviceBindingCache.clear();
    if (!this.db?.isEnabled()) {
      return { ok: false, error: 'Database management requires Supabase to be enabled.' };
    }
    return this.db.adminManageSubscription(adminPassword, subscriptionId, action);
  }

  async issueCompLicense({ planId = 'yearly', email = '', phone = '', fullName = 'Admin Comp' } = {}) {
    const orderId = `duo_comp_${planId === 'monthly' ? 'monthly' : 'yearly'}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const issued = this.issueLicenseKey({
      planId: planId === 'monthly' ? 'monthly' : 'yearly',
      orderId,
      email,
    });
    if (this.db?.isEnabled()) {
      await this.db.fulfillPaidOrder({
        orderId,
        cfOrderId: 'ADMIN_COMP',
        planId: issued.planId,
        amountInr: 0,
        email,
        phone: sanitizePhone(phone),
        fullName,
        licenseKey: issued.licenseKey,
        issuedAtMs: issued.issuedAt,
        expiresAtMs: issued.expiresAt,
        maxDevices: this.settings.maxDevicesPerLicense,
      });
    }
    this.paidOrders.set(orderId, {
      orderId,
      planId: issued.planId,
      licenseKey: issued.licenseKey,
      issuedAt: issued.issuedAt,
      expiresAt: issued.expiresAt,
      emailMasked: issued.emailMasked,
      checkoutSessionId: '',
    });
    this._saveStore();
    return {
      ok: true,
      orderId,
      ...issued,
    };
  }

  issueLicenseKey({ planId, orderId, email = '', issuedAtMs = Date.now(), durationDaysOverride }) {
    const plansMap = this.getPlansMap();
    const plan = plansMap[planId] || plansMap.monthly;
    const days = clampInt(durationDaysOverride, 1, 3650, plan.durationDays);
    const iatSec = Math.floor(issuedAtMs / 1000);
    const expSec = iatSec + days * 24 * 60 * 60;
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

    const plansMap = this.getPlansMap();
    const plan = plansMap[payload?.p];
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
    if (!this.isBillingEnabled()) {
      return {
        ok: false,
        code: 'BILLING_DISABLED',
        error: 'All Duo features are currently free — payment checkout is disabled.',
      };
    }
    const plansMap = this.getPlansMap();
    const plan = plansMap[planId];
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
        days: String(plan.durationDays),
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

    const plansMap = this.getPlansMap();
    const cached = this.paidOrders.get(cleanOrderId);
    if (cached) {
      const check = this.verifyLicenseKey(cached.licenseKey);
      return {
        ok: true,
        status: 'PAID',
        orderId: cleanOrderId,
        licenseKey: cached.licenseKey,
        planId: cached.planId,
        planName: plansMap[cached.planId]?.name || 'Duo Pro',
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
    const taggedDays = Number(cfOrder.order_tags?.days) || undefined;
    const minPlanPrice = Math.min(plansMap.monthly.amountInr, plansMap.yearly.amountInr);
    if (paidAmount < minPlanPrice && !taggedPlan) {
      return {
        ok: false,
        code: 'AMOUNT_MISMATCH',
        error: 'Paid order amount is below the configured Duo Pro plan price.',
      };
    }
    let planId =
      taggedPlan === 'yearly' || (!taggedPlan && paidAmount >= plansMap.yearly.amountInr)
        ? 'yearly'
        : 'monthly';
    if (!cfOrder.order_tags?.plan && planId === 'yearly' && paidAmount < plansMap.yearly.amountInr) {
      planId = 'monthly';
    }
    if (paidAmount <= 0) {
      return {
        ok: false,
        code: 'AMOUNT_MISMATCH',
        error: 'Paid order amount must be greater than zero.',
      };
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
      durationDaysOverride: taggedDays,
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
        maxDevices: this.settings.maxDevicesPerLicense,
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
      daysRemaining: verified.daysRemaining || plansMap[issued.planId].durationDays,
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
        maxDevices: this.settings.maxDevicesPerLicense,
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
      return {
        ok: true,
        ...verified,
        licenseKey: cleanKey,
        activeDevices: 1,
        maxDevices: this.settings.maxDevicesPerLicense,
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
      maxDevices: Number(dbRes.maxDevices) || this.settings.maxDevicesPerLicense,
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
      maxDevices: Number(dbRes.maxDevices) || this.settings.maxDevicesPerLicense,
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
      maxDevices: this.settings.maxDevicesPerLicense,
    });
    return {
      ok: true,
      valid: true,
      ...verified,
      licenseKey: dbRes.licenseKey,
      activeDevices: 1,
      maxDevices: this.settings.maxDevicesPerLicense,
    };
  }
}

module.exports = {
  PLANS,
  BillingManager,
  buildPlansFromSettings,
  formatInr,
  resolveCashfreeMode,
  sanitizePhone,
};
