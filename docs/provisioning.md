# Provisioning contract

This file is authoritative for the Massed Compute integration and the lifecycle of the transient H200 NVL instance.
The implementation lives in `control/src/provisioner/` and `control/src/massed/`; code and this document must agree, and any disagreement is a bug in one of the two.
Update this file in the same change as the code.

Related documents:

- `./bootstrap.md` -- the on-instance bootstrap and teardown scripts. This document defines *when* those scripts run and with what inputs; it does not redefine their contents.
- `./storage.md` -- the Massed persistent-volume lifecycle, mount semantics, and sync discipline. This document only references volume ids and the attach warning.
- `./queue.md` -- the persistent work queue, admission, and the ComfyUI adapter.
- `./architecture.md` -- the control-plane component map, identity, tunnels, and artifact distribution.

## 1. Scope and source of truth

This document owns:

- the `MassedClient` boundary to `https://vm.massedcompute.com/api/v1`;
- account prerequisites;
- the launch sequence and instance readiness detection;
- availability/pricing presentation;
- cost accounting for the running instance;
- the watchdog, idle teardown, and the instance state machine;
- failure handling and retry policy for every provisioning call.

It does **not** own the volume filesystem semantics (`storage.md`), what runs inside the instance (`bootstrap.md`), job scheduling (`queue.md`), or the config schema (`architecture.md` §10).

## 2. `MassedClient`

`MassedClient` is the only module that speaks to the Massed instance/account API (inventory, images, instances, launch/restart/terminate, ssh-keys, and token validation).
It lives in `control/src/massed/client.ts` with wire types in `control/src/massed/types.ts`.
It is injected into the provisioner (`control/src/provisioner/instance.ts`) and the watchdog, so tests exercise the provisioner against a mock with no network and no GPU.
The Massed storage-volume endpoints belong to `VolumeStore` and billing belongs to `BillingClient`.

`MassedClient` and `BillingClient` are defined once in `control/src/types.ts`.
`BillingClient.balance()` returns `{ status: "unavailable", reason }`, and the UI degrades accordingly (section 6).

### 2.1 Wire shapes and transport

Field names are the wire names returned by the live API, including the envelope keys (`gpu_inventory`, `images`, `runningInstances`, `runningInstance`, `sshKeys`, `sshKey`, `storageVolumes`, `storageVolume`), snake_case response fields, and the camelCase launch request.
The client maps these to the internal camelCase types (`GpuSku`, `VmImage`, `MassedInstance`, `LaunchSpec`, `SshKey`, `Volume`) in `control/src/types.ts`; nothing else sees the wire shape.

- The base URL is the fixed constant `https://vm.massedcompute.com/api/v1` and is read per request.
- Every request sets `Authorization: Bearer <token>` and `Accept: application/json`; mutating requests set `Content-Type: application/json`.
- The token is read at use-time from the UI-supplied secret and is never logged, returned by the API, or written to the database.
- Requests carry an `AbortSignal` and a fixed per-request timeout; a timeout is a retryable transport error.
- `volumeIds` carries at most eight ids. `sshKeys` carries key names as registered with Massed, not public-key bodies.
- The inventory carries `vcpu_count`/`memory_gib`/`storage_gb` but no GPU model or VRAM, so `GpuSku.specs.gpu`/`vramGb` are optional and left unset.

### 2.2 Error taxonomy

All failures are instances of the `MassedError` hierarchy (`control/src/massed/types.ts`).
Transport failures are `MassedTransportError` (retryable), with `MassedTimeoutError` a subclass.
HTTP failures are `MassedApiError`, carrying `status`, `code`, `message`, and the redacted raw body, and are further subclassed by status:

- `MassedAuthError` (401), `MassedBillingError` (402), `MassedPermissionError` (403), `MassedNotFoundError` (404), `MassedConflictError` (409), `MassedValidationError` (422), `MassedRateLimitError` (429), and `MassedUnavailableError` (5xx).

`MassedApiError.retryable` is `true` only for `429` and `5xx`; transport errors are always retryable.
`getInstance` maps `MassedNotFoundError` to `null` (instance gone); a boot poll treats that as gone while continuing through transport/timeout errors.

| Status | Action |
|---|---|
| `401` | Terminal. Surface the token problem. |
| `402` | Terminal. Do not retry; surface the billing action. |
| `403` | Terminal for that call. Surface the missing prerequisite. |
| `404` | Terminal for that call; `getInstance` maps it to `null`. |
| `409` | Terminal, except launch reconciles defensively (section 8). |
| `422` | Terminal. Log the offending field; do not retry. |
| `429` | Retry with exponential backoff and jitter. |
| `503` | Retry with exponential backoff and jitter. |
| network / timeout | Retry with exponential backoff and jitter. |

