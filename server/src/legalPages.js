function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderPolicyLayout({ title, activePath, supportEmail, bodyHtml, extraScript = '' }) {
  const nav = [
    ['/guide', 'Install Guide'],
    ['/pricing', 'Pricing'],
    ['/terms', 'Terms & Conditions'],
    ['/privacy', 'Privacy Policy'],
    ['/refund', 'Refund & Cancellation'],
  ];
  const navLinks = nav
    .map(
      ([href, label]) =>
        `<a href="${href}" class="nav-link${activePath === href ? ' active' : ''}">${label}</a>`
    )
    .join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)} — Duo</title>
  <link rel="icon" type="image/png" href="/icon-192.png" />
  <style>
    :root {
      --bg: #202124;
      --surface: #292a2d;
      --border: #3c4043;
      --text: #e8eaed;
      --muted: #9aa0a6;
      --primary: #1a73e8;
      --accent: #8ab4f8;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.65;
    }
    .wrap {
      max-width: 820px;
      margin: 0 auto;
      padding: 28px 20px 56px;
    }
    .top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 14px;
      padding-bottom: 18px;
      border-bottom: 1px solid var(--border);
      margin-bottom: 24px;
    }
    .brand {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      text-decoration: none;
      color: var(--text);
      font-weight: 600;
      font-size: 18px;
    }
    .brand img { border-radius: 8px; }
    .nav { display: flex; flex-wrap: wrap; gap: 12px; }
    .nav-link {
      color: var(--muted);
      text-decoration: none;
      font-size: 13.5px;
      padding: 5px 10px;
      border-radius: 999px;
    }
    .nav-link.active, .nav-link:hover {
      color: var(--accent);
      background: rgba(138, 180, 248, 0.12);
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 26px 28px;
    }
    h1 { margin-top: 0; font-size: 24px; }
    h2 { font-size: 17px; margin-top: 22px; color: #fff; }
    p, li { color: #d2d6dc; font-size: 14.5px; }
    .plans {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 16px;
      margin: 18px 0;
    }
    .plan-box {
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 18px;
      background: #202124;
    }
    .plan-box.featured { border-color: var(--accent); }
    .price { font-size: 26px; font-weight: 700; color: #fff; margin: 6px 0; }
      .btn {
      display: inline-block;
      margin-top: 10px;
      padding: 9px 16px;
      background: var(--primary);
      color: #fff;
      text-decoration: none;
      border-radius: 8px;
      font-size: 13.5px;
      font-weight: 500;
      border: none;
      cursor: pointer;
    }
    .cmd-box {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      background: #17181b;
      border: 1px solid var(--border);
      border-radius: 9px;
      padding: 10px 12px;
      margin: 10px 0 14px;
    }
    .cmd-box code, .share-pre {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12.5px;
      color: #e8eaed;
      word-break: break-all;
    }
    .share-pre {
      background: #17181b;
      border: 1px solid var(--border);
      border-radius: 9px;
      padding: 12px;
      white-space: pre-wrap;
      margin: 8px 0;
    }
    .copy-chip {
      flex-shrink: 0;
      background: rgba(138, 180, 248, 0.16);
      color: var(--accent);
      border: 1px solid rgba(138, 180, 248, 0.3);
      border-radius: 7px;
      padding: 6px 12px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .tip-callout {
      background: rgba(138, 180, 248, 0.1);
      border-left: 3px solid var(--accent);
      padding: 11px 14px;
      border-radius: 8px;
      margin: 14px 0;
      font-size: 13.5px;
      color: #d2d6dc;
    }
    footer {
      margin-top: 26px;
      font-size: 13px;
      color: var(--muted);
      text-align: center;
    }
    footer a { color: var(--accent); text-decoration: none; }
  </style>
</head>
<body>
  <div class="wrap">
    <header class="top">
      <a href="/" class="brand">
        <img src="/icon-192.png" width="32" height="32" alt="Duo" />
        <span>Duo</span>
      </a>
      <nav class="nav">${navLinks}</nav>
    </header>
    <main class="card">
      ${bodyHtml}
    </main>
    <footer>
      Contact Support: <a href="mailto:${escapeHtml(supportEmail)}">${escapeHtml(supportEmail)}</a> · <a href="/">Back to Duo App</a>
    </footer>
  </div>
  ${extraScript}
</body>
</html>`;
}

function registerLegalRoutes(app, env = process.env, getBillingConfig = null) {
  const supportEmail = String(env.SUPPORT_EMAIL || 'support@duo-remote.app').trim();
  const merchantName = String(env.MERCHANT_LEGAL_NAME || 'Duo Remote Desktop').trim();

  app.get('/guide', (req, res) => {
    const rawFwdHost = req.headers['x-forwarded-host'];
    const fwdHost =
      typeof rawFwdHost === 'string' && rawFwdHost.trim() ? rawFwdHost.split(',')[0].trim() : '';
    const hostHeader = fwdHost || req.get('host') || 'remotedesk-signal-server.onrender.com';
    const rawFwdProto = req.headers['x-forwarded-proto'];
    const fwdProto = typeof rawFwdProto === 'string' ? rawFwdProto.split(',')[0].trim() : '';
    const protocol = fwdProto === 'https' || req.protocol === 'https' ? 'https' : 'http';
    const baseUrl = `${protocol}://${hostHeader}`;

    const html = renderPolicyLayout({
      title: 'Installation Guide (macOS & Windows)',
      activePath: '/guide',
      supportEmail,
      extraScript: '<script src="/guide.js"></script>',
      bodyHtml: `
        <h1>Duo Installation &amp; Setup Guide (macOS &amp; Windows)</h1>
        <p>Follow the steps below to install <strong>Duo</strong> on any Mac or Windows PC in under 30 seconds, grant screen-sharing permissions, and start your first remote session.</p>

        <h2>Part 1 — Install Duo on macOS</h2>
        <div class="tip-callout">
          <strong>Fastest Method (Recommended):</strong> The 1-line Terminal installer automatically verifies the SHA-256 checksum, installs Duo to <code>/Applications</code>, skips the macOS <em>"Move to Trash / Cancel"</em> Gatekeeper popup, and opens Duo.
        </div>
        <p><strong>Option A — 1-Line Terminal Auto-Install (15 Seconds):</strong></p>
        <ol>
          <li>Press <strong>Cmd (⌘) + Space</strong>, type <strong>Terminal</strong>, and press <strong>Enter</strong>.</li>
          <li>Copy and paste this command into Terminal and press <strong>Enter</strong>:</li>
        </ol>
        <div class="cmd-box">
          <code id="guideMacCmd">curl -fsSL ${escapeHtml(baseUrl)}/install.sh | bash</code>
          <button type="button" class="copy-chip" data-copy-target="guideMacCmd">Copy</button>
        </div>

        <p><strong>Option B — Standard <code>.dmg</code> Download:</strong></p>
        <ol>
          <li>Download <a style="color:#8ab4f8" href="/mac"><strong>Duo for macOS (.dmg)</strong></a> and double-click the file.</li>
          <li><strong>Drag Duo into the Applications folder</strong> (do not open it directly from inside the DMG window).</li>
          <li>If macOS shows <em>"Move to Trash / Cancel"</em> or <em>"Duo.app Not Opened"</em>: click <strong>Cancel</strong>, open <strong>Terminal</strong>, and run once:</li>
        </ol>
        <div class="cmd-box">
          <code id="guideMacFix">xattr -cr /Applications/Duo.app &amp;&amp; open -a Duo</code>
          <button type="button" class="copy-chip" data-copy-target="guideMacFix">Copy</button>
        </div>

        <p><strong>First-Time macOS Permissions (When Sharing Your Mac Screen):</strong></p>
        <ul>
          <li><strong>Screen Recording:</strong> Click <strong>Screen Recording</strong> (or <strong>Re-Authorize</strong>) on Duo's top banner → turn <strong>Duo</strong> ON in <em>System Settings → Privacy &amp; Security → Screen Recording</em> → click <strong>Restart App</strong>.</li>
          <li><strong>Accessibility</strong> <em>(for remote mouse/keyboard control)</em>: Click <strong>Accessibility</strong> on Duo's top banner → turn <strong>Duo</strong> ON in <em>System Settings → Privacy &amp; Security → Accessibility</em>.</li>
        </ul>

        <hr style="border:0;border-top:1px solid #3c4043;margin:26px 0;" />

        <h2>Part 2 — Install Duo on Windows 10 &amp; Windows 11</h2>
        <div class="tip-callout">
          <strong>Fastest Method (Recommended):</strong> The 1-line PowerShell command verifies the SHA-256 checksum, unblocks SmartScreen, installs Duo, and launches it automatically.
        </div>
        <p><strong>Option A — 1-Line PowerShell Auto-Install (15 Seconds):</strong></p>
        <ol>
          <li>Right-click the <strong>Start button</strong> (or press <strong>Win + X</strong>) and click <strong>Terminal</strong> (or <strong>PowerShell</strong>).</li>
          <li>Paste this command and press <strong>Enter</strong>:</li>
        </ol>
        <div class="cmd-box">
          <code id="guideWinCmd">irm ${escapeHtml(baseUrl)}/install.ps1 | iex</code>
          <button type="button" class="copy-chip" data-copy-target="guideWinCmd">Copy</button>
        </div>

        <p><strong>Option B — 1-Click <code>.exe</code> Installer (or Zero-Install Portable):</strong></p>
        <ol>
          <li>Download <a style="color:#8ab4f8" href="/win"><strong>Duo 1-Click Installer (.exe)</strong></a> — or <a style="color:#8ab4f8" href="/win-portable"><strong>Duo Portable (.exe — No Install)</strong></a> for locked office PCs.</li>
          <li>If Edge/Chrome says <em>"isn't commonly downloaded"</em>: click <strong>⋯ → Keep → Show more → Keep anyway</strong>.</li>
          <li>If blue <em>"Windows protected your PC"</em> appears: click <strong>More info → Run anyway</strong>.</li>
        </ol>

        <hr style="border:0;border-top:1px solid #3c4043;margin:26px 0;" />

        <h2>Part 3 — How to Connect &amp; Host Safety Shortcuts</h2>
        <ul>
          <li><strong>To Share Your Screen:</strong> Open Duo → click <strong>Generate Code</strong> → share your <strong>9-digit Access ID</strong> and <strong>6-digit PIN</strong> → click <strong>Share (View + Control)</strong> or <strong>Share (View Only)</strong> when prompted.</li>
          <li><strong>To Control Another Device:</strong> Enter the remote computer's <strong>Access ID</strong> and <strong>PIN</strong> in Duo (or at <a style="color:#8ab4f8" href="/">${escapeHtml(baseUrl)}</a> on any browser/phone) and click <strong>Connect</strong>.</li>
          <li><strong>Instant Safety Shortcuts (Host):</strong> Press <strong>Cmd/Ctrl + Shift + P</strong> anytime to <strong>Pause &amp; Blank</strong> your screen, or <strong>Cmd/Ctrl + Shift + Esc</strong> to <strong>Disconnect immediately</strong>.</li>
        </ul>

        <h2>Quick Instructions to Send to a Friend</h2>
        <div class="plans">
          <div class="plan-box">
            <strong>For a Friend on Mac</strong>
            <pre id="shareMacMsg" class="share-pre">Install Duo on your Mac (15 sec):
1. Press Cmd + Space, type Terminal, press Enter.
2. Paste &amp; press Enter:
curl -fsSL ${escapeHtml(baseUrl)}/install.sh | bash
3. Allow Screen Recording &amp; Accessibility, click Generate Code, and send me your ID + PIN.</pre>
            <button type="button" class="copy-chip" data-copy-target="shareMacMsg">Copy Mac Message</button>
          </div>
          <div class="plan-box">
            <strong>For a Friend on Windows</strong>
            <pre id="shareWinMsg" class="share-pre">Install Duo on your Windows PC (15 sec):
1. Press Win + X and click Terminal (or PowerShell).
2. Paste &amp; press Enter:
irm ${escapeHtml(baseUrl)}/install.ps1 | iex
3. Click Generate Code in Duo and send me your 9-digit ID + 6-digit PIN.</pre>
            <button type="button" class="copy-chip" data-copy-target="shareWinMsg">Copy Windows Message</button>
          </div>
        </div>
      `,
    });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.status(200).send(html);
  });

  app.get('/pricing', (_req, res) => {
    const cfg = typeof getBillingConfig === 'function' ? getBillingConfig() : null;
    const plans = Array.isArray(cfg?.plans) ? cfg.plans : [];
    const monthly = plans.find((p) => p.id === 'monthly') || {
      priceLabel: '₹199',
      durationDays: 30,
    };
    const yearly = plans.find((p) => p.id === 'yearly') || {
      priceLabel: '₹1,000',
      durationDays: 365,
      badge: 'Save 58%',
      perMonthLabel: '₹83',
    };
    const freeMins = cfg?.freeSessionMinutes ?? 5;
    const devCount = cfg?.maxDevicesPerLicense ?? 1;
    const devLabel = devCount === 1 ? '1-Device Pro License' : `${devCount}-Device Pro License`;
    const freeBanner =
      cfg && cfg.billingEnabled === false
        ? `<div style="background:rgba(129,201,149,0.16);border:1px solid #81c995;color:#81c995;padding:12px 16px;border-radius:10px;margin-bottom:16px;font-weight:600;">All Duo Pro features are currently unlocked for free — no payment required right now!</div>`
        : '';

    const html = renderPolicyLayout({
      title: 'Pricing & Plans',
      activePath: '/pricing',
      supportEmail,
      bodyHtml: `
        <h1>Duo Pricing &amp; Plans</h1>
        ${freeBanner}
        <p><strong>${escapeHtml(merchantName)}</strong> provides secure, consent-based cross-platform remote desktop software for macOS, Windows, Android, and Web browsers.</p>
        <div class="plans">
          <div class="plan-box">
            <strong>Free Starter</strong>
            <div class="price">₹0</div>
            <ul>
              <li>Share your screen to receive remote support</li>
              <li>${freeMins > 0 ? `${freeMins}-minute test remote control sessions` : 'Remote control sessions included'}</li>
              <li>Explicit one-time PIN consent protection</li>
            </ul>
          </div>
          <div class="plan-box">
            <strong>Duo Pro Monthly</strong>
            <div class="price">${escapeHtml(monthly.priceLabel)} <span style="font-size:13px;font-weight:400;color:#9aa0a6">/ ${Number(monthly.durationDays) || 30} days</span></div>
            <ul>
              <li>Unlimited remote session duration</li>
              <li>Unattended remote access to your own computers</li>
              <li>High-speed file transfer &amp; two-way voice</li>
              <li>${escapeHtml(devLabel)} (transferable anytime)</li>
            </ul>
            <a class="btn" href="/checkout?plan=monthly">Subscribe Monthly — ${escapeHtml(monthly.priceLabel)}</a>
          </div>
          <div class="plan-box featured">
            <strong>Duo Pro Yearly (${escapeHtml(yearly.badge || 'Best Value')})</strong>
            <div class="price">${escapeHtml(yearly.priceLabel)} <span style="font-size:13px;font-weight:400;color:#9aa0a6">/ ${Number(yearly.durationDays) || 365} days</span></div>
            <ul>
              <li>All Duo Pro features for ${Number(yearly.durationDays) || 365} days (${escapeHtml(yearly.perMonthLabel || '₹83')}/mo)</li>
              <li>Unlimited sessions &amp; unattended access</li>
              <li>File transfer, clipboard sync &amp; two-way voice</li>
              <li>${escapeHtml(devLabel)} (transferable anytime)</li>
            </ul>
            <a class="btn" href="/checkout?plan=yearly">Subscribe Yearly — ${escapeHtml(yearly.priceLabel)}</a>
          </div>
        </div>
        <p>All prices are listed in Indian Rupees (INR) and fulfilled instantly as digital software licenses upon payment confirmation.</p>
      `,
    });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.status(200).send(html);
  });

  app.get('/terms', (_req, res) => {
    const html = renderPolicyLayout({
      title: 'Terms & Conditions',
      activePath: '/terms',
      supportEmail,
      bodyHtml: `
        <h1>Terms &amp; Conditions</h1>
        <p>Effective Date: January 1, 2027</p>
        <p>Welcome to <strong>Duo</strong> (operated by <strong>${escapeHtml(merchantName)}</strong>). By downloading, installing, or purchasing a Duo Pro pass, you agree to these Terms &amp; Conditions.</p>
        <h2>1. Authorized &amp; Consent-Based Use Only</h2>
        <p>Duo is designed exclusively for authorized remote technical support and accessing devices that you own or have explicit permission to control. Unauthorized access to any computer or mobile device is strictly prohibited.</p>
        <h2>2. Duo Pro Digital Subscriptions</h2>
        <p>Duo Pro passes are offered in 30-day (₹199 INR) and 365-day (₹1,000 INR) durations. Upon successful payment via Cashfree Payments, a cryptographic Duo Pro License Key is issued immediately for activation inside the app.</p>
        <h2>3. Account &amp; License Key Security</h2>
        <p>You are responsible for keeping your Duo Pro License Key and any unattended access passwords confidential. Sharing abusive or fraudulent traffic may result in rate-limiting or suspension.</p>
        <h2>4. Limitation of Liability</h2>
        <p>The software is provided "as is" without warranties of uninterrupted availability. To the maximum extent permitted under applicable Indian law, ${escapeHtml(merchantName)} shall not be liable for indirect or consequential damages exceeding the subscription fee paid in the preceding billing period.</p>
        <h2>5. Contact Information</h2>
        <p>For billing, technical assistance, or legal inquiries, contact us at <a style="color:#8ab4f8" href="mailto:${escapeHtml(supportEmail)}">${escapeHtml(supportEmail)}</a>.</p>
      `,
    });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.status(200).send(html);
  });

  app.get('/privacy', (_req, res) => {
    const html = renderPolicyLayout({
      title: 'Privacy Policy',
      activePath: '/privacy',
      supportEmail,
      bodyHtml: `
        <h1>Privacy Policy</h1>
        <p>Effective Date: January 1, 2027</p>
        <p><strong>${escapeHtml(merchantName)}</strong> respects your privacy and builds Duo around explicit user visibility and consent.</p>
        <h2>1. Information We Process</h2>
        <ul>
          <li><strong>Connection Signaling Data:</strong> Temporary 9-digit Device IDs, session identifiers, and network IP addresses required to establish peer-to-peer WebRTC connections and prevent brute-force abuse.</li>
          <li><strong>Billing Information:</strong> When purchasing Duo Pro (₹199/month or ₹1,000/year), your name, email address, and phone number are transmitted securely to our payment partner (Cashfree Payments) to process UPI/card transactions and issue your digital license key. We never store your card numbers or UPI PINs.</li>
        </ul>
        <h2>2. Screen, Audio &amp; File Transfers</h2>
        <p>Screen video, microphone voice, and transferred files only flow during an active session that was explicitly initiated or approved on the host device, and stop immediately when paused or disconnected.</p>
        <h2>3. Data Retention &amp; Security</h2>
        <p>Signaling room state is ephemeral. Payment order records are retained strictly as required for license recovery, accounting, and tax compliance.</p>
        <h2>4. Contact Us</h2>
        <p>Questions or deletion requests can be sent to <a style="color:#8ab4f8" href="mailto:${escapeHtml(supportEmail)}">${escapeHtml(supportEmail)}</a>.</p>
      `,
    });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.status(200).send(html);
  });

  app.get('/refund', (_req, res) => {
    const html = renderPolicyLayout({
      title: 'No-Refund & Cancellation Policy',
      activePath: '/refund',
      supportEmail,
      bodyHtml: `
        <h1>No-Refund &amp; Cancellation Policy</h1>
        <p>Effective Date: January 1, 2027</p>
        <h2>1. Test Free Before You Buy</h2>
        <p>Duo provides a free tier (unlimited screen sharing to receive help plus 5-minute test remote control sessions) so you can verify compatibility on your Mac, Windows PC, or Android device before purchasing Duo Pro.</p>
        <h2>2. Strict No-Refund Policy (All Sales Are Final)</h2>
        <p>Because Duo Pro (₹199 / 30 days and ₹1,000 / 365 days) is a digital software license that is issued and unlocked immediately upon payment confirmation, <strong>all sales are final and strictly non-refundable</strong>. No full or partial refunds are provided once an order is completed and a Duo Pro License Key has been generated.</p>
        <h2>3. No Auto-Renewal or Surprise Charges</h2>
        <p>Duo Pro passes are fixed-duration prepaid passes (30 days or 365 days). Your UPI account or card will <strong>never</strong> be auto-debited when your pass expires — you only pay when you manually choose to purchase a new pass.</p>
        <h2>4. Failed / Unsettled Bank Debits</h2>
        <p>If an amount is debited from your bank/UPI app during a failed network transaction where no order was confirmed, the payment gateway / bank automatically reverses the unsettled amount to your source account as per standard RBI/NPCI settlement timelines. For any billing support queries, contact <a style="color:#8ab4f8" href="mailto:${escapeHtml(supportEmail)}">${escapeHtml(supportEmail)}</a>.</p>
      `,
    });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.status(200).send(html);
  });
}

module.exports = { registerLegalRoutes };
