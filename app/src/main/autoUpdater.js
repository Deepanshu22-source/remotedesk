const { execFile, spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_REPO = 'Deepanshu22-source/remotedesk';
const TRUSTED_ASSET_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

function execFileAsync(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function parseSemver(versionStr) {
  if (typeof versionStr !== 'string') return null;
  const cleaned = versionStr.trim().replace(/^[vV]/, '');
  const match = cleaned.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] || '',
  };
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (const key of ['major', 'minor', 'patch']) {
    if (pa[key] > pb[key]) return 1;
    if (pa[key] < pb[key]) return -1;
  }
  if (!pa.prerelease && pb.prerelease) return 1;
  if (pa.prerelease && !pb.prerelease) return -1;
  if (pa.prerelease && pb.prerelease) {
    if (pa.prerelease > pb.prerelease) return 1;
    if (pa.prerelease < pb.prerelease) return -1;
  }
  return 0;
}

function isTrustedReleaseUrl(urlStr, repo = DEFAULT_REPO) {
  if (typeof urlStr !== 'string' || !urlStr) return false;
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (!TRUSTED_ASSET_HOSTS.has(parsed.hostname)) return false;
  if (parsed.hostname === 'github.com') {
    const expectedPrefix = `/${repo}/releases/download/`;
    return parsed.pathname.toLowerCase().startsWith(expectedPrefix.toLowerCase());
  }
  return true;
}

function extractSha256Digest(digest) {
  if (typeof digest !== 'string') return '';
  const match = digest.trim().match(/^sha256:([a-f0-9]{64})$/i);
  return match ? match[1].toLowerCase() : '';
}

function selectReleaseAsset(assets, platform = process.platform, repo = DEFAULT_REPO) {
  if (!Array.isArray(assets)) return null;
  const trusted = assets.filter(
    (a) => a && typeof a.name === 'string' && isTrustedReleaseUrl(a.browser_download_url, repo)
  );
  if (trusted.length === 0) return null;

  let chosen = null;
  if (platform === 'darwin') {
    chosen =
      trusted.find((a) => a.name.toLowerCase() === 'duo-mac.zip') ||
      trusted.find((a) => a.name.toLowerCase() === 'remotedesk-mac.zip') ||
      trusted.find((a) => /-mac\.zip$/i.test(a.name)) ||
      trusted.find((a) => a.name.toLowerCase() === 'duo-mac.dmg') ||
      trusted.find((a) => a.name.toLowerCase() === 'remotedesk-mac.dmg') ||
      trusted.find((a) => /\.dmg$/i.test(a.name)) ||
      null;
  } else if (platform === 'win32') {
    chosen =
      trusted.find((a) => a.name.toLowerCase() === 'duo-windows-setup.exe') ||
      trusted.find((a) => a.name.toLowerCase() === 'remotedesk-windows-setup.exe') ||
      trusted.find((a) => /\.exe$/i.test(a.name) && !/portable/i.test(a.name)) ||
      null;
  }

  if (!chosen) return null;
  return {
    name: chosen.name,
    url: chosen.browser_download_url,
    size: Number(chosen.size) || 0,
    sha256: extractSha256Digest(chosen.digest),
  };
}

function resolveMacAppBundlePath(execPath = process.execPath) {
  if (typeof execPath !== 'string' || !execPath) return null;
  if (execPath.includes('/node_modules/electron/')) return null;
  const match = execPath.match(/^(.*\.app)\/Contents\/MacOS\/[^/]+$/);
  if (!match) return null;
  const bundlePath = match[1];
  if (bundlePath.startsWith('/Volumes/')) {
    return '/Applications/Duo.app';
  }
  return bundlePath;
}

