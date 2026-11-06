# Architecture

This file is the authoritative system contract.
If code and this document disagree, one of them is a bug: either the code is wrong or this document is stale and must be corrected in the same change.
Focused documents elaborate a single domain and defer to this file for system-wide rules:

- `docs/provisioning.md` -- Massed Compute lifecycle, launch, ready-gating, teardown.
- `docs/queue.md` -- queue semantics, admission, and the ComfyUI adapter.
- `docs/storage.md` -- artifact sources, volume layout, output copying.
- `docs/bootstrap.md` -- host payload, image build, ComfyUI bring-up.

Code lives under `control/`, `host/`, and `tools/`; the GPU-free test suite (`control/test/`) is the executable form of the contracts in this document.

## 1. Goal and non-goals

**Goal.**
A control plane on an always-on host provisions a single transient H200 NVL (141 GB) instance on demand from Massed Compute, runs one ComfyUI server on that GPU, exposes ComfyUI to multiple trusted users, provides a persistent reorderable work queue with per-user output tagging and cross-user visibility, and automatically tears the instance down when idle.

**Non-goals.**

- No multi-GPU or multi-node execution. The instance is exactly one H200 NVL.
- No second inference runtime, no per-model HTTP server, and no model-specific port.
- No public exposure of the GPU host. It has no inbound opening to users; all traffic reaches it through the control plane over an SSH tunnel.
- No quotas, fairness, anti-hogging, or rate limits per user.
- No general-purpose artifact archive or object-store product. Storage exists only to serve the instance (see `docs/storage.md`).
- No cloud-init, no platform idle-shutdown, no stop/resume. Massed offers a single `command` string at launch and terminate-only teardown.
- No host agent. Transport is SSH push plus a reverse tunnel.
- No email. Teardown reminders are in-UI only.

## 2. System context

```
                        HTTPS (TLS terminated at reverse proxy)
   +----------------+                                      +--------------------------------------------------+
   |  User browser  | <----------------------------------> |  CONTROL PLANE  (always-on host, Bun + systemd)   |
   | (trusted users)|   UI, ComfyUI proxy                  |                                                  |
   +----------------+                                      |  +-----------+  +-----------+  +--------------+  |
                                                           |  | routes/*  |  |  SPA      |  | auth,        |  |
                                                           |  +-----+-----+  +-----------+  | settings,    |  |
                                                           |        |                     | logger, sse  |  |
                                                           |        |                     +--------------+  |
                                                           |  +-----v-------------------------------------+    |
                                                           |  |            router (auth + CSRF)           |    |
                                                           |  +-----+-------------------------------+     |    |
                                                           |        |                               |     |    |
                                                           |  +-----v-------+  +---------------+    |     |    |
                                                           |  |  queue/*    |  |  models/*     |    |     |    |
                                                           |  | store,      |  |  comfy        |    |     |    |
                                                           |  | dispatcher, |  |  (one adapter)|    |     |    |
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
                       SSH push + one reverse tunnel (no inbound    |                    |  Massed Compute REST API
                       port on the GPU host; control plane dials    |                    |  (Bearer token, server-side only)
                       out to the instance)                         |                    |
                                                                    v                    v
                                           +------------------------------------+   +-------------------------------+
                                           | TRANSIENT H200 NVL (141 GB)        |   | Massed Compute API            |
                                           |                                    |   |  GET  /gpu-inventory          |
                                           |  ComfyUI                :8188      |   |  GET  /images                 |
                                           |  local NVMe scratch    /scratch    |   |  GET  /instance               |
                                           |  /persistent/<name>    (mounted)   |   |  POST /instance/launch        |
                                           +------------------------------------+   |  POST /instance/restart       |
                                                                                    |  POST /instance/terminate     |
                                                                                    |  /storage-volumes, /ssh-keys  |
                                                                                    +-------------------------------+
```

The queue and the database are modules inside the control plane, not separate processes.
The browser never talks to the GPU host or to Massed directly: it only talks to the control-plane origin.
The GPU host never talks to the browser; output and tool traffic flow back through the reverse tunnel.

## 3. Component responsibilities

Control plane (`control/`, Bun service on the always-on host):

