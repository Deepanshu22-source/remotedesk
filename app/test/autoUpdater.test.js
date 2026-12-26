const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {
  compareSemver,
  isTrustedReleaseUrl,
  selectReleaseAsset,
  resolveMacAppBundlePath,
  AutoUpdater,
} = require('../src/main/autoUpdater');

describe('autoUpdater', () => {
  it('compares semantic versions accurately and rejects malformed strings', () => {
    assert.equal(compareSemver('v1.0.8', '1.0.7'), 1);
    assert.equal(compareSemver('1.1.0', '1.0.99'), 1);
    assert.equal(compareSemver('2.0.0', '1.9.9'), 1);
    assert.equal(compareSemver('1.0.7', 'v1.0.7'), 0);
    assert.equal(compareSemver('1.0.6', '1.0.7'), -1);
    assert.equal(compareSemver('1.0.8-beta.1', '1.0.8'), -1);
    assert.equal(compareSemver('not-a-version', '1.0.0'), 0);
  });

  it('allows only trusted HTTPS GitHub Release asset URLs', () => {
    assert.equal(
      isTrustedReleaseUrl('https://github.com/Deepanshu22-source/remotedesk/releases/download/v1.0.8/RemoteDesk-Mac.zip'),
      true
    );
    assert.equal(
      isTrustedReleaseUrl('https://objects.githubusercontent.com/github-production-release-asset/123/abc'),
      true
    );
    assert.equal(
      isTrustedReleaseUrl('https://release-assets.githubusercontent.com/github-production-release-asset/123/abc'),
      true
    );
    // Reject HTTP, wrong repo, or arbitrary hosts
    assert.equal(
      isTrustedReleaseUrl('http://github.com/Deepanshu22-source/remotedesk/releases/download/v1.0.8/RemoteDesk-Mac.zip'),
      false
    );
    assert.equal(
      isTrustedReleaseUrl('https://github.com/evil/remotedesk/releases/download/v1.0.8/RemoteDesk-Mac.zip'),
      false
    );
    assert.equal(isTrustedReleaseUrl('https://evil.example.com/RemoteDesk-Mac.zip'), false);
  });

  it('selects RemoteDesk-Mac.zip first on darwin, falls back to .dmg, and selects .exe on win32', () => {
    const assets = [
      {
        name: 'RemoteDesk-Mac.dmg',
        size: 100,
        browser_download_url: 'https://github.com/Deepanshu22-source/remotedesk/releases/download/v1.0.8/RemoteDesk-Mac.dmg',
        digest: `sha256:${'a'.repeat(64)}`,
      },
      {
        name: 'RemoteDesk-Mac.zip',
        size: 90,
        browser_download_url: 'https://github.com/Deepanshu22-source/remotedesk/releases/download/v1.0.8/RemoteDesk-Mac.zip',
        digest: `sha256:${'b'.repeat(64)}`,
      },
      {
        name: 'RemoteDesk-Windows-Portable.exe',
        size: 105,
        browser_download_url: 'https://github.com/Deepanshu22-source/remotedesk/releases/download/v1.0.8/RemoteDesk-Windows-Portable.exe',
        digest: `sha256:${'d'.repeat(64)}`,
      },
      {
        name: 'RemoteDesk-Windows-Setup.exe',
        size: 110,
        browser_download_url: 'https://github.com/Deepanshu22-source/remotedesk/releases/download/v1.0.8/RemoteDesk-Windows-Setup.exe',
        digest: `sha256:${'c'.repeat(64)}`,
      },
    ];

    const macZip = selectReleaseAsset(assets, 'darwin');
    assert.equal(macZip.name, 'RemoteDesk-Mac.zip');
    assert.equal(macZip.sha256, 'b'.repeat(64));

    const macDmg = selectReleaseAsset([assets[0]], 'darwin');
    assert.equal(macDmg.name, 'RemoteDesk-Mac.dmg');
    assert.equal(macDmg.sha256, 'a'.repeat(64));

    assert.equal(selectReleaseAsset([assets[2]], 'win32'), null);

    const winExe = selectReleaseAsset(assets, 'win32');
    assert.equal(winExe.name, 'RemoteDesk-Windows-Setup.exe');
    assert.equal(winExe.sha256, 'c'.repeat(64));
  });

  it('resolves macOS app bundle path safely and redirects /Volumes mounts to /Applications', () => {
    assert.equal(
      resolveMacAppBundlePath('/Applications/RemoteDesk.app/Contents/MacOS/RemoteDesk'),
      '/Applications/RemoteDesk.app'
    );
    assert.equal(
      resolveMacAppBundlePath('/Volumes/RemoteDesk 1.0.8/RemoteDesk.app/Contents/MacOS/RemoteDesk'),
      '/Applications/RemoteDesk.app'
    );
    assert.equal(
      resolveMacAppBundlePath('/Users/me/project/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'),
      null
    );
  });

  it('checks for updates, streams downloads, verifies SHA-256, and rejects tampered payloads', async () => {
    const payload = Buffer.from('remotedesk-test-release-binary-payload');
    const goodHash = crypto.createHash('sha256').update(payload).digest('hex');
    const badHash = '0'.repeat(64);
    let serveHash = goodHash;

    const server = http.createServer((req, res) => {
      if (req.url === '/releases/latest') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          tag_name: 'v1.0.8',
          html_url: 'https://github.com/Deepanshu22-source/remotedesk/releases/tag/v1.0.8',
          body: 'Auto-updater release',
          assets: [
            {
              name: 'RemoteDesk-Mac.zip',
              size: payload.length,
              browser_download_url: 'https://github.com/Deepanshu22-source/remotedesk/releases/download/v1.0.8/RemoteDesk-Mac.zip',
              digest: `sha256:${serveHash}`,
            },
          ],
        }));
        return;
      }
      res.writeHead(200, { 'Content-Length': payload.length });
      res.end(payload);
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-upd-test-'));

    try {
      const states = [];
      const customFetch = (url, opts) => {
        if (String(url).startsWith('https://github.com/')) {
          return fetch(`http://127.0.0.1:${port}/download/RemoteDesk-Mac.zip`, opts);
        }
        return fetch(url, opts);
      };

      const updater = new AutoUpdater({
        currentVersion: '1.0.7',
        platform: 'darwin',
        isPackaged: false,
        apiUrl: `http://127.0.0.1:${port}/releases/latest`,
        tempRoot,
        fetchFn: customFetch,
        onStateChange: (st) => states.push(st.status),
      });

      const checked = await updater.checkForUpdates();
      assert.equal(checked.status, 'available');
      assert.equal(checked.latestVersion, '1.0.8');
      assert.equal(checked.assetName, 'RemoteDesk-Mac.zip');

      const dlOk = await updater.downloadUpdate();
      assert.equal(dlOk.ok, true);
      assert.equal(dlOk.sha256, goodHash);
      assert.equal(fs.existsSync(dlOk.filePath), true);
      assert.ok(states.includes('downloading'));

      // Tampered digest must be rejected and temp directory cleaned up.
      serveHash = badHash;
      const badUpdater = new AutoUpdater({
        currentVersion: '1.0.7',
        platform: 'darwin',
        isPackaged: false,
        apiUrl: `http://127.0.0.1:${port}/releases/latest`,
        tempRoot,
        fetchFn: customFetch,
      });
      await badUpdater.checkForUpdates();
      const dlBad = await badUpdater.downloadUpdate();
      assert.equal(dlBad.ok, false);
      assert.match(dlBad.error, /SHA-256/i);
    } finally {
      server.close();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
