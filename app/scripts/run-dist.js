const { spawnSync } = require('node:child_process');

const args = process.argv.slice(2);
const env = { ...process.env };
if (!env.CSC_LINK) {
  env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
}

const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const result = spawnSync(npxCmd, ['electron-builder', ...args], {
  stdio: 'inherit',
  env,
  shell: process.platform === 'win32',
});

process.exit(result.status ?? 1);