| Module | Responsibility |
|---|---|
| `src/index.ts` | Process entry: load deployment config, open DB, build the settings store, build clients, start the plain-HTTP server, wire shutdown. |
| `src/config.ts` | Load deployment settings and the seeded runtime settings from `control/config/settings.json` (JSONC) plus deployment env overrides. |
| `src/settings.ts` | Built-in runtime defaults, validation, `DbSettingsStore` (persisted in `kv`), and the `SettingsProvider` modules read at use-time. |
| `src/secrets.ts` | `SecretsStore`: read/write the UI-supplied secrets (`massed.token`, `ssh_key`, `hf_token`) as mode-`0600` files. |
| `src/db.ts` | Open `bun:sqlite`, apply migrations, expose typed row accessors. |
| `src/auth.ts` | Password hashing (scrypt), session issue/validate/revoke, login lockout, first-boot admin bootstrap, forced password change. |
| `src/sse.ts` | Server-sent-events hub: ring buffer, per-subscriber fanout, heartbeat, `Last-Event-ID` replay. |
| `src/router.ts` | HTTP routing, static SPA serving, session check, forced-password-change gate, mutating-route CSRF header enforcement. |
| `src/logger.ts` | Structured JSON logging to stdout; redacts secrets (except the one-time bootstrap credential). |
| `src/launch-secrets.ts` | Short-lived per-launch capability-token broker: issues the token embedded in the launch `command` and resolves it to the runtime secrets at `GET /host/secrets`. |
| `src/massed/client.ts` | `MassedClient`: inventory, images, instance, launch/restart/terminate, ssh-keys, token validation. |
| `src/massed/billing.ts` | `BillingClient`: balance and prerequisite checks. Accrued session spend is derived from the instance record. |
| `src/massed/types.ts` | Wire types for Massed requests/responses. |
| `src/provisioner/prerequisites.ts` | Startup prerequisite probe (`validateToken`, `inventory`, `images`, `listSshKeys`) and its mutable report. |
| `src/provisioner/instance.ts` | Launch, open the `comfyui` tunnel, wait-for-ready, restart, terminate; owns instance state transitions and volume attach. |
| `src/provisioner/watchdog.ts` | Track per-user activity, queue depth, and `instances.idle_since`; emit reminders; decide and perform teardown behind the exclusive gate. |
| `src/remote/ssh.ts` | `SshTransport`: connect, exec, push, copy-from, close, and synthesized loss events after repeated connection failures. |
| `src/remote/tunnel.ts` | Establish and supervise the single `comfyui` reverse tunnel. |
| `src/queue/store.ts` | Persistent queue CRUD, positions, reordering, status transitions. |
| `src/queue/dispatcher.ts` | Global-concurrency-1 pump: admit, dispatch to the adapter, await completion, release. |
| `src/queue/admission.ts` | Pre-dispatch gate: instance ready, ComfyUI health, VRAM guard. |
| `src/models/comfy.ts` | The single adapter: validate/submit a ComfyUI API prompt, poll history, collect outputs, interrupt/cancel. |
| `src/models/support.ts` | Shared adapter error classification, request boundary, and atomic output writing. |
| `src/storage/volumes.ts` | `VolumeStore`: Massed storage-volume endpoints and the `volumes` table. |
| `src/routes/auth.ts` | Login/logout/session and authenticated `change-password` endpoints. |
| `src/routes/settings.ts` | Admin runtime-settings read/write and secret list/set/delete endpoints. |
| `src/routes/users.ts` | Admin user management endpoints. |
| `src/routes/instance.ts` | Instance status/launch/restart/terminate endpoints. |
| `src/routes/host.ts` | Session-free, launch-token-gated host endpoints: `/host/payload.tar.gz`, `/host/bootstrap.sh`, `GET /host/secrets`, and `GET /artifacts/*`. |
| `src/routes/queue.ts` | Queue list/submit/reorder/cancel endpoints. |
| `src/routes/outputs.ts` | Output listing, metadata, download, delete. |
| `src/routes/tools.ts` | Tool catalog and ComfyUI HTTP proxy. |
| `src/routes/comfy-websocket.ts` | ComfyUI WebSocket upgrade authorization and bidirectional frame relay. |
| `src/routes/status.ts` | Aggregate status snapshot endpoint. |
| `src/web/` | Single-page app served by the control plane. |
| `test/` | GPU-free tests with mocks and fixtures. |

Host payload (`host/`, pushed to the transient instance):

| Script | Responsibility |
|---|---|
| `bootstrap.sh` | One-shot entry invoked as the Massed launch `command`: install Docker if needed, verify/populate the persistent volume, materialize artifacts, start the stack, and report ready. |
| `up.sh` | Start a container by name; `up.sh comfy` starts the ComfyUI runtime on the single GPU. |
| `down.sh` | Stop the container only (no output copy, no sync). |
| `teardown.sh` | Full teardown: drain, stop the container, copy outputs, `sync /persistent/<name>`, write the completion marker. |
| `status.sh` | Emit the single status JSON object; `--guard` exits non-zero when VRAM is hot. |
| `env.sh` | Ports, GPU ids, mount paths; sourced by every host script. |

Other directories: `tools/comfy/` holds ComfyUI deployment config; `examples/` holds ComfyUI API prompt JobSubmit examples; `docs/` holds the focused documents.

## 4. Single-GPU execution model

One H200 NVL runs one ComfyUI server on port `8188`.
The ComfyUI server loads the model files a workflow references from `MODEL_DIR/{diffusion_models,text_encoders,vae}`.
The weights are the full, non-pruned Comfy-Org INT8 artifacts; the control plane does not fetch or manage them.

