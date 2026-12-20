const fs = require('node:fs');
const path = require('node:path');

const raw = process.argv[2];
if (!raw) {
  console.error('Usage: npm run set-server -- https://your-signal-server.example.com');
  process.exit(1);
}

let parsed;
try {
  parsed = new URL(raw.trim());
} catch {
  console.error(`Invalid URL: ${raw}`);
  process.exit(1);
}

if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
  console.error(`Unsupported protocol "${parsed.protocol}" — must be http:// or https://`);
  process.exit(1);
}

const normalized = parsed.origin + (parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, ''));
const configPath = path.join(__dirname, '..', 'config.json');
fs.writeFileSync(configPath, `${JSON.stringify({ defaultSignalingUrl: normalized }, null, 2)}\n`, 'utf8');
console.log(`Updated ${configPath} -> defaultSignalingUrl = ${normalized}`);
