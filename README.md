# fly-export

[![npm](https://img.shields.io/npm/v/fly-export)](https://www.npmjs.com/package/fly-export) [![test](https://github.com/moveinfra/fly-export/actions/workflows/test.yml/badge.svg)](https://github.com/moveinfra/fly-export/actions/workflows/test.yml)

Status: built from the API documentation and tested against a fake API; not yet run against a real Fly.io account.

Read a [Fly.io](https://fly.io) app and write down what is in it, in a form a person can read and another host can use:

- `inventory.md`: every process group (web, worker, scheduled Machines), the image it runs, its command, Machine size and count per region, public addresses, custom domains that need a DNS change, volumes with used size, attached Managed Postgres, and variable and secret names
- `inventory.json`: the same data, for scripts
- `docker-compose.yml` and `.env.example`: a draft that runs the same app somewhere else, with the attached Postgres as a container and the database URL pointed at it
- `fly/<app>.fly.toml`: the app as Fly.io's own config file, rebuilt from the running Machines, with a list of what a fly.toml cannot hold

It also runs as an MCP server, so Claude or another agent can read a Fly.io app and plan the move with you.

**Read-only.** It only sends GET requests to the [Machines API](https://fly.io/docs/machines/api/). Nothing on Fly.io is created, changed, restarted or deleted.

**Secrets stay hidden by default.** Variable names are kept. Plain settings are shown when the value has a shape no credential has (a port number, `true`, `production`, a file path) and the name doesn't sound secret. Everything else becomes `••••` and ends up as an empty entry in `.env.example`. `--show-values` in the CLI writes the values of plain `[env]` variables into the files. Fly.io secrets (`fly secrets set`) stay hidden even then: the API returns their values only to a Machine of the app itself. The MCP server has no `--show-values`, so hidden values never reach the agent.

Built by [MoveInfra](https://moveinfra.eu), where we move companies off US clouds to EU ones. Not affiliated with Fly.io.

One of a family of exporters with the same output format ([moveinfra.inventory/v1](https://github.com/moveinfra/paas-export-core/blob/main/FORMAT.md)): Railway, Heroku, Render, Fly.io, DigitalOcean App Platform, Supabase, Vercel, Netlify. See [paas-export-core](https://github.com/moveinfra/paas-export-core).

## Why fly.toml and not Terraform

The other exporters in the family write `terraform/` for the platform's own Terraform provider, with import blocks. Fly.io has no maintained provider: `fly-apps/fly` was archived in 2023 and does not know Machines as they work today. Fly.io's own way to describe an app as code is [fly.toml](https://fly.io/docs/reference/configuration/), so that is what this tool writes. `fly deploy --config fly/<app>.fly.toml` can recreate the app from it.

What the file holds, per process group: `[processes]` commands, `[[services]]` with ports, handlers, autostop and concurrency, service and top-level health checks, `[[mounts]]` with size and snapshot settings, `[[vm]]` CPU and memory, `[[restart]]`, `[[metrics]]`, `[[statics]]`, `[[files]]` from secrets, plus `[build] image`, `[env]`, `primary_region`, `kill_signal` and `kill_timeout`.

What a fly.toml cannot hold, listed at the end of the file as commands to run: Machine counts per region (`fly scale count`), Machine schedules (`fly machine run --schedule`), secrets (`fly secrets set`), custom domains (`fly certs add`), dedicated IPs, Managed Postgres (`fly mpg create` / `attach`), standby Machines and multi-container Machines.

The `[build] image` is the last image `fly deploy` pushed to Fly.io's registry. To build from source instead, replace it with `dockerfile = "Dockerfile"`.

## Use

Node 20 or newer.

```sh
export FLY_API_TOKEN=$(fly tokens create readonly)   # or any token from fly.io/dashboard
export FLY_ORG=my-org                                 # optional, see below
npx fly-export projects                # apps of the organization
npx fly-export export <app>            # writes ./fly-export-<app>/
npx fly-export show <app>              # inventory to stdout (--json for JSON)
```

`<app>` is the app name (or its id from `projects`). Options: `--out <dir>`, `--show-values`. Fly.io apps have no environments, so there is no `--env`.

Token lookup, first found wins: `FLY_API_TOKEN`, `FLY_ACCESS_TOKEN`, then `access_token` in `~/.fly/config.yml` (written by `fly auth login`). Tokens that start with `FlyV1 ` are sent as they are, others as `Authorization: Bearer`.

Organization for `projects`: `FLY_ORG` if set, otherwise the organization an org-scoped token belongs to, otherwise `personal`. `export` and `show` take any app the token can read, whatever its organization.

## What it reads

| Machines API | Used for |
|---|---|
| `GET /v1/apps?org_slug=` | the `projects` list |
| `GET /v1/apps/{app}` | app id, organization |
| `GET /v1/apps/{app}/machines` | process groups (`fly_process_group` metadata), image, command, guest size, services, checks, mounts, env, schedule, restart policy, regions |
| `GET /v1/apps/{app}/volumes` | volume size and used space |
| `GET /v1/apps/{app}/secrets` | secret names (values are not returned) |
| `GET /v1/apps/{app}/ip_assignments` | public, dedicated and Flycast addresses |
| `GET /v1/apps/{app}/certificates` | custom domains |
| `GET /v1/postgres?org_slug=`, `/v1/postgres/{id}`, `.../users`, `.../databases` | Managed Postgres clusters attached to the app |
| `GET /v1/tokens/current` | the token's organization, when `FLY_ORG` is not set |

How it maps:

- Each process group is one service. Replicas are its Machine count, regions are where those Machines run.
- A scheduled Machine (`hourly`, `daily`...) is a cron service with `@hourly`, `@daily`...
- A Managed Postgres cluster attached to the app is a managed `postgres` service. The app's `DATABASE_URL` secret, which `fly mpg attach` sets, becomes a reference to it, so the compose draft connects the app to the Postgres container.
- A legacy Fly Postgres app (`flyio/postgres-flex` image) is a `postgres` service that is not managed: Fly.io runs the Machines, you run the database. Export that app on its own (`fly-export export my-db`).
- Upstash Redis (`fly redis`) and Tigris buckets (`fly storage`) are not in the Machines API. When their secrets (`REDIS_URL`, `BUCKET_NAME` with `AWS_ENDPOINT_URL_S3`) are set, the inventory says so in its notes.

## MCP server

Listed in the [MCP registry](https://registry.modelcontextprotocol.io) as `io.github.moveinfra/fly-export`.

```sh
claude mcp add -s user fly-export -e FLY_API_TOKEN=... -e FLY_ORG=my-org -- npx -y fly-export mcp
```

Claude Desktop, Cursor and other clients:

```json
{
  "mcpServers": {
    "fly-export": {
      "command": "npx",
      "args": ["-y", "fly-export", "mcp"],
      "env": { "FLY_API_TOKEN": "...", "FLY_ORG": "my-org" }
    }
  }
}
```

| Tool | What it does |
|---|---|
| `fly_projects` | Apps of the organization |
| `fly_inventory` | One app as Markdown or JSON |
| `fly_compose` | docker-compose draft and `.env.example` |

There is no Terraform tool, for the reason above.

## What the compose draft does and doesn't do

It does:
- use the image each process group runs, with its command, so a web process and a worker from one image become two services
- run the attached Managed Postgres, or a legacy Fly Postgres app, as the plain `postgres` image of the same major version
- keep volumes at the same mount paths, and Machine counts as replicas

It doesn't:
- pull images from Fly.io's registry for you. Run `fly auth docker` first, or build from your source
- copy data. `inventory.md` says how for each database and volume (`pg_dump`, `rsync`...) and how much there is
- schedule scheduled Machines. They get `restart: "no"` and the schedule is in `inventory.md`

Treat it as a first draft for review, not a deploy file.

## Tests

```sh
npm test
```

Runs the CLI and MCP server against a fake Machines API with two apps (a web app with three process groups, a custom domain, Managed Postgres and Upstash secrets; a legacy Fly Postgres app), checks the inventory, compose draft and fly.toml (it must parse and hold the expected sections), and fails if a secret from the sample shows up in any output.

## Releasing

Bump the version in `package.json` and `server.json` (twice), then push a tag `vX.Y.Z`. The release workflow checks the versions match, runs the tests and publishes to npm (trusted publishing, no token) and the MCP registry.

## License

Apache-2.0