The central invariant is **global concurrency is 1**.
The queue never runs two workflows at once.
This keeps activation peaks from overlapping and makes memory use predictable while ComfyUI swaps or reloads models.
The scheduler refuses work when VRAM is hot; it never stops the ComfyUI container to free memory.

Admission consults the remote `status.sh --guard` before dispatch and requires the one `comfy` health row to be `ok`.
The concurrency-1 rule is fixed in settings (`queue.concurrency = 1`) and is not a runtime policy knob.

## 5. Deployment

The control plane runs on an always-on host under systemd, executing Bun directly.
A container is optional and not the default.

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
Environment=CONTROL_DB_PATH=/var/lib/control/control.sqlite
Environment=CONTROL_SECRETS_DIR=/var/lib/control/secrets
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

The two `Environment=` lines pin the writable state under the single `ReadWritePaths` entry.
`storage.artifactsDir` defaults to `<data dir>/artifacts` (here `/var/lib/control/artifacts`), so it is covered too.

**Reverse proxy.**
The control plane speaks plain HTTP and never terminates TLS itself.
It binds a private interface (default `127.0.0.1:8080`) and sits behind a TLS-terminating reverse proxy.
`web.publicOrigin` is the external HTTPS URL; the host fetch base URL (`<publicOrigin>/host/...`, `<publicOrigin>/artifacts/...`) is built from it.
TLS, certificates, and trust are the proxy's job.

**Proxy trust.**
`deployment.trustProxy` (env `CONTROL_TRUST_PROXY`) is `true` behind the documented TLS-terminating proxy that sets `X-Forwarded-For`, and `false` when reached directly.
When trusted, only the rightmost `X-Forwarded-For` entry is used, because the documented proxy appends the peer it observed.
The built-in default and `settings.example.json` are `false`; the Docker stack sets `CONTROL_TRUST_PROXY=true`.

**Config file.** `control/config/settings.json` (JSONC) is optional.
It holds only deployment settings (`deployment.host`, `deployment.port`, `deployment.trustProxy`) and a `runtime` block that seeds the DB-backed runtime settings on first boot (§10).
When the file is absent the app starts with built-in defaults and the prerequisite probe reports what is still missing.

**Deployment env vars** (`/etc/control/control.env`, mode `0600`, never in the repo).
Names only; values are supplied by the operator.
This is the only control-plane env-var table; other documents point here.

| Variable | Purpose |
|---|---|
| `CONTROL_ROOT` | Repository root. Defaults to the repository root derived from the module location. |
| `CONTROL_CONFIG` | Path to `settings.json` when not the default. |
| `CONTROL_DB_PATH` | SQLite database path. |
| `CONTROL_SECRETS_DIR` | Directory for UI-supplied secrets (default `<CONTROL_ROOT>/control/secrets`). |
| `CONTROL_OUTPUTS_DIR` | Directory for adapter job outputs (default `<CONTROL_ROOT>/control/outputs`). |
| `CONTROL_LOGS_DIR` | Directory for log files (default `<CONTROL_ROOT>/control/logs`). |
| `CONTROL_HOST` / `CONTROL_PORT` | Listen host/port for the plain-HTTP server (default `127.0.0.1:8080`). |
| `CONTROL_LOG_LEVEL` | `debug` \| `info` \| `warn` \| `error`. |
| `CONTROL_TRUST_PROXY` | Whether to honour `X-Forwarded-For` for client identity. |

**Secrets.**
The Massed API token, the SSH private key, and the Hugging Face token are supplied only through the admin UI and stored as mode-`0600` files under `CONTROL_SECRETS_DIR`.
They are read at use-time, never written to `settings.json`, the database, logs, or any API response.

**Bootstrapping the control plane.**
Install Bun and the pinned dependencies, place `control/` at `/opt/control`, write `/etc/control/control.env`, run the DB migration on first start, then `systemctl enable --now control`.
On first boot, while the `users` table is empty, the service creates the hardcoded `admin` user with a randomly generated password, prints it once as a structured log, and marks the account `mustChangePassword`.
On restart the service reconnects to any live instance and resumes the queue (§12).

## 6. Security model

