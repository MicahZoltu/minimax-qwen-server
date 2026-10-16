# Architecture

This file is the authoritative system contract. If code and this document
disagree, one of them is a bug: either the code is wrong or this document is
stale and must be corrected in the same change. Focused documents elaborate a
single domain and defer to this file for system-wide rules:

- `docs/provisioning.md` — Massed Compute lifecycle, launch, ready-gating, teardown.
- `docs/queue.md` — queue semantics, admission, per-model adapters.
- `docs/storage.md` — artifact sources, volume layout, output copying.
- `docs/bootstrap.md` — host payload, image build, warmup.

This document describes the implemented system. Code lives under `control/`,
`host/`, and `tools/`; the GPU-free test suite (`control/test/`) is the
executable form of the contracts in this document.

## 1. Goal and non-goals

**Goal.** A control plane on an always-on host provisions a single transient
H200 NVL (141 GB) instance on demand from Massed Compute, runs MiniMax H3 FP8
(~80 GB) and Qwen-Image 2.1 (Turbo) co-resident on that one GPU, exposes
ComfyUI (initially) plus future custom tools to multiple trusted users, provides
a persistent reorderable work queue with per-user output tagging and cross-user
visibility, and automatically tears the instance down when idle.

**Non-goals.**

- No multi-GPU or multi-node execution. The instance is exactly one H200 NVL.
- No public exposure of the GPU host. It has no inbound firewall opening to
  users; all traffic reaches it through the control plane over SSH tunnels.
- No quotas, fairness, anti-hogging, or rate limits per user. All users are
  trusted; the queue is a shared, cooperative resource.
- No general-purpose artifact archive or object-store product. Storage exists
  only to serve the instance (see §4 and `docs/storage.md`).
- No cloud-init, no platform idle-shutdown, no stop/resume. Massed offers a
  single `command` string at launch and terminate-only teardown.
- No host agent (deferred). Transport is SSH push plus reverse tunnels.
- No email. Teardown reminders are in-UI only.

## 2. System context

```
                        HTTPS (TLS), session cookie, SSE
   +----------------+                                      +--------------------------------------------------+
   |  User browser  | <----------------------------------> |  CONTROL PLANE  (always-on host, Bun + systemd)   |
   | (trusted users)|   UI, ComfyUI proxy, SGLang proxy    |                                                  |
   +----------------+                                      |  +-----------+  +-----------+  +--------------+  |
                                                           |  | routes/*  |  |  SPA      |  | tls, auth,   |  |
                                                           |  +-----+-----+  +-----------+  | logger, sse  |  |
                                                           |        |                     +--------------+  |
                                                           |  +-----v-------------------------------------+    |
                                                           |  |            router (auth + CSRF)           |    |
                                                           |  +-----+-------------------------------+     |    |
                                                           |        |                               |     |    |
                                                           |  +-----v-------+  +---------------+    |     |    |
                                                           |  |  queue/*    |  |  models/*     |    |     |    |
                                                           |  | store,      |  |  h3, qwen,    |    |     |    |
                                                           |  | dispatcher, |  |  comfy        |    |     |    |
                                                           |  | admission   |  +-------+-------+    |     |    |
                                                           |  +-----+-------+          |            |     |    |
                                                           |        |                  |            |     |    |
                                                           |  +-----v------------------v-------+    |     |    |
                                                           |  | provisioner (instance, watchdog)|    |     |    |
                                                           |  +-----+---------------------+-----+    |     |    |
                                                           |        |                     |          |     |    |
                                                           |  +-----v----------+  +-------v-------+  |     |    |
                                                           |  | storage/       |  | SQLite DB     |  |     |    |
                                                           |  | artifacts,     |  | users,        |  |     |    |
                                                           |  | volumes        |  | sessions,     |  |     |    |
                                                           |  +-----+----------+  | instances,    |  |     |    |
                                                           |        |             | jobs(queue),  |  |     |    |
                                                           |        |             | outputs,      |  |     |    |
                                                           |        |             | activity, kv  |  |     |    |
                                                           |        |             +---------------+  |     |    |
                                                           |  +-----v-----------------------------v--+    |    |
                                                           |  |        remote/ (ssh, tunnel)          |    |    |
                                                           |  +-----+--------------------+------------+    |    |
                                                           +--------|--------------------|--------------------+
                                                                    |                    |
                       SSH push + reverse tunnels (no inbound       |                    |  Massed Compute REST API
                       port on the GPU host; control plane dials    |                    |  (Bearer token, server-side only)
                       out to the instance)                         |                    |
                                                                    v                    v
                                           +------------------------------------+   +-------------------------------+
                                           | TRANSIENT H200 NVL (141 GB)        |   | Massed Compute API            |
                                           |                                    |   |  GET  /gpu-inventory          |
                                           |  SGLang H3 (FP8)        :30010     |   |  GET  /images                 |
                                           |  SGLang Qwen-Image 2.1  :30011     |   |  GET  /instance               |
                                           |  ComfyUI                :8188      |   |  POST /instance/launch        |
                                           |  local NVMe scratch    /scratch    |   |  POST /instance/restart       |
                                           |  /persistent/<name>    (mounted)   |   |  POST /instance/terminate     |
                                           +------------------------------------+   |  /storage-volumes, /ssh-keys  |
                                                                                    +-------------------------------+
```

The queue and the database are modules inside the control plane, not separate
processes. The browser never talks to the GPU host or to Massed directly: it
only talks to the control-plane origin. The GPU host likewise never talks to
the browser; output and tool traffic flow back through the reverse tunnels.

## 3. Component responsibilities

Control plane (`control/`, Bun service on the always-on host):

