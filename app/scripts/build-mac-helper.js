const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

if (process.platform !== 'darwin') {
  console.log(`[build-mac-helper] Skipping Swift display helper on platform: ${process.platform}`);
  process.exit(0);
}

const appRoot = path.join(__dirname, '..');
const srcPath = path.join(__dirname, 'mac-display-helper.swift');
const binDir = path.join(appRoot, 'bin');
const outPath = path.join(binDir, 'mac-display-helper');

fs.mkdirSync(binDir, { recursive: true });
console.log('[build-mac-helper] Compiling mac-display-helper.swift...');
execFileSync(
  'swiftc',
  ['-O', '-target', `${process.arch === 'x64' ? 'x86_64' : 'arm64'}-apple-macosx13.0`, srcPath, '-o', outPath],
  { stdio: 'inherit' }
);
fs.chmodSync(outPath, 0o755);
console.log(`[build-mac-helper] Built ${outPath}`);
