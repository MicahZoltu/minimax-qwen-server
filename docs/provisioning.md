# Provisioning contract

This file is authoritative for the Massed Compute integration and the lifecycle of the transient H200 NVL instance.
The implementation lives in `control/src/provisioner/` and `control/src/massed/`; code and this document must agree, and any disagreement is a bug in one of the two.
Update this file in the same change as the code.

Related documents:

- `./bootstrap.md` — the on-instance bootstrap and teardown scripts (`host/bootstrap.sh`, `host/up.sh`, `host/down.sh`, `host/teardown.sh`, `host/status.sh`, `host/warmup.sh`, `host/env.sh`). This document defines *when* those scripts run and with what inputs; it does not redefine their contents.
- `./storage.md` — the Massed persistent-volume lifecycle, mount semantics, sync discipline, and pricing. This document only references volume ids and the attach warning.
- `./queue.md` — the persistent work queue, admission, and the per-model adapters that hand jobs to the instance.
- `./architecture.md` — the control-plane component map, identity, tunnels, and artifact distribution.

## 1. Scope and source of truth

This document owns:

- the `MassedClient` boundary to `https://vm.massedcompute.com/api/v1`;
- account prerequisites;
- the launch sequence and instance readiness detection;
- availability/pricing presentation;
- cost accounting for the running instance;
- the watchdog, idle teardown, and the instance state machine;
- failure handling and retry policy for every provisioning call.

It does **not** own: the volume filesystem semantics (`storage.md`), what runs inside the instance (`bootstrap.md`), job scheduling (`queue.md`), or the config schema and env-var table (`architecture.md` §10 and §5).

## 2. `MassedClient`

`MassedClient` is the **only** module that speaks to the Massed instance/account API (inventory, images, instances, launch/restart/terminate, ssh-keys, and token validation).
It lives in `control/src/massed/client.ts` with wire types in `control/src/massed/types.ts`.
It is injected into the provisioner (`control/src/provisioner/instance.ts`) and the watchdog, so tests exercise the provisioner against a `MockMassedClient` with no network and no GPU (see `control/test/`).
The Massed storage-volume endpoints belong to `VolumeStore` and billing belongs to `BillingClient`.

### 2.1 Interface

The `MassedClient` and `BillingClient` interfaces are defined once in `architecture.md` §9 and are not restated here. `MassedClient` covers inventory, images, instances, launch/restart/terminate, ssh-keys, and token validation only; storage-volume methods live on `VolumeStore` and billing lives on `BillingClient`.

`BillingClient.balance()` returns `{ status: "unavailable", reason }`, and the UI degrades accordingly (section 6).

A factory wires the real client:

```ts
function createMassedClient(config: MassedConfig, logger: Logger): MassedClient
```

### 2.2 Wire types (from the live Massed API)

Field names below are the **wire** names exactly as returned by the live API, including the envelope keys (`gpu_inventory`, `images`, `runningInstances`, `runningInstance`, `sshKeys`, `sshKey`, `storageVolumes`, `storageVolume`), the snake_case response fields, and the camelCase launch request.
The client maps these to the internal camelCase types (`GpuSku`, `VmImage`, `MassedInstance`, `LaunchSpec`, `SshKey`, `Volume`) defined in `architecture.md` §9; nothing else sees the wire shape.
`GET /instance` is documented as retrieving the list of all running instances, returned under `runningInstances`, and `GET /instance/{uuid}` returns one under `runningInstance`; the client also tolerates a bare shape where cheap.