class AutoUpdater {
  constructor({
    currentVersion = '1.0.0',
    platform = process.platform,
    isPackaged = false,
    repo = DEFAULT_REPO,
    apiUrl = '',
    tempRoot = os.tmpdir(),
    fetchFn = (...args) => fetch(...args),
    execPath = process.execPath,
    onStateChange = () => {},
    requestQuitAndInstall = () => {},
  } = {}) {
    this.currentVersion = String(currentVersion).replace(/^[vV]/, '');
    this.platform = platform;
    this.isPackaged = Boolean(isPackaged);
    this.repo = repo;
    this.apiUrl = apiUrl || `https://api.github.com/repos/${repo}/releases/latest`;
    this.tempRoot = tempRoot;
    this.fetchFn = fetchFn;
    this.execPath = execPath;
    this.onStateChange = typeof onStateChange === 'function' ? onStateChange : () => {};
    this.requestQuitAndInstall =
      typeof requestQuitAndInstall === 'function' ? requestQuitAndInstall : () => {};

    this.state = {
      status: 'idle',
      currentVersion: this.currentVersion,
      latestVersion: '',
      releaseUrl: '',
      releaseNotes: '',
      assetName: '',
      assetUrl: '',
      assetSize: 0,
      expectedSha256: '',
      percent: 0,
      transferredBytes: 0,
      totalBytes: 0,
      downloadedPath: '',
      error: '',
      checkedAt: 0,
    };
    this.checking = false;
    this.busy = false;
  }

  getState() {
    return { ...this.state };
  }

  _setState(patch) {
    this.state = { ...this.state, ...patch };
    this.onStateChange(this.getState());
    return this.getState();
  }

