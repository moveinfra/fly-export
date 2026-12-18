// Fake Fly.io Machines API (https://fly.io/docs/machines/api/) for tests. Two apps in org "acme":
//   shop-web: process groups web (2 Machines, ams + fra), worker (volume), report (daily schedule),
//             Managed Postgres "shop-pg" attached, custom domain, secrets incl. REDIS_URL (Upstash)
//   shop-db:  legacy Fly Postgres (flyio/postgres-flex) with a volume
// Response shapes follow the Machines API OpenAPI spec (docs.fly.io/api/machines/openapi.json).
import { createServer } from 'node:http';

const org = { name: 'Acme', slug: 'acme', internal_numeric_id: 42 };
const apps = [
  { id: 'app-id-web', name: 'shop-web', machine_count: 4, network: 'default', organization: org, status: 'deployed', volume_count: 1 },
  { id: 'app-id-db', name: 'shop-db', machine_count: 1, network: 'default', organization: org, status: 'deployed', volume_count: 1 },
];
const IMAGE = 'registry.fly.io/shop-web:deployment-01JF3ABCDEF';
const env = { NODE_ENV: 'production', PORT: '8080', PRIMARY_REGION: 'ams', FLY_PROCESS_GROUP: 'web', ANALYTICS_WRITE: 'FAKE0secret0value0for0tests', ADMIN: 'hunter2' };
const meta = (g) => ({ fly_platform_version: 'v2', fly_process_group: g, fly_release_id: 'rel_1', fly_release_version: '12' });
const events = [{ id: '01JF', type: 'update', status: 'started', source: 'user', timestamp: 1765900000000 }, { id: '01JG', type: 'start', status: 'started', source: 'flyd', timestamp: 1765900005000 }];
const webCfg = {
  image: IMAGE, env, metadata: meta('web'),
  init: { cmd: ['node', 'dist/server.js'] },
  guest: { cpu_kind: 'shared', cpus: 1, memory_mb: 512 },
  restart: { policy: 'on-failure', max_retries: 10 },
  stop_config: { signal: 'SIGTERM', timeout: '30s' },
  services: [
    {
      protocol: 'tcp', internal_port: 8080, autostop: 'suspend', autostart: true, min_machines_running: 1,
      ports: [{ port: 80, handlers: ['http'], force_https: true }, { port: 443, handlers: ['tls', 'http'], http_options: { h2_backend: true } }],
      concurrency: { type: 'requests', hard_limit: 250, soft_limit: 200 },
      checks: [{ type: 'http', interval: '15s', timeout: '2s', grace_period: '5s', method: 'GET', path: '/healthz', protocol: 'http', headers: [{ name: 'Authorization', values: ['Bearer FAKE0secret0value0for0tests'] }] }],
    },
    { protocol: 'tcp', internal_port: 9000, ports: [{ port: 9000, handlers: [] }] },
  ],
  checks: { alive: { type: 'tcp', port: 8080, interval: '30s', timeout: '5s' } },
  metrics: { port: 9091, path: '/metrics' },
};
const machine = (id, region, config, state = 'started') => ({ id, name: `m-${id}`, state, region, instance_id: 'v1', version: 'v1', private_ip: 'fdaa:0:1::2', created_at: '2026-01-10T10:00:00Z', updated_at: '2026-12-16T10:00:00Z', host_status: 'ok', config, events, image_ref: { registry: 'registry.fly.io', repository: 'shop-web', tag: 'deployment-01JF3ABCDEF', digest: 'sha256:abc', labels: {} }, checks: [] });
const workerCfg = { ...webCfg, services: [], checks: {}, metrics: undefined, env: { ...env, FLY_PROCESS_GROUP: 'worker' }, metadata: meta('worker'), init: { cmd: ['node', 'dist/worker.js'] }, guest: { cpu_kind: 'shared', cpus: 2, memory_mb: 1024 }, mounts: [{ volume: 'vol_worker1', name: 'cache_data', path: '/data', size_gb: 3, encrypted: true }] };
const reportCfg = { ...workerCfg, mounts: [], metadata: meta('report'), env: { ...env, FLY_PROCESS_GROUP: 'report' }, init: { cmd: ['node', 'dist/report.js'] }, schedule: 'daily', restart: { policy: 'no' }, guest: { cpu_kind: 'shared', cpus: 1, memory_mb: 256 } };
const pgCfg = {
  image: 'flyio/postgres-flex:16.4', env: { PRIMARY_REGION: 'ams', FLY_PROCESS_GROUP: 'app' }, metadata: { ...meta('app'), 'fly-managed-postgres': 'true' },
  guest: { cpu_kind: 'shared', cpus: 1, memory_mb: 1024 }, restart: { policy: 'always' },
  mounts: [{ volume: 'vol_pg1', name: 'pg_data', path: '/data', size_gb: 10 }],
  services: [{ protocol: 'tcp', internal_port: 5432, ports: [{ port: 5432, handlers: ['pg_tls'] }], autostop: false }],
  checks: { pg: { type: 'http', port: 5500, path: '/flycheck/pg', interval: '15s', timeout: '10s' } },
};
const machines = {
  'shop-web': [machine('m1', 'ams', webCfg), machine('m2', 'fra', webCfg), machine('m3', 'ams', workerCfg), machine('m4', 'ams', reportCfg, 'stopped')],
  'shop-db': [machine('p1', 'ams', pgCfg)],
};
const vol = (o) => ({ attached_alloc_id: null, auto_backup_enabled: true, block_size: 4096, encrypted: true, fstype: 'ext4', host_status: 'ok', state: 'created', type: 'local', snapshot_retention: 5, created_at: '2026-01-10T10:00:00Z', zone: 'a1b2', ...o });
const volumes = {
  'shop-web': [vol({ id: 'vol_worker1', name: 'cache_data', region: 'ams', size_gb: 3, attached_machine_id: 'm3', blocks: 786432, blocks_free: 524288, blocks_avail: 500000, bytes_used: 1073741824, bytes_total: 3221225472 })],
  'shop-db': [vol({ id: 'vol_pg1', name: 'pg_data', region: 'ams', size_gb: 10, attached_machine_id: 'p1', blocks: 2621440, blocks_free: 2097152, bytes_used: 2147483648, bytes_total: 10737418240 })],
};
const secrets = {
  'shop-web': ['DATABASE_URL', 'STRIPE_SECRET_KEY', 'REDIS_URL', 'SESSION_SECRET'],
  'shop-db': ['OPERATOR_PASSWORD', 'SU_PASSWORD', 'REPL_PASSWORD', 'FLY_CONSUL_URL'],
};
const ips = {
  'shop-web': [{ ip: '66.241.124.10', shared: true, egress: false, region: '', network: null, service_name: '', created_at: null }, { ip: '2a09:8280:1::4a:1b2c', shared: false, egress: false, region: 'global', network: null, created_at: '2026-01-10T10:00:00Z' }],
  'shop-db': [{ ip: 'fdaa:0:1:0:1::5', shared: false, egress: false, region: 'global', network: { name: '', org_slug: 'acme' }, created_at: '2026-01-10T10:00:00Z' }],
};
const certs = { 'shop-web': [{ hostname: 'shop.example.com', status: 'Ready', configured: true, acme_requested: true, has_fly_certificate: true, has_custom_certificate: false, created_at: '2026-02-01T00:00:00Z' }, { hostname: 'www.example.com', status: 'Awaiting configuration', configured: false }], 'shop-db': [] };
const cluster = { id: 'mpg-123', name: 'shop-pg', plan: 'basic', region: 'ams', status: 'ready', created_at: '2026-03-01T00:00:00Z', attached_apps: [{ name: 'shop-web' }] };
const clusterDetail = { ...cluster, cpu_kind: 'shared', cpus: 2, memory_mb: 1024, disk_size_gb: 10, pg_major_version: '16', postgis_enabled: false, replicas: 1, organization: { name: 'Acme', slug: 'acme' }, storage_used_bytes: 1932735283, storage_provisioned_bytes: 10737418240, endpoints: { primary: { direct: { host: 'direct.shop-pg.flympg.net', port: 5432 }, pooler: { host: 'pgbouncer.shop-pg.flympg.net', port: 5432 } } } };