| Module | Responsibility |
|---|---|
| `src/index.ts` | Process entry: load config, open DB, build clients, start HTTP server, wire shutdown. |
| `src/config.ts` | Parse and validate `control/config/settings.json` (JSONC) and env overrides into a typed `Settings`. |
| `src/db.ts` | Open `bun:sqlite`, apply migrations, expose typed row accessors. |
| `src/auth.ts` | Password hashing (scrypt), session issue/validate/revoke, login lockout. |
| `src/sse.ts` | Server-sent-events hub: ring buffer, per-subscriber fanout, heartbeat, `Last-Event-ID` replay. |
| `src/router.ts` | HTTP routing, static SPA serving, session check, mutating-route CSRF header enforcement. |
| `src/tls.ts` | Ensure/load the TLS cert and key for the origin. |
| `src/logger.ts` | Structured JSON logging to stdout; redacts secrets. |
| `src/launch-secrets.ts` | Short-lived, per-launch token broker: issues the token embedded in the launch `command` and resolves it to the runtime secrets (`HF_TOKEN`) at `GET /host/secrets`. |
| `src/massed/client.ts` | `MassedClient`: Massed HTTP client for inventory, images, instance, launch/restart/terminate, ssh-keys, and token validation. No storage-volume or billing methods. |
| `src/massed/billing.ts` | `BillingClient`: balance and prerequisite (`billingConfigured`) checks. Accrued session spend is derived from the instance record in `src/routes/shared.ts`. |
| `src/massed/types.ts` | Wire types for Massed requests/responses. |
| `src/provisioner/prerequisites.ts` | Startup prerequisite probe (`validateToken`, `inventory`, `images`, `listSshKeys`) and its mutable report surfaced by `GET /api/status`. |
| `src/provisioner/instance.ts` | Launch, open the named reverse tunnels, wait-for-ready, restart, terminate; owns instance state transitions and volume attach request. |
| `src/provisioner/watchdog.ts` | Track per-user last activity, queue depth, and `instances.idle_since`; emit escalating reminders; decide and perform teardown behind the shared exclusive gate. |
| `src/remote/ssh.ts` | `SshTransport`: connect, exec, push, copy-from, close, and synthesized loss events after repeated connection failures. |
| `src/remote/tunnel.ts` | Establish and supervise reverse tunnels for ComfyUI, H3, Qwen. |
| `src/queue/store.ts` | Persistent queue CRUD, positions, reordering, status transitions. |
| `src/queue/dispatcher.ts` | Global-concurrency-1 pump: admit, dispatch to adapter, await completion, release. |
| `src/queue/admission.ts` | Pre-dispatch gate: instance ready, model healthy, VRAM guard. |
| `src/models/h3.ts` | H3 adapter: async submit/poll/fetch, cancel between denoise steps. |
| `src/models/qwen.ts` | Qwen-Image adapter: synchronous request, drop-connection cancel. |
| `src/models/comfy.ts` | ComfyUI adapter: a ComfyUI job is a queue entry; drives the ComfyUI API. |
| `src/storage/artifacts.ts` | Pluggable artifact sources: massed-persistent, control-server, registry, hf-download. |
| `src/storage/volumes.ts` | `VolumeStore`: Massed storage-volume endpoints and the `volumes` table. |
| `src/routes/auth.ts` | Login/logout/session endpoints. |
| `src/routes/users.ts` | Admin user management endpoints. |
| `src/routes/instance.ts` | Instance status/launch/restart/terminate endpoints. |
| `src/routes/host.ts` | Unauthenticated host-payload endpoints (`/host/payload.tar.gz`, `/host/bootstrap.sh`), the tokenized `GET /host/secrets`, and the `GET /artifacts/*` control-server artifact route. The payload tarball contains `host/` and `tools/comfy/`. |
| `src/routes/queue.ts` | Queue list/submit/reorder/cancel endpoints. |
| `src/routes/outputs.ts` | Output listing, metadata, download, delete. |
| `src/routes/tools.ts` | Tool catalog and ComfyUI proxy. |
| `src/routes/status.ts` | Aggregate status snapshot endpoint. |
| `src/web/` | Single-page app served by the control plane. |
| `test/` | GPU-free tests with mocks and fixtures. |

Host payload (`host/`, slim, pushed to the transient instance):

| Script | Responsibility |
|---|---|
| `bootstrap.sh` | One-shot entry invoked as the Massed launch `command`: install Docker if needed, materialize artifacts, mount the persistent volume, start the stack. |
| `up.sh` | Start SGLang H3, SGLang Qwen-Image, and ComfyUI containers on the single GPU. |
| `down.sh` | Stop the containers only (no output copy, no sync); used for container-level restarts. |
| `teardown.sh` | Full teardown: drain, stop containers, copy outputs, `sync /persistent/<name>`, write the completion marker, signal the control plane (`bootstrap.md` §6). |
| `status.sh` | Emit the single status JSON object (`bootstrap.md` §3g); `--guard` exits non-zero when VRAM is hot (admission signal). |
| `warmup.sh` | Optional warmup so first real requests do not pay graph-capture cost. |
| `env.sh` | Ports, GPU ids, mount paths; sourced by every host script relative to `BASH_SOURCE`. |
| `docker/Dockerfile.sglang-diffusion` | Pinned SGLang-Diffusion runtime image (carried over from the removed legacy root `docker/`). |

Other directories: `tools/comfy/` holds ComfyUI deployment config; `examples/`
holds example request payloads; `docs/` holds the focused documents.

## 4. Single-GPU co-residency model

Both models share one H200 NVL (141 GB). H3 FP8 is launched with `--num-gpus 1`
(no ulysses, no tensor parallelism) so it does not assume two cards; Qwen-Image
2.1 runs on the same GPU. The residency budget is:

```
sum(resident weights) + max(one model's activation peak) < usable VRAM
```

Because the two activation peaks never coexist, execution is **serialized**
across both models: **global concurrency is 1**. This is the central invariant
of the whole system.

Consequences:

- The dispatcher holds exactly one in-flight job. It never runs an H3 job and a
  Qwen-Image job at the same time.
- Models stay resident. The scheduler refuses work when VRAM is hot; it never
  stops a container to free memory (reload costs minutes and loses graph
  capture).
- Admission consults the remote `status.sh --guard` before dispatch.
- ComfyUI jobs are ordinary queue entries subject to the same single permit.

The exact worst-case co-residency of H3 FP8 + Qwen-Image 2.1 within 141 GB is an
open unknown (§13); the concurrency-1 rule is what keeps the system inside the
card until it is measured.

## 5. Deployment

The control plane runs on an always-on host under systemd, executing Bun
directly. A container is optional and not the default.

**Systemd unit** (`/etc/systemd/system/control.service`):

```ini
[Unit]
Description=Control plane (Bun)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=control
WorkingDirectory=/opt/control
EnvironmentFile=/etc/control/control.env
ExecStart=/usr/local/bin/bun run /opt/control/src/index.ts
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/control
[Install]
WantedBy=multi-user.target
```

