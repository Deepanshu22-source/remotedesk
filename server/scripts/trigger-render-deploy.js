const fs = require('node:fs');
const path = require('node:path');

function readHookUrl() {
  if (process.env.RENDER_DEPLOY_HOOK_URL) {
    return process.env.RENDER_DEPLOY_HOOK_URL.trim();
  }
  const hookFile = path.join(__dirname, '..', '..', '.git', 'render-deploy-hook');
  if (fs.existsSync(hookFile)) {
    return fs.readFileSync(hookFile, 'utf8').trim();
  }
  return '';
}

async function main() {
  const hookUrl = readHookUrl();
  if (!hookUrl || !hookUrl.startsWith('https://api.render.com/deploy/')) {
    console.error('Missing or invalid Render Deploy Hook URL.');
    console.error('Set RENDER_DEPLOY_HOOK_URL or save it to .git/render-deploy-hook');
    process.exit(1);
  }

  const res = await fetch(hookUrl, { method: 'POST' });
  const text = await res.text();
  if (!res.ok) {
    console.error(`Render deploy hook failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
    process.exit(1);
  }

  let deployId = 'queued';
  try {
    const parsed = JSON.parse(text);
    deployId = parsed?.deploy?.id || deployId;
  } catch {
    // non-JSON 200 response is fine
  }

  console.log(`Triggered Render deployment: ${deployId} (HTTP ${res.status})`);
}

main().catch((err) => {
  console.error('Deploy trigger error:', err?.message || err);
  process.exit(1);
});
