const { execFile } = require('node:child_process');

/**
 * Checks whether the current process is running with elevated Administrator / root privileges.
 */
function checkElevation({ platform = process.platform, execFileFn = execFile } = {}) {
  if (platform !== 'win32') {
    const isAdmin = typeof process.getuid === 'function' ? process.getuid() === 0 : false;
    return Promise.resolve({
      platform,
      isAdmin,
      canElevate: false,
    });
  }

  return new Promise((resolve) => {
    execFileFn('fltmc.exe', [], { timeout: 5000, windowsHide: true }, (err) => {
      resolve({
        platform: 'win32',
        isAdmin: !err,
        canElevate: true,
      });
    });
  });
}

/**
 * Relaunches the current executable as Administrator on Windows using the standard
 * UAC consent prompt (`Start-Process -Verb RunAs`). Never bypasses UAC.
 */
function relaunchAsAdmin({
  platform = process.platform,
  execPath = process.execPath,
  args = [],
  execFileFn = execFile,
} = {}) {
  if (platform !== 'win32') {
    return Promise.resolve({
      ok: false,
      error: 'Administrator relaunch is only supported on Windows.',
    });
  }

  const psScript =
    'if ($env:RD_ARGS) { Start-Process -FilePath $env:RD_EXE -ArgumentList $env:RD_ARGS -Verb RunAs } else { Start-Process -FilePath $env:RD_EXE -Verb RunAs }';

  const safeArgs = Array.isArray(args) ? args.map((a) => String(a)).join(' ') : '';

  return new Promise((resolve) => {
    execFileFn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
      {
        timeout: 30000,
        windowsHide: true,
        env: {
          ...process.env,
          RD_EXE: String(execPath || ''),
          RD_ARGS: safeArgs,
        },
      },
      (err) => {
        if (err) {
          resolve({
            ok: false,
            error: 'Administrator elevation was cancelled or denied.',
          });
          return;
        }
        resolve({ ok: true });
      }
    );
  });
}

module.exports = {
  checkElevation,
  relaunchAsAdmin,
};