**TLS.** The control plane terminates TLS itself using a cert and key resolved by
`src/tls.ts`. The key is readable only by the service user. An operator may
supply a cert/key with `CONTROL_TLS_CERT`/`CONTROL_TLS_KEY`; otherwise a
self-signed cert is generated for the host of `web.publicOrigin` (that host is
included in the SAN, alongside `localhost`/`127.0.0.1`). The cert must be trusted
by users (a real CA cert or a pinned self-signed cert); the origin is the only
endpoint users reach. For pre-trust testing against a self-signed cert,
`web.bootstrapInsecureTls` (default `false`) makes the launch command and host
artifact fetches use `curl -k`; the secure path is to install a trusted cert and
leave the flag `false`.

**Config file.** `control/config/settings.json` (JSONC) is the runtime default;
env vars override it (§10). Config is validated at startup; invalid config is a
fatal error.

**Secrets and env vars** (`/etc/control/control.env`, mode `0600`, never in the
repo). Names only; values are supplied by the operator. This is the only
control-plane env-var table; other documents point here. Host-script env vars
are listed separately in `bootstrap.md` §9.

| Variable | Purpose |
|---|---|
| `MASSED_API_TOKEN` | Massed Compute bearer token (`user_uuid.api_key`), full-access scope for launch/terminate/volume ops. |
| `MASSED_SSH_KEY_FILE` | Path to the private key the control plane uses for SSH to the instance. |
| `MASSED_SSH_KEY_NAME` | Name of the SSH key **registered with Massed** that the launch supplies in `sshKeys[]`. Overrides `massed.sshKeyName`; if neither is set the launch fails with a prerequisite error (there is no `keys[0]` fallback). |
| `MASSED_API_BASE` | Optional override of the Massed API base URL (default `https://vm.massedcompute.com/api/v1`). |
| `CONTROL_SSH_KNOWN_HOSTS` | Path to a pinned known-hosts file for host-key verification. |
| `CONTROL_TLS_CERT` / `CONTROL_TLS_KEY` | TLS material paths. |
| `CONTROL_SECRETS_DIR` | Directory for generated password hashes and certs. |
| `CONTROL_DB_PATH` | SQLite database path. |
| `CONTROL_CONFIG` | Path to `settings.json` when not the default. |
| `CONTROL_ROOT` | Repository root. Settings live at `<CONTROL_ROOT>/control/config/settings.json`; `host/` and `tools/` resolve to `<CONTROL_ROOT>/host` and `<CONTROL_ROOT>/tools`. Defaults to the repository root derived from the module location. |
| `CONTROL_ADMIN_USER` / `CONTROL_ADMIN_PASSWORD` | First-boot admin bootstrap only; password must be rotated. |
| `CONTROL_LOG_LEVEL` | `debug` \| `info` \| `warn` \| `error`. |
| `CONTROL_TRUST_PROXY` | Whether to honour `X-Forwarded-For` for client identity. |
| `HF_TOKEN` | Optional Hugging Face token. It is never written to `settings.json`, the database, or logs; it is delivered to the instance only through the tokenized `GET /host/secrets` endpoint (see §7) and only for the `hf-download` artifact source. |

**Bootstrapping the control plane.** Install Bun and the pinned dependencies,
place `control/` at `/opt/control`, write `/etc/control/control.env`, run the DB
migration on first start, create the first admin from `CONTROL_ADMIN_USER` /
`CONTROL_ADMIN_PASSWORD`, then `systemctl enable --now control`. `src/index.ts`
reads those two variables through `adminCredentialsFromEnv()` and calls
`Auth.ensureAdmin()`; they are consulted only while the `users` table is empty
and must be rotated after first boot. On restart the service reconnects to any
live instance and resumes the queue (§12).

## 6. Security model

- **Accounts.** Multi-user, admin-managed. Passwords are hashed with scrypt
  (per-password salt, parameters stored alongside the hash). No self-service
  signup. Admin-only routes are marked in §7.
- **Sessions.** Opaque random tokens; only a SHA-256 hash is stored in SQLite.
  The cookie is `HttpOnly`, `Secure`, `SameSite=Strict`, with an expiry.
  Logout and expiry delete the session row.
- **CSRF.** Every mutating request (`POST`, `PATCH`, `DELETE`) on an
  authenticated route must carry the CSRF header (`x-control-csrf: 1`).
  `SameSite=Strict` is the primary defence; the header is defence in depth.
- **Login lockout.** Repeated failures for a client key increment a counter and
  lock the key for a configurable window.
- **Secret custody.** The control plane is the sole holder of the Massed API
  token and the SSH private key. Neither ever leaves the always-on host, and
  neither is returned by any API or written to any log.
- **No public GPU exposure.** The instance has no user-facing inbound port. All
  user traffic to ComfyUI/SGLang is proxied through the control-plane origin over
  reverse tunnels that the control plane initiates.
- **Redaction.** Logger and error paths scrub tokens, passwords, and keys.
  Responses never echo request credentials.
- **Trust boundary.** All users are trusted peers. Cross-user visibility of
  outputs and queue reordering is intentional, not a vulnerability.

## 7. HTTP API contract

All routes are under `/api` unless noted. "Auth" means a valid session cookie is
required; "Admin" additionally requires `is_admin`. Mutating routes require the
CSRF header in addition to auth. Errors are JSON `{ "error": string }` with the
matching status code.

