const { spawn } = require('node:child_process');
const path = require('node:path');
const { createSignalingServer } = require('../../server/src/index');

async function runSmoke() {
  const srv = createSignalingServer({ corsOrigin: '*' });
  await new Promise((resolve) => srv.httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = srv.httpServer.address();
  const signalingUrl = `http://127.0.0.1:${port}`;
  console.log(`[smoke] Signaling server listening on ${signalingUrl}`);

  const electronBin = require('electron');
  const appDir = path.join(__dirname, '..');

  const result = await new Promise((resolve, reject) => {
    const child = spawn(electronBin, [appDir], {
      env: {
        ...process.env,
        SMOKE_TEST: '1',
        REMOTE_DESK_SIGNALING_URL: signalingUrl,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill('SIGKILL');
        reject(new Error(`Smoke test timed out.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }
    }, 20000);

    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      stdout += text;
      process.stdout.write(text);
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      stderr += text;
      process.stderr.write(text);
    });

    child.on('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const match = stdout.match(/SMOKE_RESULT:(.+)/);
      if (!match) {
        reject(new Error(`Electron exited (code ${code}) without SMOKE_RESULT.\nstderr:\n${stderr}`));
        return;
      }
      const parsed = JSON.parse(match[1]);
      resolve({ code, parsed });
    });
  }).finally(async () => {
    srv.io.close();
    await new Promise((resolve) => srv.httpServer.close(resolve));
  });

  console.log('[smoke] Result:', result.parsed);
  if (result.code !== 0 || !result.parsed.ok || !result.parsed.nutJs?.ok) {
    process.exit(1);
  }
  console.log('[smoke] PASS');
}

runSmoke().catch((err) => {
  console.error('[smoke] FAIL:', err);
  process.exit(1);
});