```ts
type GpuInventoryWire = { gpu_inventory: Record<string, {
	instance_type: {
		name: string
		description: string
		price_cents_per_hour: number
		specs: GpuSpecsWire
	}
	regions_with_capacity_available?: Array<string | { name: string; description?: string }>
	capacity_available: number
}> }

interface GpuSpecsWire {
	vcpu_count: number
	memory_gib: number
	storage_gb: number
}

type ImagesWire = { images: VmImageWire[] }

interface VmImageWire {
	vm_image_id: number
	vm_image_name: string
	vm_image_description?: string
}

type InstanceListWire = { runningInstances: MassedInstanceWire[] }
type InstanceGetWire = { runningInstance: MassedInstanceWire | null }

interface MassedInstanceWire {
	uuid: string
	name: string
	ip: string | null
	username: string
	password: string | number | null
	status: string
	os_booted: boolean | number
	active: boolean | number
	command_startup: string
	image: string | { id?: number; name?: string; description?: string }
	product: {
		name: string
		price_hr: number | string
		final_price_hr: number | string
	} | null
}

interface LaunchSpecWire {
	imageId: number
	productName: string
	regionName: string
	instanceName?: string
	coupon?: string
	command?: string
	sshKeys?: string[]
	volumeIds?: string[]
}

interface LaunchResponseWire {
	response: string
	warning?: string
}

type SshKeyListWire = { sshKeys: SshKeyWire[] }
type SshKeyCreateWire = { sshKey: { id: string; name: string } }

interface SshKeyWire {
	id: string
	name: string
	public_key?: string
}

interface NewSshKeyWire {
	name: string
	publicKey: string
}

interface TokenValidationWire {
	message?: string
}

interface BillingInfoWire {
	billingMethod?: string
	rechargeThresholdCents?: number
	rechargeThreshold?: number
	rechargeAmountCents?: number
	rechargeAmount?: number
}

type StorageVolumeListWire = { storageVolumes: StorageVolumeWire[] }
type StorageVolumeCreateWire = { storageVolume: StorageVolumeWire; warning?: string }
```

The `*Wire` names are wire shapes only; the internal camelCase types (`GpuSku`, `VmImage`, `MassedInstance`, `LaunchSpec`, `SshKey`) are defined in `architecture.md` §9.

The launch result (`{ uuid, warning? }`), the balance result (`{ status: "available"; cents } | { status: "unavailable"; reason }`), and the token validation result (`{ valid, scope }`) are internal shapes defined in `architecture.md` §9, not wire types.

`volumeIds` carries at most eight ids (documented cap). `sshKeys` carries key **names** as registered with Massed, not public-key bodies (inferred from `{name, publicKey}` registration).
The SSH key **list** returns `public_key`, while the create response returns only `{id, name}`; the client fills the `publicKey` from the value it submitted.
The inventory carries only `vcpu_count`/`memory_gib`/`storage_gb` (no GPU model or VRAM), so `GpuSku.specs.gpu`/`vramGb` are optional and left unset. `GET /account/billing` returns recharge settings directly, with no `recharge` wrapper and no balance. `POST /account/token/validation` returns only `{message}` and no scope, so a read-only token cannot be distinguished from a full-access one — `scope` is `"unknown"` unless the response happens to carry it.

### 2.3 Transport, auth, base URL

- Base URL comes from the runtime `massed.baseUrl`; the default is the documented `https://vm.massedcompute.com/api/v1`. No path is hard-coded elsewhere. It is read per request, so an admin edit applies without a restart.
- Every request sets `Authorization: Bearer <token>` and `Accept: application/json`; mutating requests set `Content-Type: application/json`.
- The token is read at use-time from the UI-supplied secret (`<CONTROL_SECRETS_DIR>/massed.token`) via the settings provider. It is a secret: it is never logged, never returned by the control-plane API, and never written to the database (section 9).
- Requests carry an `AbortSignal` and a fixed per-request timeout. A timeout is treated as a retryable transport error, not a terminal API error.

### 2.4 Error taxonomy

All failures are instances of the `MassedError` hierarchy (`control/src/massed/types.ts`).
Transport failures are `MassedTransportError` (retryable), with `MassedTimeoutError` a subclass.
HTTP failures are `MassedApiError`, carrying `status`, `code`, `message`, and the raw body (redacted), and are further subclassed by status so callers can branch without inspecting `status`:

- `MassedAuthError` (401), `MassedBillingError` (402), `MassedPermissionError` (403), `MassedNotFoundError` (404), `MassedConflictError` (409), `MassedValidationError` (422), `MassedRateLimitError` (429), and `MassedUnavailableError` (`5xx`; the spec documents only `503`).

`MassedApiError.retryable` is `true` only for `429` and `5xx`; transport errors are always retryable. `getInstance` maps `MassedNotFoundError` to `null` (instance gone); the provisioner treats a bare `MassedNotFoundError` from a boot poll the same way while continuing to poll through transport/timeout errors.
Behaviour is driven by status:

| Status | Documented meaning | Action |
|--------|--------------------|--------|
| `401` | Not in the OpenAPI spec; the MCP troubleshooting prose describes it as an API token that was incomplete or trimmed when copied. | Terminal. Surface the token problem (section 3). |
| `402` | Not in the OpenAPI spec; the MCP troubleshooting prose documents it on launch as billing not configured. | Terminal. Do not retry. Surface an operator action (configure billing in the Massed console). |
| `403` | `forbidden`: the account lacks Persistent Storage, the API key is read-only, it lacks the **Manage persistent storage** permission, or it cannot manage the storage's instance group. Documented on the storage endpoints and the launch `volumeIds` path. | Terminal for that call. Surface which prerequisite is missing (section 3). |
| `404` | `not_found`: an id the account cannot see. Documented on the storage endpoints and the launch `volumeIds` path; not documented on the instance or image endpoints. | Terminal for that call; for `getInstance` it maps to `null` (instance gone). |
| `409` | `conflict`: a storage is not `active`, or a storage is still attached. Documented on the storage endpoints and the launch `volumeIds` path. | Terminal, except launch reconciles defensively by adopting/terminating (section 8). |
| `422` | `validation_error`: a malformed body or field. Documented on the storage endpoints and the launch `volumeIds` path. | Terminal. Log the offending field; do not retry. |
| `429` | Rate limited. | Retry with exponential backoff + jitter (below). |
| `503` | `upstream_error`: Persistent Storage unavailable. Documented on the storage endpoints and the launch `volumeIds` path. | Retry with exponential backoff + jitter. |
| network / timeout | Transport failure | Retry with exponential backoff + jitter. |

The spec documents no generic `5xx`; `503` is the only documented server error, and only on the storage endpoints and the launch `volumeIds` path.
Terminate and restart document only `202`; no error codes are documented for them.

### 2.5 Retry and backoff policy

Retries apply only to `429`, `5xx`, and transport/timeout errors.
Everything else fails fast.

- Exponential backoff: `delay = min(60s, 1s * 2^attempt)` plus full jitter in `[0, delay]`, capped at a fixed attempt count.
- `Retry-After` on a `429` overrides the computed delay when present (not documented for this API; the header is standard).
- Idempotency: `GET` calls are always safe to retry. `terminate` and `restart` are retried because they act on a fixed uuid set and are safe to repeat. `launch` is **never** retried on timeout blindly — a timed-out launch may have created an instance, so the provisioner first reconciles with `GET /instance` (section 8) before deciding to retry.
- Every retry and terminal failure is emitted to the structured logger with the method, path, status, attempt, and delay; never with the token or password.

## 3. Account prerequisites

Before the control plane may launch, an operator must satisfy, in the Massed console (all of these are one-time, per account):

1. **Billing configured.** Avoids launch `402`. `GET /account/billing` returns recharge settings only, so it cannot prove funds are available; it confirms that billing is configured, not that the account is funded.
2. **Full-access API token.** Read-only tokens can list but cannot launch or manage storage. The launch path requires full-access.
3. **"Manage persistent storage" permission and beta enrollment.** Required to create or delete storage volumes (`storage.md`); without it, volume provisioning returns `403`. A launch may still proceed without a volume, but the volume-warning policy in `bootstrap.md` §3b applies: if **any** configured `ArtifactSource` is `massed-persistent` and the volume is not mounted, `bootstrap.sh` stops with exit `20`, the control plane marks the instance `error`, and the idle watchdog tears it down; only when all sources are non-persistent does the launch continue degraded (section 4.1).
4. **The named SSH key registered** via `POST /ssh-keys`, with the name set in the runtime `massed.sshKeyName`, and the matching private key supplied by an admin through the UI (`PUT /api/settings/secrets/sshPrivateKey`; stored at `<CONTROL_SECRETS_DIR>/ssh_key`, mode `0600`). The launch supplies that key name; the control plane holds the private half only and never falls back to an arbitrary account key.

The Massed API token is likewise supplied through the UI (`PUT /api/settings/secrets/massedToken`) and read at use-time; it is not an environment variable or a Docker secret.

Startup performs a non-fatal prerequisite probe: `validateToken()` + `inventory()` + `images()` + `listSshKeys()`.
A failure is recorded as a provisioning-blocking status in the UI, not a crash, so the control plane can still serve the queue and display why it cannot launch.
The probe is re-run on demand at `POST /api/prerequisites` and automatically after any settings or secret write, so entering a token/SSH key/HF token in the UI refreshes the report without a restart.