| Method | Path | Auth | Request | Response | Notes |
|---|---|---|---|---|---|
| POST | `/api/auth/login` | public | `{username,password}` | `{user}` | Sets session cookie; lockout applies. |
| POST | `/api/auth/logout` | auth | — | `{ok:true}` | Clears session. |
| GET | `/api/auth/session` | auth | — | `{user}` | Current identity. |
| GET | `/api/users` | admin | — | `{users:User[]}` | |
| POST | `/api/users` | admin | `{username,password,isAdmin}` | `{user}` | |
| PATCH | `/api/users/:id` | admin | `{isAdmin?,disabled?}` | `{user}` | |
| POST | `/api/users/:id/password` | admin | `{password}` | `{ok:true}` | |
| DELETE | `/api/users/:id` | admin | — | `{ok:true}` | Soft-deletes: disables the user and revokes sessions; retains jobs, outputs, and activity. |
| GET | `/api/instance` | auth | — | `InstanceView` | Live status merged with DB record. |
| GET | `/api/instance/availability` | auth | — | `{availability}` | Product capacity, regions, price. |
| GET | `/api/instance/price` | auth | — | `{productName,priceCentsPerHour}` | |
| GET | `/api/instance/balance` | auth | — | `{balance,spendCents}` | Balance degrades to `unavailable`. |
| POST | `/api/instance/launch` | admin | `{regionName?}` | `{instance}` | Idempotent while one is live; `regionName` overrides `massed.regionName` for the launch. |
| POST | `/api/instance/restart` | admin | — | `{instance}` | |
| POST | `/api/instance/terminate` | admin | — | `{ok:true}` | Runs the exclusive-gated drain → host teardown → terminate sequence. |
| GET | `/api/queue` | auth | — | `{jobs:JobView[]}` | Global order, all users. |
| POST | `/api/queue` | auth | `JobSubmit` | `{job}` | Owner = caller. |
| PATCH | `/api/queue/:id` | auth | `{position}` | `{job}` | Any user may reorder. |
| POST | `/api/queue/:id/bump` | auth | — | `{job}` | Move a queued job to position 0. |
| DELETE | `/api/queue/:id` | auth | — | `{ok:true}` | Owner or admin. |
| GET | `/api/jobs` | auth | `?status=&model=&owner=` | `{jobs:JobView[]}` | Cross-user job list. |
| GET | `/api/jobs/:id` | auth | — | `JobView` | |
| GET | `/api/jobs/:id/log` | auth | — | `{jobId,lines}` | Structured lifecycle log lines. |
| POST | `/api/jobs/:id/cancel` | auth | — | `{job}` | Owner or admin. |
| POST | `/api/jobs/:id/requeue` | auth | — | `{job}` | Owner or admin; requeues `interrupted`/`failed` under the attempt cap. |
| GET | `/api/outputs` | auth | `?user=&model=` | `{outputs:OutputView[]}` | Cross-user visible. |
| GET | `/api/outputs/:id` | auth | — | `OutputView` | Metadata only. |
| GET | `/api/outputs/:id/content` | auth | — | binary stream | Download; `Content-Type` from record. |
| DELETE | `/api/outputs/:id` | auth | — | `{ok:true}` | Owner or admin. |
| GET | `/api/tools` | auth | — | `{tools:Tool[]}` | Available tools incl. ComfyUI. |
| GET | `/api/status` | auth | — | `StatusSnapshot` | Instance, models, queue depth, spend. |
| GET | `/api/events` | auth | — | SSE stream | `Last-Event-ID` replay; heartbeat. |
| GET | `/host/payload.tar.gz` | public | — | gzip tarball | Host payload (`host/` + `tools/comfy/`); no session. |
| GET | `/host/bootstrap.sh` | public | — | shell script | Convenience direct fetch; no session. |
| GET | `/host/secrets` | token | `Authorization: Bearer <launch token>` | `{...secrets}` | Short-lived per-launch token; returns `HF_TOKEN`. |
| GET | `/artifacts/*` | public | — | binary stream | Read-only files from `storage.artifactsDir`; traversal rejected. |

`JobSubmit` carries `{model, kind, params}` where `model` selects the adapter
(H3, Qwen-Image, ComfyUI) and `params` is adapter-specific (see `examples/`).
`POST /api/queue` returns `429` when the queue depth has reached
`queue.maxDepth`.

**SSE event types** (`GET /api/events`). The hub (ring buffer, `Last-Event-ID`
replay, heartbeat) is defined in §3; these are the event types it carries:

| Event | Payload |
|---|---|
| `queue.updated` | `{ jobs: JobView[], depth: number }` |
| `job.updated` | `{ jobId, status, admittedAt, startedAt, finishedAt, error }` |
| `job.progress` | `{ jobId, current, total, step }` |
| `output.updated` | `{ output: OutputView }` |
| `admission` | `{ jobId, ok, reason, detail }` |
| `instance.status` | `{ status: InstanceStatus }` |
| `instance.teardown` | `{ synced, detail }` — host teardown outcome; `synced: false` means the durable volume sync could not be confirmed. |
| `watchdog.reminder` | `{ minutesRemaining, deadline }` — escalating teardown reminder. |

`Tool`, `InstanceView`, `JobView`, `OutputView`, and `StatusSnapshot` are
defined in §9.

**ComfyUI proxy.** ComfyUI is not re-implemented; it is proxied. The control
plane exposes `ANY /comfy/*` over **HTTP only**; the ComfyUI WebSocket path is
**not** proxied today. The proxy authenticates the session cookie, enforces the
CSRF header on mutating methods, and forwards over the reverse tunnel to
`127.0.0.1:8188` on the instance. ComfyUI's own auth is disabled because the
control-plane origin is the only reachable path. Progress is therefore obtained
by polling the HTTP history/queue endpoints rather than by subscribing to the
ComfyUI websocket; see `tools/comfy/README.md`. The same HTTP-only pattern
applies to any future tool mounted under `/api/tools/<tool>/*`.

**Host payload and artifacts.** The instance fetches the bootstrap payload from
the control-plane origin before any session exists, so `GET /host/payload.tar.gz`
and `GET /host/bootstrap.sh` are unauthenticated. The tarball contains the
repository `host/` directory at `host/` and the ComfyUI config at
`tools/comfy/`; it is extracted into `host.payloadDir` (default `/opt/massed`),
so the host scripts run from `<payloadDir>/host/` and the ComfyUI build context
is at `<payloadDir>/tools/comfy/`. `GET /artifacts/*` serves read-only files
from `storage.artifactsDir` (path traversal rejected) for the `control-server`
artifact source; `ARTIFACT_BASE_URL` is `<publicOrigin>/artifacts`.
`GET /host/secrets` is unauthenticated but requires a short-lived per-launch
`Authorization: Bearer <launch token>` and returns the runtime secrets
(`HF_TOKEN`) as JSON. Every other route is gated by a session.

## 8. SQLite schema

One database, WAL mode, foreign keys on, `PRAGMA busy_timeout = 5000`. The
control plane is the sole writer (single-writer assumption); the busy timeout
only covers brief overlap with an external inspection tool. The schema is
versioned by `schema_migrations`: each numbered migration is applied once, in
order, inside a transaction, and is written to be idempotent so a pre-migration
database upgrades cleanly. Full `CREATE TABLE` statements:

```sql
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (user_id);

CREATE TABLE IF NOT EXISTS login_attempts (
  client_key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  locked_until TEXT
);

CREATE TABLE IF NOT EXISTS instances (
  uuid TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  product_name TEXT NOT NULL,
  region TEXT NOT NULL,
  image_id INTEGER NOT NULL,
  ip TEXT,
  ssh_user TEXT,
  status TEXT NOT NULL,
  os_booted INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 0,
  degraded INTEGER NOT NULL DEFAULT 0,
  price_cents_per_hour INTEGER,
  volume_ids TEXT NOT NULL DEFAULT '[]',
  launch_warning TEXT,
  launched_at TEXT,
  ready_at TEXT,
  idle_since TEXT,
  terminated_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  owner_user_id INTEGER NOT NULL REFERENCES users(id),
  model TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  position INTEGER NOT NULL,
  params TEXT NOT NULL DEFAULT '{}',
  remote_id TEXT,
  output_id INTEGER,
  error TEXT,
  attempt INTEGER NOT NULL DEFAULT 0,
  submitted_at TEXT NOT NULL,
  admitted_at TEXT,
  started_at TEXT,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_jobs_status_position ON jobs (status, position);
CREATE INDEX IF NOT EXISTS idx_jobs_owner ON jobs (owner_user_id);

CREATE TABLE IF NOT EXISTS outputs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT REFERENCES jobs(id),
  owner_user_id INTEGER NOT NULL REFERENCES users(id),
  model TEXT NOT NULL,
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  size_bytes INTEGER,
  state TEXT NOT NULL,
  local_path TEXT,
  persistent_path TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outputs_owner ON outputs (owner_user_id);

CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER REFERENCES users(id),
  kind TEXT NOT NULL,
  detail TEXT,
  ts TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_activity_ts ON activity (ts);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  strategy TEXT NOT NULL,
  location TEXT NOT NULL,
  size_bytes INTEGER,
  checksum TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS volumes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL,
  status_message TEXT,
  mount_path TEXT NOT NULL,
  instance_group TEXT,
  instance_group_name TEXT,
  can_manage INTEGER NOT NULL DEFAULT 0,
  attached_to TEXT NOT NULL DEFAULT '[]',
  hidden_attached_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
```

**Status enums.**

| Column | Allowed values |
|---|---|
| `instances.status` | `launching`, `booting`, `ready`, `tearing-down`, `terminated`, `error` |
| `jobs.status` | `queued`, `running`, `completed`, `failed`, `cancelled`, `interrupted` |
| `outputs.state` | `copying`, `available`, `lost` |
| `artifacts.kind` | `models`, `image`, `cases` |
| `artifacts.strategy` | `massed-persistent`, `control-server`, `registry`, `hf-download` |
| `volumes.state` | `creating`, `active`, `deleting`, `error` |
| `activity.kind` | `login`, `ui`, `submit`, `job-start`, `job-end`, `output-view`, `queue-reorder`, `instance-op` |

`instances.status` is the only persisted instance state; `absent` means there is
no `instances` row. `busy` and `idle` are **derived** (never persisted) from the
queue/running-job state plus `instances.idle_since`, and are presented only in
`InstanceView`. `instances.idle_since` is the timestamp at which the current
idle window began: the watchdog writes the last-activity timestamp when the
queue is empty and no job is running, clears it (`NULL`) while a job is
running or queued, and resets it on activity. The derived `idle` state is
`now - idle_since >= watchdog.reminderMinutes[0]`; `busy` always takes
precedence. `instances.degraded` records a launch that proceeded without a
working persistent volume (see `bootstrap.md` §3b).

The `volumes` table caches the Massed API `Volume` fields (§9). `state`, `name`,
`mount_path`, `created_at`, and `updated_at` are control-plane-authoritative;
`status_message`, `instance_group`, `instance_group_name`, `can_manage`,
`attached_to`, and `hidden_attached_count` are refreshed from
`GET /storage-volumes` on each `VolumeStore.list()` and are not authoritative
locally. `mount_path` is derived locally as `/persistent/<name>` and is not an
API field.

`jobs.position` is the global queue order; reordering rewrites positions
transactionally. There is no `priority` column: the ordering key is
`position ASC, id ASC`, and "priority"/"bump" is expressed only by rewriting
positions (see `queue.md` §3). `jobs.remote_id` is the adapter's handle (H3 video
id, ComfyUI prompt id). `activity` is the watchdog's source of truth for per-user
idle time.

Users are never hard-deleted. `DELETE /api/users/:id` soft-deletes (§7): it sets
`users.disabled` and deletes the user's sessions, but keeps the `users` row so
`jobs.owner_user_id`, `outputs.owner_user_id`, and `activity.user_id` retain
per-user attribution and cross-user visibility. The foreign keys on those columns
therefore never fire. There is no hard-purge because `jobs.owner_user_id` and
`outputs.owner_user_id` are `NOT NULL`; deleting the row would either fail or
destroy attribution.

## 9. TypeScript module interfaces

These interfaces are the injectable contract. Every external dependency (Massed
API, billing, SSH, SGLang) is an interface so tests run with fakes and no GPU,
Docker, or network.