- **Accounts.** Multi-user, admin-managed. Passwords are hashed with scrypt. No self-service signup. Admin-only routes are marked in §7.
- **Sessions.** Opaque random tokens; only a SHA-256 hash is stored in SQLite. The cookie is `HttpOnly` and `SameSite=Strict`, and `Secure` when `web.publicOrigin` is https.
- **CSRF.** Every mutating request on an authenticated route must carry `x-control-csrf: 1`, except the same-origin ComfyUI upload paths (`/comfy/upload/image`, `/comfy/api/upload/image`, `/comfy/upload/mask`, and `/comfy/api/upload/mask`). `SameSite=Strict` is the primary defence; the header is defence in depth.
- **Login lockout.** Repeated failures for a client key increment a counter and lock the key for a configurable window.
- **Forced password change.** The first-boot admin is created with `mustChangePassword`; while set, every authenticated route except change-password, logout, and session is rejected with `403 { error: "password change required" }`.
- **Secret custody.** The control plane is the sole holder of the Massed API token, SSH private key, and Hugging Face token. They are never returned by any API, written to `settings.json`, written to the database, or logged.
- **No public GPU exposure.** The instance has no user-facing inbound port. All user traffic to ComfyUI is proxied through the control-plane origin over the reverse tunnel that the control plane initiates.
- **Redaction.** Logger and error paths scrub tokens, passwords, and keys. Responses never echo request credentials.
- **Trust boundary.** All users are trusted peers. Cross-user visibility of outputs and queue reordering is intentional.

## 7. HTTP API contract

All routes are under `/api` unless noted.
"Auth" means a valid session cookie is required; "Admin" additionally requires `is_admin`.
Mutating API routes require the CSRF header in addition to auth; the same-origin ComfyUI image upload paths are the exception documented under "ComfyUI proxy".
Errors are JSON `{ "error": string }` with the matching status code.

| Method | Path | Auth | Request | Response | Notes |
|---|---|---|---|---|---|
| POST | `/api/auth/login` | public | `{username,password}` | `{user}` | Sets session cookie; lockout applies. |
| POST | `/api/auth/logout` | auth | -- | `{ok:true}` | Clears session. |
| GET | `/api/auth/session` | auth | -- | `{user}` | Current identity. |
| POST | `/api/auth/change-password` | auth | `{currentPassword,newPassword}` | `{user}` | Allowed while `mustChangePassword`. |
| GET | `/api/settings` | admin | -- | `{deployment,runtime}` | Deployment is read-only. |
| PUT | `/api/settings` | admin | partial runtime settings | `{runtime}` | Deep-merges and validates; `400` on invalid fields. |
| GET | `/api/settings/secrets` | admin | -- | `{secrets:{massedToken,sshPrivateKey,hfToken}:boolean}` | Presence only. |
| PUT | `/api/settings/secrets/:name` | admin | `{value}` | `{ok:true}` | `name` is one of the three secrets. |
| DELETE | `/api/settings/secrets/:name` | admin | -- | `{ok:true}` | Removes the secret file. |
| GET | `/api/users` | admin | -- | `{users:User[]}` | |
| POST | `/api/users` | admin | `{username,password,isAdmin}` | `{user}` | |
| PATCH | `/api/users/:id` | admin | `{isAdmin?,disabled?}` | `{user}` | |
| POST | `/api/users/:id/password` | admin | `{password}` | `{ok:true}` | |
| DELETE | `/api/users/:id` | admin | -- | `{ok:true}` | Soft-delete: disables user and revokes sessions; retains attribution. |
| GET | `/api/instance` | auth | -- | `InstanceView` | Live status merged with DB record. |
| GET | `/api/instance/availability` | auth | -- | `{availability}` | Product capacity, regions, price. |
| GET | `/api/instance/price` | auth | -- | `{productName,priceCentsPerHour}` | |
| GET | `/api/instance/balance` | auth | -- | `{balance,spendCents}` | Balance degrades to unavailable. |
| POST | `/api/instance/launch` | admin | `{regionName?}` | `{instance}` | Idempotent while one is live. |
| POST | `/api/instance/restart` | admin | -- | `{instance}` | |
| POST | `/api/instance/terminate` | admin | -- | `{ok:true}` | Drain, host teardown, terminate. |
| GET | `/api/queue` | auth | -- | `{jobs:JobView[]}` | Global order, all users. |
| POST | `/api/queue` | auth | `JobSubmit` | `{job}` | Owner = caller. |
| PATCH | `/api/queue/:id` | auth | `{position}` | `{job}` | Any user may reorder a queued job. |
| POST | `/api/queue/:id/bump` | auth | -- | `{job}` | Move a queued job to position 0. |
| DELETE | `/api/queue/:id` | auth | -- | `{ok:true}` | Owner or admin; queued jobs only. |
| GET | `/api/jobs` | auth | `?status=&model=&owner=` | `{jobs:JobView[]}` | Cross-user job list; the only model is `comfy`. |
| GET | `/api/jobs/:id` | auth | -- | `JobView` | |
| GET | `/api/jobs/:id/log` | auth | -- | `{jobId,lines}` | Structured lifecycle lines. |
| POST | `/api/jobs/:id/cancel` | auth | -- | `{job}` | Owner or admin. |
| POST | `/api/jobs/:id/requeue` | auth | -- | `{job}` | Owner or admin; under the attempt cap. |
| GET | `/api/outputs` | auth | `?user=&model=&status=` | `{outputs:OutputView[]}` | Cross-user visible. |
| GET | `/api/outputs/:id` | auth | -- | `OutputView` | Metadata only. |
| GET | `/api/outputs/:id/content` | auth | -- | binary stream | Download; `410` for `copying` or `lost`; a missing local file is marked `lost`. |
| DELETE | `/api/outputs/:id` | auth | -- | `{ok:true}` | Owner or admin. |
| GET | `/api/tools` | auth | -- | `{tools:Tool[], items:Tool[]}` | Includes ComfyUI. |
| GET | `/api/status` | auth | -- | `StatusSnapshot` | Instance, one ComfyUI model row, volume, queue depth, spend. |
| POST | `/api/prerequisites` | admin | -- | `{prerequisites:PrerequisiteReport}` | Re-runs the probe. |
| GET | `/api/events` | auth | -- | SSE stream | `Last-Event-ID` replay; heartbeat. |
| GET | `/host/payload.tar.gz` | token | `Authorization: Bearer <launch token>` | gzip tarball | Host payload (`host/`, `tools/comfy/`, `examples/`). |
| GET | `/host/bootstrap.sh` | token | `Authorization: Bearer <launch token>` | shell script | Convenience direct fetch. |
| GET | `/host/secrets` | token | `Authorization: Bearer <launch token>` | `{...secrets}` | Short-lived per-launch token; returns `HF_TOKEN`. |
| GET | `/artifacts/*` | token | `Authorization: Bearer <launch token>` | binary stream | Read-only files from `storage.artifactsDir`; traversal rejected. |
| GET | `/healthz` | public | -- | `{ok:true}` | Unauthenticated liveness probe. |

