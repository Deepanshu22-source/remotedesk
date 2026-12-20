# RemoteDesk

A legitimate, transparent, consent-based cross-platform Remote Desktop application built with **Electron**, **WebRTC**, **Node.js / Socket.io**, and **@nut-tree-fork/nut-js**.

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/Deepanshu22-source/remotedesk)

## Key Features & Privacy Controls
- **Explicit consent required:** Every connection needs a valid Device ID + 6-digit PIN **plus** the Host clicking **Allow (View + Control)**, **Allow (View Only)**, or **Decline**.
- **Always visible:** Active sessions show a persistent status bar inside the app, a live menu-bar / system-tray icon & tooltip, and native OS screen-capture indicators. (No stealth or covert capture features.)
- **Pause / Blank Screen (`Cmd/Ctrl+Shift+P`):** Instantly swaps the outgoing WebRTC stream to a `"Host Paused Screen Sharing"` card and blocks all remote mouse/keyboard input in the main process while you work privately.
- **Instant Disconnect Kill Switch (`Cmd/Ctrl+Shift+Escape`):** Terminates the active session immediately from the UI, tray menu, or global shortcut.
- **Single-window sharing:** Enforced strictly as **View Only** so remote clicks can never hit unrelated windows.
- **Security hardening:** Constant-time PIN verification (`crypto.timingSafeEqual`), brute-force rate limiting (5 failed attempts → 60s lockout), strict paired-session relay verification, Electron `contextIsolation: true` + `sandbox: true` + `nodeIntegration: false`, and main-process input gating.
- **Accurate remote input:** Compensates for `object-fit: contain` letterboxing, throttles/coalesces `mousemove`, maps Retina/DPI display bounds, and releases all held keys/buttons on pause, blur, or disconnect.
- **Whole-Desktop Multi-Monitor Switching:** Switch between connected displays live from the Controller toolbar (or phone/browser top bar) without reconnecting. Remote mouse coordinates automatically remap to the newly active monitor.
- **System Audio Streaming:** Captures system audio via Windows WASAPI loopback and macOS `MacLoopbackAudioForScreenShare` (with selectable `audioinput` device fallback, e.g. **BlackHole 2ch**). Audio automatically mutes when the Host pauses the stream, with a Mute/Unmute toggle on Controllers.
- **Two-Way Clipboard Sync:** Manual Push/Pull plus optional Auto-Sync on Desktop Controllers, and a Clipboard Drawer (with HTTP LAN copy fallback) on Android/Web Controllers. Gated by the Host's **Allow Clipboard Sync & File Transfer** checkbox and blocked when paused.
- **Encrypted P2P File Transfer:** Dedicated WebRTC `'files'` DataChannel using `16 KB` binary chunking and `bufferedamountlow` backpressure. Desktop saves safely into `Downloads/RemoteDesk` (strict filename sanitization, no overwriting existing files, `.part` cleanup on abort, and **Show in Folder** button); supports drag-and-drop onto the remote viewport and 1-tap `Blob` download on mobile/web (250 MB browser limit).
- **24/7 Self-Healing Connectivity & Login Autostart:** Socket.io auto-re-registers active Hosts after Wi-Fi drops or server restarts, runs a 25-second `host:heartbeat`, supports **Launch at OS login** + **Auto-start hosting**, and lets you bake your permanent cloud URL into installers via `npm run set-server -- https://your-server.example.com`.
- **Windows Administrator Elevation & OS Helpers:** On Windows, click **Relaunch as Administrator** inside the Host panel to control elevated Admin apps (uses standard UAC consent). Packaged installers include optional helper scripts in `resources/helpers/` (`windows/install-elevated-startup.ps1` for an elevated Scheduled Task at logon, and `macos/install-launch-agent.sh` for a macOS LaunchAgent).
- **Dynamic Remote Display Resolution Resize:** Native macOS `CoreGraphics` helper (`bin/mac-display-helper`) and Windows Win32 `ChangeDisplaySettingsExW` allow resizing the Host display from the Desktop or Mobile Controller toolbar so small buttons are crisp on phones. Automatically restores your original resolution on disconnect or app quit.
- **Ready for Code Signing & Apple Notarization:** Includes `app/build/entitlements.mac.plist`, `app/scripts/notarize.js`, and optional GitHub Actions secrets (`CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`, `WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD`).

---

