// End-to-end: CLI against the fake API. Asserts secrets never leak without --show-values and that
// the generated fly.toml parses and holds the app's configuration.
import { start } from './fake-api.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync, rmSync, mkdirSync, writeFileSync, readdirSync } from 'node:fs';
import { parse as parseToml } from 'smol-toml';
const parse = (s) => JSON.parse(JSON.stringify(parseToml(s))); // plain objects for deepEqual
import assert from 'node:assert/strict';
const srv = await start();
const API = `http://127.0.0.1:${srv.address().port}`;
const env = { ...process.env, FLY_API_URL: API, FLY_API_TOKEN: 'test-token', FLY_ORG: 'acme', HOME: '/nonexistent' };
delete env.FLY_ACCESS_TOKEN;
const run = async (args, e = env) => (await promisify(execFile)('node', ['cli.mjs', ...args], { env: e, encoding: 'utf8' })).stdout;
const out = new URL('./out/', import.meta.url).pathname;
rmSync(out, { recursive: true, force: true });
const FAKE = ['FAKE0secret0value0for0tests', 'hunter2'];
const all = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).map((d) => [d.name, readFileSync(`${d.parentPath}/${d.name}`, 'utf8')]);
try {
  // Apps of the org, across two pages of the paginated list
  const projects = await run(['projects']);
  assert.match(projects, /app-id-web\s+shop-web\s+\(acme\)/);
  assert.match(projects, /app-id-db\s+shop-db\s+\(acme\)/);

  // Token from ~/.fly/config.yml when no env var is set
  const home = out + 'home/';
  mkdirSync(home + '.fly', { recursive: true });
  writeFileSync(home + '.fly/config.yml', 'access_token: fo1_fromconfig\nmetrics_token: x\n');
  const e2 = { ...env, HOME: home };
  delete e2.FLY_API_TOKEN;
  assert.match(await run(['projects'], e2), /shop-web/);

  await run(['export', 'shop-web', '--out', out + 'web']);
  const files = all(out + 'web');
  for (const s of FAKE) for (const [n, f] of files) assert.ok(!f.includes(s), `${s} leaked into ${n}`);
  const md = readFileSync(out + 'web/inventory.md', 'utf8');
  const compose = readFileSync(out + 'web/docker-compose.yml', 'utf8');
  const dotenv = readFileSync(out + 'web/.env.example', 'utf8');
  const inv = JSON.parse(readFileSync(out + 'web/inventory.json', 'utf8'));
  assert.equal(inv.format, 'moveinfra.inventory/v1');
  assert.equal(inv.source.platform, 'fly');
  const svc = Object.fromEntries(inv.environments[0].services.map((s) => [s.name, s]));
  assert.deepEqual(Object.keys(svc), ['web', 'worker', 'report', 'shop-pg']);
  assert.equal(svc.web.run.replicas, 2);
  assert.equal(svc.web.run.region, 'ams, fra');
  assert.equal(svc.web.run.sleepWhenIdle, true);
  assert.equal(svc.web.run.healthcheckPath, '/healthz');
  assert.equal(svc.web.kind, 'app-local-upload');
  assert.equal(svc.report.kind, 'cron');
  assert.equal(svc.report.run.cronSchedule, '@daily');
  assert.equal(svc['shop-pg'].managed, true);
  assert.equal(svc['shop-pg'].suggestedImage, 'postgres:16');
  assert.equal(svc.web.variables.DATABASE_URL, '${{shop-pg.DATABASE_URL}}');
  assert.equal(svc.web.variables.STRIPE_SECRET_KEY, '${{shared.STRIPE_SECRET_KEY}}');
  assert.equal(svc.web.variables.FLY_PROCESS_GROUP, undefined, 'platform variables are skipped');
  assert.deepEqual(svc.worker.volumes, [{ name: 'cache_data', mountPath: '/data', sizeMB: 3072, usedMB: 1024 }]);
  assert.deepEqual(svc.web.domains.custom.map((d) => d.domain), ['shop.example.com', 'www.example.com']);
  assert.deepEqual(svc.web.domains.tcp, [{ host: 'shop-web.fly.dev:9000', appPort: 9000 }]);
  assert.match(md, /`NODE_ENV` \| `production`/);
  assert.match(md, /`PORT` \| `8080`/);
  assert.match(md, /shop\.example\.com/);
  assert.match(md, /PostgreSQL database \(managed by Fly\.io\)/);
  assert.match(md, /Upstash Redis/);
  assert.match(md, /1024 of 3072 MB/);
  assert.match(compose, /image: postgres:16/);
  assert.match(compose, /DATABASE_URL: postgresql:\/\/fly-user:\$\{POSTGRES_PASSWORD\}@shop-pg:5432\/fly-db/);
  assert.match(compose, /restart: "no"/);
  assert.match(compose, /command: node dist\/worker\.js/);
  for (const k of ['STRIPE_SECRET_KEY', 'SESSION_SECRET', 'POSTGRES_PASSWORD']) assert.match(dotenv, new RegExp('^' + k + '=', 'm'));
  assert.ok(!files.some(([n]) => n.endsWith('.tf')), 'no terraform for Fly.io');

  // fly.toml: parses, and holds the process groups, services, checks, mounts and VM sizes
  const tomlText = readFileSync(out + 'web/fly/shop-web.fly.toml', 'utf8');
  const t = parse(tomlText);
  assert.equal(t.app, 'shop-web');
  assert.equal(t.primary_region, 'ams');
  assert.equal(t.kill_signal, 'SIGTERM');
  assert.equal(t.build.image, 'registry.fly.io/shop-web:deployment-01JF3ABCDEF');
  assert.deepEqual(t.processes, { web: 'node dist/server.js', worker: 'node dist/worker.js', report: 'node dist/report.js' });
  assert.deepEqual(t.env, { NODE_ENV: 'production', PORT: '8080' });
  assert.equal(t.services.length, 2);
  assert.deepEqual(t.services[0].processes, ['web']);
  assert.equal(t.services[0].internal_port, 8080);
  assert.equal(t.services[0].auto_stop_machines, 'suspend');
  assert.equal(t.services[0].min_machines_running, 1);
  assert.deepEqual(t.services[0].ports.map((p) => p.port), [80, 443]);
  assert.equal(t.services[0].ports[0].force_https, true);
  assert.deepEqual(t.services[0].ports[1].http_options, { h2_backend: true });
  assert.equal(t.services[0].concurrency.type, 'requests');
  assert.equal(t.services[0].http_checks[0].path, '/healthz');
  assert.equal(t.services[0].http_checks[0].headers.Authorization, '••••');
  assert.equal(t.checks.alive_web.type, 'tcp');
  assert.deepEqual(t.mounts, [{ source: 'cache_data', destination: '/data', processes: ['worker'], initial_size: '3gb', snapshot_retention: 5 }]);
  assert.deepEqual(t.vm.map((v) => [v.processes[0], v.cpus, v.memory]), [['web', 1, '512mb'], ['worker', 2, '1024mb'], ['report', 1, '256mb']]);
  assert.deepEqual(t.restart.find((r) => r.processes[0] === 'report'), { policy: 'never', processes: ['report'] });
  assert.equal(t.metrics[0].port, 9091);
  assert.match(tomlText, /fly scale count web=2 --region ams,fra/);
  assert.match(tomlText, /--schedule daily/);
  assert.match(tomlText, /fly secrets set`: DATABASE_URL, STRIPE_SECRET_KEY, REDIS_URL, SESSION_SECRET/);
  assert.match(tomlText, /fly certs add shop\.example\.com/);
  assert.match(tomlText, /Values hidden by fly-export.*ANALYTICS_WRITE, ADMIN/);

  // Accepts the app id as well as the name; legacy Fly Postgres is a self-managed postgres service
  await run(['export', 'app-id-db', '--out', out + 'db']);
  const db = JSON.parse(readFileSync(out + 'db/inventory.json', 'utf8')).environments[0].services[0];
  assert.equal(db.kind, 'postgres');
  assert.equal(db.managed, false);
  assert.equal(db.suggestedImage, 'postgres:16.4');
  assert.ok(db.notes.some((n) => /self-managed/.test(n)));
  const dbToml = parse(readFileSync(out + 'db/fly/shop-db.fly.toml', 'utf8'));
  assert.equal(dbToml.services[0].ports[0].handlers[0], 'pg_tls');
  assert.equal(dbToml.env, undefined, 'compose-only variables stay out of fly.toml');
  assert.match(readFileSync(out + 'db/docker-compose.yml', 'utf8'), /POSTGRES_PASSWORD: \$\{SU_PASSWORD\}/);

  // --show-values: plain env values appear; Fly.io secrets stay hidden (the API cannot read them)
  await run(['export', 'shop-web', '--out', out + 'withvalues', '--show-values']);
  const wv = all(out + 'withvalues').map(([, f]) => f).join('\n');
  for (const s of FAKE) assert.ok(wv.includes(s), `--show-values should include ${s}`);
  const tv = parse(readFileSync(out + 'withvalues/fly/shop-web.fly.toml', 'utf8'));
  assert.equal(tv.env.ADMIN, 'hunter2');
  assert.equal(tv.services[0].http_checks[0].headers.Authorization, 'Bearer FAKE0secret0value0for0tests');

  // Errors are readable
  await assert.rejects(run(['export', 'no-such-app', '--out', out + 'x']), /No Fly\.io app "no-such-app"/);
  console.log('all checks passed');
} finally {
  srv.close();
}