`JobSubmit` carries `{model, kind, params}` where `model` is exactly `"comfy"`, `kind` is a non-empty user label, and `params` is an object whose `graph` field is a ComfyUI API prompt object (the `class_type`/`inputs` format, not the UI workflow).
`params.tag` and `params.priority` are optional annotations.
`POST /api/queue` returns `400` when any of those checks fail and `429` when the queue depth has reached `queue.maxDepth`.

**Status snapshot.**
`GET /api/status` returns one `models` entry from `status.sh`:

```json
{
  "name": "comfy",
  "container": "comfy",
  "port": 8188,
  "running": true,
  "health": "ok",
  "vram_used_mb": 81920,
  "vram_used_gb": 80
}
```

Admission checks that single row plus `host.ready`, `host.queue.guard_ok`, and `host.queue.admit`.

**SSE event types** (`GET /api/events`):

| Event | Payload |
|---|---|
| `queue.updated` | `{ jobs: JobView[], depth: number }` |
| `job.updated` | `{ jobId, status, admittedAt, startedAt, finishedAt, error }` |
| `job.progress` | `{ jobId, current, total, step }` |
| `output.updated` | `{ output: OutputView }` |
| `admission` | `{ jobId, ok, reason, detail }` |
| `instance.status` | `{ status: InstanceStatus }` |
| `instance.teardown` | `{ synced, detail }` |
| `watchdog.reminder` | `{ minutesRemaining, deadline }` |

**ComfyUI proxy.**
ComfyUI is not re-implemented; it is proxied.
The control plane exposes `ANY /comfy/*` over HTTP and the ComfyUI WebSocket at `/comfy/ws`, both forwarded over the reverse tunnel to `127.0.0.1:8188` on the instance.
Both paths authenticate the session cookie and enforce the forced-password-change gate.
The HTTP proxy additionally enforces the CSRF header on mutating methods, except the same-origin ComfyUI upload paths (`/comfy/upload/image`, `/comfy/api/upload/image`, `/comfy/upload/mask`, and `/comfy/api/upload/mask`). Those uploads require an authenticated session and a same-origin signal: `Origin` exactly equals `web.publicOrigin`, or, when the browser omits `Origin`, `Sec-Fetch-Site: same-origin` or a `Referer` beginning with `web.publicOrigin` followed by `/`. A missing or mismatched signal is rejected with `403`. The uploaded file lands in ComfyUI's dedicated input directory and the workflow graph references it by filename.
Before forwarding, the proxy strips the session cookie, Host, connection and content-length, X-Forwarded-*, the control-plane CSRF header, and the browser Origin, Referer, and Sec-Fetch-* headers so ComfyUI's loopback origin middleware sees only a clean loopback request.
The WebSocket upgrade does not require the CSRF header; it relies on `SameSite=Strict` plus an exact `Origin` check against `web.publicOrigin`, rejecting a missing or mismatched Origin with `403`.
The upgrade strips the control-plane session cookie before opening the upstream connection, relays text and binary frames in both directions, and closes the peer when either side closes or errors.
ComfyUI's own auth is disabled because the control-plane origin is the only reachable path.
Public `POST /comfy/prompt` and its `/comfy/api/prompt` alias are blocked with `403 { error: "workflow submission through the ComfyUI UI is disabled; submit through the control-plane queue" }` (matched with optional trailing slashes and any query string); the control-plane adapter is unaffected because it talks to the tunnel directly.
Progress can come from the proxied WebSocket subscription, while the queue adapter continues to poll HTTP history as its source of record.

