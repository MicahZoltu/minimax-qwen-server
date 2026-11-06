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
| Local NVMe (`$WORK_DIR`) | fast, ephemeral, dies with the instance | **all live I/O** | one instance |
| Massed persistent volume (`/persistent/<name>`) | object storage behind a filesystem layer, slow, survives terminate | best-effort session outputs; optionally a **reproducible-artifact cache** when a `massed-persistent` source is selected | account, billed while stored |

Separately, the control plane's outputs directory (`CONTROL_OUTPUTS_DIR`, passed to adapters as `ctx.outputsDir`) is the authoritative store for every output an adapter collects.
An output is written there atomically and its row is marked `available` before the job can become `completed`; the instance and the volume are not involved in that guarantee.

The rule:

> **All live I/O runs on local NVMe. The persistent volume never serves live I/O.** The volume's default role is a best-effort safety net for session outputs; it holds artifacts only when the operator selects a `massed-persistent` source, and those artifacts are always reproducible from an authoritative source. The volume copy is never load-bearing for an output the control plane has already collected.

Containers, model servers, the ComfyUI process, the work queue's working state, logs, and intermediate tensors touch local NVMe only.
The volume is read in bulk at boot only for a `massed-persistent` source (copy-in) and written in bulk at teardown (copy-out); it is never on the hot path of a generation request.

### There is no additional archive or storage system

The system deliberately does **not** add a backup tier, an object-store mirror, an S3 bucket, or a second archive volume.
This is a decision, not an omission:

- **Outputs are regenerable.** Every output is the deterministic (modulo sampling seed) product of a case plus resident models. Losing an output wastes GPU time, not data of record.
- **Users download outputs through normal use.** The control plane delivers results to the requesting user from its authoritative outputs directory. A user who wants durable output keeps the downloaded copy; the platform is not a long-term media archive.
- **Anything on the volume must be reproducible anyway** (section 8), so a second copy of it adds cost and failure modes without adding safety.

The persistent volume's `outputs/` tree is therefore a *convenience and resumption* aid, not a durability guarantee.

## 2. Local NVMe layout

The Massed Compute H200 NVL 1x SKU provides a **750 GB local disk**.
This is the only fast storage the instance has.

```
$WORK_DIR/                 # instance-local, ephemeral; never on the volume
	models/                    # seven Comfy-Org INT8 model files, copied in from the artifact source
		diffusion_models/      # H3 and Qwen-Image diffusion weights
		text_encoders/         # H3 and Qwen-Image text encoders
		vae/                   # H3 video/audio VAEs and the Qwen-Image VAE
	docker/                    # docker data-root: image layers, build cache
	outputs/<session>/         # live generation output before copy-out
	logs/                      # container + control-agent logs
	scratch/                   # spool, download staging, temp
	comfy/                     # ComfyUI user state
		input/                    # uploaded reference images, kept across container recovery
```

`$WORK_DIR` is the host local NVMe work area (`bootstrap.md` §9); the matching control-plane config key is `storage.localRoot` (`architecture.md` §10).
The docker data-root **must** point at local NVMe; running Docker's layer store on the persistent volume is prohibited (section 5).

ComfyUI bind-mounts local NVMe paths only:
`$MODEL_DIR` at `/opt/ComfyUI/models` (read-only), `$COMFY_INPUT_DIR` at `/opt/ComfyUI/input` (read-write), `$OUTPUT_DIR` at `/outputs` (read-write), and `$COMFY_WORK_DIR` at `/opt/ComfyUI/user` (read-write).
The input mount is what keeps uploaded reference images reachable after a container is recreated during recovery; the persistent volume is never mounted into the container.

### Fit check

| Item | Size |
|---|---|
| Model weights (seven full non-pruned Comfy-Org INT8 files) | ~100 GB |
| Runtime image (saved ComfyUI tarball, loaded into Docker) | ~8 GB |
| Docker layer store + build cache overhead | tens of GB |
| Baseline artifact footprint | ~110 GB + overhead |
| Local disk | 750 GB |

**Flag.**
750 GB is comfortable for the ~110 GB artifact baseline: roughly 600 GB remain for outputs, logs, scratch, and Docker growth.
The risk is not artifacts, it is the *unbounded* set: per-session outputs, Docker build cache, and logs accumulate across a long-lived session. `outputs/` must be rotated as it is copied out, and the docker builder cache pruned; the copy-out budget at teardown is bounded by free space on the volume, not by local disk.
Do not treat 750 GB as "all outputs fit".

## 3. Persistent volume layout