### 2.3 Retry policy

Retries apply only to `429`, `5xx`, and transport/timeout errors; everything else fails fast.

- Exponential backoff: `delay = min(60s, 1s * 2^attempt)` plus full jitter, capped at a fixed attempt count.
- `Retry-After` on a `429` overrides the computed delay when present.
- `GET` calls are safe to retry. `terminate` and `restart` are safe to repeat for a fixed uuid set. `launch` is never retried blindly on timeout: the provisioner first reconciles with `GET /instance`, because a timed-out launch may have created an instance.
- Every retry and terminal failure is logged with method, path, status, attempt, and delay; never with the token or password.

## 3. Account prerequisites

Before the control plane may launch, an operator must satisfy, in the Massed console:

1. **Billing configured.** Avoids launch `402`. The billing endpoint confirms billing is configured, not that the account is funded.
2. **Full-access API token.** Read-only tokens can list but cannot launch or manage storage.
3. **Persistent Storage permission and beta enrollment** if a persistent volume is used. Without it, volume provisioning returns `403`. A launch may proceed without a volume, but the volume-warning policy in `bootstrap.md` §3b applies.
4. **The named SSH key registered** via `POST /ssh-keys`, with the name set in `massed.sshKeyName`, and the matching private key supplied through the UI (`PUT /api/settings/secrets/sshPrivateKey`; stored as a mode-`0600` file under the fixed `/secrets` directory). The launch supplies that key name; the control plane holds the private half only and never falls back to an arbitrary account key.

The Massed API token is likewise supplied through the UI and read at use-time; it is not an environment variable or a Docker secret.

Startup performs a non-fatal prerequisite probe: `validateToken()` + `inventory()` + `images()` + `listSshKeys()`.
A failure is recorded as a provisioning-blocking status in the UI, not a crash.
The probe is re-run on demand at `POST /api/prerequisites` and automatically after any settings or secret write.

## 4. Launch sequence

`control/src/provisioner/instance.ts` runs these steps in order.
Every step is resumable: a control-plane restart mid-launch reconciles from persisted state and `GET /instance` rather than relaunching blindly.

### 4.1 Ensure volume

Resolve the persistent volume named by the fixed `massed.volumeName` constant `comfy-artifacts` through `VolumeStore` (see `storage.md` for create/delete, the `409`-while-attached rule, and the fact that attach/detach is website-only).
The volume id is passed as `volumeIds: [id]`.

The volume-warning policy is single-sourced in `bootstrap.md` §3b.
In short: a launch `warning` or a failed attach means the instance runs without the volume; `bootstrap.sh` marks the host `degraded` and continues, and outputs are not persisted.
The instance still serves, and the idle watchdog tears it down normally.
There is no auto-relaunch loop.

### 4.2 Resolve product and image

- Refresh `inventory()`; select the entry whose name equals the fixed `massed.productName` constant `gpu_1x_h200_nvl`. Confirm `capacity_available`; if false, remain in `launching` and surface a wait state.
- Resolve the image: if both `massed.imageId` and `massed.imageName` are set, fail with a validation error; if `massed.imageId` is set, use it directly; otherwise resolve the `massed.imageName` setting against `images()`. If neither is set, fail with an image error. The control plane does not guess an image.
- Record `price_cents_per_hour` from the inventory entry for cost accounting.

### 4.3 Choose the SSH key and build `command`

- Use the SSH key named by `massed.sshKeyName` and registered with Massed; fail with a prerequisite error if the name is unset or missing from the account's key list. There is no `keys[0]` fallback.
- Set `command` to the one-line `curl | bash` from `bootstrap.md` §2. The instance makes an outbound HTTPS fetch of the host payload tarball from the control-plane origin and runs `bootstrap.sh`; no SSH tunnel exists at that point.
- Carry the per-launch values inline as environment assignments: `MASSED_CP_URL`, `HOST_SESSION_ID`, `HOST_LAUNCH_TOKEN`, and `ARTIFACT_BASE_URL` (`<publicOrigin>/artifacts`). Everything else is a fixed constant in `host/env.sh`, including `VOLUME_NAME`, `WORK_DIR`, the model list, and the runtime image name.
- Never embed `HF_TOKEN` or any other secret in the command. The command carries a short-lived per-launch capability token issued by `src/launch-secrets.ts`; `bootstrap.sh` exchanges it at the tokenized `GET /host/secrets` endpoint for the runtime secrets, which are held only in memory and never logged or written to the status JSON.
- There are no model-specific ports, model paths, or runtime flags in the launch environment. `host/up.sh comfy` reads everything else from the host payload.