**Host payload and artifacts.**
The instance fetches the bootstrap payload before any session exists, so the host routes are session-free but gated by the short-lived per-launch token carried in the launch command.
The tarball contains the repository `host/` directory at `host/`, the ComfyUI config at `tools/comfy/`, and the example payloads at `examples/`; it is extracted into `host.payloadDir` (default `/opt/massed`).
`GET /artifacts/*` streams read-only files from `storage.artifactsDir` (path traversal rejected) for the `control-server` artifact source.
`ARTIFACT_BASE_URL` is `<publicOrigin>/artifacts`.
Every other route is gated by a session.

## 8. SQLite schema

One database, WAL mode, foreign keys on, `PRAGMA busy_timeout = 5000`.
The control plane is the sole writer.
The schema is versioned by `schema_migrations`: each numbered migration is applied once, in order, inside a transaction.
The full, current `CREATE TABLE` statements are in `control/src/migrations.ts`; the queue-relevant tables are:

```sql
CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  owner_user_id INTEGER NOT NULL REFERENCES users(id),
  model TEXT NOT NULL CHECK (model IN ('comfy')),
  kind TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted')),
  position INTEGER NOT NULL,
  params TEXT NOT NULL DEFAULT '{}',
  remote_id TEXT,
  output_id INTEGER,
  error TEXT,
  attempt INTEGER NOT NULL DEFAULT 0,
  submitted_at TEXT NOT NULL,
  admitted_at TEXT,
  started_at TEXT,
  finished_at TEXT,
  legacy_model TEXT
);

CREATE TABLE outputs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT REFERENCES jobs(id),
  owner_user_id INTEGER NOT NULL REFERENCES users(id),
  model TEXT NOT NULL CHECK (model IN ('comfy')),
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  size_bytes INTEGER,
  state TEXT NOT NULL CHECK (state IN ('copying', 'available', 'lost')),
  local_path TEXT,
  persistent_path TEXT,
  created_at TEXT NOT NULL,
  legacy_model TEXT
);
CREATE UNIQUE INDEX idx_outputs_job_filename ON outputs (job_id, filename) WHERE job_id IS NOT NULL;
```

The migrations are immutable: migration 3 retains its historical three-value model CHECK so an existing database upgrades exactly as it did before. Migration 6 performs the one-way mapping: it adds `legacy_model` to `jobs` and `outputs`, copies the original model into it for every row whose model is not `comfy`, sets that row's `model` to `comfy`, then rebuilds both tables with `CHECK (model IN ('comfy'))` while preserving every row, every other column, the indexes, and the `legacy_model` values. New rows always use `model = 'comfy'`; `legacy_model` is historical metadata and is `NULL` for rows created by this build.

Other tables are `users`, `sessions`, `login_attempts`, `instances`, `activity`, `artifacts`, `artifacts_legacy`, `volumes`, and `kv`.
The `kv` table stores the single runtime-settings document under the key `runtime.settings`.

**Status enums.**

| Column | Allowed values |
|---|---|
| `instances.status` | `launching`, `booting`, `ready`, `tearing-down`, `terminated`, `error` |
| `jobs.status` | `queued`, `running`, `completed`, `failed`, `cancelled`, `interrupted` |
| `outputs.state` | `copying`, `available`, `lost` |
| `artifacts.kind` | `models`, `image` |
| `artifacts.strategy` | `massed-persistent`, `control-server`, `registry`, `hf-download` |
| `volumes.state` | `creating`, `active`, `deleting`, `error` |
| `activity.kind` | `login`, `ui`, `submit`, `job-start`, `job-end`, `output-view`, `queue-reorder`, `instance-op` |

`instances.status` is the only persisted instance state; `absent` means there is no `instances` row.
`busy` and `idle` are derived from queue/running-job state plus `instances.idle_since`, and are presented only in `InstanceView`.
`jobs.position` is the global queue order; reordering rewrites positions transactionally.
There is no priority column: "priority"/"bump" is expressed only by rewriting positions.
`jobs.remote_id` is the ComfyUI `prompt_id`.
`outputs.local_path` is the authoritative control-plane file path under `CONTROL_OUTPUTS_DIR`.
The row is created in `copying`, the file is written under a temporary name, renamed into place, and the directory is fsynced, and only then is the row set to `available`; a failure sets it to `lost`.
`outputs.persistent_path` remains `null` unless a durable volume copy actually happened and was verified; the control plane makes no such copy.

Users are never hard-deleted. `DELETE /api/users/:id` soft-deletes: it sets `users.disabled` and deletes the user's sessions, but keeps the row so `jobs.owner_user_id`, `outputs.owner_user_id`, and `activity.user_id` retain attribution.