## 4. Launch sequence

`control/src/provisioner/instance.ts` runs these steps in order.
Every step is resumable: a control-plane restart mid-launch reconciles from persisted state and `GET /instance` rather than relaunching blindly.

### 4.1 Ensure volume

Resolve the persistent volume named `massed.volumeName` through `VolumeStore` (see `storage.md` for create/delete, the `409`-while-attached rule, and the fact that attach/detach is website-only).
The volume id is passed as `volumeIds: [id]`.

The volume-warning policy is single-sourced in `bootstrap.md` §3b.
In short: if any configured `ArtifactSource` is `massed-persistent` and the volume did not mount, `bootstrap.sh` stops with exit `20`; the control plane marks the instance `error` and alerts the operator, and the idle watchdog tears the instance down.
There is **no auto-relaunch loop**: `ensureInstance()` returns the live `error` record instead of launching again until teardown confirms the instance is gone.
Otherwise (all sources non-persistent) the launch continues degraded: the control plane sets `instances.degraded = 1` and the volume is used only for best-effort outputs.
A launch `warning` (volume failed to attach) follows the same policy.

### 4.2 Resolve product and image

- Refresh `inventory()`; select the entry whose `instance_type.name` equals `massed.productName` (confirmed `gpu_1x_h200_nvl` for the H200 NVL 1x SKU). Confirm `capacity_available` before launching; if false, remain in `launching` and surface a wait state (section 5).
- Resolve `imageId` by matching `massed.imageName` against `images()` (`vm_image_name`). If `massed.imageName` is null, the operator must pin one; the control plane does not guess an image. The operator's account image is `Ubuntu Server 24.04` (`vm_image_id` 184), documented in `settings.example.json`, but there is no built-in image default.
- Record `price_cents_per_hour` from the inventory entry for cost accounting.

### 4.3 Choose SSH key and build `command`

- Use the SSH key **named by** the runtime `massed.sshKeyName` and registered with Massed; fail with a prerequisite error if the name is unset or is not in the account's key list. There is no `keys[0]` fallback: selecting an arbitrary key would silently launch an instance the control plane cannot reach. The private half is the UI-supplied secret (`<CONTROL_SECRETS_DIR>/ssh_key`, `architecture.md` §5).
- Set `command` to the one-line `curl | bash` from `bootstrap.md` §2. The instance makes an **outbound HTTPS** fetch of the host payload tarball from the control-plane origin and runs `bootstrap.sh`; no SSH tunnel exists at that point, so the fetch does not go over the reverse tunnel. Massed offers no cloud-init, so this single string is the entire boot hook.
- Carry the **non-secret** bootstrap parameters inline as environment assignments: `MASSED_CP_URL`, `HOST_SESSION_ID`, `VOLUME_NAME`, `WORK_DIR`, the artifact selectors `MODELS_SOURCE`/`IMAGE_SOURCE`, and `ARTIFACT_BASE_URL` (`<publicOrigin>/artifacts`). The payload fetch carries `Authorization: Bearer $HOST_LAUNCH_TOKEN`; there is no TLS bypass.
- **Never embed `HF_TOKEN`** (or any other secret) in the `command`: it is stored by Massed. Instead the command carries a short-lived, per-launch capability token (`HOST_LAUNCH_TOKEN`) issued by `src/launch-secrets.ts`; `bootstrap.sh` exchanges it at the tokenized `GET /host/secrets` endpoint (`architecture.md` §7) for the runtime secrets, which are held only in memory and never logged or written to the status JSON.

### 4.4 Launch

`POST /instance/launch` with:

```jsonc
{
	"imageId": 0,
	"productName": "gpu_1x_h200_nvl",
	"regionName": "any",
	"instanceName": "h3-control-<short-id>",
	"command": "VOLUME_NAME='h3-artifacts' WORK_DIR='/scratch' MODELS_SOURCE='hf-download' IMAGE_SOURCE='control-server' ARTIFACT_BASE_URL='https://CONTROL_HOST/artifacts' MASSED_CP_URL='https://CONTROL_HOST' HOST_SESSION_ID='<session-id>' HOST_LAUNCH_TOKEN='<short-lived-token>' bash -lc 'set -euo pipefail; curl -fsSL -H \"Authorization: Bearer $HOST_LAUNCH_TOKEN\" \"$MASSED_CP_URL/host/payload.tar.gz\" -o /tmp/host-payload.tar.gz; mkdir -p '\"'\"'/opt/massed'\"'\"'; tar -xzf /tmp/host-payload.tar.gz -C '\"'\"'/opt/massed'\"'\"'; exec bash '\"'\"'/opt/massed/host/bootstrap.sh'\"'\"''",
	"sshKeys": ["<registered-key-name>"],
	"volumeIds": ["<volume-id>"]
}
```

The `command` shape is exactly `bootstrap.md` §2's; the env assignments are built from the validated settings (only non-secret values), and the launch token is short-lived.
Do not paraphrase the fetch/extract/exec sequence.

Handle the response:

- `202` -> parse `{ response: uuid, warning }`. Persist the uuid immediately, transition `launching -> booting`.
- `202` **with a non-empty `warning`** -> the volume failed to attach (the documented warning case). Follow the volume-warning policy single-sourced in `bootstrap.md` §3b: if any `ArtifactSource` is `massed-persistent`, the host stops with `20`, the control plane marks the instance `error` and alerts the operator, and the idle watchdog tears the instance down (no auto-relaunch loop); otherwise the launch continues degraded with `instances.degraded = 1`.
- `402`/`403`/`422` -> terminal, transition to `error` with the mapped reason.
- `429`/`5xx`/timeout -> backoff per section 2.5; before retrying after a timeout, reconcile with `GET /instance` (section 8).

### 4.5 Poll to ready and wait for SSH

Poll `GET /instance/{uuid}` (there are no webhooks) until **all** hold:

1. `os_booted === true` and `active === true`;
2. `ip` is populated;
3. SSH is reachable;
4. the reverse tunnels `h3`, `qwen`, and `comfyui` are established (`control/src/remote/ssh.ts`, `tunnel.ts`); the provisioner opens each named tunnel through the injected `Tunnel` **before** the health check and fails the launch to `error` if any tunnel cannot be opened;
5. the instance reports healthy via `host/status.sh --guard` (`bootstrap.md`).

The poll ceiling comes from `provision.bootTimeoutSec` and `provision.sshTimeoutSec` (`architecture.md` §10).
On success, transition `booting -> ready`.
On boot/SSH timeout, follow section 8.

Measured on a `cpu_mini_amd_epyc` instance: the OS booted 72 s after launch and the Massed API reported the instance ready 108 s after launch, and `terminate` was confirmed gone 8 s after the request.
These are instance-provisioning times, before the host payload bootstrap.

## 5. Availability and pricing UX

The control plane polls `GET /gpu-inventory` on a timer (`massed.inventoryPollSec`) and caches the result for the UI and the launch path.

- **Availability**: show `capacity_available` and, when present, `regions_with_capacity_available` for the configured product. If the product is absent from the inventory, show "not offered".
- **Price**: show `price_cents_per_hour` for the configured product (and `final_price_hr` from a live instance when one exists). The H200 NVL 1x reference price is $3.62/hr (362 cents/hr) for a SKU with 141 GB VRAM, 16 vCPU, 180 GB RAM, and a 750 GB local disk.
- **Estimated runtime from balance**: when `balance()` is available, the UI shows `floor(balance_cents / (price_cents_per_hour / 60))` minutes of runtime remaining at the current price. When balance is unavailable, it shows the price and accrued session spend instead, with "runtime remaining: unknown" (section 6).

The launch button is disabled unless `capacity_available` is true, an image and product resolve, and prerequisites pass.

## 6. Billing and cost

There is **no balance endpoint**; the only account endpoint is `GET /account/billing`, whose schema is recharge settings only (`billingMethod`, `rechargeThresholdCents`/`rechargeThreshold`, `rechargeAmountCents`/`rechargeAmount`). A balance exists only on the website, not the API.
All balance reads go through `BillingClient.balance()`, which returns `{ status: "unavailable", reason }`.
The UI degrades rather than fails.

### 6.1 Accrued session spend

Massed bills **per minute**, from launch acceptance (`202`) to terminate confirmation, including the 90 s–4 min boot time.
The control plane records `launchedAt` and `terminatedAt` and computes:

```
billedMinutes = ceil((terminatedAt ?? now) - launchedAt) / 60s)
accruedCents  = billedMinutes * price_cents_per_hour / 60
```

`price_cents_per_hour` is captured at launch from the inventory and stored with the session, so a later price change does not rewrite history.

### 6.2 Runtime remaining

```
remainingMinutes = floor(balance_cents / (price_cents_per_hour / 60))
```

When `balance()` is unavailable, `remainingMinutes` is `null` and the UI shows accrued spend plus price only.
The watchdog (section 7) does **not** depend on balance: idle teardown is time/activity based, so an unavailable balance never blocks teardown.

### 6.3 H200 NVL 1x cost example

At 362 cents/hr the per-minute rate is 6.0333 cents:

| Session length | Billed minutes | Cost |
|----------------|----------------|------|
| 1 minute | 1 | $0.06 |
| 30 minutes | 30 | $1.81 |
| 1 hour | 60 | $3.62 |
| 2 h 13 m | 133 | $8.02 |
| 24 hours | 1440 | $86.88 |

Persistent storage is billed separately at $0.085/GB-month whether or not an instance is attached, with free uploads and a download allowance of 3x average stored GB/month; full detail lives in `storage.md` and is not duplicated here.

## 7. Watchdog and idle teardown

`control/src/provisioner/watchdog.ts` owns the instance state machine and the idle policy.

### 7.1 Activity signals

The watchdog tracks a global `lastActivityAt` and a per-user `lastActivityAt`.
Activity is any of:

- a queue submission — a new entry **or** a reorder (both are activity; a reorder is not exempt);
- an authenticated control-plane API call;
- tool/ComfyUI traffic proxied through the control plane;
- an artifact or output download.

A running job always counts as activity: while the queue has an executing job the instance is derived `busy` and is never torn down. `lastActivityAt` is the maximum over these signals. `queue-reorder` is a member of the `activity.kind` enum (`architecture.md` §8).

### 7.2 Thresholds and escalating reminders

All thresholds are configurable (section 10):

- `watchdog.reminderMinutes` — offsets at which the UI raises an escalating reminder (default `[15, 10, 5]` minutes of idle). The list is strictly descending and every entry is less than `idleMinutes`, validated at startup (`architecture.md` §10). Each reminder is delivered as a `watchdog.reminder` SSE event to all connected users and names the time until teardown.
- `watchdog.idleMinutes` — idle time at which auto-teardown begins (default `20`).
- `provision.teardownTimeoutSec` — maximum time to let an in-flight job finish during the drain before teardown proceeds; also used as the SSH timeout for each host teardown and status invocation.

All thresholds live in `architecture.md` §10.

A queue submission, API call, or download resets `lastActivityAt` and clears pending reminders.

### 7.3 Auto-teardown sequence

