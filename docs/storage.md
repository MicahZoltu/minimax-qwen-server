# Storage contract

Design contract for the storage layer of the control plane.
This document is normative for the `control/` service and the `host/` scripts: it fixes the storage roles, the persistent volume model, artifact distribution, and the copy/sync protocol.
The implementation lives in `control/src/storage/`, the `control-server` artifact route in `control/src/routes/host.ts`, and the host fetch mechanics in `host/bootstrap.sh`.

Ground truth is the canonical design brief.
Statements that are inferred rather than canonical are labelled **(inference)**; storage-volume API details are labelled **(from Massed API docs)**.
No Massed Compute endpoint is invented here beyond the documented API surface.

Related documents: [`provisioning.md`](./provisioning.md) (instance lifecycle, teardown), [`bootstrap.md`](./bootstrap.md) (host boot sequence), and [`architecture.md`](./architecture.md) (process topology, control plane, tunnels).

## 1. Storage roles

On the instance there are exactly two storage tiers, and they have disjoint jobs.

| Tier | Nature | Holds | Lifetime |
|---|---|---|---|
| Local NVMe (`/scratch`) | fast, ephemeral, dies with the instance | **all live I/O**, models, runtime image, and live outputs | one instance |
| Massed persistent volume (`/persistent/comfy-artifacts`) | object storage behind a filesystem layer, slow, survives terminate | best-effort session output copies only | account, billed while stored |

Separately, the control plane's outputs directory (`/data/outputs`, passed to adapters as `ctx.outputsDir`) is the authoritative store for every output an adapter collects.
An output is written there atomically and its row is marked `available` before the job can become `completed`; the instance and the volume are not involved in that guarantee.

The rule:

> **All live I/O runs on local NVMe. The persistent volume never serves live I/O.** The volume's only role is a best-effort safety net for session outputs. Models and the runtime image are always fetched from their authoritative sources on every boot. The volume copy is never load-bearing for an output the control plane has already collected.

Containers, model servers, the ComfyUI process, the work queue's working state, and intermediate tensors touch local NVMe only.
The volume is written in bulk at teardown (copy-out). The platform never reads artifacts from it; it reads only the per-session completion markers written by teardown. It is never on the hot path of a generation request.

### There is no additional archive or storage system

The system deliberately does **not** add a backup tier, an object-store mirror, an S3 bucket, or a second archive volume.
This is a decision, not an omission:

- **Outputs are regenerable.** Every output is the deterministic (modulo sampling seed) product of a case plus resident models. Losing an output wastes GPU time, not data of record.
- **Users download outputs through normal use.** The control plane delivers results to the requesting user from its authoritative outputs directory. A user who wants durable output keeps the downloaded copy; the platform is not a long-term media archive.
- **Anything on the volume must be reproducible anyway** (section 1), so a second copy of it adds cost and failure modes without adding safety.

The persistent volume's `outputs/` tree is therefore a *convenience and resumption* aid, not a durability guarantee.

## 2. Local NVMe layout

The Massed Compute H200 NVL 1x SKU provides a **750 GB local disk**.
This is the only fast storage the instance has.

```
/scratch/                  # instance-local, ephemeral; never on the volume
	models/                    # seven Comfy-Org model files fetched from Hugging Face
		diffusion_models/      # H3 and Qwen-Image diffusion weights
		text_encoders/         # H3 and Qwen-Image text encoders
		vae/                   # H3 video/audio VAEs and the Qwen-Image VAE
	images/                    # downloaded ComfyUI image tarball before docker load
	docker/                    # docker data-root: image layers, build cache
	outputs/<session>/         # live generation output before copy-out
	state/                     # host status and state files
	scratch/                   # spool, download staging, temp
	comfy/                     # ComfyUI user state
		input/                    # uploaded reference images, kept across container recovery
```

The host local NVMe work area is the fixed constant `WORK_DIR=/scratch` in `host/env.sh` (`bootstrap.md` §9).
The docker data-root **must** point at local NVMe; running Docker's layer store on the persistent volume is prohibited (section 6).

ComfyUI bind-mounts local NVMe paths only:
`$MODEL_DIR` at `/opt/ComfyUI/models` (read-only), `$COMFY_INPUT_DIR` at `/opt/ComfyUI/input` (read-write), `$OUTPUT_DIR` at `/outputs` (read-write), and `$COMFY_WORK_DIR` at `/opt/ComfyUI/user` (read-write).
The input mount is what keeps uploaded reference images reachable after a container is recreated during recovery; the persistent volume is never mounted into the container.

