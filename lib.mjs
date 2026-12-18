// Read a Fly.io app through the Machines API (https://fly.io/docs/machines/api/) and turn it into an
// inventory you can read, diff, or use as the starting point of a move to another host.
// Read-only: every call below is a GET. Nothing is created, changed, started or deleted on Fly.io.
//
// Fly.io has no maintained Terraform provider (fly-apps/fly was archived in 2023), so instead of
// terraform/ this exporter writes fly/<app>.fly.toml: Fly's own config file, rebuilt from the Machines.

import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { classify, dbImage, maskVars, HIDDEN } from 'paas-export-core';
import { createRequire } from 'node:module';
const VERSION = createRequire(import.meta.url)('./package.json').version;

export const API = (process.env.FLY_API_URL || 'https://api.machines.dev').replace(/\/$/, '');

// Token lookup, same names as flyctl:
//   FLY_API_TOKEN, FLY_ACCESS_TOKEN  (fly tokens create ..., or fly auth token)
//   ~/.fly/config.yml access_token   (written by fly auth login)
export function token() {
  const t = process.env.FLY_API_TOKEN || process.env.FLY_ACCESS_TOKEN;
  if (t) return t.trim();
  const cfg = `${homedir()}/.fly/config.yml`;
  if (existsSync(cfg)) {
    const m = readFileSync(cfg, 'utf8').match(/^access_token:\s*['"]?([^'"\n]+?)['"]?\s*$/m);
    if (m) return m[1];
  }
  throw new Error('No Fly.io token. Set FLY_API_TOKEN (fly tokens create readonly, or fly auth token), or run `fly auth login`.');
}

// Macaroon tokens from `fly tokens create` start with "FlyV1 " and are sent as they are; older
// personal tokens are sent as Bearer.
const authHeader = (t) => (/^FlyV1 /.test(t) ? t : `Bearer ${t}`);

async function request(path, query = {}) {
  const url = new URL(API + path);
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  const res = await fetch(url, { headers: { authorization: authHeader(token()), accept: 'application/json', 'user-agent': `fly-export/${VERSION}` } });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch {}
  if (!res.ok) {
    const err = new Error(`Fly.io API ${path}: ${body?.error || body?.message || `HTTP ${res.status}`}`);
    err.status = res.status;
    throw err;
  }
  return { body, headers: res.headers };
}
export const get = async (path, query) => (await request(path, query)).body;

// Paginated lists whose body has next_cursor (apps, certificates).
async function allPages(path, key, query = {}, limit = 500) {
  const out = [];
  let cursor;
  for (let i = 0; i < 100; i++) {
    const b = await get(path, { ...query, limit, cursor });
    out.push(...(b?.[key] || []));
    cursor = b?.next_cursor;
    if (!cursor) break;
  }
  return out;
}

const enc = encodeURIComponent;

// Organization: FLY_ORG, else the org an org-scoped token belongs to, else "personal".
export async function orgSlug() {
  if (process.env.FLY_ORG) return process.env.FLY_ORG;
  const cur = await get('/v1/tokens/current').catch(() => null);
  return cur?.tokens?.find((t) => t.org_slug)?.org_slug || 'personal';
}

export async function listProjects() {
  const org = await orgSlug();
  const apps = await allPages('/v1/apps', 'apps', { org_slug: org }, 1000);
  return apps.map((a) => ({ id: a.id, name: a.name, workspace: a.organization?.slug || org }));
}

async function findApp(idOrName) {
  if (!idOrName) throw new Error('app name is required (list them with the projects command)');
  try {
    return await get(`/v1/apps/${enc(idOrName)}`);
  } catch (e) {
    if (e.status !== 404) throw e;
    const org = await orgSlug();
    const a = (await allPages('/v1/apps', 'apps', { org_slug: org }, 1000)).find((x) => x.id === idOrName || x.name === idOrName);
    if (!a) throw new Error(`No Fly.io app "${idOrName}" in organization ${org} (set FLY_ORG for another organization)`);
    return get(`/v1/apps/${enc(a.name)}`);
  }
}

// Injected by Fly.io itself or kept in fly.toml outside [env].
const SKIP = /^(FLY_|PRIMARY_REGION$)/;
const SCHEDULE = { hourly: '@hourly', daily: '@daily', weekly: '@weekly', monthly: '@monthly' };
const isFlyPostgres = (image) => /(^|\/)flyio\/postgres/.test(image || '');
const isFlyRegistry = (image) => /^registry\.fly\.io\//.test(image || '');
const autostopValue = (v) => (v === true ? 'stop' : v === false || v === undefined || v === null ? 'off' : v);