## 9. TypeScript module interfaces

The injectable contract is defined in `control/src/types.ts`.
The pieces that identify this build are:

```ts
export type ModelId = "comfy";
export type TunnelName = "comfyui";

export interface SshTunnels {
  comfyui: number;
}

export interface JobSubmit {
  model: ModelId;
  kind: string;
  params: Record<string, unknown>;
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

export interface ModelStatus {
  name: string;
  container: string;
  port: number;
  running: boolean;
  health: "ok" | "starting" | "down";
  vramUsedMb: number;
  vramUsedGb: number;
}
```

`AdapterContext` supplies the tunnel base URL, outputs directory, fetch implementation, clock, abort signal, and log/progress sinks.
`OutputRef` and `OutputView` carry the owning user, model (`comfy`), filename, MIME, size, state, and local path.
`StatusSnapshot` carries the instance view, the single ComfyUI `ModelStatus` row, the host volume state, queue depth, spend, and prerequisites.

`MassedClient`, `BillingClient`, `VolumeStore`, `SshTransport`, and `Tunnel` wrap their external systems and are injected, so tests run without a GPU, Docker, or network.
`ModelAdapter` is a one-element registry in `src/index.ts`: `comfy` maps to `ComfyAdapter`; no other adapter exists.

## 10. Config and the settings store

Configuration is split into two layers.

**Deployment settings** are fixed at process start and are not editable from the UI:

- `deployment.host` / `deployment.port` (env `CONTROL_HOST` / `CONTROL_PORT`, default `127.0.0.1:8080`).
- `deployment.trustProxy` (env `CONTROL_TRUST_PROXY`).
- `CONTROL_ROOT`, `CONTROL_CONFIG`, `CONTROL_DB_PATH`, `CONTROL_SECRETS_DIR`, `CONTROL_OUTPUTS_DIR`, `CONTROL_LOGS_DIR`, `CONTROL_LOG_LEVEL`.

`control/config/settings.json` is optional and holds `deployment` and a `runtime` seed block:

```jsonc
{
  "deployment": { "host": "127.0.0.1", "port": 8080, "trustProxy": false },
  "runtime": {
    "web": { "publicOrigin": "https://CONTROL_HOST", "sessionHours": 168 },
    "massed": {
      "baseUrl": "https://vm.massedcompute.com/api/v1",
      "regionName": "any",
      "productName": "gpu_1x_h200_nvl",
      "imageId": null,
      "imageName": null,
      "volumeName": "comfy-artifacts",
      "instanceNamePrefix": "comfy-control",
      "sshKeyName": null,
      "inventoryPollSec": 60,
      "launchTimeoutSec": 300
    },
    "provision": { "bootTimeoutSec": 240, "sshTimeoutSec": 300, "teardownTimeoutSec": 600 },
    "watchdog": {
      "idleMinutes": 20,
      "reminderMinutes": [15, 10, 5],
      "pollIntervalSec": 30,
      "activityDebounceSec": 30
    },
    "storage": {
      "localRoot": "/scratch",
      "persistentMount": "/persistent",
      "artifactsDir": "/data/artifacts"
    },
    "artifacts": {
      "models": { "source": "hf-download" },
      "image": { "source": "control-server" }
    },
    "queue": { "concurrency": 1, "maxDepth": 1000, "defaultTimeoutSec": 3600, "maxAttempts": 5 },
    "security": { "maxLoginAttempts": 5, "lockoutMinutes": 15 },
    "ssh": {
      "user": "root",
      "port": 22,
      "knownHostsPath": null,
      "connectTimeoutSec": 20,
      "keepaliveSec": 15,
      "tunnels": { "comfyui": 8188 }
    },
    "host": {
      "payloadDir": "/opt/massed",
      "bootstrapScript": "host/bootstrap.sh",
      "upScript": "host/up.sh",
      "teardownScript": "host/teardown.sh",
      "statusScript": "host/status.sh"
    }
  }
}
```

`host.payloadDir` is the remote install root the payload tarball extracts into; the control plane invokes every host script by its absolute remote path.

**Runtime settings store.**
On first boot, `src/settings.ts` merges the built-in defaults with the `runtime` seed and writes the result to the `kv` table under `runtime.settings`.
After that the DB document is authoritative and the file's `runtime` block is only a seed.
The artifact defaults (`models` from `hf-download`, `image` from `control-server`) therefore apply only on first boot.
Startup applies a pure normalization step to the raw seed and to a persisted document before validation: it drops a removed `artifacts.cases` block and maps now-unsupported source values to the built-in safe defaults.
Normalization is applied only in memory, so the operator's original values are not silently rewritten.
Reads go through a `SettingsProvider`: `get()` returns the effective `Settings`, `runtime()` returns the editable document, and `update(patch)` deep-merges, validates, and persists.
Models accept `hf-download` or `massed-persistent`; images accept `control-server`, `registry`, or `massed-persistent`.
`ssh.tunnels` has exactly one key, `comfyui`, validated as a port.
Unknown keys are dropped, so a runtime patch can never change deployment settings or reintroduce a removed artifact kind.