### 4.4 Launch

`POST /instance/launch` with:

```jsonc
{
	"imageId": 0,
	"productName": "gpu_1x_h200_nvl",
	"regionName": "any",
	"instanceName": "comfy-control-<short-id>",
	"command": "ARTIFACT_BASE_URL='https://control.example/artifacts' MASSED_CP_URL='https://control.example' HOST_SESSION_ID='<session-id>' HOST_LAUNCH_TOKEN='<short-lived-token>' bash -lc 'set -euo pipefail; curl -fsSL -H \"Authorization: Bearer $HOST_LAUNCH_TOKEN\" \"$MASSED_CP_URL/host/payload.tar.gz\" -o /tmp/host-payload.tar.gz; mkdir -p /opt/massed; tar -xzf /tmp/host-payload.tar.gz -C /opt/massed; exec bash /opt/massed/host/bootstrap.sh'",
	"sshKeys": ["<registered-key-name>"],
	"volumeIds": ["<volume-id>"]
}
```

The command shape is exactly `bootstrap.md` §2's; the env assignments are built from validated settings (only non-secret values).
Do not paraphrase the fetch/extract/exec sequence.

Handle the response:

- `202` -> parse `{ response: uuid, warning }`. Persist the uuid immediately, transition `launching -> booting`.
- `202` with a non-empty `warning` -> the volume failed to attach. Follow the volume-warning policy in `bootstrap.md` §3b.
- `402`/`403`/`422` -> terminal, transition to `error` with the mapped reason.
- `429`/`5xx`/timeout -> back off per section 2.3; before retrying after a timeout, reconcile with `GET /instance`.

### 4.5 Poll to ready, open the tunnel, wait for ComfyUI health

Poll `GET /instance/{uuid}` (there are no webhooks) until all hold:

1. `os_booted === true` and `active === true`;
2. `ip` is populated;
3. SSH is reachable;
4. the single `comfyui` reverse tunnel is established (`control/src/remote/tunnel.ts`); the provisioner opens it before the health check and fails the launch to `error` if it cannot be opened;
5. `host/status.sh --json` reports the host ready and the single `comfy` model healthy.

The poll ceilings are fixed: 240 s for boot and health, and 300 s for SSH reachability.
While the host is not ready, the provisioner also recovers a `comfy` container whose health is `down` by invoking `host/up.sh comfy` once per observed failure.
`host/bootstrap.sh` goes directly from container health to host ready.

On success, transition `booting -> ready`.
On boot/SSH timeout, follow section 8.

## 5. Availability and pricing UX

The control plane fetches `GET /gpu-inventory` when it needs availability or price data: the launch path, the prerequisites probe, and the instance availability/price routes. It does not poll on a timer.

- **Availability**: show `capacity_available` and, when present, `regions_with_capacity_available` for the fixed `gpu_1x_h200_nvl` product. If the product is absent from the inventory, show "not offered".
- **Price**: show `price_cents_per_hour` for the fixed product (and `final_price_hr` from a live instance when one exists). The H200 NVL 1x reference price is $3.62/hr (362 cents/hr) for a SKU with 141 GB VRAM, 16 vCPU, 180 GB RAM, and a 750 GB local disk.
- **Balance and spend**: show the account balance when available and the accrued session spend; there is no remaining-runtime estimate.

The Launch control is not disabled by capacity, image, or prerequisite state. Launch and prerequisite failures are reported by the backend and surfaced in the instance status and prerequisite panels rather than by disabling the button.

## 6. Billing and cost

There is no balance endpoint; the only account endpoint is `GET /account/billing`, whose schema is recharge settings only.
All balance reads go through `BillingClient.balance()`, which returns `{ status: "unavailable", reason }`; the UI degrades rather than fails.

Massed bills per minute, from launch acceptance (`202`) to terminate confirmation, including boot time.
The control plane records `launchedAt` and `terminatedAt` and computes:

```text
billedMinutes = ceil((terminatedAt ?? now) - launchedAt) / 60s)
accruedCents  = billedMinutes * price_cents_per_hour / 60
```

