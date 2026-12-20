const path = require('node:path');
const { loadEnvFileIfPresent } = require('../src/index');
const { getTurnProviderName, resolveTurnTtlSeconds, resolveIceServers } = require('../src/ice');

async function main() {
  loadEnvFileIfPresent(path.join(__dirname, '..', '.env'));

  const configured = getTurnProviderName(process.env);
  const ttl = resolveTurnTtlSeconds(process.env);
  const resolved = await resolveIceServers(process.env);

  let stunCount = 0;
  let turnCount = 0;
  let hasPort53 = false;

  for (const entry of resolved.iceServers) {
    const urls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
    for (const u of urls) {
      if (/:53(\?|$|\/)/i.test(u)) hasPort53 = true;
      if (/^turns?:/i.test(u)) turnCount += 1;
      else if (/^stun:/i.test(u)) stunCount += 1;
    }
  }

  console.log('RemoteDesk TURN Relay Diagnostic');
  console.log('--------------------------------');
  console.log(`Configured provider : ${configured}`);
  console.log(`Resolved provider   : ${resolved.provider}`);
  console.log(`Credential TTL      : ${ttl}s`);
  console.log(`STUN endpoints      : ${stunCount}`);
  console.log(`TURN/TURNS endpoints: ${turnCount}`);
  console.log(`Blocked :53 URLs    : ${hasPort53 ? 'FOUND (ERROR)' : '0 (clean)'}`);

  if (hasPort53) {
    console.error('\nERROR: Restricted port :53 ICE URL leaked past sanitizer.');
    process.exit(1);
  }

  if (configured !== 'stun-only' && resolved.provider === 'stun-only') {
    console.error('\nERROR: TURN credentials are configured, but fetching live TURN credentials failed.');
    console.error('Check your API key/token, domain, or TURN server reachability and retry.');
    process.exit(1);
  }

  if (configured === 'stun-only') {
    console.log('\nStatus: STUN-only mode (works on LAN and most home Wi-Fi; 4G/5G/office NAT needs TURN).');
    console.log('To enable free global TURN (1 TB/month via Cloudflare Realtime TURN):');
    console.log('  1. Create a TURN key in the Cloudflare Dashboard (Calls -> TURN Keys).');
    console.log('  2. Add CLOUDFLARE_TURN_KEY_ID and CLOUDFLARE_TURN_API_TOKEN to server/.env');
    console.log('     (or to your Render / Railway / Fly.io environment variables).');
    console.log('  3. Re-run: npm run check-turn');
    process.exit(0);
  }

  console.log(`\nStatus: OK — ${resolved.provider} TURN relay is active and ready for global 4G/5G connections.`);
}

main().catch((err) => {
  console.error('Diagnostic failed:', err?.message || err);
  process.exit(1);
});
