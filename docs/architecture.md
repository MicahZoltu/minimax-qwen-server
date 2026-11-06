# Architecture

This file is the authoritative system contract.
If code and this document disagree, one of them is a bug: either the code is wrong or this document is stale and must be corrected in the same change.
Focused documents elaborate a single domain and defer to this file for system-wide rules:

- `docs/provisioning.md` — Massed Compute lifecycle, launch, ready-gating, teardown.
- `docs/queue.md` — queue semantics, admission, per-model adapters.
- `docs/storage.md` — artifact sources, volume layout, output copying.
- `docs/bootstrap.md` — host payload, image build, warmup.

This document describes the system.
Code lives under `control/`, `host/`, and `tools/`; the GPU-free test suite (`control/test/`) is the executable form of the contracts in this document.

## 1. Goal and non-goals

**Goal.**
A control plane on an always-on host provisions a single transient H200 NVL (141 GB) instance on demand from Massed Compute, runs MiniMax H3 FP8 (~80 GB) and Qwen-Image 2.1 (Turbo) co-resident on that one GPU, exposes ComfyUI to multiple trusted users, provides a persistent reorderable work queue with per-user output tagging and cross-user visibility, and automatically tears the instance down when idle.

**Non-goals.**

- No multi-GPU or multi-node execution. The instance is exactly one H200 NVL.
- No public exposure of the GPU host. It has no inbound firewall opening to users; all traffic reaches it through the control plane over SSH tunnels.
- No quotas, fairness, anti-hogging, or rate limits per user. All users are trusted; the queue is a shared, cooperative resource.
- No general-purpose artifact archive or object-store product. Storage exists only to serve the instance (see §4 and `docs/storage.md`).
- No cloud-init, no platform idle-shutdown, no stop/resume. Massed offers a single `command` string at launch and terminate-only teardown.
- No host agent. Transport is SSH push plus reverse tunnels.
- No email. Teardown reminders are in-UI only.

## 2. System context

