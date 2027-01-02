const DEFAULT_SUPABASE_URL = 'https://ohbgkbhgtbejhktadtlw.supabase.co';
const DEFAULT_SUPABASE_PROJECT_REF = 'ohbgkbhgtbejhktadtlw';
// Supabase anon JWT is a public project-scoped client token verified by the duo-db Edge Function gateway.
const DEFAULT_SUPABASE_ANON_JWT =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im9oYmdrYmhndGJlamhrdGFkdGx3Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTg4MTcyOTYsImV4cCI6MjExNDM5MzI5Nn0.UdvD8cA7Fu6XeP9vZxVKGsqVqFMxzz74NcpwNusRwZ0';

const ACTION_TO_RPC = Object.freeze({
  record_pending_order: 'duo_record_pending_order',
  fulfill_paid_order: 'duo_fulfill_paid_order',
  activate_or_check_device: 'duo_activate_or_check_device',
  deactivate_device: 'duo_deactivate_device',
  recover_by_email_phone: 'duo_recover_by_email_phone',
  log_session_event: 'duo_log_session_event',
  get_app_settings: 'duo_get_app_settings',
  setup_admin_password: 'duo_setup_admin_password',
  verify_admin_password: 'duo_verify_admin_password',
  change_admin_password: 'duo_change_admin_password',
  update_app_settings: 'duo_update_app_settings',
  admin_overview: 'duo_admin_overview',
  admin_manage_subscription: 'duo_admin_manage_subscription',
});

