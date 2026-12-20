const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { checkElevation, relaunchAsAdmin } = require('../src/main/elevation');

describe('Windows elevation helpers', () => {
  it('detects admin vs non-admin on win32 and returns non-elevatable on macOS/Linux', async () => {
    const winAdmin = await checkElevation({
      platform: 'win32',
      execFileFn: (_cmd, _args, _opts, cb) => cb(null),
    });
    assert.deepEqual(winAdmin, { platform: 'win32', isAdmin: true, canElevate: true });

    const winUser = await checkElevation({
      platform: 'win32',
      execFileFn: (_cmd, _args, _opts, cb) => cb(new Error('Access denied')),
    });
    assert.deepEqual(winUser, { platform: 'win32', isAdmin: false, canElevate: true });

    const mac = await checkElevation({ platform: 'darwin' });
    assert.equal(mac.platform, 'darwin');
    assert.equal(mac.canElevate, false);
  });

  it('passes executable via env vars using Start-Process -Verb RunAs and handles UAC cancel', async () => {
    let capturedCmd = '';
    let capturedEnv = null;
    const ok = await relaunchAsAdmin({
      platform: 'win32',
      execPath: 'C:\\Program Files\\RemoteDesk\\RemoteDesk.exe',
      args: ['--flag'],
      execFileFn: (cmd, _args, opts, cb) => {
        capturedCmd = cmd;
        capturedEnv = opts.env;
        cb(null);
      },
    });
    assert.equal(ok.ok, true);
    assert.equal(capturedCmd, 'powershell.exe');
    assert.equal(capturedEnv.RD_EXE, 'C:\\Program Files\\RemoteDesk\\RemoteDesk.exe');
    assert.equal(capturedEnv.RD_ARGS, '--flag');

    const cancelled = await relaunchAsAdmin({
      platform: 'win32',
      execPath: 'C:\\RemoteDesk.exe',
      execFileFn: (_cmd, _args, _opts, cb) => cb(new Error('Cancelled')),
    });
    assert.equal(cancelled.ok, false);

    const nonWin = await relaunchAsAdmin({ platform: 'darwin' });
    assert.equal(nonWin.ok, false);
  });
});