export function start(port = 0) {
  return new Promise((res) => {
    const srv = createServer((req, rsp) => {
      const u = new URL(req.url, 'http://x');
      const send = (code, body) => { rsp.writeHead(code, { 'content-type': 'application/json' }); rsp.end(JSON.stringify(body)); };
      if (req.method !== 'GET') return send(405, { error: 'read-only test server' });
      if (!/^Bearer \S+/.test(req.headers.authorization || '')) return send(401, { error: 'unauthorized' });
      const p = u.pathname;
      let m;
      if (p === '/v1/tokens/current') return send(200, { tokens: [] });
      if (p === '/v1/apps') {
        if (!u.searchParams.get('org_slug')) return send(400, { error: 'org_slug required' });
        // Paginate one app per page when a limit is given, to exercise next_cursor.
        const list = u.searchParams.get('org_slug') === 'acme' ? apps : [];
        const i = Number(u.searchParams.get('cursor') || 0);
        if (!u.searchParams.get('limit')) return send(200, { apps: list, total_apps: list.length });
        return send(200, { apps: list.slice(i, i + 1), total_apps: list.length, ...(i + 1 < list.length ? { next_cursor: String(i + 1) } : {}) });
      }
      if ((m = p.match(/^\/v1\/apps\/([^/]+)(\/.*)?$/))) {
        const name = decodeURIComponent(m[1]);
        const a = apps.find((x) => x.name === name);
        if (!a) return send(404, { error: 'app not found' });
        const sub = m[2] || '';
        if (!sub) return send(200, a);
        if (sub === '/machines') return send(200, machines[name]);
        if (sub === '/volumes') return send(200, volumes[name]);
        if (sub === '/secrets') {
          if (u.searchParams.get('show_secrets')) return send(403, { error: 'only from a Machine of the app' });
          return send(200, { secrets: secrets[name].map((n) => ({ name: n, digest: 'd1g', created_at: '2026-01-10T10:00:00Z', updated_at: '2026-06-01T00:00:00Z' })) });
        }
        if (sub === '/ip_assignments') return send(200, { ips: ips[name] });
        if (sub === '/certificates') return send(200, { certificates: certs[name], total_count: certs[name].length });
        return send(404, { error: 'not found' });
      }
      if (p === '/v1/postgres') return send(200, { data: u.searchParams.get('org_slug') === 'acme' ? [cluster] : [] });
      if (p === '/v1/postgres/mpg-123') return send(200, { data: clusterDetail });
      if (p === '/v1/postgres/mpg-123/users') return send(200, { data: [{ username: 'fly-user', role: 'schema_admin' }] });
      if (p === '/v1/postgres/mpg-123/databases') return send(200, { data: [{ name: 'fly-db' }] });
      return send(404, { error: 'not found' });
    }).listen(port, () => res(srv));
  });
}