```
                        HTTPS (TLS terminated at reverse proxy)
   +----------------+                                      +--------------------------------------------------+
   |  User browser  | <----------------------------------> |  CONTROL PLANE  (always-on host, Bun + systemd)   |
   | (trusted users)|   UI, ComfyUI proxy, SGLang proxy    |                                                  |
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

The queue and the database are modules inside the control plane, not separate processes.
The browser never talks to the GPU host or to Massed directly: it only talks to the control-plane origin.
The GPU host likewise never talks to the browser; output and tool traffic flow back through the reverse tunnels.

## 3. Component responsibilities

Control plane (`control/`, Bun service on the always-on host):

| Module | Responsibility |
|---|---|
| `src/index.ts` | Process entry: load deployment config, open DB, build the settings store, build clients, start the plain-HTTP server, wire shutdown. |
| `src/config.ts` | Load the deployment settings (listen host/port, trust proxy) and the seeded runtime settings from `control/config/settings.json` (JSONC) plus deployment env overrides. |
| `src/settings.ts` | Built-in runtime defaults, runtime validation, `DbSettingsStore` (persisted in `kv`), and the `SettingsProvider` modules read at use-time. |
| `src/secrets.ts` | `SecretsStore`: read/write the UI-supplied secrets (`massed.token`, `ssh_key`, `hf_token`) as mode-`0600` files. |
| `src/db.ts` | Open `bun:sqlite`, apply migrations, expose typed row accessors. |
| `src/auth.ts` | Password hashing (scrypt), session issue/validate/revoke, login lockout, first-boot admin bootstrap, forced password change. |
| `src/sse.ts` | Server-sent-events hub: ring buffer, per-subscriber fanout, heartbeat, `Last-Event-ID` replay. |
| `src/router.ts` | HTTP routing, static SPA serving, session check, forced-password-change gate, mutating-route CSRF header enforcement. |
| `src/logger.ts` | Structured JSON logging to stdout; redacts secrets (except the one-time bootstrap credential). |
| `src/launch-secrets.ts` | Short-lived, per-launch capability-token broker: issues the token embedded in the launch `command` and resolves it to the runtime secrets (`HF_TOKEN`, read live from `SecretsStore`) at `GET /host/secrets`. |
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
| `src/models/h3.ts` | H3 adapter: async submit/poll/fetch; cancel discards the local fetch (no server-side abort). |
| `src/models/qwen.ts` | Qwen-Image adapter: synchronous request, drop-connection cancel. |
| `src/models/comfy.ts` | ComfyUI adapter: a ComfyUI job is a queue entry; drives the ComfyUI API. |
| `src/storage/volumes.ts` | `VolumeStore`: Massed storage-volume endpoints and the `volumes` table. |
| `src/routes/auth.ts` | Login/logout/session and authenticated `change-password` endpoints. |
| `src/routes/settings.ts` | Admin runtime-settings read/write and secret list/set/delete endpoints. |
| `src/routes/users.ts` | Admin user management endpoints. |
| `src/routes/instance.ts` | Instance status/launch/restart/terminate endpoints. |
| `src/routes/host.ts` | Session-free, launch-token-gated host endpoints: `/host/payload.tar.gz`, `/host/bootstrap.sh`, `GET /host/secrets`, and `GET /artifacts/*`. The payload tarball contains `host/`, `tools/comfy/`, and `examples/`. |
| `src/routes/queue.ts` | Queue list/submit/reorder/cancel endpoints. |
| `src/routes/outputs.ts` | Output listing, metadata, download, delete. |
| `src/routes/tools.ts` | Tool catalog and ComfyUI HTTP proxy. |
| `src/routes/comfy-websocket.ts` | ComfyUI WebSocket upgrade authorization and bidirectional frame relay. |
| `src/routes/status.ts` | Aggregate status snapshot endpoint. |
| `src/web/` | Single-page app served by the control plane. |
| `test/` | GPU-free tests with mocks and fixtures. |

Host payload (`host/`, slim, pushed to the transient instance):

| Script | Responsibility |
|---|---|
| `bootstrap.sh` | One-shot entry invoked as the Massed launch `command`: install Docker if needed, verify and (on first run) populate the persistent volume, materialize artifacts, start the stack. |
| `up.sh` | Start SGLang H3, SGLang Qwen-Image, and ComfyUI containers on the single GPU. |
| `down.sh` | Stop the containers only (no output copy, no sync); used for container-level restarts. |
| `teardown.sh` | Full teardown: drain, stop containers, copy outputs, `sync /persistent/<name>`, write the completion marker, signal the control plane (`bootstrap.md` §6). |
| `status.sh` | Emit the single status JSON object (`bootstrap.md` §3g); `--guard` exits non-zero when VRAM is hot (admission signal). |
| `warmup.sh` | Optional warmup so first real requests do not pay graph-capture cost. |
| `env.sh` | Ports, GPU ids, mount paths; sourced by every host script relative to `BASH_SOURCE`. |
| `docker/Dockerfile.sglang-diffusion` | Pinned SGLang-Diffusion runtime image definition. |

Other directories: `tools/comfy/` holds ComfyUI deployment config; `examples/` holds example request payloads; `docs/` holds the focused documents.

## 4. Single-GPU co-residency model

Both models share one H200 NVL (141 GB).
H3 FP8 is launched with `--num-gpus 1` (no ulysses, no tensor parallelism) so it does not assume two cards; Qwen-Image 2.1 runs on the same GPU.
The residency budget is:

```
sum(resident weights) + max(one model's activation peak) < usable VRAM
```

Because the two activation peaks never coexist, execution is **serialized** across both models: **global concurrency is 1**.
This is the central invariant of the whole system.

Consequences:

- The dispatcher holds exactly one in-flight job. It never runs an H3 job and a Qwen-Image job at the same time.
- Models stay resident. The scheduler refuses work when VRAM is hot; it never stops a container to free memory (reload costs minutes and loses graph capture).
- Admission consults the remote `status.sh --guard` before dispatch.
- ComfyUI jobs are ordinary queue entries subject to the same single permit.

The concurrency-1 rule is what keeps the system inside the card.

Measured on a live H200 NVL: with both models resident the GPU used 96,905 MiB of 143,771 MiB (H3 FP8 ref2va 72,155 MiB, Qwen-Image 2.1 24,750 MiB), leaving about 46,866 MiB of headroom.
A Qwen-Image generation at 2752x1536 and 40 steps peaked at 108,257 MiB total; an H3 ref2va generation (5 s, 1344x768, 50 steps) peaked at 97,409 MiB total, with the server reporting its own peak at 71,394 MiB.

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

The two `Environment=` lines pin the writable state under the single `ReadWritePaths` entry: the default secrets location is `<CONTROL_ROOT>/control/secrets`, which the unit would otherwise place under `ProtectSystem=strict`; setting `CONTROL_SECRETS_DIR` (and `CONTROL_DB_PATH`) keeps both the SQLite database and the secret files inside `/var/lib/control`. `storage.artifactsDir` defaults to `<data dir>/artifacts` (here `/var/lib/control/artifacts`), so it is covered too.
An operator who prefers the built-in paths can instead add them to `ReadWritePaths`.

**Reverse proxy.**
The control plane speaks plain HTTP and never terminates TLS itself.
It binds a private interface (default `127.0.0.1:8080`) and sits behind a TLS-terminating reverse proxy. `web.publicOrigin` is the external HTTPS URL; the user-facing links and the host fetch base URL (`<publicOrigin>/host/...`, `<publicOrigin>/artifacts/...`) are built from it, and the host fetches over HTTPS with normal certificate validation.
TLS, certificates, and trust are the proxy's job; there is no cert generation, no `CONTROL_TLS_*`, and no TLS bypass.

**Proxy trust.**
`deployment.trustProxy` (env `CONTROL_TRUST_PROXY`) is `true` in the documented deployment, where the service sits behind the TLS-terminating reverse proxy that sets `X-Forwarded-For`.
It is `false` when the service is reached directly with no trusted proxy in front, because a client can otherwise spoof its own address in that header.
When trusted, only the rightmost `X-Forwarded-For` entry is used: the single documented proxy appends the peer it observed with `$proxy_add_x_forwarded_for`, so earlier entries are client-supplied and spoofable.
An empty rightmost entry means the proxy did not append a peer, and the socket address is used instead.
The built-in default and `settings.example.json` are `false`; the Docker stack sets `CONTROL_TRUST_PROXY=true`.
The flag is fixed at process start and is not editable from the UI (§10).

**Config file.** `control/config/settings.json` (JSONC) is optional.
It holds only deployment settings (`deployment.host`, `deployment.port`, `deployment.trustProxy`) and a `runtime` block that seeds the DB-backed runtime settings on first boot (§10).
When the file is absent the app starts with built-in defaults and the prerequisite probe reports what is still missing.

**Deployment env vars** (`/etc/control/control.env`, mode `0600`, never in the repo).
Names only; values are supplied by the operator.
This is the only control-plane env-var table; other documents point here.
Host-script env vars are listed separately in `bootstrap.md` §9.

| Variable | Purpose |
|---|---|
| `CONTROL_ROOT` | Repository root. Settings live at `<CONTROL_ROOT>/control/config/settings.json`; `host/` and `tools/` resolve to `<CONTROL_ROOT>/host` and `<CONTROL_ROOT>/tools`. Defaults to the repository root derived from the module location. |
| `CONTROL_CONFIG` | Path to `settings.json` when not the default. |
| `CONTROL_DB_PATH` | SQLite database path. |
| `CONTROL_SECRETS_DIR` | Directory for UI-supplied secrets, mode `0600` (default `<CONTROL_ROOT>/control/secrets`). |
| `CONTROL_OUTPUTS_DIR` | Directory for adapter job outputs (default `<CONTROL_ROOT>/control/outputs`). |
| `CONTROL_LOGS_DIR` | Directory for log files (default `<CONTROL_ROOT>/control/logs`). |
| `CONTROL_HOST` / `CONTROL_PORT` | Listen host/port for the plain-HTTP server (default `127.0.0.1:8080`). |
| `CONTROL_LOG_LEVEL` | `debug` \| `info` \| `warn` \| `error`. |
| `CONTROL_TRUST_PROXY` | Whether to honour `X-Forwarded-For` for client identity. |

**Secrets.**
The Massed API token, the SSH private key, and the Hugging Face token are supplied **only** through the admin UI (`PUT /api/settings/secrets/:name`) and stored as mode-`0600` files under `CONTROL_SECRETS_DIR` (`massed.token`, `ssh_key`, `hf_token`).
There are no env vars or Docker secrets for them; they are read at use-time by the Massed client, the SSH transport, and the artifact sources.
They are never written to `settings.json`, the database, logs, or any API response.

**Bootstrapping the control plane.**
Install Bun and the pinned dependencies, place `control/` at `/opt/control`, write `/etc/control/control.env`, run the DB migration on first start, then `systemctl enable --now control`.
On first boot, while the `users` table is empty, the service creates the hardcoded `admin` user with a randomly generated password, prints it once to stdout as a structured log, and marks the account `mustChangePassword`; the API rejects every other authenticated action until the password is changed (§7).
On restart the service reconnects to any live instance and resumes the queue (§12).

## 6. Security model

- **Accounts.** Multi-user, admin-managed. Passwords are hashed with scrypt (per-password salt, parameters stored alongside the hash). No self-service signup. Admin-only routes are marked in §7.
- **Sessions.** Opaque random tokens; only a SHA-256 hash is stored in SQLite. The cookie is `HttpOnly` and `SameSite=Strict`, and `Secure` when `web.publicOrigin` is https, with an expiry. Logout and expiry delete the session row.
- **CSRF.** Every mutating request (`POST`, `PATCH`, `DELETE`) on an authenticated route must carry the CSRF header (`x-control-csrf: 1`). `SameSite=Strict` is the primary defence; the header is defence in depth.
- **Login lockout.** Repeated failures for a client key increment a counter and lock the key for a configurable window.
- **Forced password change.** The first-boot `admin` is created with `mustChangePassword`; while it is set, every authenticated route except `POST /api/auth/change-password`, `POST /api/auth/logout`, and `GET /api/auth/session` is rejected with `403 { error: "password change required" }`. The web UI forces the change screen. Enforcement is server-side.
- **Secret custody.** The control plane is the sole holder of the Massed API token, the SSH private key, and the Hugging Face token. They are supplied by an admin through the UI, stored as mode-`0600` files under `CONTROL_SECRETS_DIR`, read at use-time, and never leave the always-on host. They are never returned by any API, written to `settings.json`, written to the database, or logged.
- **Secret rotation.** The Massed API token, the SSH private key, and the Hugging Face token are read at use-time from the secrets files, so replacing one takes effect on the next use — the next Massed API call, the next SSH connect, the next artifact fetch — with no restart. Rotating a secret does not revoke authenticated user sessions, which are independent session cookies, and does not affect an already-running instance beyond the next use of the rotated credential.
- **No public GPU exposure.** The instance has no user-facing inbound port. All user traffic to ComfyUI/SGLang is proxied through the control-plane origin over reverse tunnels that the control plane initiates.
- **Redaction.** Logger and error paths scrub tokens, passwords, and keys. Responses never echo request credentials.
- **Trust boundary.** All users are trusted peers. Cross-user visibility of outputs and queue reordering is intentional, not a vulnerability.

## 7. HTTP API contract

All routes are under `/api` unless noted.
"Auth" means a valid session cookie is required; "Admin" additionally requires `is_admin`.
Mutating routes require the CSRF header in addition to auth.
Errors are JSON `{ "error": string }` with the matching status code.

| Method | Path | Auth | Request | Response | Notes |
|---|---|---|---|---|---|
| POST | `/api/auth/login` | public | `{username,password}` | `{user}` | Sets session cookie; lockout applies. |
| POST | `/api/auth/logout` | auth | — | `{ok:true}` | Clears session; allowed while `mustChangePassword`. |
| GET | `/api/auth/session` | auth | — | `{user}` | Current identity; allowed while `mustChangePassword`. |
| POST | `/api/auth/change-password` | auth | `{currentPassword,newPassword}` | `{user}` | Allowed while `mustChangePassword`; verifies the current password, requires ≥8 chars, clears the flag. |
| GET | `/api/settings` | admin | — | `{deployment,runtime}` | Deployment is read-only; runtime is the editable document. |
| PUT | `/api/settings` | admin | partial runtime settings | `{runtime}` | Deep-merges and validates; rejected with `400` on any invalid field. |
| GET | `/api/settings/secrets` | admin | — | `{secrets:{massedToken,sshPrivateKey,hfToken}:boolean}` | Presence only; never returns values. |
| PUT | `/api/settings/secrets/:name` | admin | `{value}` | `{ok:true}` | `name` ∈ `massedToken`, `sshPrivateKey`, `hfToken`. |
| DELETE | `/api/settings/secrets/:name` | admin | — | `{ok:true}` | Removes the secret file. |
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
| POST | `/api/instance/terminate` | admin | — | `{ok:true}` | Runs the exclusive-gated drain → host teardown → terminate sequence. It bypasses the queued-jobs check but waits for a `running` job to finish within `provision.teardownTimeoutSec`; a drain timeout is `409` and leaves the instance running. |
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
| GET | `/api/outputs/:id/content` | auth | — | binary stream | Download; `Content-Type` from record; `410` for `copying` or `lost`, and an `available` row whose local file is absent is marked `lost` before returning `410`. |
| DELETE | `/api/outputs/:id` | auth | — | `{ok:true}` | Owner or admin. |
| GET | `/api/tools` | auth | — | `{tools:Tool[], items:Tool[]}` | Available tools incl. ComfyUI; `items` mirrors `tools`. |
| GET | `/api/status` | auth | — | `StatusSnapshot` | Instance, models, volume, queue depth, spend. |
| POST | `/api/prerequisites` | admin | — | `{prerequisites:PrerequisiteReport}` | Re-runs the prerequisite probe and updates the report. Also re-run automatically after a settings or secret write. |
| GET | `/api/events` | auth | — | SSE stream | `Last-Event-ID` replay; heartbeat. |
| GET | `/host/payload.tar.gz` | token | `Authorization: Bearer <launch token>` | gzip tarball | Host payload (`host/` + `tools/comfy/` + `examples/`); session-free but launch-token-gated. |
| GET | `/host/bootstrap.sh` | token | `Authorization: Bearer <launch token>` | shell script | Convenience direct fetch; launch-token-gated. |
| GET | `/host/secrets` | token | `Authorization: Bearer <launch token>` | `{...secrets}` | Short-lived per-launch token; returns `HF_TOKEN`. |
| GET | `/artifacts/*` | token | `Authorization: Bearer <launch token>` | binary stream | Read-only files from `storage.artifactsDir`; traversal rejected; launch-token-gated. |
| GET | `/healthz` | public | — | `{ok:true}` | Unauthenticated liveness probe for the container/orchestrator; not under `/api`. |

`JobSubmit` carries `{model, kind, params}` where `model` selects the adapter (H3, Qwen-Image, ComfyUI) and `params` is adapter-specific (see `examples/`). `POST /api/queue` returns `429` when the queue depth has reached `queue.maxDepth`.

**SSE event types** (`GET /api/events`).
The hub (ring buffer, `Last-Event-ID` replay, heartbeat) is defined in §3; these are the event types it carries:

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

`Tool`, `InstanceView`, `JobView`, `OutputView`, and `StatusSnapshot` are defined in §9.

**ComfyUI proxy.**
ComfyUI is not re-implemented; it is proxied.
The control plane exposes `ANY /comfy/*` over HTTP and the ComfyUI WebSocket at `/comfy/ws`, both forwarded over the reverse tunnel to `127.0.0.1:8188` on the instance.
Both paths authenticate the session cookie and enforce the forced-password-change gate: while `mustChangePassword` is set, every `/comfy/*` request and the `/comfy/ws` upgrade are rejected with `403 { error: "password change required" }` before any forwarding.
The HTTP proxy additionally enforces the CSRF header on mutating methods.
The GET WebSocket upgrade does not require the CSRF header; it relies on `SameSite=Strict` plus an exact `Origin` check against `web.publicOrigin`, rejecting a missing or mismatched Origin with `403` before the upgrade.
The upgrade strips the control-plane session cookie before opening the upstream connection, relays text and binary frames in both directions, and closes the peer when either side closes or errors.
ComfyUI's own auth is disabled because the control-plane origin is the only reachable path.
Public `POST /comfy/prompt` and its `/comfy/api/prompt` alias are blocked with `403 { error: "workflow submission through the ComfyUI UI is disabled; submit through the control-plane queue" }` (both are matched with optional trailing slashes and any query string); the control-plane ComfyUI adapter is unaffected because it talks to the tunnel directly.
Progress can come from the proxied WebSocket subscription, while the queue adapter continues to poll the HTTP history/queue endpoints as its source of record; see `tools/comfy/README.md`.
The same proxy pattern applies to any tool mounted under `/api/tools/<tool>/*`.

**Host payload and artifacts.**
The instance fetches the bootstrap payload from the control-plane origin before any session exists, so the host routes are **session-free**.
They are not open, however: every `/host/*` and `/artifacts/*` route requires the short-lived, per-launch capability token carried in the launch command as `Authorization: Bearer <launch token>`; an invalid or expired token is `401`.
The tarball contains the repository `host/` directory at `host/`, the ComfyUI config at `tools/comfy/`, and the example payloads at `examples/`; it is extracted into `host.payloadDir` (default `/opt/massed`), so the host scripts run from `<payloadDir>/host/` and the ComfyUI build context is at `<payloadDir>/tools/comfy/`. `GET /artifacts/*` streams read-only files from `storage.artifactsDir` (path traversal rejected) for the `control-server` artifact source, reporting `Content-Length` and a tarball `Content-Type` without buffering the whole file; it is GET-only and supports neither `HEAD` nor Range, and the host fetches the full tarball with `curl -fsSL`. `ARTIFACT_BASE_URL` is `<publicOrigin>/artifacts`. `GET /host/secrets` resolves the same token and returns the runtime secrets (`HF_TOKEN`) as JSON.
Every other route is gated by a session.

## 8. SQLite schema

One database, WAL mode, foreign keys on, `PRAGMA busy_timeout = 5000`.
The control plane is the sole writer (single-writer assumption); the busy timeout only covers brief overlap with an external inspection tool.
The schema is versioned by `schema_migrations`: each numbered migration is applied once, in order, inside a transaction, and is written to be idempotent so a pre-migration database upgrades cleanly.
Full `CREATE TABLE` statements:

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
  must_change_password INTEGER NOT NULL DEFAULT 0,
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
CREATE UNIQUE INDEX IF NOT EXISTS idx_outputs_job_filename ON outputs (job_id, filename) WHERE job_id IS NOT NULL;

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

CREATE TABLE IF NOT EXISTS artifacts_legacy (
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

Migration `2` adds `users.must_change_password` to a pre-existing database.
Migration `4` rebuilds `artifacts` in a transaction to narrow `kind` to `models` and `image`, preserving model and image rows. Retired `cases` rows are copied to `artifacts_legacy` with the same columns before the rebuild, so the legacy metadata remains inspectable instead of being deleted.
Migration `5` adds the partial unique index on `outputs (job_id, filename) WHERE job_id IS NOT NULL` so collect is an upsert; legacy duplicate rows are preserved, with all but the newest row for a pair detached from the job (`job_id = NULL`) rather than deleted.
The `kv` table stores the single runtime-settings document under the key `runtime.settings` (§10); it is the source of truth after first-boot seeding.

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

`instances.status` is the only persisted instance state; `absent` means there is no `instances` row. `busy` and `idle` are **derived** (never persisted) from the queue/running-job state plus `instances.idle_since`, and are presented only in `InstanceView`. `instances.idle_since` is the timestamp at which the current idle window began: the watchdog writes the last-activity timestamp when the queue is empty and no job is running, clears it (`NULL`) while a job is running or queued, and resets it on activity.
The derived `idle` state is `now - idle_since >= watchdog.reminderMinutes[0]`; `busy` always takes precedence. `instances.degraded` records a launch that proceeded without a working persistent volume (see `bootstrap.md` §3b).

The `volumes` table caches the Massed API `Volume` fields (§9). `state`, `name`, `mount_path`, `created_at`, and `updated_at` are control-plane-authoritative; `status_message`, `instance_group`, `instance_group_name`, `can_manage`, `attached_to`, and `hidden_attached_count` are refreshed from `GET /storage-volumes` on each `VolumeStore.list()` and are not authoritative locally. `mount_path` is derived locally as `/persistent/<name>` and is not an API field.

`outputs.local_path` is the authoritative control-plane file path under `CONTROL_OUTPUTS_DIR`. The row is created in `copying`, the file is flushed to a temporary name, renamed into place, and the output directory is fsynced, and only then is the row set to `available`; a write or directory-fsync failure sets it to `lost`. Startup reconciliation recovers a `copying` row whose file exists as `available`, and marks a `copying` or `available` row whose file is absent as `lost`, reopening a `completed` job as `interrupted` when needed. `outputs.persistent_path` remains `null` unless a durable volume copy actually happened and was verified; the control plane makes no such copy, so the host-side teardown copy is best-effort and never load-bearing.

`jobs.position` is the global queue order; reordering rewrites positions transactionally.
There is no `priority` column: the ordering key is `position ASC, id ASC`, and "priority"/"bump" is expressed only by rewriting positions (see `queue.md` §3). `jobs.remote_id` is the adapter's handle (H3 video id, ComfyUI prompt id). `activity` is the watchdog's source of truth for per-user idle time.

Users are never hard-deleted. `DELETE /api/users/:id` soft-deletes (§7): it sets `users.disabled` and deletes the user's sessions, but keeps the `users` row so `jobs.owner_user_id`, `outputs.owner_user_id`, and `activity.user_id` retain per-user attribution and cross-user visibility.
The foreign keys on those columns therefore never fire.
There is no hard-purge because `jobs.owner_user_id` and `outputs.owner_user_id` are `NOT NULL`; deleting the row would either fail or destroy attribution.

## 9. TypeScript module interfaces

These interfaces are the injectable contract.
Every external dependency (Massed API, billing, SSH, SGLang) is an interface so tests run with fakes and no GPU, Docker, or network.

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
export type ArtifactKind = "models" | "image";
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

export type TeardownOutcome =
  | { kind: "terminated" }
  | { kind: "busy"; reason: "already-tearing-down" | "queued-work" | "work-admitted"; detail: string }
  | { kind: "drain-timeout"; detail: string };

export interface Watchdog {
  touch(userId: number, kind: ActivityKind): void;
  evaluate(now: number): WatchdogDecision;
  drainAndTeardown(reason: string, force?: boolean): Promise<TeardownOutcome>;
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

export interface HostVolumeProgress {
  step: string;
  index: number;
  total: number;
}

export interface HostVolumeState {
  name: string;
  mounted: boolean;
  populated: boolean;
  state: "empty" | "populating" | "populated" | "error";
  populatedAt: string | null;
  syncedAt: string | null;
  progress: HostVolumeProgress | null;
}

export interface StatusSnapshot {
  instance: InstanceView;
  models: ModelStatus[];
  volume: HostVolumeState | null;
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

`MassedClient` and `BillingClient` read the base URL and the UI-supplied Massed token at use-time; `VolumeStore` owns the Massed storage-volume endpoints and persists to the `volumes` table; `SshTransport` and `Tunnel` wrap the SSH child process and read the UI-supplied private key at connect time; `QueueStore` wraps SQLite; `ModelAdapter` instances are chosen per job by `model`.
Artifact distribution is host-driven: `artifacts.<kind>.source` (§10) selects the strategy the **host** uses at boot, and the control plane's only artifact role is serving files from `storage.artifactsDir` at `GET /artifacts/*` (§7).

## 10. Config and the settings store

Configuration is split into two layers.

**Deployment settings** are fixed at process start and are not editable from the UI:

- `deployment.host` / `deployment.port` (env `CONTROL_HOST` / `CONTROL_PORT`, default `127.0.0.1:8080`) — the plain-HTTP listen address.
- `deployment.trustProxy` (env `CONTROL_TRUST_PROXY`) — honour `X-Forwarded-For`.
- `CONTROL_ROOT`, `CONTROL_CONFIG`, `CONTROL_DB_PATH`, `CONTROL_SECRETS_DIR`, `CONTROL_OUTPUTS_DIR`, `CONTROL_LOGS_DIR`, `CONTROL_LOG_LEVEL` — paths and logging (§5).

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
      "volumeName": "h3-artifacts",
      "instanceNamePrefix": "h3-control",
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
}
```

`host.payloadDir` is the remote install root the payload tarball extracts into; the control plane invokes every host script by its absolute remote path (`<payloadDir>/host/<script>`) and the payload's `tools/comfy/` lands at `<payloadDir>/tools/comfy/`. `down.sh`, `warmup.sh`, and `env.sh` remain in the payload but are invoked by `bootstrap.sh`/`teardown.sh`, not by the control plane, so they have no config key.

**Runtime settings store.**
On first boot, `src/settings.ts` merges the built-in defaults with the `runtime` seed and writes the result to the `kv` table under the key `runtime.settings`.
After that the DB document is authoritative and the file's `runtime` block is only a seed.
The artifact defaults (`models` from `hf-download`, `image` from `control-server`) therefore apply only on first boot.
Startup applies a pure normalization step to the raw `settings.json` runtime seed before that seed is validated, and to a persisted `runtime.settings` document before it is validated: it drops a removed `artifacts.cases` block and maps now-unsupported source values to the fixed built-in safe defaults, independent of the seed (`models`: `control-server`/`registry`/unknown -> `hf-download`; `image`: `hf-download`/unknown -> `control-server`).
When normalization changes anything in either the seed or the persisted document, startup logs a structured warning that identifies whether the `seed` or the `persisted` document was normalized and includes each affected `settings.artifacts.*` key with its old and new value.
Normalization is applied only to the in-memory effective settings: neither the `settings.json` seed nor the persisted `kv` document is rewritten, so the operator's original legacy values are not silently destroyed.
For the persisted document the warning repeats on each boot until the operator saves a settings update through the admin UI, and that explicit save writes the validated normalized document; for the seed the warning repeats until the seed file itself is updated.
Reads go through a `SettingsProvider`: `get()` returns the effective `Settings` (runtime merged with deployment and the secrets-derived `massed.token` / `ssh.privateKeyPath`), `runtime()` returns the editable document, and `update(patch)` deep-merges the patch, validates the merged document, and persists it.
Every write is validated with the same rules as startup; an invalid field is rejected with its `settings.<path>` message.
Models accept `hf-download` or `massed-persistent`; images accept `control-server`, `registry`, or `massed-persistent`.
Unknown keys (for example `web.host` or a legacy `artifacts.cases`) are dropped, so a runtime patch can never change deployment or reintroduce a removed artifact kind.

**Live application.**
Modules read settings at use-time rather than capturing frozen values, so an admin edit takes effect without a restart.
The following are read from the `SettingsProvider` on every use:

- **Routes** read `ctx.settings`, a getter backed by the provider, so `queue.maxDepth`, `queue.maxAttempts`, `watchdog.reminderMinutes`, and every other route-visible value are live.
- **Massed client / billing** read `massed.baseUrl`, the UI-supplied `massed.token`, and `massed.launchTimeoutSec` per request.
- **`VolumeStore`** reads `massed.baseUrl`, `massed.token`, and `storage.persistentMount` per call.
- **SSH transport** reads `ssh.knownHostsPath`, `ssh.connectTimeoutSec`, and `ssh.keepaliveSec` per command via a security provider.
- **Tunnel controller** reads `ssh.user`, `ssh.port`, `ssh.privateKeyPath`, and `ssh.tunnels` each time it syncs or opens a named tunnel.
- **Adapters** compute their base URL and port from the provider on every `preflight`/`submit`/`poll`/`collect`/`cancel` call, so a `ssh.tunnels` edit keeps them consistent with the tunnel controller.
- **`SshHostStatusProvider`** builds the host status script path (from `host.payloadDir` + `host.statusScript`) inside `guard()` and `status()`.
- **Provisioner** reads launch-time values (`massed.*`, `provision.*`, `storage.localRoot`, `host.payloadDir`, the host script paths, `ssh.user`, and the SSH private key) when it acts.
- **Watchdog** reads `watchdog.idleMinutes` and `watchdog.reminderMinutes` on each `evaluate()`, and the teardown/status script paths on each teardown.
- **Auth** reads `web.sessionHours`, `security.maxLoginAttempts`, and `security.lockoutMinutes` on each login/verify.
- **Dispatcher** reads `queue.defaultTimeoutSec` and `queue.maxAttempts` on each use, so it agrees with `routes/jobs.ts`.
- **Prerequisite probe** reads the effective settings each time it runs, and is re-run on demand at `POST /api/prerequisites` and automatically after any settings or secret write.

**Restart-only.**
The only settings that require a restart are those captured by a timer or interval when it is created:

- `watchdog.pollIntervalSec` — the interval is fixed when `watchdog.start()` installs the timer.

Deployment settings (`deployment.host`/`port`/`trustProxy`) and the process env vars in §5 are fixed at process start and are not editable at all.
No other runtime setting requires a restart; a started timer is the sole exception.

**Derived values.** `massed.token` and `ssh.privateKeyPath` have no runtime-document key: they are derived at read time from the secrets store (§5). `massed.imageId` and `massed.imageName` remain mutually exclusive at launch (not at validation): the provisioner resolves exactly one and never guesses. `massed.productName` defaults to the confirmed H200 NVL 1x SKU name `gpu_1x_h200_nvl`. `storage.artifactsDir` defaults to the `artifacts/` subdirectory of the database directory (`dirname(CONTROL_DB_PATH)`), so it lives on the same durable volume as SQLite: `/data/artifacts` under the Docker layout, `/var/lib/control/artifacts` under the systemd example (§5).
The single canonical names are volume `h3-artifacts` and instance-name prefix `h3-control`. `ssh.tunnels` keys are `comfyui`, `h3`, and `qwen`; the `comfyui` tunnel key maps to the `comfy` container (`bootstrap.md` §9). `watchdog.reminderMinutes` must be a non-empty, strictly descending list of positive integers, each strictly less than `watchdog.idleMinutes`; a violation is a validation error.

**Host/env knobs.**
Host-script environment variables (`WORK_DIR`, `PERSISTENT_MOUNT`, `H3_PORT`, `QWEN_PORT`, `GPU_WARN_MB`, container names, and the rest) are defined once in `bootstrap.md` §9; this document does not restate them.

## 11. Testing strategy

Tests are GPU-free, Docker-free, and network-free.
External systems are replaced by in-process fakes and fixtures:

- **Mock Massed API server** — a local HTTP server implementing the documented endpoints, including launch `202`, `402`, and `429` paths, and a fake `GET /instance` state machine.
- **Mock SGLang** — async H3 video endpoints and synchronous Qwen-Image endpoint, plus `/health`.
- **Mock SSH transport** — an in-memory `SshTransport` that records commands and returns scripted stdout (including `status.sh --guard` outputs).
- **Fixtures** — sample job payloads, instance records, volume records, and output files.

Injectable clients mean the dispatcher, admission, watchdog, and routes are tested by injecting fakes; no test starts a real process.
Resumability tests open a fresh `QueueStore` against the same SQLite file and assert queue order and statuses survive.

Commands:

```bash
cd control && bun test && bun run typecheck
bash -n host/bootstrap.sh && for f in host/*.sh; do bash -n "$f"; done
```

## 12. Resumability and failure modes

State lives in SQLite plus the Massed volume, so killing and restarting the control plane must not corrupt state or lose completed runs.

- **Control-plane restart.** On boot: migrate DB, reconcile output rows (recover a `copying` row whose file exists as `available`; mark `copying` or `available` rows whose file is absent as `lost`, reopening an affected `completed` job as `interrupted`), mark any `running` jobs `interrupted`, reconnect SSH/tunnels to a live instance if one exists, re-read instance state from Massed, and resume the dispatcher. The queue order is preserved.
- **Instance dies unexpectedly.** The `SshTransport` `close` event and polling `GET /instance` both signal loss. `SshCliTransport` opens a fresh SSH process per command, so a dropped instance does not by itself raise `close`; the transport synthesizes the event after `failureThreshold` (default 3) consecutive connection failures (SSH exit `255` or a spawn error) while a regular command is tracked, and resets the counter on any success. Boot-time probes (`waitForSsh`) never count, so a not-yet-reachable host is not mistaken for a lost one. In-flight job becomes `failed` (or `interrupted` if retryable); instance record becomes `terminated`; the next submission triggers a fresh launch. Outputs already collected are durable on the control plane; any artifact that existed only on the lost instance is surfaced as an incomplete or lost output rather than being silently assumed present.
- **Launch warning (volume failed to attach).** `POST /instance/launch` can return `202` with a `warning`. The policy is single-sourced in `bootstrap.md` §3b: if **any** configured `ArtifactSource` is `massed-persistent` and the volume did not mount, `bootstrap.sh` stops with exit `20`, the control plane marks the instance `error` and alerts the operator, and the idle watchdog tears the instance down; there is no auto-relaunch loop (the dispatcher backs off while a live `error` instance remains). Only when all configured sources are non-persistent does the launch continue degraded with `instances.degraded = 1`. The warning is stored on the instance record and surfaced in the UI either way.
- **SSH loss.** Tunnels drop and are re-established with backoff. Jobs whose remote handles cannot be polled are marked `interrupted` and may be requeued.
- **Teardown failure.** The on-host sequence is `host/teardown.sh` (`bootstrap.md` §6); the control-plane trigger and retry policy are in `provisioning.md` §7.3 and §8. If copy or sync fails, `teardown.sh` exits non-zero; the watchdog retries, and if it still fails it surfaces a partial-sync `instance.teardown` event rather than silently terminating. If terminate itself fails, the record stays `tearing-down` and the watchdog (and the next boot refresh) retries the Massed terminate with backoff until the instance is confirmed gone; a failed terminate is never silently ignored because it costs money per minute.