```ts
export type ModelId = "h3" | "qwen" | "comfy";
export type JobStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";
export type InstanceStatus =
  | "launching"
  | "booting"
  | "ready"
  | "tearing-down"
  | "terminated"
  | "error";
export type VolumeStatus = "creating" | "active" | "deleting" | "error";
export type ArtifactKind = "models" | "image" | "cases";
export type ArtifactSourceName =
  | "massed-persistent"
  | "control-server"
  | "registry"
  | "hf-download";
export type ActivityKind =
  | "login"
  | "ui"
  | "submit"
  | "job-start"
  | "job-end"
  | "output-view"
  | "queue-reorder"
  | "instance-op";

export interface GpuSku {
  name: string;
  priceCentsPerHour: number;
  specs: {
    gpu?: string;
    vramGb?: number;
    vcpu: number;
    ramGb: number;
    localDiskGb: number;
  };
  regionsWithCapacityAvailable: string[];
  capacityAvailable: boolean;
}

export interface VmImage {
  id: number;
  name: string;
}

export interface MassedInstance {
  uuid: string;
  name: string;
  ip: string | null;
  username: string;
  status: string;
  osBooted: boolean;
  active: boolean;
  commandStartup: string;
  image: string;
  product: { name: string; priceHr: number; finalPriceHr: number };
}

export interface LaunchSpec {
  imageId: number;
  productName: string;
  regionName: string;
  instanceName?: string;
  command?: string;
  sshKeys?: string[];
  volumeIds?: string[];
}

export interface SshKey {
  id: string;
  name: string;
  publicKey: string;
}

export interface MassedClient {
  inventory(): Promise<GpuSku[]>;
  images(): Promise<VmImage[]>;
  listInstances(): Promise<MassedInstance[]>;
  getInstance(uuid: string): Promise<MassedInstance | null>;
  launch(spec: LaunchSpec): Promise<{ uuid: string; warning?: string }>;
  restart(uuids: string[]): Promise<void>;
  terminate(uuids: string[]): Promise<void>;
  listSshKeys(): Promise<SshKey[]>;
  addSshKey(name: string, publicKey: string): Promise<SshKey>;
  deleteSshKey(id: string): Promise<void>;
  validateToken(): Promise<{
    valid: boolean;
    scope: "full-access" | "read-only" | "unknown";
  }>;
}

export interface BillingClient {
  balance(): Promise<
    { status: "available"; cents: number } | { status: "unavailable"; reason: string }
  >;
  billingConfigured(): Promise<boolean>;
}

export interface Volume {
  id: string;
  name: string;
  status: VolumeStatus;
  statusMessage?: string;
  createdAt: string;
  mountPath: string;
  instanceGroup?: string;
  instanceGroupName?: string;
  canManage: boolean;
  attachedTo: string[];
  hiddenAttachedCount: number;
}

export interface VolumeStore {
  list(): Promise<Volume[]>;
  create(name: string): Promise<Volume>;
  delete(id: string): Promise<void>;
  resolveByName(name: string): Promise<Volume | undefined>;
  ensureActive(name: string): Promise<Volume>;
  attachForLaunch(name: string, allowInstance?: string): Promise<string>;
}

export interface ArtifactSource {
  readonly name: ArtifactSourceName;
  canServe(kind: ArtifactKind): boolean;
  fetch(kind: ArtifactKind, spec: unknown, targetDir: string): Promise<void>;
}

export interface LaunchOptions {
  regionName?: string;
}

export interface Provisioner {
  ensureInstance(opts?: LaunchOptions): Promise<InstanceRecord>;
  current(): InstanceRecord | null;
  refresh(): Promise<InstanceRecord>;
  restart(): Promise<InstanceRecord>;
  terminate(reason: string): Promise<void>;
  markIdle(idleSince: string | null): void;
}

export interface Watchdog {
  touch(userId: number, kind: ActivityKind): void;
  evaluate(now: number): WatchdogDecision;
  drainAndTeardown(reason: string, force?: boolean): Promise<boolean>;
  start(): void;
  stop(): void;
}

export interface ExclusiveGate {
  exclusive(): boolean;
  acquire(): boolean;
  release(): void;
}

export interface WatchdogDecision {
  action: "none" | "remind" | "teardown";
  idleMs: number;
  queueDepth: number;
  reason: string;
}

export interface SshTransport {
  connect(target: SshTarget): Promise<void>;
  exec(command: string, opts?: ExecOptions): Promise<ExecResult>;
  push(localDir: string, remoteDir: string): Promise<void>;
  copyFrom(remotePath: string, localPath: string): Promise<void>;
  close(): Promise<void>;
  on(event: "close", handler: () => void): void;
}

export interface Tunnel {
  open(spec: TunnelSpec): Promise<TunnelHandle>;
  openNamed(target: SshTarget, name: TunnelName): Promise<TunnelHandle>;
  closeAll(): Promise<void>;
}

export interface QueueStore {
  enqueue(input: NewJob): Job;
  list(filter?: JobFilter): Job[];
  get(id: string): Job | null;
  next(): Job | null;
  claimNext(): Job | null;
  reorder(id: string, position: number): void;
  setStatus(id: string, status: JobStatus, patch?: Partial<Job>): void;
  cancel(id: string): boolean;
  depth(): number;
  username(userId: number): string;
}

export interface Dispatcher {
  start(): void;
  stop(): void;
  pump(): Promise<void>;
}

export interface Admission {
  admit(job: Job): Promise<AdmissionResult>;
}

export type AdmissionResult =
  | { ok: true }
  | { ok: false; reason: "vram" | "model-down" | "instance-down"; detail: string };

export interface ModelAdapter {
  readonly model: ModelId;
  preflight(): Promise<void>;
  submit(job: Job, ctx: AdapterContext): Promise<AdapterHandle>;
  poll(handle: AdapterHandle): Promise<AdapterProgress>;
  cancel(handle: AdapterHandle): Promise<void>;
  collect(handle: AdapterHandle): Promise<OutputRef[]>;
  resume?(job: Job, ctx: AdapterContext): AdapterHandle | null;
  release?(handle: AdapterHandle): void;
}
```

Supporting types referenced above and in §7:

```ts
export interface InstanceRecord {
  uuid: string;
  name: string;
  productName: string;
  region: string;
  imageId: number;
  ip: string | null;
  sshUser: string | null;
  status: InstanceStatus;
  osBooted: boolean;
  active: boolean;
  degraded: boolean;
  priceCentsPerHour: number | null;
  volumeIds: string[];
  launchWarning: string | null;
  launchedAt: string | null;
  readyAt: string | null;
  idleSince: string | null;
  terminatedAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface InstanceView {
  uuid: string | null;
  status: InstanceStatus | "absent";
  derived: "busy" | "idle" | null;
  degraded: boolean;
  ip: string | null;
  productName: string | null;
  priceCentsPerHour: number | null;
  launchedAt: string | null;
  readyAt: string | null;
  idleSince: string | null;
  launchWarning: string | null;
  lastError: string | null;
}

export interface Job {
  id: string;
  ownerUserId: number;
  model: ModelId;
  kind: string;
  status: JobStatus;
  position: number;
  params: Record<string, unknown>;
  remoteId: string | null;
  outputId: number | null;
  error: string | null;
  attempt: number;
  submittedAt: string;
  admittedAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface NewJob {
  ownerUserId: number;
  model: ModelId;
  kind: string;
  params: Record<string, unknown>;
  tag?: string | null;
  priority?: number;
}

export type JobFilter = {
  status?: JobStatus;
  model?: ModelId;
  ownerUserId?: number;
};

export interface OutputRef {
  id: number;
  jobId: string | null;
  ownerUserId: number;
  model: ModelId;
  filename: string;
  mime: string;
  sizeBytes: number | null;
  state: "copying" | "available" | "lost";
  localPath: string | null;
  persistentPath: string | null;
  createdAt: string;
}

export interface OutputView extends OutputRef {
  owner: string;
}

export interface JobView extends Job {
  owner: string;
  tag: string | null;
  outputs: OutputView[];
}

export interface ModelStatus {
  name: string;
  container: string;
  port: number;
  running: boolean;
  health: "ok" | "starting" | "down";
  vramUsedMb: number;
  vramUsedGb: number;
}

export interface PrerequisiteItem {
  name: string;
  ok: boolean;
  detail: string;
}

export interface PrerequisiteReport {
  ok: boolean;
  checkedAt: string | null;
  items: PrerequisiteItem[];
}

export interface StatusSnapshot {
  instance: InstanceView;
  models: ModelStatus[];
  queueDepth: number;
  spendCents: number | null;
  prerequisites: PrerequisiteReport | null;
}

export interface Tool {
  id: string;
  name: string;
  path: string;
  description?: string;
}

export interface AdapterContext {
  baseUrl(port: number): string;
  mediaMount: string;
  outputsDir: string;
  fetch: typeof fetch;
  now(): string;
  signal: AbortSignal;
  log(stream: "stdout" | "stderr", line: string): void;
  progress(patch: Partial<AdapterProgress>): void;
}

export interface AdapterHandle {
  jobId: string;
  model: ModelId;
  remoteId: string | null;
}

export interface AdapterProgress {
  status: JobStatus;
  current: number | null;
  total: number | null;
  step: string | null;
}

export interface SshTarget {
  host: string;
  user: string;
  port: number;
  privateKeyPath: string;
}

export interface ExecOptions {
  timeoutMs?: number;
  cwd?: string;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type TunnelName = "comfyui" | "h3" | "qwen";

export interface TunnelSpec {
  localPort: number;
  remotePort: number;
}

export interface TunnelHandle {
  localPort: number;
  close(): Promise<void>;
}

export type DispatcherPhase =
  | { phase: "idle"; instance: InstanceStatus | "absent" }
  | { phase: "admission_wait"; jobId: string; reason: string; retryAt: string }
  | { phase: "dispatching"; jobId: string }
  | { phase: "awaiting"; jobId: string; remoteId: string | null }
  | { phase: "collecting"; jobId: string };
```

`MassedClient` and `BillingClient` are constructed from env-supplied
credentials; `VolumeStore` owns the Massed storage-volume endpoints and persists
to the `volumes` table; `SshTransport` and `Tunnel` wrap the SSH child process;
`QueueStore` wraps SQLite; `ModelAdapter` instances are chosen per job by
`model`. `ArtifactSource` implementations are selected per artifact kind by
`artifacts.<kind>.source` (§10).

## 10. Config shape

`control/config/settings.json` is JSONC. Every key is validated at startup.

```jsonc
{
  "web": {
    "host": "0.0.0.0",
    "port": 8443,
    "sessionHours": 168,
    "publicOrigin": "https://CONTROL_HOST:8443",
    "trustProxy": false,
    "bootstrapInsecureTls": false
  },
  "massed": {
    "baseUrl": "https://vm.massedcompute.com/api/v1",
    "regionName": "any",
    "productName": "MASSED_PRODUCT_NAME",
    "imageId": null,
    "imageName": null,
    "volumeName": "h3-artifacts",
    "instanceNamePrefix": "h3-control",
    "sshKeyName": null,
    "inventoryPollSec": 60,
    "launchTimeoutSec": 300
  },
  "provision": {
    "bootTimeoutSec": 240,
    "sshTimeoutSec": 300,
    "teardownTimeoutSec": 600
  },
  "watchdog": {
    "idleMinutes": 20,
    "reminderMinutes": [15, 10, 5],
    "pollIntervalSec": 30,
    "activityDebounceSec": 30
  },
  "storage": {
    "localRoot": "/scratch",
    "persistentMount": "/persistent",
    "artifactsDir": "/var/lib/control/artifacts",
    "outputCopyTimeoutSec": 900,
    "syncTimeoutSec": 900
  },
  "artifacts": {
    "models": { "source": "massed-persistent" },
    "image": { "source": "massed-persistent" },
    "cases": { "source": "massed-persistent" }
  },
  "queue": {
    "concurrency": 1,
    "maxDepth": 1000,
    "defaultTimeoutSec": 3600,
    "maxAttempts": 5
  },
  "security": {
    "maxLoginAttempts": 5,
    "lockoutMinutes": 15
  },
  "ssh": {
    "user": "root",
    "port": 22,
    "connectTimeoutSec": 20,
    "keepaliveSec": 15,
    "tunnels": { "comfyui": 8188, "h3": 30010, "qwen": 30011 }
  },
  "host": {
    "payloadDir": "/opt/massed",
    "bootstrapScript": "host/bootstrap.sh",
    "upScript": "host/up.sh",
    "teardownScript": "host/teardown.sh",
    "statusScript": "host/status.sh"
  }
}
```

`host.payloadDir` is the remote install root the payload tarball extracts into;
the control plane invokes every host script by its absolute remote path
(`<payloadDir>/host/<script>`) and the payload's `tools/comfy/` lands at
`<payloadDir>/tools/comfy/`. `down.sh`, `warmup.sh`, and `env.sh` remain in the
payload but are invoked by `bootstrap.sh`/`teardown.sh`, not by the control
plane, so they have no config key. `web.bootstrapInsecureTls` defaults to
`false`; when `true`, the launch command fetches the payload (and the host
scripts fetch artifacts) with `curl -k` for pre-trust testing against a
self-signed cert.

`massed.imageId` and `massed.imageName` are optional and their mutual
exclusivity is **not** enforced at load time: the shipped template leaves both
`null`, and `src/provisioner` resolves exactly one at launch (matching
`imageName` against `images()`, or using `imageId` directly) and fails the launch
if neither resolves or if both are set ambiguously. The control plane never
guesses an image. `massed.productName`
uses the placeholder literal `MASSED_PRODUCT_NAME` (default
`"<h200-nvl-1x-product-name>"`, unconfirmed — §13). The single canonical names
are volume `h3-artifacts` and instance-name prefix `h3-control`. `ssh.tunnels`
keys are `comfyui`, `h3`, and `qwen`; the `comfyui` tunnel key maps to the `comfy`
container (`bootstrap.md` §9). `watchdog.reminderMinutes` must be a non-empty,
strictly descending list of positive integers, each strictly less than
`watchdog.idleMinutes`; a violation is a startup validation error.