### Fit check

| Item | Size |
|---|---|
| Model weights (seven full non-pruned Comfy-Org files: four INT8 diffusion/text-encoder files, three VAEs) | ~100 GB |
| Runtime image (saved ComfyUI tarball, loaded into Docker) | ~8 GB |
| Docker layer store overhead | tens of GB |
| Baseline artifact footprint | ~110 GB + overhead |
| Local disk | 750 GB |

**Flag.**
750 GB is comfortable for the ~110 GB artifact baseline: roughly 600 GB remain for outputs, scratch, and Docker growth.
The risk is not artifacts, it is the *unbounded* set: per-session outputs, Docker layer growth, and temporary files accumulate across a long-lived session. `outputs/` must be rotated as it is copied out, and the docker builder cache pruned; the copy-out budget at teardown is bounded by free space on the volume, not by local disk.
Do not treat 750 GB as "all outputs fit".

## 3. Persistent volume layout

A volume is mounted by Massed at boot at `/persistent/comfy-artifacts`.
The host variable `PERSISTENT_MOUNT` is that path (`bootstrap.md` §9); the volume name is the fixed `massed.volumeName` constant `comfy-artifacts` and the mount parent is the fixed `storage.persistentMount` constant `/persistent`.
The layout under the mount is fixed:

```
/persistent/comfy-artifacts/
	outputs/<session>/         # best-effort session outputs
```

The volume is output-only. Models are fetched from Hugging Face and the runtime image from the control plane's artifact server on every boot (`bootstrap.md` §3c); no artifacts are cached or read from the volume at boot.
The status fields that once described an artifact cache (`populated`, `state`, `populated_at`, `progress`) are inert: `populated` is `false`, `state` is `empty`, and the timestamps and progress are `null`. `mounted` and `synced_at` remain meaningful (`bootstrap.md` §3g).

Measured on a live instance: the mount is a FUSE filesystem, `fuse.geesefs` (GeeseFS, an object-store gateway), not a block device, and `df` reports a nominal 1 PiB.
The mount unit starts 37 s after the OS boots.
Whole-file write throughput is 98 MB/s; a cold `rsync --whole-file` copy from the volume to local NVMe took 2.085 s for 1 GiB; and `sync` took 0.96 s for 1 GiB.
A sustained 16 GiB write (4-way parallel) ran at 119 MB/s and a sustained 16 GiB read back through `rsync --whole-file` ran at 262 MB/s, with no `EIO` observed.
A larger sustained run (100 GiB, 8-way parallel) wrote at 54 MB/s and read back at 96 MB/s, so throughput falls under sustained load; no `EIO` was observed across the 100 GiB.

Rationale:

- `outputs/<session>/` is partitioned by session so copy-out is a single directory copy and so a failed session can be garbage-collected without touching others. It is the volume's only role.

### Output-only volume

The volume is never used to store or cache models or the runtime image.
Every boot downloads the seven model files from Hugging Face and the ComfyUI image tarball from the control plane, so there is no first-run artifact population phase, no artifact manifest, and no artifact completion markers.
A missing mount does not stop bootstrapping; the instance runs degraded and simply does not persist outputs (`bootstrap.md` §3b).

`status.sh` reports `host.volume.mounted` from a live `mountpoint -q` probe and `host.volume.synced_at` after teardown's durable sync. The other `host.volume` fields are inert placeholders as described above.

### Single-writer constraint

Massed persistent storage is **single-writer**: one instance at a time.
Concurrent attach can corrupt the volume, and delete returns `409` while a volume is attached **even to a stopped instance**.
The storage layer therefore treats the volume as a mutex:

> **Never attach a volume to two instances.** Before any launch that references
> the volume, verify `attachedTo` is empty (or contains only the instance being
> relaunched) and `hiddenAttachedCount == 0`.

## 4. `VolumeStore` interface

Lives at `control/src/storage/volumes.ts`.
It is the only module allowed to call the Massed storage-volume endpoints, and it persists to the `volumes` table (`architecture.md` §8).
Its interface (`list`, `create`, `delete`, `resolveByName`, `ensureActive`, `attachForLaunch`) and the `Volume` / `VolumeStatus` types are defined once in `control/src/types.ts` and are not restated here.

