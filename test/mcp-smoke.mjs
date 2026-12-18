import { start } from './fake-api.mjs';
import { spawn } from 'node:child_process';
const srv = await start();
const p = spawn('node', ['mcp.mjs'], { env: { ...process.env, FLY_API_URL: `http://127.0.0.1:${srv.address().port}`, FLY_API_TOKEN: 't', FLY_ORG: 'acme', HOME: '/nonexistent' } });
let buf = ''; const got = {};
p.stdout.on('data', (d) => { buf += d; for (const l of buf.split('\n').slice(0, -1)) { const j = JSON.parse(l); got[j.id] = j; } buf = buf.split('\n').pop(); });
const send = (o) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
send({ method: 'notifications/initialized' });
send({ id: 2, method: 'tools/list' });
send({ id: 3, method: 'tools/call', params: { name: 'fly_inventory', arguments: { projectId: 'shop-web' } } });
send({ id: 4, method: 'tools/call', params: { name: 'fly_compose', arguments: { projectId: 'shop-web' } } });
send({ id: 7, method: 'tools/call', params: { name: 'fly_config_files', arguments: { projectId: 'shop-web' } } });
send({ id: 5, method: 'tools/call', params: { name: 'fly_projects', arguments: { } } });
await new Promise((r) => setTimeout(r, 4000));
const tools = got[2].result.tools.map((t) => t.name);
console.log('tools:', tools.join(', '));
let bad = tools.join() !== 'fly_projects,fly_inventory,fly_compose,fly_config_files'; // no terraform tool: Fly.io has no provider; fly.toml via fly_config_files
for (const id of [3, 4, 5, 7]) {
  const r = got[id]?.result; const t = r?.content?.[0]?.text || '';
  const leak = /FAKE0secret0value0for0tests|hunter2/.test(t);
  if (!r || r.isError || leak || !t) bad = true;
  console.log(id, r?.isError ? 'ERROR ' + t : `ok ${t.length} chars, leaks secret: ${leak}`);
}
p.kill(); srv.close();
if (bad) { console.error('mcp smoke test failed'); process.exit(1); }