**Env-only settings.** Three settings have no JSON key and are populated only
from env, defaulting to `null`: `massed.token` from `MASSED_API_TOKEN`,
`ssh.privateKeyPath` from `MASSED_SSH_KEY_FILE`, and `ssh.knownHostsPath` from
`CONTROL_SSH_KNOWN_HOSTS` (a pinned known-hosts file for host-key verification).
`MASSED_API_BASE`, when set, overrides `massed.baseUrl`; `MASSED_SSH_KEY_NAME`,
when set, overrides `massed.sshKeyName` (the JSON value is the fallback in both
cases), and both are trimmed before use. `massed.sshKeyName` names the key
**registered with Massed** that the launch supplies; the control plane never
falls back to the first key in the account. `CONTROL_TRUST_PROXY` overrides
`web.trustProxy`; it parses `true`/`false` (or `1`/`0`) and any other value is a
startup validation error. These carry secrets or deployment-specific overrides,
so they are never written to `settings.json`.

**Host/env knobs.** Host-script environment variables (`WORK_DIR`,
`PERSISTENT_MOUNT`, `H3_PORT`, `QWEN_PORT`, `GPU_WARN_MB`, container names, and
the rest) are defined once in `bootstrap.md` §9; this document does not restate
them. On the control host, env vars in §5 override the matching JSON keys.

## 11. Testing strategy

Tests are GPU-free, Docker-free, and network-free. External systems are replaced
by in-process fakes and fixtures:

- **Mock Massed API server** — a local HTTP server implementing the documented
  endpoints, including launch `202`, `402`, and `429` paths, and a fake
  `GET /instance` state machine.
- **Mock SGLang** — async H3 video endpoints and synchronous Qwen-Image
  endpoint, plus `/health`.
- **Mock SSH transport** — an in-memory `SshTransport` that records commands and
  returns scripted stdout (including `status.sh --guard` outputs).
- **Fixtures** — sample job payloads, instance records, volume records, and
  output files.

Injectable clients mean the dispatcher, admission, watchdog, and routes are
tested by injecting fakes; no test starts a real process. Resumability tests
open a fresh `QueueStore` against the same SQLite file and assert queue order and
statuses survive.

Commands:

```bash
cd control && bun test && bun run typecheck
bash -n host/bootstrap.sh && for f in host/*.sh; do bash -n "$f"; done
```

## 12. Resumability and failure modes

State lives in SQLite plus the Massed volume, so killing and restarting the
control plane must not corrupt state or lose completed runs.

- **Control-plane restart.** On boot: migrate DB, mark any `running` jobs
  `interrupted`, reconnect SSH/tunnels to a live instance if one exists,
  re-read instance state from Massed, and resume the dispatcher. The queue order
  is preserved.
- **Instance dies unexpectedly.** The `SshTransport` `close` event and polling
  `GET /instance` both signal loss. `SshCliTransport` opens a fresh SSH process
  per command, so a dropped instance does not by itself raise `close`; the
  transport synthesizes the event after `failureThreshold` (default 3)
  consecutive connection failures (SSH exit `255` or a spawn error) while a
  regular command is tracked, and resets the counter on any success. Boot-time
  probes (`waitForSsh`) never count, so a not-yet-reachable host is not mistaken
  for a lost one. In-flight job becomes `failed` (or `interrupted` if retryable);
  instance record becomes `terminated`; the next submission triggers a fresh
  launch. Partial outputs are best-effort.
- **Launch warning (volume failed to attach).** `POST /instance/launch` can
  return `202` with a `warning`. The policy is single-sourced in `bootstrap.md`
  §3b: if **any** configured `ArtifactSource` is `massed-persistent` and the
  volume did not mount, `bootstrap.sh` stops with exit `20`, the control plane
  marks the instance `error` and alerts the operator, and the idle watchdog
  tears the instance down; there is no auto-relaunch loop (the dispatcher backs
  off while a live `error` instance remains). Only when all configured sources
  are non-persistent does the launch continue degraded with
  `instances.degraded = 1`. The warning is stored on the instance record and
  surfaced in the UI either way.
- **SSH loss.** Tunnels drop and are re-established with backoff. Jobs whose
  remote handles cannot be polled are marked `interrupted` and may be requeued.
- **Teardown failure.** The on-host sequence is `host/teardown.sh`
  (`bootstrap.md` §6); the control-plane trigger and retry policy are in
  `provisioning.md` §7.3 and §8. If copy or sync fails, `teardown.sh` exits
  non-zero; the watchdog retries, and if it still fails it surfaces a
  partial-sync `instance.teardown` event rather than silently terminating. If
  terminate itself fails, the watchdog retries with backoff and the instance is
  flagged `error` in the UI; a failed terminate is never silently ignored
  because it costs money per minute.

## 13. Known unknowns / must-benchmark

- Whether H3 FP8 + Qwen-Image 2.1 co-reside within 141 GB at worst-case
  activation peaks.
- Real throughput of a ~150 GB copy from `/persistent` to local NVMe, and thus
  boot-to-ready time.
- Whether the requested balance API materializes; until then the UI degrades to
  price plus accrued session spend (instance-hours × price), and
  `BillingClient.balance()` may return `available: false`.
- Whether volume placement is region-constrained.
- The exact `productName` for the H200 NVL 1x SKU (placeholder
  `MASSED_PRODUCT_NAME`, default `"<h200-nvl-1x-product-name>"`).

## 14. Relationship to the legacy tree

The legacy benchmark harness (`h3bench/`) and the root `env.sh`, `bin/`,
`deploy.sh`, and root `docker/` have been removed. Their reusable pieces were
carried into this system before removal: the HTTP router, TLS bootstrap, SSE
hub, SQLite store, structured logger, GPU-free test infrastructure (mock
SGLang, fixtures), and the pinned SGLang-Diffusion `Dockerfile`. New work lives
in `control/`, `host/`, `tools/`, `docs/`, and `examples/` as laid out in §3.