Storage-volume API surface (from Massed API docs; do not extend it):

- `GET /storage-volumes` — list (works read-only).
- `POST /storage-volumes` — create `{ name, instanceGroup? }`. `name` matches `^[a-z0-9](?:[a-z0-9-]{0,20}[a-z0-9])?$`, max 22 chars. Requires a full-access key, the "Manage persistent storage" permission, and beta enrollment.
- `DELETE /storage-volumes/{id}` — delete. `409` while attached; `200`/`202` are both possible and multi-pass polling may be required.
- **No get-one, no resize, no attach/detach on REST.** Attach happens only at launch via `volumeIds[]` in `POST /instance/launch` (≤ 8 ids).

Storage is scoped to an instance group, not a region: the storage schema has no region field, `instanceGroup`/`instanceGroupName` identify the group, and `POST /storage-volumes` takes only `name` and an optional `instanceGroup`. The interaction between `volumeIds` and the launch `regionName` is not documented.

Documented limits: `volumeIds` is capped at 8 ids per launch (`maxItems: 8`), and an instance can mount up to 8 storage volumes. The API rate-limits requests (`429`) but publishes no numeric rate. No account-wide storage limit is documented.

Behaviour and error mapping:

Every storage failure is thrown as a subclass of `VolumeError` (itself a `MassedError`), so a caller can catch `VolumeError` to handle all of them: `StoragePermissionError` (missing full-access / "Manage persistent storage" / beta), `VolumeConflictError` (a create-name conflict), and `VolumeAttachedError` (delete or attach while attached, carrying `attachedTo`).

- **`list`** is the only read primitive; there is no get-one, so `resolveByName` lists and filters by `name`. Callers must tolerate duplicate or hidden attachments via `attachedTo` and `hiddenAttachedCount`.
- **`create`** validates the name against the regex before calling the API. A `403` surfaces as a typed `StoragePermissionError`; a `409` means the name already exists and surfaces as `VolumeConflictError`, **not** `VolumeAttachedError`.
- **`delete`** polls until the volume is gone. A `200`/`202` on the first call does not mean deletion is complete; re-list until the id disappears.
- **`ensureActive`** polls `status` through `creating -> active`. `error` raises `VolumeError` with `statusMessage`; `deleting` is fatal for the caller.
- **`attachForLaunch`** resolves the name, calls `ensureActive`, and returns the volume id for the launch request. The launch response may carry a `warning`; a warning means **a volume failed to attach and the instance still bills**. The provisioner follows the volume-warning policy single-sourced in `bootstrap.md` §3b.

HTTP status handling:

| Status | Meaning | Action |
|---|---|---|
| `403` | key lacks full access / "Manage persistent storage" / beta | do not retry; `StoragePermissionError` |
| `409` | create: a volume with this name already exists | `VolumeConflictError` |
| `409` | delete while attached | `VolumeAttachedError` carrying `attachedTo` |
| `503` | transient | bounded retry with backoff |

### Manual fallback and guardrail

Attach, detach, and resize are **website-only** (live operations are not on REST).
Consequences the operator must know:

- To attach an existing volume to an already-running instance, use the Massed Compute website, or terminate and relaunch with `volumeIds[]`. There is no programmatic path.
- To resize, use the website. There is **no resize API and no size provisioning**; the volume grows with stored data.
- **Operational guardrail:** never attach the same volume to two instances. Detach on the website before attaching elsewhere. The control plane's launch precheck (`attachedTo` empty, `hiddenAttachedCount == 0`) is the enforcement point; the website is the escape hatch and the way to get it wrong.

## 5. Artifact distribution (host-driven)

Distribution is fixed and is executed by the **host**, not the control plane.
There is no per-kind source selector and no artifact-source setting.

- **Models** are always fetched from Hugging Face with the Hugging Face CLI into `/scratch/models`, using `HF_TOKEN` from the bootstrap secret exchange when available. Public repositories work without a token.
- **The runtime image** is always served by the control plane from `/data/artifacts` at `GET /artifacts/*` and downloaded by the host from `$ARTIFACT_BASE_URL/$COMFY_IMAGE_TARBALL`.

The control plane's only artifact role is serving files from `/data/artifacts`; it never fetches or stores model weights.
The host-side fetch mechanics are in `bootstrap.md` §3c.