class SupabaseStore {
  constructor(options = {}) {
    const env = options.env || process.env;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.supabaseUrl = String(options.supabaseUrl || env.SUPABASE_URL || DEFAULT_SUPABASE_URL)
      .trim()
      .replace(/\/+$/, '');
    this.serviceRoleKey = String(options.serviceRoleKey || env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
    this.anonJwt = String(options.anonJwt || env.SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_JWT).trim();
    this.sharedSecret = String(options.sharedSecret || env.DUO_DB_SHARED_SECRET || '').trim();

    if (options.enabled !== undefined) {
      this.enabled = Boolean(options.enabled);
    } else if (env.SUPABASE_ENABLED === 'false') {
      this.enabled = false;
    } else if (env.SUPABASE_ENABLED === 'true') {
      this.enabled = true;
    } else {
      this.enabled = Boolean(env.NODE_ENV === 'production' || this.serviceRoleKey);
    }
  }

  isEnabled() {
    return Boolean(this.enabled && this.supabaseUrl && typeof this.fetchImpl === 'function');
  }

  getPublicStatus() {
    return {
      enabled: this.isEnabled(),
      provider: 'supabase-postgres',
      projectRef: DEFAULT_SUPABASE_PROJECT_REF,
      region: 'ap-south-1',
      maxDevicesPerLicense: 1,
    };
  }

  async _invoke(action, params = {}) {
    if (!this.isEnabled()) {
      return { ok: false, skipped: true };
    }
    const rpcName = ACTION_TO_RPC[action];
    if (!rpcName) {
      return { ok: false, error: `Unknown database action: ${action}` };
    }

    try {
      let res;
      if (this.serviceRoleKey) {
        res = await this.fetchImpl(`${this.supabaseUrl}/rest/v1/rpc/${rpcName}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            apikey: this.serviceRoleKey,
            Authorization: `Bearer ${this.serviceRoleKey}`,
          },
          body: JSON.stringify(params),
        });
      } else {
        const headers = {
          'Content-Type': 'application/json',
          apikey: this.anonJwt,
          Authorization: `Bearer ${this.anonJwt}`,
        };
        if (this.sharedSecret) {
          headers['x-duo-db-secret'] = this.sharedSecret;
        }
        res = await this.fetchImpl(`${this.supabaseUrl}/functions/v1/duo-db`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ action, params }),
        });
      }

      let data = null;
      try {
        data = await res.json();
      } catch {
        data = null;
      }

      if (!res.ok) {
        return {
          ok: false,
          code: 'DB_HTTP_ERROR',
          error: data?.error || data?.message || `Database error (HTTP ${res.status})`,
        };
      }
      return data && typeof data === 'object' ? data : { ok: true };
    } catch (err) {
      return {
        ok: false,
        networkError: true,
        code: 'DB_UNREACHABLE',
        error: `Database unreachable: ${err.message}`,
      };
    }
  }

  async recordPendingOrder({
    orderId,
    cfOrderId = '',
    planId,
    amountInr,
    email,
    phone,
    fullName,
    checkoutSessionId = '',
  }) {
    return this._invoke('record_pending_order', {
      p_order_id: String(orderId || ''),
      p_cf_order_id: String(cfOrderId || ''),
      p_plan_id: String(planId || 'monthly'),
      p_amount_inr: Number(amountInr) || 0,
      p_email: String(email || ''),
      p_phone: String(phone || ''),
      p_full_name: String(fullName || ''),
      p_checkout_session_id: String(checkoutSessionId || ''),
    });
  }

  async fulfillPaidOrder({
    orderId,
    cfOrderId = '',
    planId,
    amountInr,
    email = '',
    phone = '',
    fullName = '',
    licenseKey,
    issuedAtMs,
    expiresAtMs,
    maxDevices = 1,
    checkoutSessionId = '',
  }) {
    return this._invoke('fulfill_paid_order', {
      p_order_id: String(orderId || ''),
      p_cf_order_id: String(cfOrderId || ''),
      p_plan_id: String(planId || 'monthly'),
      p_amount_inr: Number(amountInr) || 0,
      p_email: String(email || ''),
      p_phone: String(phone || ''),
      p_full_name: String(fullName || ''),
      p_license_key: String(licenseKey || ''),
      p_issued_at: new Date(Number(issuedAtMs) || Date.now()).toISOString(),
      p_expires_at: new Date(Number(expiresAtMs) || Date.now()).toISOString(),
      p_max_devices: Math.max(1, Math.min(10, Number(maxDevices) || 1)),
      p_checkout_session_id: String(checkoutSessionId || ''),
    });
  }

  async activateOrCheckDevice({
    licenseKey,
    installToken,
    deviceId = '',
    deviceName = 'Duo Device',
    platform = 'unknown',
    planId = 'monthly',
    issuedAtMs = Date.now(),
    expiresAtMs = Date.now() + 30 * 86400 * 1000,
  }) {
    return this._invoke('activate_or_check_device', {
      p_license_key: String(licenseKey || ''),
      p_install_token: String(installToken || ''),
      p_device_id: String(deviceId || ''),
      p_device_name: String(deviceName || 'Duo Device'),
      p_platform: String(platform || 'unknown'),
      p_plan_id: planId === 'yearly' ? 'yearly' : 'monthly',
      p_issued_at: new Date(Number(issuedAtMs) || Date.now()).toISOString(),
      p_expires_at: new Date(Number(expiresAtMs) || Date.now()).toISOString(),
    });
  }

  async deactivateDevice({ licenseKey, installToken }) {
    return this._invoke('deactivate_device', {
      p_license_key: String(licenseKey || ''),
      p_install_token: String(installToken || ''),
    });
  }

  async recoverByEmailPhone({
    email,
    phone,
    installToken,
    deviceId = '',
    deviceName = 'Duo Device',
    platform = 'unknown',
  }) {
    return this._invoke('recover_by_email_phone', {
      p_email: String(email || ''),
      p_phone: String(phone || ''),
      p_install_token: String(installToken || ''),
      p_device_id: String(deviceId || ''),
      p_device_name: String(deviceName || 'Duo Device'),
      p_platform: String(platform || 'unknown'),
    });
  }

  logSessionStart({ sessionId, hostDeviceId = '', hostPlatform = 'unknown', tier = 'free', autoApproved = false }) {
    if (!this.isEnabled()) return;
    this._invoke('log_session_event', {
      p_session_id: String(sessionId || ''),
      p_host_device_id: String(hostDeviceId || ''),
      p_host_platform: String(hostPlatform || 'unknown'),
      p_tier: tier === 'pro' ? 'pro' : 'free',
      p_auto_approved: Boolean(autoApproved),
      p_ended: false,
      p_end_reason: null,
    }).catch(() => {});
  }

  logSessionEnd({ sessionId, reason = 'Disconnected' }) {
    if (!this.isEnabled()) return;
    this._invoke('log_session_event', {
      p_session_id: String(sessionId || ''),
      p_ended: true,
      p_end_reason: String(reason || 'Disconnected'),
    }).catch(() => {});
  }

  async getAppSettings() {
    return this._invoke('get_app_settings', {});
  }

  async setupAdminPassword(password) {
    return this._invoke('setup_admin_password', {
      p_password: String(password || ''),
    });
  }

  async verifyAdminPassword(password) {
    return this._invoke('verify_admin_password', {
      p_password: String(password || ''),
    });
  }

  async changeAdminPassword(currentPassword, newPassword) {
    return this._invoke('change_admin_password', {
      p_current_password: String(currentPassword || ''),
      p_new_password: String(newPassword || ''),
    });
  }

  async updateAppSettings({
    adminPassword,
    billingEnabled,
    monthlyPriceInr,
    monthlyDays,
    yearlyPriceInr,
    yearlyDays,
    freeSessionMinutes,
    maxDevicesPerLicense,
  }) {
    return this._invoke('update_app_settings', {
      p_admin_password: String(adminPassword || ''),
      p_billing_enabled: Boolean(billingEnabled),
      p_monthly_price_inr: Number(monthlyPriceInr),
      p_monthly_days: Number(monthlyDays),
      p_yearly_price_inr: Number(yearlyPriceInr),
      p_yearly_days: Number(yearlyDays),
      p_free_session_minutes: Number(freeSessionMinutes),
      p_max_devices: Number(maxDevicesPerLicense),
    });
  }

  async getAdminOverview(adminPassword, limit = 50) {
    return this._invoke('admin_overview', {
      p_admin_password: String(adminPassword || ''),
      p_limit: Number(limit) || 50,
    });
  }

  async adminManageSubscription(adminPassword, subscriptionId, action) {
    return this._invoke('admin_manage_subscription', {
      p_admin_password: String(adminPassword || ''),
      p_subscription_id: String(subscriptionId || ''),
      p_action: String(action || ''),
    });
  }
}

module.exports = {
  SupabaseStore,
  DEFAULT_SUPABASE_URL,
  DEFAULT_SUPABASE_PROJECT_REF,
};