  async checkForUpdates() {
    if (this.checking || this.busy) return this.getState();
    this.checking = true;
    this._setState({ status: 'checking', error: '' });

    try {
      const res = await this.fetchFn(this.apiUrl, {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': `Duo-Updater/${this.currentVersion}`,
        },
        signal: AbortSignal.timeout(12_000),
      });
      if (!res.ok) {
        throw new Error(`Update check failed (HTTP ${res.status})`);
      }
      const rel = await res.json();
      const latestRaw = String(rel?.tag_name || '').trim();
      const latestVersion = latestRaw.replace(/^[vV]/, '');
      const cmp = compareSemver(latestVersion, this.currentVersion);
      const asset = selectReleaseAsset(rel?.assets, this.platform, this.repo);

      if (cmp > 0 && asset) {
        return this._setState({
          status: 'available',
          latestVersion,
          releaseUrl: String(rel?.html_url || ''),
          releaseNotes: String(rel?.body || '').slice(0, 600),
          assetName: asset.name,
          assetUrl: asset.url,
          assetSize: asset.size,
          expectedSha256: asset.sha256,
          percent: 0,
          transferredBytes: 0,
          totalBytes: asset.size,
          error: '',
          checkedAt: Date.now(),
        });
      }

      return this._setState({
        status: 'up-to-date',
        latestVersion: latestVersion || this.currentVersion,
        releaseUrl: String(rel?.html_url || ''),
        releaseNotes: '',
        assetName: '',
        assetUrl: '',
        assetSize: 0,
        expectedSha256: '',
        percent: 0,
        transferredBytes: 0,
        totalBytes: 0,
        error: '',
        checkedAt: Date.now(),
      });
    } catch (err) {
      return this._setState({
        status: 'error',
        error: err?.message || 'Could not check for updates.',
        checkedAt: Date.now(),
      });
    } finally {
      this.checking = false;
    }
  }

  async downloadUpdate({ allowUntrustedLocalForTest = false } = {}) {
    if (this.state.status !== 'available' || !this.state.assetUrl) {
      await this.checkForUpdates();
    }
    if (this.state.status !== 'available' || !this.state.assetUrl) {
      return { ok: false, error: this.state.error || 'No update available.' };
    }
    if (!allowUntrustedLocalForTest && !isTrustedReleaseUrl(this.state.assetUrl, this.repo)) {
      this._setState({ status: 'error', error: 'Blocked untrusted update URL.' });
      return { ok: false, error: 'Blocked untrusted update URL.' };
    }

    const safeAssetName = path.basename(this.state.assetName).replace(/[^A-Za-z0-9._-]/g, '_') || 'update.bin';
    const tempDir = fs.mkdtempSync(path.join(this.tempRoot, 'remotedesk-update-'));
    const partPath = path.join(tempDir, `${safeAssetName}.part`);
    const finalPath = path.join(tempDir, safeAssetName);

    this._setState({
      status: 'downloading',
      percent: 0,
      transferredBytes: 0,
      totalBytes: this.state.assetSize || 0,
      error: '',
    });

    let writeStream = null;
    try {
      const res = await this.fetchFn(this.state.assetUrl, {
        headers: { 'User-Agent': `Duo-Updater/${this.currentVersion}` },
        redirect: 'follow',
      });
      if (!res.ok) {
        throw new Error(`Download failed (HTTP ${res.status})`);
      }

      const contentLen = Number(res.headers?.get?.('content-length')) || 0;
      const totalBytes = contentLen || this.state.assetSize || 0;
      const hash = crypto.createHash('sha256');
      writeStream = fs.createWriteStream(partPath);
      let transferredBytes = 0;
      let lastEmitAt = 0;

      const writeChunk = (chunkBuf) =>
        new Promise((resolve, reject) => {
          const ok = writeStream.write(chunkBuf);
          if (ok) resolve();
          else writeStream.once('drain', resolve);
          writeStream.once('error', reject);
        });

      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const buf = Buffer.from(value);
          hash.update(buf);
          await writeChunk(buf);
          transferredBytes += buf.length;
          const now = Date.now();
          if (now - lastEmitAt >= 100 || (totalBytes > 0 && transferredBytes >= totalBytes)) {
            lastEmitAt = now;
            const percent = totalBytes > 0 ? Math.min(100, Math.round((transferredBytes / totalBytes) * 100)) : 0;
            this._setState({ status: 'downloading', percent, transferredBytes, totalBytes });
          }
        }
      } else {
        const buf = Buffer.from(await res.arrayBuffer());
        hash.update(buf);
        await writeChunk(buf);
        transferredBytes = buf.length;
      }

      await new Promise((resolve, reject) => {
        writeStream.once('error', reject);
        writeStream.end(() => resolve());
      });
      writeStream = null;

      const actualSha256 = hash.digest('hex').toLowerCase();
      if (this.state.expectedSha256 && actualSha256 !== this.state.expectedSha256) {
        throw new Error('Update integrity check (SHA-256) failed.');
      }

      fs.renameSync(partPath, finalPath);
      this._setState({
        status: 'downloading',
        percent: 100,
        transferredBytes,
        totalBytes: totalBytes || transferredBytes,
        downloadedPath: finalPath,
        error: '',
      });
      return { ok: true, filePath: finalPath, tempDir, sha256: actualSha256 };
    } catch (err) {
      if (writeStream) {
        try { writeStream.destroy(); } catch { /* noop */ }
      }
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* noop */ }
      const message = err?.message || 'Update download failed.';
      this._setState({ status: 'error', error: message });
      return { ok: false, error: message };
    }
  }

  async downloadAndInstall() {
    if (this.busy) return { ok: false, error: 'Update already in progress.' };
    if (!this.isPackaged) {
      return { ok: false, error: 'Auto-install only runs in the packaged Duo app.' };
    }

    this.busy = true;
    try {
      const dl = await this.downloadUpdate();
      if (!dl.ok) return dl;

      this._setState({ status: 'installing', error: '' });

      if (this.platform === 'darwin') {
        return await this._installMac(dl.filePath, dl.tempDir);
      }
      if (this.platform === 'win32') {
        return await this._installWin(dl.filePath, dl.tempDir);
      }
      throw new Error(`Auto-install unsupported on ${this.platform}`);
    } catch (err) {
      const message = err?.message || 'Could not install update.';
      this._setState({ status: 'error', error: message });
      return { ok: false, error: message };
    } finally {
      this.busy = false;
    }
  }

  async _installMac(filePath, tempDir) {
    const targetApp = resolveMacAppBundlePath(this.execPath);
    if (!targetApp) {
      throw new Error('Could not determine installed Duo.app path.');
    }

    const extractDir = path.join(tempDir, 'extracted');
    fs.mkdirSync(extractDir, { recursive: true });
    let mountPoint = '';

    try {
      if (filePath.toLowerCase().endsWith('.zip')) {
        await execFileAsync('/usr/bin/ditto', ['-x', '-k', filePath, extractDir], { timeout: 60_000 });
      } else if (filePath.toLowerCase().endsWith('.dmg')) {
        mountPoint = path.join(tempDir, 'mnt');
        fs.mkdirSync(mountPoint, { recursive: true });
        await execFileAsync('/usr/bin/hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', mountPoint, filePath], { timeout: 60_000 });
        const entries = fs.readdirSync(mountPoint);
        const appEntry = entries.find((e) => e.endsWith('.app'));
        if (!appEntry) throw new Error('Downloaded DMG did not contain a .app bundle.');
        await execFileAsync('/usr/bin/ditto', [path.join(mountPoint, appEntry), path.join(extractDir, appEntry)], { timeout: 60_000 });
      } else {
        throw new Error('Unsupported macOS update package format.');
      }
    } finally {
      if (mountPoint) {
        await execFileAsync('/usr/bin/hdiutil', ['detach', mountPoint, '-quiet'], { timeout: 15_000 }).catch(() => {});
      }
    }

    const extractedEntries = fs.readdirSync(extractDir);
    const appFolder = extractedEntries.find((e) => e.endsWith('.app'));
    if (!appFolder) {
      throw new Error('Extracted update did not contain Duo.app.');
    }
    const stagedApp = path.join(extractDir, appFolder);

    // Strip any extended attributes and verify signature strictly BEFORE touching targetApp.
    await execFileAsync('/usr/bin/xattr', ['-cr', stagedApp], { timeout: 30_000 }).catch(() => {});
    await execFileAsync('/usr/bin/codesign', ['--verify', '--deep', '--strict', stagedApp], { timeout: 30_000 });

    const scriptPath = path.join(tempDir, 'apply-update.sh');
    const scriptContent = [
      '#!/bin/sh',
      'set -u',
      'i=0',
      'while kill -0 "$RD_PID" 2>/dev/null && [ "$i" -lt 30 ]; do',
      '  sleep 0.5',
      '  i=$((i + 1))',
      'done',
      'BACKUP="${RD_TARGET_APP}.prev-backup"',
      'rm -rf "$BACKUP"',
      'if [ -d "$RD_TARGET_APP" ]; then',
      '  mv "$RD_TARGET_APP" "$BACKUP" || exit 1',
      'fi',
      'if /usr/bin/ditto "$RD_STAGED_APP" "$RD_TARGET_APP"; then',
      '  /usr/bin/xattr -cr "$RD_TARGET_APP" 2>/dev/null || true',
      '  rm -rf "$BACKUP"',
      '  /usr/bin/open -a "$RD_TARGET_APP"',
      'else',
      '  rm -rf "$RD_TARGET_APP"',
      '  if [ -d "$BACKUP" ]; then mv "$BACKUP" "$RD_TARGET_APP"; fi',
      'fi',
      'rm -rf "$RD_TMP_DIR"',
      '',
    ].join('\n');
    fs.writeFileSync(scriptPath, scriptContent, { mode: 0o700 });

    const child = spawn('/bin/sh', [scriptPath], {
      detached: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        RD_PID: String(process.pid),
        RD_STAGED_APP: stagedApp,
        RD_TARGET_APP: targetApp,
        RD_TMP_DIR: tempDir,
      },
    });
    child.unref();

    this.requestQuitAndInstall();
    return { ok: true, installing: true, targetApp };
  }

  async _installWin(filePath, tempDir) {
    const psScript = [
      '$p = [int]$env:RD_PID;',
      'for ($i = 0; $i -lt 30; $i++) { if (-not (Get-Process -Id $p -ErrorAction SilentlyContinue)) { break }; Start-Sleep -Milliseconds 500 }',
      'Start-Process -FilePath $env:RD_SETUP_EXE -ArgumentList "/S" -Wait;',
      'if ($env:RD_APP_EXE -and (Test-Path $env:RD_APP_EXE)) { Start-Process -FilePath $env:RD_APP_EXE };',
      'Remove-Item -Path $env:RD_TMP_DIR -Recurse -Force -ErrorAction SilentlyContinue;',
    ].join(' ');

    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
      {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: {
          ...process.env,
          RD_PID: String(process.pid),
          RD_SETUP_EXE: filePath,
          RD_APP_EXE: this.execPath,
          RD_TMP_DIR: tempDir,
        },
      }
    );
    child.unref();

    this.requestQuitAndInstall();
    return { ok: true, installing: true };
  }
}

module.exports = {
  DEFAULT_REPO,
  parseSemver,
  compareSemver,
  isTrustedReleaseUrl,
  selectReleaseAsset,
  resolveMacAppBundlePath,
  AutoUpdater,
};