Every artifact name that the host joins into a path must be a plain filename: not empty, not absolute, and free of `..`, path separators, and NUL, so an untrusted spec cannot escape the target directory.
Path safety is enforced by the host fetch mechanics (`bootstrap.md` §3c).

### Models (`hf-download`)

The seven full non-pruned Comfy-Org files (four INT8 diffusion/text-encoder files and three VAEs) are pulled from `Comfy-Org/MiniMax-H3` and `Comfy-Org/Qwen-Image-2.1` straight into local NVMe, using `HF_TOKEN` from the environment when it is set.
This path is network-bound, but public repositories work without a token.

### Runtime image (`control-server`)

The control plane streams read-only files from `/data/artifacts` at `GET /artifacts/*` (path traversal rejected, launch-token-gated, GET-only with no `HEAD`/Range support).
`ARTIFACT_BASE_URL` is `<publicOrigin>/artifacts` and is carried in the launch `command` (`architecture.md` §7, `provisioning.md` §4.3).
The host downloads the full tarball with `curl -fsSL -H "Authorization: Bearer $HOST_LAUNCH_TOKEN" "$ARTIFACT_BASE_URL/$COMFY_IMAGE_TARBALL"`, written through a temporary file and renamed, then runs `docker load`.
The tarball is produced off the instance by `tools/build-comfy-image.sh` (`docs/deployment.md` "Building the runtime image") and staged into `/data/artifacts`.
This trades control-plane egress for avoiding any volume read at boot.

### Why the image is a tarball

The persistent storage's worst case is many small random reads against object storage behind a filesystem layer.
A `docker save`/`docker load` tarball converts the image into **one whole large file**.
The image now travels over HTTP rather than the volume, but the tarball form is still the artifact the control plane serves and the host loads.

## 6. Copy-in / copy-out protocol

### Boot

1. The control plane resolves and attaches the volume (`ensureActive`, `attachForLaunch`) before launch; a launch `warning` or a failed attach means the instance may run without the volume.
2. Bootstrap probes `mountpoint -q /persistent/comfy-artifacts`. There is no artifact copy-in: models are downloaded from Hugging Face into `/scratch/models` and the image tarball is downloaded from the control plane into `/scratch/images` (`bootstrap.md` §3c).
3. **Never mount the volume live into containers.** Containers bind-mount local NVMe paths only; the volume is not a container filesystem. The volume's partial POSIX (fixed `0777` dirs / `0666` files, no hard links, 15 s timeouts) is not a container-grade filesystem.
4. Run `docker load` on the downloaded image tarball once, before the workload starts.

### Copy-out at teardown (best-effort)

The control-plane output copy is authoritative: the adapter writes the file under a temporary name, explicitly fsyncs the file, renames it into place, and fsyncs the output directory before the row becomes `available`, so a job is `completed` only after that write-and-rename sequence succeeds. The host copy-out below is an additional, best-effort safety net for the session's local output tree; if a file or directory fsync is unavailable, the collect fails rather than silently claiming durability.
The control plane never sets `outputs.persistent_path` from this copy because it cannot verify the host-side write, so a volume copy or `sync` failure is an incomplete volume copy, not an unreported output loss.
The authoritative on-host teardown sequence is `bootstrap.md` §6, triggered by the control plane as described in `provisioning.md` §7.3.
It is ordered, and the host reports a clean volume copy only when the copy, sync, and completion marker all succeed:

1. Drain and stop the workload (the queue is already drained; containers are stopped gracefully).
2. Copy session outputs from `/scratch/outputs/<session>` to `/persistent/comfy-artifacts/outputs/<session>`. A failed copy removes any stale `.complete` and records `.incomplete` with reason `copy_failed`; the local source is kept.
3. `sync /persistent/comfy-artifacts` and wait for it to return.
4. Write the completion marker **last**, only after the copy and `sync` return, and delete the local source only after the marker is confirmed on disk (below).
5. The control plane — not the host — terminates the instance with `POST /instance/terminate` once it observes the marker.

### Async-write hazard and `sync`

Writes to the persistent volume are **asynchronous**.
A successful `write()` means the data is in RAM, not durable.
If the instance is stopped or terminated before the buffers flush, **unflushed data is lost**.
Therefore:

> **Always run `sync /persistent/comfy-artifacts` before stop or terminate.** This is the only step that makes the volume copy durable.

That requirement applies to the best-effort volume copy only; a control-plane output is flushed and renamed into its authoritative location before its row becomes `available`, so it does not depend on the instance's volume buffers.

### Knowing an upload finished

Because writes are async and the filesystem is only partially POSIX, a completed `write()`/`close()` is not proof of durability.
The protocol makes completion explicit:

1. Write all output files under the session directory.
2. `sync /persistent/comfy-artifacts` and wait for it to return.
3. Write the **completion marker last** — a small file such as `outputs/<session>/.complete` containing the file count and total bytes (and a hash if cheap) — only after `sync` returns.
4. Only then consider the session's copy-out durable.

A reader treats a session directory as complete **only if the marker exists**; without it the directory is partial and may be overwritten or discarded.
If the copy fails, the host removes any stale `outputs/<session>/.complete` and writes `.incomplete` with reason `copy_failed` (or `copy_and_sync_failed` when the sync also fails).
If `sync` fails, the host writes `.incomplete` with reason `sync_failed` and never writes `.complete`, so the session is unambiguously partial.
If the completion marker write fails, the host writes `.incomplete` with reason `marker_failed` and keeps the local source instead of deleting unverified output.
The host removes the session directory from local NVMe only after a successful copy, sync, and confirmed `.complete` marker, to bound disk growth (`§2`).
**(inference: rename-based atomicity is not assumed, because the mount is only partially POSIX; the marker is the portable signal.)**

## 7. Cost model

Persistent storage pricing (canonical):

- **Storage:** `$0.085` per GB-month, billed **while stored, even with no instance attached**.
- **Uploads:** free.
- **Downloads:** free up to **3× average stored GB per month**, then `$0.05` per GB.

**"Average stored GB"** is the time-weighted mean of GB stored across the billing period: storing 250 GB for a full month gives an average of 250 GB; storing 250 GB for half the month gives an average of 125 GB.
The free read allowance is `3 × average stored GB` per month.

### Worked example: ~250 GB of stored outputs

Storage: `250 GB × $0.085 = $21.25/month`, independent of instance uptime.

The platform never reads artifacts from the volume (it reads only completion markers), so artifact fetch cost is independent of the volume: every boot downloads models from Hugging Face and the image from the control plane, which does not consume the volume's download allowance.
Output copy-out at teardown is an **upload**, which is free; it only adds stored GB.
The volume's cost is therefore the stored output bytes, not the number or length of boots.

If the volume is lost or the storage API is withdrawn, artifacts are unaffected: they come from Hugging Face and the control plane on every boot, and the instance runs degraded without output persistence.

## 8. Durability and risk

- **Durability is unspecified.** Replication, snapshots, and durability guarantees are not documented for this beta. Treat the volume as **non-durable**.
- **Artifacts do not depend on the volume.** Model weights come from Hugging Face and the runtime image from the control plane's artifact store on every boot; losing the volume costs only the best-effort output copies.
- **Beta exit.** The API, permissions, pricing, and even availability may change or disappear when the beta ends. No SLA is assumed; without the storage API the instance still boots and serves, with outputs not persisted.
- **Volume delete is irreversible.** There is no undo. Delete returns `409` while attached (even to a stopped instance); detach first. Multi-pass polling may be needed to confirm deletion.
- **Instance terminate with unsynced data loses it.** Unflushed writes are in RAM; terminating without `sync /persistent/comfy-artifacts` discards them (section 6).
- **Concurrent attach can corrupt.** Single-writer is a hard constraint, not a hint (section 3).

## 9. Config keys

Storage behavior is fixed; there is nothing storage-specific to configure.
The runtime settings document holds only `web.publicOrigin`, `massed.imageId`, `massed.imageName`, and `massed.sshKeyName`; the config schema is single-sourced in `architecture.md` §10.

The fixed storage constants are:

- Volume name `comfy-artifacts` (`massed.volumeName`).
- Mount parent `/persistent` (`storage.persistentMount`), giving the host mount `/persistent/comfy-artifacts`.
- Host local work area `/scratch` (`WORK_DIR` in `host/env.sh`).
- Control-plane artifacts directory `/data/artifacts`.

Model and image sources are not configurable: models always use the Hugging Face CLI and the image always comes from the control plane's artifact store.