**Live application.**
Modules read settings at use-time rather than capturing frozen values, so an admin edit takes effect without a restart:

- **Routes** read `ctx.settings`, a getter backed by the provider.
- **Massed client / billing** read `massed.baseUrl`, the UI-supplied token, and `massed.launchTimeoutSec` per request.
- **`VolumeStore`** reads `massed.baseUrl`, `massed.token`, and `storage.persistentMount` per call.
- **SSH transport** reads security settings per command; **tunnel controller** reads `ssh.tunnels` each time it syncs.
- **Adapters** compute their base URL and port from the provider on every call.
- **Provisioner**, **watchdog**, **auth**, **dispatcher**, and the **prerequisite probe** read their settings each time they act.

The only restart-only setting is `watchdog.pollIntervalSec`, because the timer is fixed when `watchdog.start()` runs.

**Derived values.**
`massed.token` and `ssh.privateKeyPath` are derived at read time from the secrets store.
`massed.imageId` and `massed.imageName` remain mutually exclusive at launch.
The canonical default names are volume `comfy-artifacts` and instance-name prefix `comfy-control`.
`ssh.tunnels.comfyui` defaults to `8188`, matching the ComfyUI container.
`watchdog.reminderMinutes` must be a non-empty, strictly descending list of positive integers, each strictly less than `watchdog.idleMinutes`.

## 11. Testing strategy

Tests are GPU-free, Docker-free, and network-free.
External systems are replaced by in-process fakes and fixtures:

- **Mock Massed API server** -- a local HTTP server implementing the documented endpoints, including launch `202`, `402`, and `429` paths, and a fake `GET /instance` state machine.
- **Mock ComfyUI** -- `/system_stats`, `/prompt`, `/history/{id}`, `/view`, `/interrupt`, and `/queue`.
- **Mock SSH transport** -- an in-memory `SshTransport` that records commands and returns scripted stdout (including `status.sh --guard` and `status.sh --json` with one `comfy` model row).
- **Fixtures** -- sample queue payloads, instance records, volume records, and output bytes.

Injectable clients mean the dispatcher, admission, watchdog, and routes are tested by injecting fakes; no test starts a real process.
Resumability tests open a fresh `QueueStore` against the same SQLite connection and assert queue order and statuses survive.

Commands:

```bash
cd control && bun test && bun run typecheck
bash -n host/bootstrap.sh && for f in host/*.sh; do bash -n "$f"; done
```

## 12. Resumability and failure modes

State lives in SQLite plus the Massed volume, so killing and restarting the control plane must not corrupt state or lose completed runs.

- **Control-plane restart.** On boot: migrate DB, reconcile output rows (recover a `copying` row whose file exists as `available`; mark a `copying` or `available` row whose file is absent as `lost`, reopening an affected `completed` job as `interrupted`), mark any `running` jobs `interrupted`, reconnect SSH and the `comfyui` tunnel to a live instance if one exists, re-read instance state from Massed, and resume the dispatcher. Queue order is preserved.
- **Instance dies unexpectedly.** The `SshTransport` `close` event and polling `GET /instance` both signal loss. In-flight work becomes `failed` or `interrupted`; the instance record becomes `terminated` or `error`; the next submission triggers a fresh launch. Outputs already collected are durable on the control plane; anything that existed only on the lost instance is surfaced as an incomplete or lost output rather than assumed present.
- **Launch warning (volume failed to attach).** If any configured `ArtifactSource` is `massed-persistent` and the volume did not mount, `bootstrap.sh` stops with exit `20`, the control plane marks the instance `error`, and the idle watchdog tears it down. There is no auto-relaunch loop. Only when all configured sources are non-persistent does the launch continue degraded with `instances.degraded = 1`.
- **SSH loss.** The tunnel drops and is re-established on the next sync with backoff. Jobs whose remote handles cannot be polled are marked `interrupted` and may be requeued.
- **ComfyUI job interruption.** A persisted `prompt_id` lets the adapter reattach after a control-plane restart while history still has the prompt. If the prompt id is gone, the job cannot complete and surfaces as interrupted/failed rather than as a successful empty result.
- **Teardown failure.** The on-host sequence is `host/teardown.sh`; the control-plane trigger and retry policy are in `provisioning.md` §7.3 and §8. If copy or sync fails, `teardown.sh` exits non-zero; the watchdog retries, and if it still fails it surfaces a partial-sync `instance.teardown` event rather than silently terminating. If terminate itself fails, the record stays `tearing-down` and is retried until the instance is confirmed gone.