function command(cfg) {
  const i = cfg.init || {};
  if (i.exec?.length) return { cmd: i.exec.join(' '), how: 'exec' };
  if (i.entrypoint?.length) return { cmd: [...i.entrypoint, ...(i.cmd || [])].join(' '), how: 'entrypoint' };
  if (i.cmd?.length) return { cmd: i.cmd.join(' '), how: 'cmd' };
  return { cmd: null, how: null };
}

function lastDeploy(machines) {
  // The oldest event of a Machine's current version is the launch or update that created it.
  const t = machines.map((m) => Math.min(...(m.events || []).filter((e) => ['launch', 'update'].includes(e.type)).map((e) => e.timestamp))).filter(Number.isFinite);
  return t.length ? new Date(Math.max(...t)).toISOString() : null;
}

function statusOf(machines) {
  const c = {};
  for (const m of machines) c[m.state] = (c[m.state] || 0) + 1;
  const e = Object.entries(c);
  return e.length === 1 ? e[0][0] : e.map(([s, n]) => `${n} ${s}`).join(', ') || 'no machines';
}

// Raw data the fly.toml writer needs, kept off the inventory so it never reaches inventory.json.
const RAW = new WeakMap();

export async function inventory(appId, { environment, showValues = false } = {}) {
  const app = await findApp(appId);
  const A = enc(app.name);
  const org = app.organization?.slug || (await orgSlug());
  const [machines, volumes, secrets, ips, certs, clusters] = await Promise.all([
    get(`/v1/apps/${A}/machines`).then((x) => x || []),
    get(`/v1/apps/${A}/volumes`).then((x) => x || []).catch(() => []),
    get(`/v1/apps/${A}/secrets`).then((x) => x?.secrets || []).catch(() => null),
    get(`/v1/apps/${A}/ip_assignments`).then((x) => x?.ips || []).catch(() => null),
    allPages(`/v1/apps/${A}/certificates`, 'certificates').catch(() => null),
    get('/v1/postgres', { org_slug: org }).then((x) => x?.data || []).catch(() => null),
  ]);
  const notes = [];
  const secretNames = (secrets || []).map((s) => s.name);
  if (secrets === null) notes.push('Secrets could not be read with this token; secret names are missing.');
  else if (secretNames.length) notes.push(`Secret values cannot be read through the Fly.io API (only from inside a Machine of the app), so the ${secretNames.length} secrets stay hidden even with --show-values: ${secretNames.join(', ')}.`);
  if (ips === null) notes.push('IP addresses could not be read with this token.');
  if (certs === null) notes.push('Certificates (custom domains) could not be read with this token.');
  if (clusters === null) notes.push('Managed Postgres clusters could not be listed with this token.');

  // Managed Postgres clusters attached to this app.
  const mpg = [];
  for (const c of (clusters || []).filter((x) => !x.deleted_at && (x.attached_apps || []).some((a) => a.name === app.name))) {
    const [d, users, dbs] = await Promise.all([
      get(`/v1/postgres/${enc(c.id)}`).then((x) => x?.data || c).catch(() => c),
      get(`/v1/postgres/${enc(c.id)}/users`).then((x) => x?.data || []).catch(() => []),
      get(`/v1/postgres/${enc(c.id)}/databases`).then((x) => x?.data || []).catch(() => []),
    ]);
    mpg.push({ ...c, ...d, users, databases: dbs });
  }
  // `fly mpg attach` sets DATABASE_URL on the app; point it at the cluster.
  const dbLink = mpg.length && secretNames.includes('DATABASE_URL') ? `\${{${mpg[0].name}.DATABASE_URL}}` : null;

  // Process groups: Machines with the same fly_process_group are one service.
  const live = machines.filter((m) => !['destroyed', 'destroying'].includes(m.state));
  const groups = new Map();
  for (const m of live) {
    const cfg = m.config || m.incomplete_config || {};
    const g = cfg.metadata?.fly_process_group || 'app';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push({ ...m, cfg });
  }
  if (live.some((m) => !m.config)) notes.push('Some Machines were on hosts Fly.io could not reach; their last known configuration was used.');

  const publicIps = (ips || []).filter((i) => !i.egress && !i.network && !/^fdaa:/i.test(i.ip));
  const flycast = (ips || []).filter((i) => i.network || /^fdaa:/i.test(i.ip));
  const platformHost = `${app.name}.fly.dev`;
  const single = groups.size <= 1;
  const regionCount = (ms) => { const r = {}; for (const m of ms) r[m.region] = (r[m.region] || 0) + 1; return r; };
  const volById = Object.fromEntries(volumes.map((v) => [v.id, v]));

  const services = [];
  const rawGroups = [];
  const synth = new Set(); // variables added for the compose draft, not set on Fly.io
  let customAssigned = false;
  for (const [g, ms] of groups) {
    const cfg = ms[0].cfg;
    const ir = ms[0].image_ref;
    const image = cfg.image || (ir ? `${ir.registry}/${ir.repository}:${ir.tag}` : null);
    const cron = cfg.schedule ? SCHEDULE[cfg.schedule] || cfg.schedule : null;
    const pg = isFlyPostgres(image);
    let kind, suggestedImage = null;
    if (pg || !isFlyRegistry(image)) { const c = classify({ image, cronSchedule: cron }); kind = c.kind; suggestedImage = c.image || null; }
    else kind = cron ? 'cron' : 'app-local-upload';
    const svcNotes = [];
    const cmd = command(cfg);
    const name = single ? app.name : g;
    const regions = regionCount(ms);
    const standbys = ms.filter((m) => m.cfg.standbys?.length).length;

    // Variables: the group's env plus the app's secrets (secrets win on Fly.io).
    const env = { ...(cfg.env || {}) };
    for (const m of ms.slice(1)) {
      const diff = Object.keys({ ...env, ...(m.cfg.env || {}) }).filter((k) => !SKIP.test(k) && env[k] !== m.cfg.env?.[k]);
      if (diff.length) { svcNotes.push(`Machine ${m.id} has different values for ${diff.join(', ')}; the first Machine's are shown.`); break; }
    }
    // App secrets reach every Machine; they are shared variables, referenced from each group.
    const vars = { ...env };
    for (const s of secretNames) vars[s] = s === 'DATABASE_URL' && dbLink ? dbLink : `\${{shared.${s}}}`;
    if (pg) {
      // For the compose draft: the postgres image reads POSTGRES_PASSWORD; Fly Postgres keeps the
      // superuser password in SU_PASSWORD and its data under /data/postgresql.
      if (secretNames.includes('SU_PASSWORD')) vars.POSTGRES_PASSWORD = '${{SU_PASSWORD}}';
      if ((cfg.mounts || []).some((m) => m.path === '/data')) vars.PGDATA = '/data/postgresql';
      synth.add('POSTGRES_PASSWORD').add('PGDATA');
      svcNotes.push('POSTGRES_PASSWORD and PGDATA are added for the compose draft (the upstream postgres image reads them); they are not set on Fly.io.');
    }

    // Network: Fly Proxy services of this group.
    const svcs = cfg.services || [];
    const httpSvc = svcs.find((s) => (s.ports || []).some((p) => (p.handlers || []).includes('http')));
    const platform = [], custom = [], tcp = [];
    if (publicIps.length && httpSvc) platform.push({ domain: platformHost, port: httpSvc.internal_port ?? 8080 });
    if (httpSvc && !customAssigned && certs?.length) {
      customAssigned = true;
      for (const c of certs) {
        custom.push({ domain: c.hostname, port: httpSvc.internal_port ?? 8080 });
        if (c.status && c.status !== 'Ready') svcNotes.push(`Certificate for ${c.hostname}: ${c.status}.`);
      }
    }
    for (const s of svcs) {
      if (s === httpSvc) continue;
      for (const p of s.ports || []) {
        const port = p.port ?? `${p.start_port}-${p.end_port}`;
        if (publicIps.length) tcp.push({ host: `${platformHost}:${port}`, appPort: s.internal_port ?? 8080 });
      }
    }
    if (svcs.length && !publicIps.length) svcNotes.push(flycast.length ? `Reachable only inside the Fly.io private network, at ${app.name}.flycast.` : 'Has Fly Proxy services but the app has no public IP address.');
    if (svcs.some((s) => s.protocol === 'udp')) svcNotes.push('Has a UDP service; compose ports are TCP by default.');

    // Volumes: one per Machine on Fly.io, shown once per mount path with the sizes of the first one.
    const vols = [];
    for (const mt of cfg.mounts || []) {
      const v = volById[mt.volume] || volumes.find((x) => x.attached_machine_id === ms[0].id) || volumes.find((x) => x.name === mt.name);
      const same = volumes.filter((x) => x.name === (mt.name || v?.name));
      const used = v?.blocks && v?.block_size ? Math.round(((v.blocks - (v.blocks_free ?? v.blocks)) * v.block_size) / 1048576) : null;
      vols.push({ name: mt.name || v?.name || 'data', mountPath: mt.path, sizeMB: (mt.size_gb ?? v?.size_gb ?? 0) * 1024 || null, usedMB: used });
      if (same.length > 1) svcNotes.push(`${same.length} volumes named ${mt.name || v?.name} (one per Machine, in ${[...new Set(same.map((x) => x.region))].join(', ')}). Volumes are not replicated; each holds its own data.`);
    }

    if (cmd.how && cmd.how !== 'cmd') svcNotes.push(`Command set through init.${cmd.how}.`);
    if (cfg.schedule) svcNotes.push(`Fly.io runs this Machine ${cfg.schedule} (Machine schedule, not a cron expression; the exact time depends on when the Machine started).`);
    if (cfg.processes?.length) svcNotes.push(`Runs ${cfg.processes.length} processes inside each Machine.`);
    if (cfg.containers?.length) svcNotes.push(`Multi-container Machine: ${cfg.containers.map((c) => `${c.name} (${c.image})`).join(', ')}.`);
    if (standbys) svcNotes.push(`${standbys} of the Machines are standbys that start only when another Machine's host fails.`);
    if (cfg.files?.length) svcNotes.push(`Files written into the Machine: ${cfg.files.map((f) => f.guest_path + (f.secret_name ? ` (from secret ${f.secret_name})` : '')).join(', ')}.`);
    if (cfg.statics?.length) svcNotes.push(`Fly Proxy serves static files: ${cfg.statics.map((s) => `${s.url_prefix} from ${s.tigris_bucket ? `Tigris bucket ${s.tigris_bucket}` : s.guest_path}`).join(', ')}.`);
    if (isFlyRegistry(image)) svcNotes.push('Image is in Fly.io\'s registry, built by `fly deploy`. Pull it after `fly auth docker`, or build from the source again.');
    if (pg) svcNotes.push('Fly Postgres (legacy, `fly postgres create`): a self-managed Postgres cluster on Machines. Fly.io does not run its upgrades, failover repair or off-site backups; you do, here and on the new host.');
    if (Object.keys(regions).length > 1) svcNotes.push(`Machines per region: ${Object.entries(regions).map(([r, n]) => `${r} ${n}`).join(', ')}.`);
    const restartPolicy = cfg.restart?.policy || null;
    const checks = [...Object.values(cfg.checks || {}), ...svcs.flatMap((s) => s.checks || [])];

    services.push({
      id: g,
      name,
      kind,
      managed: false,
      plan: cfg.guest ? `${cfg.guest.cpu_kind || 'shared'}-cpu-${cfg.guest.cpus || 1}x, ${cfg.guest.memory_mb} MB` : null,
      suggestedImage,
      source: { repo: null, branch: null, image, rootDirectory: null, dockerfilePath: null, configFile: null },
      build: { builder: isFlyRegistry(image) ? 'fly deploy' : null, buildCommand: null },
      run: {
        startCommand: cmd.cmd, preDeployCommand: null, cronSchedule: cron,
        replicas: ms.length, region: Object.keys(regions).join(', ') || null,
        sleepWhenIdle: svcs.some((s) => autostopValue(s.autostop) !== 'off'),
        healthcheckPath: checks.find((c) => c.type === 'http' && c.path)?.path || null,
        restart: restartPolicy, restartMaxRetries: cfg.restart?.max_retries ?? null,
      },
      status: statusOf(ms),
      lastDeployAt: lastDeploy(ms),
      domains: { platform, custom, tcp },
      volumes: vols,
      variables: maskVars(vars, showValues, { skip: SKIP }),
      notes: svcNotes,
      fromTemplate: false,
    });
    rawGroups.push({ group: g, config: cfg, machines: ms.length, regions, image });
  }
  if (certs?.length && !customAssigned) notes.push(`Custom domains without an HTTP service: ${certs.map((c) => c.hostname).join(', ')}.`);
  if (!groups.size) notes.push('The app has no Machines.');

  for (const c of mpg) {
    const user = c.users.find((u) => u.role === 'schema_admin') || c.users[0];
    const db = c.databases[0];
    const usedMB = c.storage_used_bytes != null ? Math.round(c.storage_used_bytes / 1048576) : null;
    services.push({
      id: c.id, name: c.name, kind: 'postgres', managed: true, plan: c.plan || null,
      suggestedImage: dbImage('postgres', c.pg_major_version),
      source: { repo: null, branch: null, image: null, rootDirectory: null, dockerfilePath: null, configFile: null },
      build: { builder: null, buildCommand: null },
      run: { startCommand: null, preDeployCommand: null, cronSchedule: null, replicas: c.replicas || 1, region: c.region || null, sleepWhenIdle: false, healthcheckPath: null, restart: null, restartMaxRetries: null },
      status: c.status || 'unknown', lastDeployAt: null,
      domains: { platform: [], custom: [], tcp: [] },
      volumes: [{ name: `${c.name}-data`, mountPath: '/var/lib/postgresql/data', sizeMB: c.disk_size_gb ? c.disk_size_gb * 1024 : null, usedMB }],
      // Connection settings for the compose draft (the real password is not exported).
      variables: {
        POSTGRES_USER: user?.username || 'postgres',
        POSTGRES_PASSWORD: HIDDEN,
        POSTGRES_DB: db?.name || 'postgres',
        DATABASE_URL: 'postgresql://${{POSTGRES_USER}}:${{POSTGRES_PASSWORD}}@${{PRIVATE_HOST}}:5432/${{POSTGRES_DB}}',
      },
      notes: [
        `Fly.io Managed Postgres cluster ${c.id}${c.pg_major_version ? `, Postgres ${c.pg_major_version}` : ''}${c.postgis_enabled ? ', PostGIS enabled' : ''}.`,
        c.databases.length ? `Databases: ${c.databases.map((d) => d.name).join(', ')}. Users: ${c.users.map((u) => `${u.username} (${u.role})`).join(', ') || 'none listed'}.` : 'Databases could not be listed.',
        `Attached apps: ${(c.attached_apps || []).map((a) => a.name).join(', ')}.`,
        'POSTGRES_USER, POSTGRES_DB and DATABASE_URL here are for the compose draft; on Fly.io the app reads its DATABASE_URL secret.',
      ],
      fromTemplate: false,
    });
  }

  // Extensions that live outside the Machines API, recognised by the secrets they set.
  const has = (n) => secretNames.includes(n);
  if (has('REDIS_URL')) notes.push('REDIS_URL is set: usually an Upstash Redis database created with `fly redis create`. Upstash Redis on Fly.io is not visible in the Machines API; list it with `fly redis list` and plan its move (an export with `redis-cli --rdb`, or start empty if it is only a cache).');
  if (has('BUCKET_NAME') && has('AWS_ENDPOINT_URL_S3')) notes.push('BUCKET_NAME and AWS_ENDPOINT_URL_S3 are set: a Tigris object storage bucket (`fly storage`). Its contents are not exported; copy them with `rclone sync`.');
  const unattached = volumes.filter((v) => !v.attached_machine_id);
  if (unattached.length) notes.push(`Volumes not attached to any Machine: ${unattached.map((v) => `${v.name} (${v.id}, ${v.region}, ${v.size_gb} GB)`).join(', ')}.`);
  const dedicated = publicIps.filter((i) => !i.shared);
  if (dedicated.length) notes.push(`Dedicated public IPs: ${dedicated.map((i) => i.ip + (i.region && i.region !== 'global' ? ` (${i.region})` : '')).join(', ')}. DNS records pointing at them change with the move.`);
  if (flycast.length) notes.push(`Private Flycast addresses: ${flycast.map((i) => i.ip).join(', ')}. Other apps in the organization may reach this app at ${app.name}.flycast.`);

  const envName = 'default';
  if (environment && environment !== envName) throw new Error(`Fly.io apps have no environments; leave out --env (got "${environment}").`);
  const inv = {
    exportedAt: new Date().toISOString(),
    project: { id: app.id, name: app.name, description: null, workspace: org, createdAt: null, updatedAt: null },
    valuesShown: showValues,
    notes,
    environments: [{ id: envName, name: envName, sharedVariables: Object.fromEntries(secretNames.filter((n) => !SKIP.test(n)).map((n) => [n, HIDDEN])), buckets: [], services }],
  };
  RAW.set(inv, { synth, app: app.name, groups: rawGroups, secretNames, primaryRegion: (rawGroups[0]?.config.env || {}).PRIMARY_REGION || null, volumes, certs: certs || [], mpg: mpg.map((c) => c.name), dedicated });
  return inv;
}