## Project Structure
```
remote-desktop-app/
├── server/                  # Node.js + Express + Socket.io signaling server + Android PWA
│   ├── public/              # Touch-optimized Mobile Web / PWA Controller (served at /)
│   ├── scripts/             # PWA icon generator (192px & 512px)
│   ├── src/auth.js          # Device ID/PIN generation, timing-safe check, rate limiter
│   ├── src/rooms.js         # Room registry, approval flow, paired SDP/ICE relay
│   ├── src/index.js         # Express /health, /api/info, static PWA + Socket.io server
│   └── test/signaling.test.js
├── app/                     # Electron Host + Controller desktop app
│   ├── src/main/            # Main process, preload bridge, keyMap, nut-js input controller
│   ├── src/renderer/        # UI, QR connect card, Host & Controller WebRTC engines
│   ├── scripts/generate-icons.js
│   ├── assets/              # App & tray PNG icons (generated)
│   └── test/                # Unit tests + Electron smoke test
├── deploy/                  # Docker Compose + Coturn STUN/TURN templates
└── .github/workflows/       # Automated macOS (.dmg) + Windows (.exe) CI build
```

---

## Control Your Mac from an Android Phone

The signaling server automatically serves a touch-optimized **Mobile Web / PWA Controller** at `/` — no APK or Play Store install required.

### Same Wi-Fi (or Mac connected to your Android Hotspot)
1. Start the signaling server on your Mac (`cd server && npm start`). It prints your local URL, e.g. `http://192.168.1.12:4000`.
2. Start **RemoteDesk** on your Mac and click **Start Hosting**.
3. Scan the **Connect from Android / Mobile** QR code on your Mac with your Android camera (or open `http://<MAC_IP>:4000` in Chrome). The Device ID is pre-filled; the secret PIN is never put in the QR code.
4. Type the **6-digit PIN** on your phone, tap **Connect to Mac**, and click **Allow (View + Control)** on your Mac.
5. *(Optional)* In Chrome on Android, tap **⋮ → Add to Home screen** for a fullscreen app icon.

### Touch Gestures & Mac Keyboard Controls
- **Trackpad mode (default):** Slide 1 finger to move the virtual cursor, tap to left-click (double-tap to double-click), long-press or 2-finger tap to right-click, 2-finger swipe to scroll, pinch to zoom up to 4×, toggle **Drag** to drag windows/files.
- **Direct mode:** Tap directly on Mac buttons/icons; pinch to zoom & pan.
- **Keyboard (`⌨ Keys`):** Opens your Android keyboard (Gboard compatible) to type directly on your Mac.
- **Type Text (`Aa`):** Opens an inline bar to paste passwords, URLs, or commands with optional Enter.
- **Mac shortcut strip:** Sticky modifiers (`⌘ Cmd`, `⌥ Opt`, `⌃ Ctrl`, `⇧ Shift`), `Esc`, `Tab`, arrows, and 1-tap combos (`⌘Space`, `⌘Tab`, `⌘C`, `⌘V`, `⌘Z`, `⌘W`).

### Over 4G / 5G Mobile Data
Deploy `server/` to an HTTPS host (Render, Railway, Fly.io, or your VPS with `deploy/docker-compose.yml`), open its HTTPS URL in Android Chrome, and enter your **TURN server** credentials inside the collapsible **STUN / TURN Settings** (required on most cellular carriers due to CGNAT).

---

## Running Locally

### 1. Start the Signaling Server
```bash
cd server
npm install
npm start
```
The server listens on `http://0.0.0.0:4000` (health check at `/health`).