`price_cents_per_hour` is captured at launch from the inventory and stored with the session, so a later price change does not rewrite history.
The watchdog does not depend on balance: idle teardown is time/activity based, so an unavailable balance never blocks teardown.

Persistent storage is billed separately at $0.085/GB-month whether or not an instance is attached; full detail lives in `storage.md`.

## 7. Watchdog and idle teardown

`control/src/provisioner/watchdog.ts` owns the instance state machine and the idle policy.

### 7.1 Activity signals

The watchdog tracks a global `lastActivityAt` and a per-user `lastActivityAt`.
Activity is recorded by selected authenticated touch points:

- login and password changes;
- instance launch, restart, and terminate operations;
- queue submissions, reorders, and bumps;
- job submit and requeue;
- output downloads;
- proxied ComfyUI HTTP and WebSocket traffic.

A running job always counts as activity.
`lastActivityAt` is the maximum over these signals.

### 7.2 Thresholds and escalating reminders

- `watchdog.reminderMinutes` -- the fixed reminder offsets `[15, 10, 5]` minutes of idle. The list is strictly descending and every entry is less than `idleMinutes`.
- `watchdog.idleMinutes` -- the fixed idle time of `20` minutes at which auto-teardown begins.
- `provision.teardownTimeoutSec` -- the fixed 600 s maximum time to let an in-flight job finish during the drain, also used as the SSH timeout for each host teardown and status invocation.

These are code constants, not runtime settings.

A queue submission, API call, or download resets `lastActivityAt` and clears pending reminders.

### 7.3 Auto-teardown sequence

1. **Freeze admission.** Acquire the shared exclusive gate that the dispatcher consults through `instance.exclusive()`, so no new job starts; hold it for the whole teardown. Auto-teardown re-checks queue depth and any `running` job before the first host teardown attempt; if work is already admitted, abort, release the gate, and do not terminate. Manual terminate bypasses only the queued-jobs check: a queued job is left for the next instance, but a `running` job is never killed.
2. **Drain.** For manual terminate, wait for the in-flight `running` job to reach a terminal state, bounded by the fixed 600 s teardown timeout. If the drain times out, release the gate and return the typed `drain-timeout` outcome; no host teardown or terminate is attempted. Auto-teardown already aborts while any work exists.
3. **Hand off to the host teardown.** Invoke `host/teardown.sh` over SSH by absolute remote path. It stops the ComfyUI container gracefully, copies outputs, runs `sync /persistent/comfy-artifacts`, and writes the completion marker last. It exits non-zero when the copy, sync, or marker fails, or when the volume is unmounted with pending outputs, so an incomplete teardown is a retryable failure. The authoritative on-host sequence is `bootstrap.md` §6. Do not use `host/down.sh` for teardown.
4. **Verify the durable marker, then terminate.** After `teardown.sh` exits 0, read `status.sh --json` and check `host.volume.synced_at`. Only a confirmed sync is reported as a clean teardown. If the volume is mounted but `synced_at` is absent, emit an `instance.teardown { synced: false, detail }` SSE event, log the partial outcome, and still terminate. Termination calls `POST /instance/terminate` with `{ instanceUuids: [uuid] }`.
5. **Confirm.** Poll `GET /instance/{uuid}` until it is gone (`404` or `active === false`). Record `terminatedAt` and finalize the cost record.
6. **Mark `terminated`.** If any step fails, follow section 8 and remain `tearing-down`, never silently orphaned.

### 7.4 State machine

| State | Meaning |
|---|---|
| `absent` | No `instances` row exists. The steady state. |
| `launching` | Launch requested; no uuid yet, or capacity wait. |
| `booting` | uuid known; booting/SSH/tunnel/health pending. |
| `ready` | Booted, tunneled, healthy, within the idle window, no job running. |
| `busy` | A job is executing (global concurrency 1). Derived, not persisted. |
| `idle` | No job and idle >= `reminderMinutes[0]`; teardown pending. Derived, not persisted. |
| `tearing-down` | Admission frozen; drain/teardown/terminate in progress. |
| `terminated` | Terminate confirmed; the row is retained for history. |
| `error` | A provisioning or teardown step failed terminally and needs attention. |

Only `launching | booting | ready | tearing-down | terminated | error` are persisted in `instances.status`.
`absent` means no row; `busy` and `idle` are derived from the queue/running-job state and `instances.idle_since`, never persisted.