A volume is mounted by Massed at boot at `/persistent/<name>`.
The host variable `PERSISTENT_MOUNT` is that path (`bootstrap.md` §9); the control-plane config keys are `storage.persistentMount` and `massed.volumeName` (`architecture.md` §10).
The layout under the mount is fixed:

```
/persistent/<name>/
	manifest.json              # volume manifest marker; written last by population, asserted by bootstrap
	models/                    # seven reproducible Comfy-Org INT8 model files (diffusion_models/, text_encoders/, vae/)
	images/                    # saved ComfyUI image tarball for the persistent source
	outputs/<session>/         # best-effort session outputs
```

The artifact trees are populated per kind: `models/` only when the models source is `massed-persistent`, and `images/` only when the image source is `massed-persistent`.
A kind sourced from `hf-download`, `control-server`, or `registry` is never written to the volume.
With the default sources (`models` from `hf-download`, `image` from `control-server`) the volume is used only for best-effort session outputs, and bootstrap skips POPULATE entirely.

Measured on a live instance: the mount is a FUSE filesystem, `fuse.geesefs` (GeeseFS, an object-store gateway), not a block device, and `df` reports a nominal 1 PiB.
The mount unit starts 37 s after the OS boots.
Whole-file write throughput is 98 MB/s; a cold `rsync --whole-file` copy from the volume to local NVMe took 2.085 s for 1 GiB; and `sync` took 0.96 s for 1 GiB.
A sustained 16 GiB write (4-way parallel) ran at 119 MB/s and a sustained 16 GiB read back through `rsync --whole-file` ran at 262 MB/s, with no `EIO` observed.
A larger sustained run (100 GiB, 8-way parallel) wrote at 54 MB/s and read back at 96 MB/s, so throughput falls under sustained load; no `EIO` was observed across the 100 GiB.
A first-run POPULATE writes the seven model files and the single ComfyUI image tarball to the volume; the volume write rate, not the download, dominates first-run population.

Rationale:

- `manifest.json` is the volume marker `bootstrap.sh` asserts before it trusts the mount (`bootstrap.md` §3b); its absence means the volume is unmounted or the configured persistent artifacts are not populated. It is written **last** by the POPULATE phase, so its presence implies every configured persistent artifact exists.
- `models/` and `images/` are the two heavy, fully reproducible inputs, each present only when that kind uses the `massed-persistent` source; boot copy-in reads only those configured persistent trees. `models/` holds the seven files in their ComfyUI `diffusion_models/`, `text_encoders/`, and `vae/` subdirectories, and `images/` holds the single ComfyUI tarball.
- `outputs/<session>/` is partitioned by session so copy-out is a single directory move and so a failed session can be garbage-collected without touching others. It is the volume's only role when no persistent artifact source is configured.

### Volume population

A brand-new volume is empty. `bootstrap.sh` populates it on first run only when at least one configured artifact source is `massed-persistent`, and it populates only the kinds configured persistent, so no manual pre-seeding is required for those kinds (`bootstrap.md` §3b, §3b.1).
When all configured sources are non-persistent, POPULATE is skipped and the volume is used only for best-effort output storage.
The host-side definition of **populated** is fixed and single-sourced in `host/env.sh` (`volume_is_populated`):

> A volume is populated when it contains a valid `manifest.json` and the
> completion markers required for the kinds configured `massed-persistent`.
> When models are persistent, each of the seven model files `up.sh` mounts
> (the `COMFY_MODEL_FILES_H3` and `COMFY_MODEL_FILES_QWEN` paths under `models/`)
> must exist with a matching `<file>.populate-complete` marker.
> When images are persistent, the ComfyUI image tarball `env.sh` names
> (`images/$COMFY_IMAGE_TARBALL`) must have a matching
> `<tarball>.populate-complete` marker. A non-persistent kind is not
> required.

When a valid manifest predates the marker scheme, bootstrap backfills markers only for the artifact kinds configured `massed-persistent` and already present under the legacy layout instead of re-downloading or rebuilding them.
A model file or image tarball is not backfilled when the manifest is invalid or the artifact is absent or empty, so a truly partial artifact is redone.
Population proceeds through the configured persistent kinds (models → images) and then the manifest, and each step is skipped only when its artifact and completion marker are both present.
Two properties follow:

- **Idempotent.** Re-running bootstrap converges: an already-populated volume is used directly, and a partially-populated one re-enters POPULATE and skips the completed artifacts.
- **Resumable.** Every model file and the image tarball get their own completion marker written only after the copy fully succeeds; the image tarball is also written through a temporary file and renamed, and `manifest.json` is written **last**, only after every required marker exists. A crash or interruption therefore leaves either a manifest (populated) or no manifest plus a missing marker (re-populate that artifact), never a volume that is falsely reported as complete.

`status.sh` reports the state as `host.volume.state` (`empty | populating | populated | error`) plus a coarse `progress` marker, so the control plane and UI can show first-run progress without treating an empty volume as an error.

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
Its interface (`list`, `create`, `delete`, `resolveByName`, `ensureActive`, `attachForLaunch`) and the `Volume` / `VolumeStatus` types are defined once in `architecture.md` §9 and are not restated here.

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

Distribution is a **pluggable strategy per artifact kind**, but the strategy is executed by the **host**, not the control plane. `artifacts.<kind>.source` selects it (`architecture.md` §10) and the control plane passes the selection to `bootstrap.sh` as the `MODELS_SOURCE` / `IMAGE_SOURCE` environment variables in the launch `command` (`bootstrap.md` §2, §3c).
The control plane never fetches artifacts itself; its only artifact role is serving files from `storage.artifactsDir` at `GET /artifacts/*` for the `control-server` strategy (`architecture.md` §7).
The `ArtifactKind` (`models | image`) and `ArtifactSourceName` types are defined once in `architecture.md` §9; the host-side fetch mechanics are in `bootstrap.md` §3c.

The defaults and the sources the host can execute are:

| Artifact kind | Default | Allowed sources |
|---|---|---|
| `models` | `hf-download` | `hf-download`, `massed-persistent` |
| `image` | `control-server` | `control-server`, `registry`, `massed-persistent` |

A registry is image-only, `hf-download` is model-only, and the control plane rejects any other combination at settings validation.
Every artifact name that the host joins into a path (`archive`, `filename`, or an `id`-derived name) must be a plain filename: not empty, not absolute, and free of `..`, path separators, and NUL, so an untrusted spec cannot escape the target directory.
Path safety is enforced by the host fetch mechanics (`bootstrap.md` §3c).

The strategies:

### `hf-download` (default for models)

- **Model:** pull the seven full non-pruned Comfy-Org INT8 files from `Comfy-Org/MiniMax-H3` and `Comfy-Org/Qwen-Image-2.1` straight into local NVMe, using `HF_TOKEN` from the environment when it is set. Cold and network-bound, but public repositories work without a token.
- **Image:** not supported; the control plane rejects `hf-download` for images.
- **Why:** the default path avoids populating or reading the persistent volume for the model files, and it is also the path POPULATE uses to seed an empty `massed-persistent` volume when that source is selected (`bootstrap.md` §3b.1).

### `control-server` (default for images)

- The control plane streams read-only files from `storage.artifactsDir` at `GET /artifacts/*` (path traversal rejected, launch-token-gated, GET-only with no `HEAD`/Range support). `ARTIFACT_BASE_URL` is `<publicOrigin>/artifacts` and is carried in the launch `command` (`architecture.md` §7, `provisioning.md` §4.3). The host scripts download the full file with `curl -fsSL -H "Authorization: Bearer $HOST_LAUNCH_TOKEN" "$ARTIFACT_BASE_URL/<name>"`; both a flat name (`comfyui-v044.tar`) and a kind-prefixed path (`image/<tarball>`) resolve to files under the artifacts directory.
- **Image:** HTTP download of the saved ComfyUI tarball to local NVMe, written through a temporary file and renamed, then `docker load`. The tarball is produced off the instance by `tools/build-comfy-image.sh` (`docs/deployment.md` "Building the runtime image") and staged into `storage.artifactsDir`.
- **Model:** not exposed by the control plane; use `hf-download` or `massed-persistent`.
- **Why:** the control plane already owns distribution, and this removes volume reads (and their download charges, section 7) at the cost of control-plane egress.

### `massed-persistent`

- **Model:** whole-file copy of each of the seven files from `/persistent/<name>/models/<file>` into `$WORK_DIR/models/<file>`. Uses `rsync --whole-file` (section 6). Best case for this storage is **whole large files**, so each safetensors file is copied as one file rather than read as part of a tree of many small files.
- **Image:** `docker load` of `/persistent/<name>/images/<tarball>`, a tarball produced by `docker save`. One large file, one sequential read.
- **Why:** no external network dependency at boot, no registry credentials on the instance, and the copy is bounded by volume read bandwidth. It requires POPULATE and is not the default.

### `registry`

