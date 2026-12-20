const { execFileSync } = require('node:child_process');
const path = require('node:path');

/**
 * electron-builder afterSign hook for Apple Notarization via `xcrun notarytool`.
 * Safely skips when Apple Developer credentials are not set in the environment.
 */
exports.default = async function notarize(context) {
  if (context.electronPlatformName !== 'darwin') {
    return;
  }

  const appleId = process.env.APPLE_ID;
  const password = process.env.APPLE_APP_SPECIFIC_PASSWORD;
  const teamId = process.env.APPLE_TEAM_ID;

  if (!appleId || !password || !teamId) {
    console.log('[notarize] Skipping Apple notarization (APPLE_ID / APPLE_APP_SPECIFIC_PASSWORD / APPLE_TEAM_ID not set).');
    return;
  }

  const appName = context.packager.appInfo.productFilename;
  const appPath = path.join(context.appOutDir, `${appName}.app`);
  const zipPath = path.join(context.appOutDir, `${appName}-notarize.zip`);

  console.log(`[notarize] Submitting ${appPath} to Apple notary service...`);
  execFileSync('ditto', ['-c', '-k', '--keepParent', appPath, zipPath], { stdio: 'inherit' });
  execFileSync(
    'xcrun',
    [
      'notarytool',
      'submit',
      zipPath,
      '--apple-id',
      appleId,
      '--password',
      password,
      '--team-id',
      teamId,
      '--wait',
    ],
    { stdio: 'inherit' }
  );
  execFileSync('xcrun', ['stapler', 'staple', appPath], { stdio: 'inherit' });
  console.log(`[notarize] Successfully notarized and stapled ${appPath}`);
};