// ---------------------------------------------------------------- fly.toml
// Fly's config-as-code (https://fly.io/docs/reference/configuration/), rebuilt from the Machines'
// configuration so `fly deploy --config fly/<app>.fly.toml` could recreate the app.

const tq = (s) => JSON.stringify(String(s)); // a JSON string is a valid TOML basic string
const BARE = /^[A-Za-z0-9_-]+$/;
const tkey = (k) => (BARE.test(k) ? k : tq(k));
function tv(v) {
  if (typeof v === 'string') return tq(v);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return `[${v.map(tv).join(', ')}]`;
  const e = Object.entries(v).filter(([, x]) => x !== undefined && x !== null);
  return e.length ? `{ ${e.map(([k, x]) => `${tkey(k)} = ${tv(x)}`).join(', ')} }` : '{}';
}
const kv = (obj, indent = '') => Object.entries(obj).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => `${indent}${tkey(k)} = ${tv(v)}`);
const headerMap = (hs, showValues) => {
  const h = Object.fromEntries((hs || []).map((x) => [x.name, (x.values || []).join(',')]));
  return maskVars(h, showValues);
};

export function flyToml(inv, { showValues = false } = {}) {
  const raw = RAW.get(inv);
  if (!raw) return null;
  const notes = [];
  const L = [
    `# fly.toml for the Fly.io app "${raw.app}", rebuilt by fly-export ${VERSION} from the Machines API on ${inv.exportedAt.slice(0, 10)}.`,
    '# Reference: https://fly.io/docs/reference/configuration/',
    '# Fly.io has no maintained Terraform provider; this file is how Fly.io describes an app as code.',
    '# Review it, then: fly deploy --config <this file>. The notes at the end list what it cannot hold.',
    '',
  ];
  const services = inv.environments[0].services.filter((s) => !s.managed);
  const groups = raw.groups;
  const multi = groups.length > 1;
  const first = groups[0]?.config || {};
  const procs = (g) => (multi || groups.some((x) => command(x.config).cmd) ? { processes: [g.group] } : {});

  const regionTotals = {};
  for (const g of groups) for (const [r, n] of Object.entries(g.regions)) regionTotals[r] = (regionTotals[r] || 0) + n;
  const primary = raw.primaryRegion || Object.entries(regionTotals).sort((a, b) => b[1] - a[1])[0]?.[0];
  L.push(...kv({ app: raw.app, primary_region: primary, kill_signal: first.stop_config?.signal, kill_timeout: first.stop_config?.timeout, swap_size_mb: first.init?.swap_size_mb }), '');

  const images = [...new Set(groups.map((g) => g.image).filter(Boolean))];
  if (images.length) {
    L.push('[build]', `  image = ${tq(images[0])}`, '');
    if (images.length > 1) notes.push(`Process groups run different images (${images.join(', ')}); fly.toml has one [build] image.`);
    if (isFlyRegistry(images[0])) notes.push('The image is the last build in Fly.io\'s registry. To build from source instead, replace [build] image with dockerfile = "Dockerfile".');
  }

  // [env]: non-secret variables of the first group. Hidden values are listed, not written.
  const secretSet = new Set(raw.secretNames);
  const isEnv = ([k, v]) => !secretSet.has(k) && !raw.synth.has(k) && !String(v).includes('${{');
  const envVars = Object.entries(services[0]?.variables || {}).filter(isEnv);
  const shown = envVars.filter(([, v]) => v !== HIDDEN);
  const hidden = envVars.filter(([, v]) => v === HIDDEN).map(([k]) => k);
  if (envVars.length) {
    L.push('[env]', ...shown.map(([k, v]) => `  ${tkey(k)} = ${tq(v)}`));
    if (hidden.length) L.push(`  # Values hidden by fly-export (run it with --show-values to write them): ${hidden.join(', ')}`);
    L.push('');
  }
  for (const s of services.slice(1)) {
    const a = JSON.stringify(Object.entries(s.variables).filter(isEnv));
    if (a !== JSON.stringify(envVars)) { notes.push(`Process group ${s.id} has different environment variables; [env] holds those of ${groups[0].group}.`); break; }
  }

  const cmds = groups.map((g) => [g.group, command(g.config)]);
  if (cmds.some(([, c]) => c.cmd) || multi) {
    L.push('[processes]', ...cmds.map(([g, c]) => `  ${tkey(g)} = ${tq(c.cmd || '')}${c.cmd ? '' : '  # image default command'}`), '');
    for (const [g, c] of cmds) if (c.how && c.how !== 'cmd') notes.push(`${g}: the Machine sets init.${c.how}; [processes] holds it as one command string. Check that the image entrypoint does not run twice.`);
  }

  for (const g of groups) {
    const cfg = g.config;
    for (const s of cfg.services || []) {
      L.push('[[services]]', ...kv({ ...procs(g), internal_port: s.internal_port ?? 8080, protocol: s.protocol || 'tcp', auto_stop_machines: autostopValue(s.autostop), auto_start_machines: s.autostart ?? true, min_machines_running: s.min_machines_running }, '  '));
      for (const p of s.ports || []) {
        L.push('', '  [[services.ports]]', ...kv({ port: p.port, start_port: p.start_port, end_port: p.end_port, handlers: p.handlers, force_https: p.force_https, http_options: p.http_options, tls_options: p.tls_options, proxy_proto_options: p.proxy_proto_options }, '    '));
      }
      if (s.concurrency) L.push('', '  [services.concurrency]', ...kv({ type: s.concurrency.type, hard_limit: s.concurrency.hard_limit, soft_limit: s.concurrency.soft_limit }, '    '));
      for (const c of s.checks || []) {
        const http = c.type === 'http';
        L.push('', `  [[services.${http ? 'http' : 'tcp'}_checks]]`, ...kv({ grace_period: c.grace_period, interval: c.interval, timeout: c.timeout, ...(http ? { method: c.method, path: c.path, protocol: c.protocol, tls_server_name: c.tls_server_name, tls_skip_verify: c.tls_skip_verify } : {}) }, '    '));
        if (http && c.headers?.length) L.push('    [services.http_checks.headers]', ...kv(headerMap(c.headers, showValues), '      '));
      }
      L.push('');
    }
  }

  const checks = groups.flatMap((g) => Object.entries(g.config.checks || {}).map(([n, c]) => [multi ? `${n}_${g.group}` : n, c, g]));
  if (checks.length) {
    L.push('[checks]');
    for (const [n, c, g] of checks) {
      L.push(`  [checks.${tkey(n)}]`, ...kv({ type: c.type, port: c.port, grace_period: c.grace_period, interval: c.interval, timeout: c.timeout, method: c.method, path: c.path, protocol: c.protocol, tls_server_name: c.tls_server_name, tls_skip_verify: c.tls_skip_verify, ...procs(g) }, '    '));
      if (c.headers?.length) L.push(`    [checks.${tkey(n)}.headers]`, ...kv(headerMap(c.headers, showValues), '      '));
    }
    L.push('');
  }

  for (const g of groups) {
    for (const m of g.config.mounts || []) {
      const v = raw.volumes.find((x) => x.name === m.name);
      const gb = (n) => (n ? `${n}gb` : undefined);
      L.push('[[mounts]]', ...kv({
        source: m.name || v?.name, destination: m.path, ...procs(g), initial_size: gb(m.size_gb ?? v?.size_gb),
        snapshot_retention: v?.snapshot_retention, scheduled_snapshots: v?.auto_backup_enabled === false ? false : undefined,
        auto_extend_size_threshold: m.extend_threshold_percent, auto_extend_size_increment: gb(m.add_size_gb), auto_extend_size_limit: gb(m.size_gb_limit),
      }, '  '), '');
    }
  }

  for (const g of groups) {
    const gu = g.config.guest;
    if (gu) L.push('[[vm]]', ...kv({ cpu_kind: gu.cpu_kind, cpus: gu.cpus, memory: gu.memory_mb ? `${gu.memory_mb}mb` : undefined, host_dedication_id: gu.host_dedication_id, ...procs(g) }, '  '), '');
  }

  for (const g of groups) {
    const r = g.config.restart;
    if (r?.policy) L.push('[[restart]]', ...kv({ policy: r.policy === 'no' ? 'never' : r.policy, retries: r.max_retries, ...procs(g) }, '  '), '');
  }

  for (const g of groups) {
    const m = g.config.metrics;
    if (m?.port) L.push('[[metrics]]', ...kv({ port: m.port, path: m.path, https: m.https || undefined, ...procs(g) }, '  '), '');
  }

  const statics = groups.find((g) => g.config.statics?.length);
  if (statics) {
    for (const s of statics.config.statics) L.push('[[statics]]', ...kv({ guest_path: s.guest_path, url_prefix: s.url_prefix, tigris_bucket: s.tigris_bucket, index_document: s.index_document }, '  '), '');
    if (groups.filter((g) => g.config.statics?.length).length > 1) notes.push('Several process groups serve statics; only those of the first are written.');
  }

  for (const g of groups) {
    for (const f of g.config.files || []) {
      if (f.secret_name) L.push('[[files]]', ...kv({ guest_path: f.guest_path, secret_name: f.secret_name, ...procs(g) }, '  '), '');
      else notes.push(`${g.group}: file ${f.guest_path} is written into the Machine from inline content; add it back as [[files]] with local_path.`);
    }
  }

  // What fly.toml cannot hold, as commands to run after the first deploy.
  for (const g of groups) {
    const counts = Object.entries(g.regions).map(([r, n]) => `${r}=${n}`).join(', ');
    notes.push(`${g.group}: ${g.machines} Machine(s) (${counts}). fly.toml has no Machine count; after deploy run \`fly scale count ${multi ? `${g.group}=` : ''}${g.machines}${Object.keys(g.regions).length > 1 ? ` --region ${Object.keys(g.regions).join(',')}` : ''}\` (per region: --max-per-region or one call per region).`);
    if (g.config.schedule) notes.push(`${g.group}: runs on a Machine schedule (${g.config.schedule}), which fly.toml cannot express. Create it with \`fly machine run <image> --schedule ${g.config.schedule}\` instead of deploying the group.`);
    if (g.config.containers?.length) notes.push(`${g.group}: multi-container Machine; containers are not part of this file (see \`fly deploy --machine-config\`).`);
    if (g.config.processes?.length) notes.push(`${g.group}: Machine-level processes (config.processes) are not written.`);
    if (g.config.standbys?.length) notes.push(`${g.group}: has standby Machines; create them with \`fly machine clone --standby-for\`.`);
    if (g.config.dns || g.config.rootfs || g.config.cache_disk || g.config.spot) notes.push(`${g.group}: Machine settings without a fly.toml key (${['dns', 'rootfs', 'cache_disk', 'spot'].filter((k) => g.config[k]).join(', ')}) are not written.`);
  }
  if (groups.some((g) => isFlyPostgres(g.image))) notes.push('This is a Fly Postgres app: Fly.io creates those with `fly postgres create`, which also sets its secrets and Machine metadata. Use this file as a record, not to recreate the cluster.');
  if (raw.secretNames.length) notes.push(`Secrets are not in fly.toml. Set them with \`fly secrets set\`: ${raw.secretNames.join(', ')}.`);
  for (const c of raw.certs) notes.push(`Custom domain: \`fly certs add ${c.hostname}\`, then update its DNS.`);
  for (const ip of raw.dedicated || []) notes.push(`Dedicated IP ${ip.ip}: allocate a new one with \`fly ips allocate-v${ip.ip.includes(':') ? '6' : '4'}\`; the address itself changes.`);
  for (const n of raw.mpg) notes.push(`Managed Postgres ${n}: create it with \`fly mpg create\` and attach it with \`fly mpg attach\`.`);
  L.push('# Not in this file:', ...[...new Set(notes)].map((n) => `#  - ${n}`), '');
  return L.join('\n');
}

export function extraFiles(inv, { showValues = false } = {}) {
  const t = flyToml(inv, { showValues });
  return t ? { [`fly/${inv.project.name}.fly.toml`]: t } : {};
}

export default {
  platform: 'fly', title: 'Fly.io', tool: 'fly-export', version: VERSION, projectNoun: 'app',
  auth: 'FLY_API_TOKEN (fly tokens create readonly, or fly auth token), FLY_ACCESS_TOKEN, or `fly auth login`. FLY_ORG picks the organization for the projects command (default: the token\'s organization, else personal).',
  listProjects, inventory, extraFiles,
};