- **Image:** `docker pull <imageRef>`. Native, deduplicated, efficient.
- **Model:** a container registry is a poor fit for multi-hundred-GB model weights unless published as OCI artifacts; registry is **image-only**, and the control plane rejects it for models. **(inference.)**
- **Why:** ideal for the runtime image; not a general artifact store.

The implementation is the host's (`bootstrap.md` §3c), and there is no control-plane artifact-fetch class.
The `hf-download` strategy takes its token from the same short-lived secret channel as the host (`GET /host/secrets`).

### Why a registry *on the volume* is the worst case

Hosting a Docker registry whose storage backend is the persistent volume means every manifest, layer, and blob access becomes a **many-small-file random read** against object storage behind a filesystem layer.
That is precisely the persistent storage's worst case: high per-request latency, a 15 s per-request timeout with 3 retries then `EIO`, and a read cache of only ~1/8 RAM (512 MB-8 GB cap).
A `docker save`/`docker load` tarball converts the image into **one whole large file**, which is the storage's best case.
Hence: save/load a tarball on the volume, or pull from a real registry — never run the registry *on* the volume.

### Config shape

Artifact source is chosen per artifact kind (`models`, `image`) by `artifacts.<kind>.source` in `architecture.md` §10; the defaults are `hf-download` for models and `control-server` for images.
This document does not restate the config schema.

## 6. Copy-in / copy-out protocol

### Copy-in at boot

1. Verify the volume is `active` and attached (`ensureActive`, `attachForLaunch`), and that the launch reported no `warning`.
2. If a `massed-persistent` source is configured and the volume is mounted but not populated, run the POPULATE phase first (`bootstrap.md` §3b.1): for each configured persistent kind, models are downloaded to local NVMe and whole-file copied into the volume, and images are built and `docker save`d; `manifest.json` is written last. Non-persistent kinds are never written to the volume. With no persistent source, skip POPULATE and fetch the configured sources directly into local NVMe.
3. For each `massed-persistent` artifact, copy it from `/persistent/<name>` into `$WORK_DIR` with `rsync --whole-file` (delta computation is pointless and expensive against object storage). For tarballs, stream with `tar -C $WORK_DIR -xf` or `rsync --whole-file` then extract.
4. **Never mount the volume live into containers.** Containers bind-mount local NVMe paths only; the volume is not a container filesystem. The volume's partial POSIX (fixed `0777` dirs / `0666` files, no hard links, 15 s timeouts) is not a container-grade filesystem.
5. Run `docker load` on the image tarball once, before the workload starts.

### Copy-out at teardown (best-effort)

The control-plane output copy is authoritative: the adapter writes the file under a temporary name, explicitly fsyncs the file, renames it into place, and fsyncs the output directory before the row becomes `available`, so a job is `completed` only after that write-and-rename sequence succeeds. The host copy-out below is an additional, best-effort safety net for the session's local output tree; if a file or directory fsync is unavailable, the collect fails rather than silently claiming durability.
The control plane never sets `outputs.persistent_path` from this copy because it cannot verify the host-side write, so a volume copy or `sync` failure is an incomplete volume copy, not an unreported output loss.
The authoritative on-host teardown sequence is `bootstrap.md` §6, triggered by the control plane as described in `provisioning.md` §7.3.
It is ordered, and the host reports a clean volume copy only when the copy, sync, and completion marker all succeed:

1. Drain and stop the workload (the queue is already drained; containers are stopped gracefully).
2. Copy session outputs from `$WORK_DIR/outputs/<session>` to `/persistent/<name>/outputs/<session>`. A failed copy removes any stale `.complete` and records `.incomplete` with reason `copy_failed`; the local source is kept.
3. `sync /persistent/<name>` and wait for it to return.
4. Write the completion marker **last**, only after the copy and `sync` return, and delete the local source only after the marker is confirmed on disk (below).
5. The control plane — not the host — terminates the instance with `POST /instance/terminate` once it observes the marker.

### Async-write hazard and `sync`

Writes to the persistent volume are **asynchronous**.
A successful `write()` means the data is in RAM, not durable.
If the instance is stopped or terminated before the buffers flush, **unflushed data is lost**.
Therefore:

> **Always run `sync /persistent/<name>` before stop or terminate.** This is the only step that makes the volume copy durable.

That requirement applies to the best-effort volume copy only; a control-plane output is flushed and renamed into its authoritative location before its row becomes `available`, so it does not depend on the instance's volume buffers.

### Knowing an upload finished

Because writes are async and the filesystem is only partially POSIX, a completed `write()`/`close()` is not proof of durability.
The protocol makes completion explicit:

1. Write all output files under the session directory.
2. `sync /persistent/<name>` and wait for it to return.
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

### Worked example: ~250 GB stored

Storage: `250 GB × $0.085 = $21.25/month`, independent of instance uptime.

Free download allowance: `3 × 250 = 750 GB/month`.

A full boot copies in ~110 GB of artifacts:

- Boots covered by the allowance: `750 / 110 = 6 boots/month`.
- Each boot **beyond** the allowance: `110 GB × $0.05 = $5.50`.
- 20 boots/month: `20 × 110 = 2200 GB` read; excess `2200 − 750 = 1450 GB`; transfer `1450 × $0.05 = $72.50`; plus storage `$21.25` = **$93.75/month**.
- 4 boots/month: `440 GB`, under the 750 GB allowance; total **$21.25/month**.

Copy-out to the volume is an **upload**, so the output safety net adds no transfer cost; it only adds stored GB.

### First-run population cost

When at least one source is `massed-persistent`, the very first boot against an empty volume pays a one-time population cost for the kinds configured persistent instead of a volume copy-in: persistent model weights come from Hugging Face (cold, network-bound) and persistent runtime images are built from their Dockerfiles before being saved.
Writing them to the volume is an **upload**, which is free, and the HF download does not consume the volume's download allowance.
Every subsequent boot reads the now-populated persistent trees and pays the ordinary copy-in described below.
Because population is resumable and skips completed artifacts, an interrupted first boot does not restart the whole download.
The practical consequence is that the first launch of a fresh volume is slower and is not representative of steady-state boot time; provisioners should not treat a long first boot as a failure.
With the default `hf-download` / `control-server` sources there is no POPULATE cost: models are downloaded straight to local NVMe and the image tarball comes from the control plane.

### Why this favors longer sessions

Transfer cost scales with **boots**, not with session length: every boot pays ~110 GB of artifact copy-in against the allowance.
Consolidating work into fewer, longer sessions keeps artifact reads under `3 × average stored GB` and collapses transfer cost to near zero.
Shorter, more frequent sessions multiply the `$5.50` per-boot excess.
Session sizing should therefore prefer fewer boots.

### How the pluggable artifact source mitigates it

With the default sources — models from `hf-download` and images from `control-server` — the ~110 GB boot copy-in never reads the volume, so it never consumes the download allowance.
The volume then only receives best-effort output uploads (free) and is not read at boot at all.
Selecting `registry` for images has the same effect; selecting `massed-persistent` for either kind restores the volume copy-in.
This trades volume read charges for control-plane egress or cold download time.
**(inference: control-server egress may itself carry cost; not specified in the brief.)**

## 8. Durability and risk

- **Durability is unspecified.** Replication, snapshots, and durability guarantees are not documented for this beta. Treat the volume as **non-durable**.
- **Anything on the volume must be reproducible.** Model weights come from Hugging Face or the upstream source, and images from the control-server, a registry, or a local build. If the volume is lost, the system must be able to rebuild it from source. Nothing that exists only on the volume may be load-bearing.
- **Beta exit.** The API, permissions, pricing, and even availability may change or disappear when the beta ends. No SLA is assumed; the system must degrade to `hf-download`/`control-server` if the storage API is withdrawn.
- **Volume delete is irreversible.** There is no undo. Delete returns `409` while attached (even to a stopped instance); detach first. Multi-pass polling may be needed to confirm deletion.
- **Instance terminate with unsynced data loses it.** Unflushed writes are in RAM; terminating without `sync /persistent/<name>` discards them (section 6).
- **Concurrent attach can corrupt.** Single-writer is a hard constraint, not a hint (section 3).

## 9. Config keys (`settings.json`)

The config schema is single-sourced in `architecture.md` §10; this document does not restate it.
Artifact sources are `artifacts.<kind>.source` (`models`, `image`); models default to `hf-download` and images to `control-server`. The selection is passed to the host as a launch-command env var and the control plane never fetches artifacts itself. Existing deployments keep the `runtime.settings` row already stored in `kv`, but startup normalizes a legacy seed or stored document in memory before validation: it ignores `artifacts.cases`, maps unsupported sources to the default for that kind, and logs a structured warning with old and new values. The seed and the stored document are left intact rather than silently rewritten; the stored-document warning repeats each boot until the operator saves a settings update, at which point the normalized document is persisted, while the seed warning repeats until the seed file itself is updated.
Env-var placeholders only, and no real credentials, tokens, or hostnames appear in configuration.