### 2. Start the Desktop App
```bash
cd app
npm install
npm start
```
- **On the same computer (quick test):** Open two windows/instances or test Host & Controller across two machines on your LAN (set the Controller's **Settings → Signaling Server URL** to `http://<HOST_LAN_IP>:4000`).
- **On macOS first launch:** Open **System Settings → Privacy & Security** and grant **Screen Recording** (to stream video) and **Accessibility** (to allow remote control). The app displays a banner with direct buttons to open both panes.

---

## Tests & Smoke Test
```bash
# Signaling server integration tests
cd server && npm test

# Renderer/main keyMap & letterbox coordinate unit tests
cd app && npm test

# Full Electron startup + nut-js native load + preload security smoke test
cd app && npm run smoke
```

---

## Building Installers

### macOS (`.dmg`) — local on Apple Silicon / Intel Mac
```bash
cd app
npm run dist:mac
```
Output lands in `app/dist/RemoteDesk-1.0.0-arm64.dmg` (or `x64`).

> **Note:** Local builds are unsigned (`CSC_IDENTITY_AUTO_DISCOVERY=false`). When sharing with another Mac, sign & notarize with an Apple Developer ID certificate, or right-click → Open on first launch.

### Windows (`.exe` NSIS) — via GitHub Actions
Because `@nut-tree-fork/nut-js` uses native C++ bindings, build the Windows `.exe` on a Windows runner:
1. Push this repo to GitHub.
2. Run the **Build RemoteDesk Installers** workflow from the **Actions** tab (or push a `v*` tag).
3. Download `RemoteDesk-Windows-exe` (`.exe` installer) and `RemoteDesk-macOS-dmg` artifacts.

---

## Internet Remote Access Setup (Windows ↔ Mac + Phone)

To connect across **different Wi-Fi networks, cities, or 4G/5G mobile data** (not just local Wi-Fi):

### 1. Deploy the Signaling Server (`server/`)
Deploy once to any free/low-cost HTTPS cloud host using the included configs:
- **Render (Blueprint):** Push this repo to GitHub → **New → Blueprint** → select repo (`render.yaml` is pre-configured).
- **Railway:** Create a new project from this repo (`railway.json` builds `server/Dockerfile`).
- **Fly.io:** Run `fly deploy` (`fly.toml` keeps `auto_stop_machines = "off"` so Host rooms stay online).
- **VPS + Coturn:** Use `deploy/docker-compose.yml` + `deploy/turnserver.conf`.

You'll get a public HTTPS URL like `https://remotedesk-signal-server.onrender.com`.

### 2. Enable Cloud TURN Relay (Recommended for Reliable Internet & 4G/5G)
On your cloud host's **Environment Variables**, set **one** of these providers (the server automatically sends short-lived ICE/TURN credentials to both peers when a session starts):
- **Cloudflare Realtime TURN (1 TB/month free):** `CLOUDFLARE_TURN_KEY_ID` + `CLOUDFLARE_TURN_API_TOKEN`
- **Metered TURN:** `METERED_DOMAIN` + `METERED_API_KEY`
- **Self-hosted Coturn (HMAC):** `TURN_URLS` + `TURN_SECRET` (matching `static-auth-secret` in `deploy/turnserver.conf`)
- **Static TURN:** `TURN_URLS` + `TURN_USERNAME` + `TURN_CREDENTIAL`

### 3. Install on Mac & Windows
- **macOS (Apple Silicon):** Install `app/dist/RemoteDesk-1.0.0-arm64.dmg` (grant **Screen Recording** and **Accessibility** on first launch).
- **Windows 10/11 (x64):** Install `app/dist/RemoteDesk Setup 1.0.0.exe` (unsigned local build — click *More info → Run anyway* on SmartScreen).
- **Open Settings once** on both computers and paste your cloud Signaling Server URL (e.g. `https://remotedesk-signal-server.onrender.com`).

### 4. Windows ↔ Mac Shortcuts & Unattended Personal Access
- **`Ctrl ↔ ⌘` toggle:** Automatically enabled when controlling Mac from Windows (or Windows from Mac); toolbar buttons also provide 1-tap `⊞ Win / ⌘ Cmd`, `Switch App` (`Alt+Tab` / `⌘Tab`), and `Task Mgr` / `Spotlight`.
- **Keep awake while hosting:** Enabled by default so your unattended Mac/PC doesn't go to sleep mid-session.
- **Unattended Personal Access (optional, OFF by default):** Inside the Host panel, expand **Unattended Access**, toggle it ON, and set an **8+ character password** to connect to your own computers without clicking *Allow* every time. A visible native OS notification and active status bar still appear whenever a device connects, and 5 failed attempts lock out the caller for 60s.

---

## Deploying Over the Internet (VPS + Coturn)
1. Copy `deploy/docker-compose.yml` and `deploy/turnserver.conf` to a VPS (DigitalOcean, Hetzner, AWS, etc.).
2. Update `realm`, `external-ip`, and `user` password in `deploy/turnserver.conf`.
3. Open firewall ports: `4000/tcp` (behind HTTPS/WSS reverse proxy like Caddy/Nginx), `3478/tcp+udp`, `5349/tcp+udp`, and `49152-65535/udp`.
4. Run:
   ```bash
   cd deploy && docker compose up -d --build
   ```
5. In the RemoteDesk app **Settings**, enter your `https://signal.yourdomain.com` URL and your TURN URL/username/password.