1. **Freeze admission.** Acquire the shared exclusive gate (`ExclusiveGate`/`TeardownGate`) that the dispatcher already consults through `instance.exclusive()`, so no new job starts; the gate is held for the whole teardown and released afterwards. Auto-teardown re-checks queue depth and any `running` job only before the first host teardown attempt; if work is already admitted, it aborts, releases the gate, and does not terminate. Manual terminate (`force`) bypasses only the queued-jobs check: a queued job is left for the next instance, but a `running` job is never killed.
2. **Drain.** For manual terminate, wait for the in-flight `running` job to reach a terminal state, bounded by `provision.teardownTimeoutSec`, before proceeding to host teardown. If the drain times out, release the gate and return the typed `drain-timeout` outcome; no host teardown or terminate is attempted, and `POST /api/instance/terminate` reports the conflict with the timeout detail. Auto-teardown already aborts while any work exists, so it reaches this step only when the queue is empty and no job is running. The queue persists across the teardown, so unstarted jobs survive for the next instance.
3. **Hand off to the host teardown.** Invoke `host/teardown.sh` over SSH (by absolute remote path). It sets the host phase to `draining`, stops containers gracefully, copies outputs, runs `sync /persistent/<name>`, and writes the completion marker **last**, deleting the local source only after the marker is confirmed (the authoritative on-host sequence is `bootstrap.md` §6). It exits **non-zero when the copy, sync, or completion marker fails, or when the volume is unmounted with pending outputs**, so an incomplete teardown is a retryable failure rather than a silent success; `phase: torn_down` and `host.volume.synced_at` are set only on a clean teardown. Do **not** use `host/down.sh` for teardown: `down.sh` stops containers only and performs no copy and no sync. Once the first host teardown attempt has begun, the control plane does not abort for newly admitted work: containers may already be stopped, so aborting would leave a non-serving instance billing forever. Any queued job persists and runs on the next provision. The same rule applies to retries after a failed host teardown attempt.
4. **Verify the durable marker, then terminate.** After `teardown.sh` exits `0`, read `status.sh --json` and check `host.volume.synced_at` (and, when present, the absence of `.incomplete`). Only a confirmed sync is reported as a clean teardown. If the volume is mounted but `synced_at` is absent, the control plane emits an `instance.teardown { synced: false, detail }` SSE event, logs the partial outcome, and **still terminates** (outputs are regenerable, and an unconfirmed sync must not keep the per-minute instance alive). Termination calls `POST /instance/terminate` with `{ instanceUuids: [uuid] }`. Massed has no stop and no platform idle-shutdown, so terminate is the only way to stop billing.
5. **Confirm.** Poll `GET /instance/{uuid}` until it is gone (`404` or `active === false`). Record `terminatedAt` and finalize the cost record.
6. **Mark `terminated`.** If any step fails, follow section 8 (teardown retry) and remain `tearing-down`, never silently orphaned. A persisted `tearing-down` record is retried by the watchdog on its ticks (and by the boot refresh) with `POST /instance/terminate` and backoff; host teardown is not re-run for a terminate-only retry, and the record becomes `terminated` only after Massed confirms the instance is gone.

### 7.4 State machine

| State | Meaning |
|-------|---------|
| `absent` | No `instances` row exists. The steady state. |
| `launching` | Launch requested; no uuid yet, or `429`/capacity wait. |
| `booting` | uuid known; booting/SSH/tunnel/health pending. |
| `ready` | Booted, tunneled, healthy, within the idle window, no job running. |
| `busy` | A job is executing (global concurrency 1). |
| `idle` | No job and `now - lastActivityAt >= reminderMinutes[0]`; teardown pending. |
| `tearing-down` | Admission frozen; drain/teardown/terminate in progress. |
| `terminated` | Terminate confirmed; the row is retained for history. |
| `error` | A provisioning or teardown step failed terminally and needs attention. |

Only `launching | booting | ready | tearing-down | terminated | error` are persisted in `instances.status` (`architecture.md` §8). `absent` means no row; `busy` and `idle` are **derived** from the queue/running-job state and `instances.idle_since`, never persisted.

Transitions:

```
absent       -> launching      launch requested
launching    -> booting        202 with uuid
launching    -> launching      capacity_available false, or 429 backoff
launching    -> error          402 | 403 | 422 terminal
booting      -> ready          os_booted && active && ssh && guard ok
booting      -> error          boot/SSH timeout, or out-of-band terminate
ready        -> busy           job claimed
ready        -> idle           idle >= reminderMinutes[0]
busy         -> ready          job finished, queue empty
busy         -> busy           next job claimed (still one at a time)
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

- **Launch `402` (billing not configured).** Terminal, no retry. Transition `error`; the UI links the operator to the Massed billing console. Not a code defect.
- **Launch `403` (scope/permission/beta).** Terminal. Report the missing prerequisite (read-only token, no storage permission, beta disabled) and leave the instance `absent`.
- **Launch `409`.** The documented launch `409` is a `conflict` from the `volumeIds` path: a storage is not `active` (section 2.4). The control plane additionally reconciles with `GET /instance` defensively: if an instance this control plane owns already exists, it adopts it (persists the uuid, transitions `booting`); if the instance is foreign, it transitions `error` and requires operator action. The control plane never terminates an instance it does not own.
- **Launch `422` (validation).** Terminal. Log the offending field (`imageId`/`productName`/`regionName`) and transition `error`.
- **Launch `202` with a volume warning.** Volume did not attach. Follow the volume-warning policy single-sourced in `bootstrap.md` §3b: if **any** configured `ArtifactSource` is `massed-persistent`, the host stops with exit `20`, the control plane marks the instance `error` and alerts the operator, and the idle watchdog tears the instance down; there is no auto-relaunch loop. Only when all configured sources are non-persistent does the launch proceed as `booting` with `instances.degraded = 1`; outputs collected by the control plane are still authoritative, but the host-side volume copy is unavailable and any artifact that never reached the control plane is not persisted.
- **Instance never boots.** Poll ceiling (`provision.bootTimeoutSec`) reached without `os_booted && active`. Attempt one `POST /instance/restart`; if the second ceiling is also reached, terminate and transition `error`.
- **SSH unreachable.** Retry the SSH/tunnel handshake with backoff until `provision.sshTimeoutSec`; then treat as never-booted (restart once, then terminate + `error`).
- **Instance terminated out-of-band.** `GET /instance/{uuid}` returns `404` or `active === false` while not `tearing-down`. Transition `error` (or `absent` if a teardown was already in flight), finalize the cost record at the last observed time, and alert.
- **Teardown failure.** `terminate` is retried with exponential backoff within `provision.teardownTimeoutSec`. Between attempts, re-run `host/teardown.sh` in case the instance came back. Work is checked only before the first host attempt (and manual terminate waits for a running job while bypassing the queued-jobs check); after the first attempt has begun, retries finish the terminate path even if new work was enqueued, because the containers may already be stopped and an abort would leave the instance billing forever. Queued jobs persist for the next provision. If the budget is exhausted, remain `tearing-down` with a persistent alert; the watchdog retries the terminate path on each tick (and the boot refresh retries it once) with backoff, without re-running host teardown — never mark `absent` until Massed confirms the instance is gone. Billing stops only on confirmed termination, so an unconfirmed teardown is always surfaced.

## 9. Security notes

- The Massed API token (format `<user_uuid>.<api_key>`) and the SSH private key live **only on the control plane**. They are supplied by an admin through the UI and stored as mode-`0600` files under `CONTROL_SECRETS_DIR`; they are read at use-time, never persisted to the database, never logged, and never returned by any control-plane API.
- `MassedInstance.password` is returned by `GET /instance/{uuid}`. It is **redacted** before logging, before SSE emission, and before any API response; the field is dropped from internal types that leave the client layer. SSH key auth is preferred over password auth for all control-plane connections.
- Massed leaves SSH password authentication enabled when SSH keys are injected: the instance password returned by `GET /instance/{uuid}` remains valid for SSH login (verified against a live instance). The control plane uses key authentication and redacts the password, but it does not disable password auth on the host.
- The instance is never publicly exposed: the control plane keeps the only SSH and reverse-tunnel connections (`control/src/remote/`), and all user traffic is proxied. The instance's public IP is used only by the control plane.
- Error bodies from Massed are redacted of any credential-shaped fields before they reach logs or the UI. A `MassedError` never carries the token or the password.
- `validateToken()` is the only place a token is presented for inspection; it reports validity and, when the response carries one, scope (`full-access`/`read-only`), never the token. The live endpoint returns only `{message}`, so `scope` is normally `"unknown"` and a read-only token cannot be detected from it.

## 10. Config keys

The config schema is single-sourced in `architecture.md` §10, and the control-plane env-var table in `architecture.md` §5.
This document owns the provisioning and watchdog *behaviour* those keys drive; it does not restate the schema.
The relevant blocks are `massed`, `provision`, `watchdog`, and `storage`:

- `massed.regionName`, `massed.productName`, `massed.imageId` / `imageName`, `massed.volumeName`, `massed.instanceNamePrefix`, `massed.sshKeyName`, `massed.inventoryPollSec`, `massed.launchTimeoutSec`.

These keys are runtime-editable through the admin settings API (`architecture.md` §7, §10); the provisioner reads them at launch time, so a change applies to the next launch without restarting the service.

- `provision.bootTimeoutSec`, `provision.sshTimeoutSec`, `provision.teardownTimeoutSec`.
- `watchdog.idleMinutes`, `watchdog.reminderMinutes`, `watchdog.pollIntervalSec`, `watchdog.activityDebounceSec`.

The host teardown's output copy and `sync` are covered by `provision.teardownTimeoutSec`; there is no separate control-plane copy or sync timeout because the control plane writes outputs directly to its own outputs directory and the volume copy is host-side and best-effort.

`massed.imageName` / `massed.imageId` have no default because the control plane must not guess an image.