```text
absent       -> launching      launch requested
launching    -> booting        202 with uuid
launching    -> launching      capacity unavailable, or 429 backoff
launching    -> error          402 | 403 | 422 terminal
booting      -> ready          os_booted && active && ssh && comfyui tunnel && comfy healthy
booting      -> error          boot/SSH timeout, or out-of-band terminate
ready        -> busy           job claimed
ready        -> idle           idle >= reminderMinutes[0]
busy         -> ready          job finished, queue empty
busy         -> busy           next job claimed
idle         -> ready          new activity
idle         -> tearing-down   idle >= idleMinutes, or manual teardown
ready|busy   -> tearing-down   manual teardown / shutdown
tearing-down -> terminated     terminate confirmed
terminated   -> absent         row pruned after history retention
tearing-down -> tearing-down   terminate retry (backoff)
tearing-down -> error          teardown exceeded retry budget
error        -> tearing-down   operator retry / cleanup
error        -> terminated     instance confirmed gone
```

## 8. Failure modes

- **Launch `402` (billing not configured).** Terminal, no retry. Transition `error`; the UI links the operator to the Massed billing console.
- **Launch `403` (scope/permission/beta).** Terminal. Report the missing prerequisite and transition to `error`.
- **Launch `409`.** The documented launch `409` is a volume conflict. The control plane also reconciles with `GET /instance`: if an instance it owns already exists, it adopts it; if the instance is foreign, it transitions `error` and requires operator action. It never terminates an instance it does not own.
- **Launch `422` (validation).** Terminal. Log the offending field and transition `error`.
- **Launch `202` with a volume warning.** Follow the volume-warning policy in `bootstrap.md` §3b.
- **Instance never boots.** Poll ceiling reached without `os_booted && active`. Attempt one `POST /instance/restart`; if the second ceiling is also reached, terminate and transition `error`.
- **SSH unreachable.** Retry the SSH/tunnel handshake with backoff until the fixed 300 s SSH timeout; then treat as never-booted (restart once, then terminate + `error`).
- **ComfyUI unhealthy after boot.** `status.sh` reports the `comfy` row; the provisioner invokes `host/up.sh comfy` once per observed down transition while waiting for readiness.
- **Instance terminated out-of-band.** `GET /instance/{uuid}` returns `404` or `active === false` while not `tearing-down`. Transition `error` (or `terminated` if a teardown was in flight), finalize the cost record, and alert.
- **Teardown failure.** `terminate` is retried with up to five attempts and exponential backoff (not bounded by the 600 s teardown timeout). The 600 s timeout bounds the manual pre-teardown drain and each host teardown/status SSH call. A persisted `tearing-down` record is retried by the watchdog on its ticks and by the boot refresh. Never mark the instance gone until Massed confirms it; billing stops only on confirmed termination.

## 9. Security notes

- The Massed API token and SSH private key live only on the control plane. They are supplied by an admin through the UI and stored as mode-`0600` files under the fixed `/secrets` directory; they are read at use-time, never persisted to the database, never logged, and never returned by any API.
- `MassedInstance.password` is returned by `GET /instance/{uuid}`. It is redacted before logging, SSE emission, and API responses; SSH key auth is preferred.
- The instance is never publicly exposed: the control plane keeps the only SSH and reverse-tunnel connections, and all user traffic is proxied.
- Error bodies from Massed are redacted of credential-shaped fields before they reach logs or the UI.
- `validateToken()` reports validity and, when available, scope, never the token. The live endpoint returns only `{message}`, so scope is normally unknown.

## 10. Config keys

The config schema is single-sourced in `architecture.md` §10.
Only four runtime settings are operator-editable: `web.publicOrigin`, `massed.imageId`, `massed.imageName`, and `massed.sshKeyName`.
`massed.imageName` / `massed.imageId` have no default because the control plane must not guess an image.

Everything provisioning needs is a fixed code constant:

- Massed: base URL `https://vm.massedcompute.com/api/v1`, region `any`, product `gpu_1x_h200_nvl`, volume `comfy-artifacts`, instance name prefix `comfy-control`, launch timeout 300 s.
- Provisioning: boot timeout 240 s, SSH timeout 300 s, teardown timeout 600 s.
- Watchdog: idle 20 minutes, reminders `[15, 10, 5]`, poll 30 s.
- Storage: persistent mount parent `/persistent`.
- SSH: user `root`, port 22, no known-hosts file, connect timeout 20 s, keepalive 15 s, `comfyui` tunnel port 8188.
- Host: payload directory `/opt/massed`, with the bootstrap, up, teardown, and status script names.
- Security: 5 login attempts and a 15-minute lockout.
