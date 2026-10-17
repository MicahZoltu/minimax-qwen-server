# Storage contract

Design contract for the storage layer of the control plane. This document is
normative for the `control/` service and the `host/` scripts: it fixes the
storage roles, the persistent volume model, artifact distribution, and the
copy/sync protocol. The implementation lives in `control/src/storage/`, the
`control-server` artifact route in `control/src/routes/host.ts`, and the host
fetch mechanics in `host/bootstrap.sh`.

Ground truth is the canonical design brief. Statements that are inferred rather
than canonical are labelled **(inference)**; storage-volume API details are
labelled **(from Massed API docs)**. No Massed Compute endpoint is invented here
beyond the documented API surface.

Related documents: [`provisioning.md`](./provisioning.md) (instance lifecycle,
teardown), [`bootstrap.md`](./bootstrap.md) (host boot sequence), and
[`architecture.md`](./architecture.md) (process topology, control plane,
tunnels).

## 1. Storage roles

There are exactly two storage tiers, and they have disjoint jobs.

| Tier | Nature | Holds | Lifetime |
|---|---|---|---|
| Local NVMe (`$WORK_DIR`) | fast, ephemeral, dies with the instance | **all live I/O** | one instance |
| Massed persistent volume (`/persistent/<name>`) | object storage behind a filesystem layer, slow, survives terminate | **reproducible artifacts** + best-effort session outputs | account, billed while stored |

The rule:

> **All live I/O runs on local NVMe. The persistent volume never serves live
> I/O.** The volume holds only artifacts that can be reproduced from an
> authoritative source, plus a best-effort safety net for session outputs.

Containers, model servers, the ComfyUI process, the work queue's working state,
logs, and intermediate tensors touch local NVMe only. The volume is read in
bulk at boot (copy-in) and written in bulk at teardown (copy-out); it is never
on the hot path of a generation request.

### There is no additional archive or storage system

The system deliberately does **not** add a backup tier, an object-store mirror,
an S3 bucket, or a second archive volume. This is a decision, not an omission:

- **Outputs are regenerable.** Every output is the deterministic (modulo
  sampling seed) product of a case plus resident models. Losing an output
  wastes GPU time, not data of record.
- **Users download outputs through normal use.** The control plane delivers
  results to the requesting user during the session, from local NVMe. A user
  who wants durable output keeps the downloaded copy; the platform is not the
  system of record for their media.
- **Anything on the volume must be reproducible anyway** (section 8), so a
  second copy of it adds cost and failure modes without adding safety.

The persistent volume's `outputs/` tree is therefore a *convenience and
resumption* aid, not a durability guarantee.

## 2. Local NVMe layout

The Massed Compute H200 NVL 1x SKU provides a **750 GB local disk**. This is the
only fast storage the instance has.

```
$WORK_DIR/                 # instance-local, ephemeral; never on the volume
	models/                    # model weights, copied in from the artifact source
	docker/                    # docker data-root: image layers, build cache
	outputs/<session>/         # live generation output before copy-out
	logs/                      # sglang + container + control-agent logs
	scratch/                   # spool, warmup captures, temp
```

`$WORK_DIR` is the host local NVMe work area (`bootstrap.md` §9); the matching
control-plane config key is `storage.localRoot` (`architecture.md` §10). The
docker data-root **must** point at local NVMe; running Docker's layer store on
the persistent volume is prohibited (section 5).

### Fit check

| Item | Size |
|---|---|
| Model weights (MiniMax H3 FP8 + Qwen-Image 2.1 Turbo) | ~110 GB |
| Runtime image (saved tarball, loaded into Docker) | ~40 GB |
| Docker layer store + build cache overhead | tens of GB |
| Baseline artifact footprint | ~150 GB + overhead |
| Local disk | 750 GB |

**Flag.** 750 GB is comfortable for the ~150 GB artifact baseline: roughly
500-600 GB remain for outputs, logs, scratch, and Docker growth. The risk is not
artifacts, it is the *unbounded* set: per-session outputs, Docker build cache,
and logs accumulate across a long-lived session. `outputs/` must be rotated as
it is copied out, and the docker builder cache pruned; the copy-out budget at
teardown is bounded by free space on the volume, not by local disk. Do not treat
750 GB as "all outputs fit".

## 3. Persistent volume layout

A volume is mounted by Massed at boot at `/persistent/<name>`. The host variable
`PERSISTENT_MOUNT` is that path (`bootstrap.md` §9); the control-plane config
keys are `storage.persistentMount` and `massed.volumeName`
(`architecture.md` §10). The layout under the mount is fixed:

```
/persistent/<name>/
	manifest.json              # volume manifest marker; written last by population, asserted by bootstrap
	models/                    # reproducible model weights (H3, Qwen-Image)
	images/                    # saved runtime image tarball(s)
	cases/                     # benchmark / work cases (inputs of record)
	outputs/<session>/         # best-effort session outputs
```

Rationale:

- `manifest.json` is the volume marker `bootstrap.sh` asserts before it trusts
  the mount (`bootstrap.md` §3b); its absence means the volume is unmounted or
  unpopulated. It is written **last** by the POPULATE phase, so its presence
  implies every artifact exists.
- `models/` and `images/` are the two heavy, fully reproducible inputs; boot
  copy-in reads only these.
- `cases/` is small, authored, and the only *input* that is not regenerable
  from upstream. It is still reproducible in the sense that it is under version
  control on the control-server and can be re-pushed; the volume copy is a
  cache.
- `outputs/<session>/` is partitioned by session so copy-out is a single
  directory move and so a failed session can be garbage-collected without
  touching others.

### Volume population

A brand-new volume is empty. `bootstrap.sh` detects that and populates it on
first run, so no manual pre-seeding is required (`bootstrap.md` §3b, §3b.1).
The host-side definition of **populated** is fixed and single-sourced in
`host/env.sh` (`volume_is_populated`):

> A volume is populated when it contains a valid `manifest.json`, the model
> directories `up.sh` mounts (`models/MiniMax-H3`, `models/Qwen-Image-2.1`, and
> `models/Qwen3-VL-32B-FP8` when `H3_TEXT_ENCODER_FP8=1`), and the image
> tarballs `env.sh` names (`images/$IMAGE_TARBALL`,
> `images/$COMFY_IMAGE_TARBALL`).

Population proceeds models → images → cases → manifest, and each step is
skipped when its artifact is already present. Two properties follow:

- **Idempotent.** Re-running bootstrap converges: an already-populated volume is
  used directly, and a partially-populated one re-enters POPULATE and skips the
  completed steps.
- **Resumable.** `manifest.json` is written **last**, only after every artifact
  exists, and image tarballs are written through a temporary file and renamed.
  A crash or interruption therefore leaves either a manifest (populated) or no
  manifest (re-populate), never a volume that is falsely reported as complete.

`status.sh` reports the state as `host.volume.state`
(`empty | populating | populated | error`) plus a coarse `progress` marker, so
the control plane and UI can show first-run progress without treating an empty
volume as an error.

### Single-writer constraint

Massed persistent storage is **single-writer**: one instance at a time.
Concurrent attach can corrupt the volume, and delete returns `409` while a
volume is attached **even to a stopped instance**. The storage layer therefore
treats the volume as a mutex:

> **Never attach a volume to two instances.** Before any launch that references
> the volume, verify `attachedTo` is empty (or contains only the instance being
> relaunched) and `hiddenAttachedCount == 0`.

## 4. `VolumeStore` interface

Lives at `control/src/storage/volumes.ts`. It is the only module allowed to
call the Massed storage-volume endpoints, and it persists to the `volumes` table
(`architecture.md` §8). Its interface (`list`, `create`, `delete`,
`resolveByName`, `ensureActive`, `attachForLaunch`) and the `Volume` /
`VolumeStatus` types are defined once in `architecture.md` §9 and are not
restated here.

Storage-volume API surface (from Massed API docs; do not extend it):

- `GET /storage-volumes` — list (works read-only).
- `POST /storage-volumes` — create `{ name, instanceGroup? }`. `name` matches
  `^[a-z0-9](?:[a-z0-9-]{0,20}[a-z0-9])?$`, max 22 chars. Requires a
  full-access key, the "Manage persistent storage" permission, and beta
  enrollment.
- `DELETE /storage-volumes/{id}` — delete. `409` while attached; `200`/`202`
  are both possible and multi-pass polling may be required.
- **No get-one, no resize, no attach/detach on REST.** Attach happens only at
  launch via `volumeIds[]` in `POST /instance/launch` (≤ 8 ids).

Behaviour and error mapping:

Every storage failure is thrown as a subclass of `VolumeError` (itself a
`MassedError`), so a caller can catch `VolumeError` to handle all of them:
`StoragePermissionError` (missing full-access / "Manage persistent storage" /
beta), `VolumeConflictError` (a create-name conflict), and
`VolumeAttachedError` (delete or attach while attached, carrying `attachedTo`).

- **`list`** is the only read primitive; there is no get-one, so
  `resolveByName` lists and filters by `name`. Callers must tolerate duplicate
  or hidden attachments via `attachedTo` and `hiddenAttachedCount`.
- **`create`** validates the name against the regex before calling the API. A
  `403` surfaces as a typed `StoragePermissionError`; a `409` means the name
  already exists and surfaces as `VolumeConflictError`, **not**
  `VolumeAttachedError`.
- **`delete`** polls until the volume is gone. A `200`/`202` on the first call
  does not mean deletion is complete; re-list until the id disappears.
- **`ensureActive`** polls `status` through `creating -> active`. `error`
  raises `VolumeError` with `statusMessage`; `deleting` is fatal for the caller.
- **`attachForLaunch`** resolves the name, calls `ensureActive`, and returns the
  volume id for the launch request. The launch response may carry a `warning`; a
  warning means **a volume failed to attach and the instance still bills**. The
  provisioner follows the volume-warning policy single-sourced in
  `bootstrap.md` §3b.

HTTP status handling:

| Status | Meaning | Action |
|---|---|---|
| `403` | key lacks full access / "Manage persistent storage" / beta | do not retry; `StoragePermissionError` |
| `409` | create: a volume with this name already exists | `VolumeConflictError` |
| `409` | delete while attached | `VolumeAttachedError` carrying `attachedTo` |
| `503` | transient | bounded retry with backoff |

### Manual fallback and guardrail

Attach, detach, and resize are **website-only** (live operations are not on
REST). Consequences the operator must know:

- To attach an existing volume to an already-running instance, use the Massed
  Compute website, or terminate and relaunch with `volumeIds[]`. There is no
  programmatic path.
- To resize, use the website. There is **no resize API and no size
  provisioning**; the volume grows with stored data.
- **Operational guardrail:** never attach the same volume to two instances.
  Detach on the website before attaching elsewhere. The control plane's launch
  precheck (`attachedTo` empty, `hiddenAttachedCount == 0`) is the enforcement
  point; the website is the escape hatch and the way to get it wrong.

## 5. Artifact distribution (host-driven)

Distribution is a **pluggable strategy per artifact kind**, but the strategy is
executed by the **host**, not the control plane. `artifacts.<kind>.source`
selects it (`architecture.md` §10) and the control plane passes the selection to
`bootstrap.sh` as the `MODELS_SOURCE` / `IMAGE_SOURCE` / `CASES_SOURCE`
environment variables in the launch `command` (`bootstrap.md` §2, §3c). The
control plane never fetches artifacts itself; its only artifact role is serving
files from `storage.artifactsDir` at `GET /artifacts/*` for the `control-server`
strategy (`architecture.md` §7). The `ArtifactKind` (`models | image | cases`)
and `ArtifactSourceName` types are defined once in `architecture.md` §9; the
host-side fetch mechanics are in `bootstrap.md` §3c.

The default is `massed-persistent`. Every artifact name that the host joins into
a path (`archive`, `filename`, or a case/`id`-derived name) must be a plain
filename: not empty, not absolute, and free of `..`, path separators, and NUL,
so an untrusted spec cannot escape the target directory. Path safety is enforced
by the host fetch mechanics (`bootstrap.md` §3c).

The four strategies:

### `massed-persistent` (default)

- **Model:** whole-file copy from `/persistent/<name>/models/<id>` into
  `$WORK_DIR/models`. Uses `rsync --whole-file` (section 6). Best case for
  this storage is **whole large files**, so a model is stored as a single large
  archive (`models/<id>.tar`) and streamed/extracted locally rather than read as
  a tree of many small files. **(inference: the archive layout is a
  recommendation to exploit the whole-file property; the canonical fact is only
  that models use whole-file copy.)**
- **Image:** `docker load` of `/persistent/<name>/images/<id>.tar`, a tarball
  produced by `docker save`. One large file, one sequential read.
- **Why:** no external network dependency at boot, no registry credentials on
  the instance, and the copy is bounded by volume read bandwidth.

### `control-server`

- The control plane serves read-only files from `storage.artifactsDir` at
  `GET /artifacts/*` (path traversal rejected). `ARTIFACT_BASE_URL` is
  `<publicOrigin>/artifacts` and is carried in the launch `command`
  (`architecture.md` §7, `provisioning.md` §4.3). The route is session-free but
  launch-token-gated, so the host scripts download with
  `curl -H "Authorization: Bearer $HOST_LAUNCH_TOKEN" "$ARTIFACT_BASE_URL/<name>"`;
  both a flat name (`models.tar`, `sglang-diffusion-h3-qi21.tar`, `cases.tar`)
  and a kind-prefixed path (`models/<archive>`) resolve to files under the
  artifacts directory.
- **Model:** HTTP download to `$WORK_DIR/models`, then extract.
- **Image:** HTTP download of the saved tarball then `docker load`, or
  `docker pull` from a registry the control-server exposes.
- **Why:** the control plane already owns artifact distribution; this removes
  volume reads (and their download charges, section 7) at the cost of control
  plane egress. The image may move here if benchmarking shows it is cheaper.

These four names are the contract; the implementation is the host's
(`bootstrap.md` §3c), and there is no control-plane artifact-fetch class. The
`hf-download` strategy takes its token from the same short-lived secret channel
as the host (`GET /host/secrets`).

### `registry`

- **Image:** `docker pull <imageRef>`. Native, deduplicated, efficient.
- **Model:** a container registry is a poor fit for multi-hundred-GB model
  weights unless published as OCI artifacts; treat registry as **image-only**
  and fall through for models. **(inference.)**
- **Why:** ideal for the runtime image; not a general artifact store.

### `hf-download` (cold fallback)

- **Model:** pull from Hugging Face with a token from the environment
  (`HF_TOKEN`). Cold, slow, requires network and gated-repo access.
- **Image:** not applicable; the image is built or pulled elsewhere.
  **(inference.)**
- **Why:** disaster fallback when the volume is unavailable or corrupt, and the
  path the POPULATE phase uses to seed an empty `massed-persistent` volume on
  first run (`bootstrap.md` §3b.1).

### Why a registry *on the volume* is the worst case

Hosting a Docker registry whose storage backend is the persistent volume means
every manifest, layer, and blob access becomes a **many-small-file random read**
against object storage behind a filesystem layer. That is precisely the
persistent storage's worst case: high per-request latency, a 15 s per-request
timeout with 3 retries then `EIO`, and a read cache of only ~1/8 RAM
(512 MB-8 GB cap). A `docker save`/`docker load` tarball converts the image into
**one whole large file**, which is the storage's best case. Hence: save/load a
tarball on the volume, or pull from a real registry — never run the registry
*on* the volume.

### Config shape

Artifact source is chosen per artifact kind (`models`, `image`, `cases`) by
`artifacts.<kind>.source` in `architecture.md` §10; every kind defaults to
`massed-persistent`. This document does not restate the config schema.

## 6. Copy-in / copy-out protocol

### Copy-in at boot

1. Verify the volume is `active` and attached (`ensureActive`,
   `attachForLaunch`), and that the launch reported no `warning`.
2. If the volume is mounted but not populated, run the POPULATE phase first
   (`bootstrap.md` §3b.1): models are downloaded to local NVMe and whole-file
   copied into the volume, images are built and `docker save`d, and
   `manifest.json` is written last.
3. Copy each artifact from `/persistent/<name>` into `$WORK_DIR` with
   `rsync --whole-file` (delta computation is pointless and expensive against
   object storage). For tarballs, stream with `tar -C $WORK_DIR -xf` or
   `rsync --whole-file` then extract.
4. **Never mount the volume live into containers.** Containers bind-mount local
   NVMe paths only; the volume is not a container filesystem. The volume's
   partial POSIX (fixed `0777` dirs / `0666` files, no hard links, 15 s
   timeouts) is not a container-grade filesystem.
5. Run `docker load` on the image tarball once, before the workload starts.

### Copy-out at teardown

The authoritative on-host teardown sequence is `bootstrap.md` §6, triggered by
the control plane as described in `provisioning.md` §7.3. It is ordered and
**best-effort** for outputs:

1. Drain and stop the workload (the queue is already drained; containers are
   stopped gracefully).
2. Copy session outputs from `$WORK_DIR/outputs/<session>` to
   `/persistent/<name>/outputs/<session>`.
3. `sync /persistent/<name>` and wait for it to return.
4. Write the completion marker **last**, only after `sync` returns (below).
5. The control plane — not the host — terminates the instance with
   `POST /instance/terminate` once it observes the marker.

### Async-write hazard and `sync`

Writes to the persistent volume are **asynchronous**. A successful `write()`
means the data is in RAM, not durable. If the instance is stopped or terminated
before the buffers flush, **unflushed data is lost**. Therefore:

> **Always run `sync /persistent/<name>` before stop or terminate.** This is the
> only step that makes copy-out durable.

### Knowing an upload finished

Because writes are async and the filesystem is only partially POSIX, a completed
`write()`/`close()` is not proof of durability. The protocol makes completion
explicit:

1. Write all output files under the session directory.
2. `sync /persistent/<name>` and wait for it to return.
3. Write the **completion marker last** — a small file such as
   `outputs/<session>/.complete` containing the file count and total bytes
   (and a hash if cheap) — only after `sync` returns.
4. Only then consider the session's copy-out durable.

A reader treats a session directory as complete **only if the marker exists**;
without it the directory is partial and may be overwritten or discarded.
If `sync` fails, the host writes `outputs/<session>/.incomplete` instead and
never writes `.complete`, so the session is unambiguously partial. After a
successful copy and sync the host removes the session directory from local NVMe
to bound disk growth (`§2`).
**(inference: rename-based atomicity is not assumed, because the mount is only
partially POSIX; the marker is the portable signal.)**

## 7. Cost model

Persistent storage pricing (canonical):

- **Storage:** `$0.085` per GB-month, billed **while stored, even with no
  instance attached**.
- **Uploads:** free.
- **Downloads:** free up to **3× average stored GB per month**, then `$0.05`
  per GB.

**"Average stored GB"** is the time-weighted mean of GB stored across the
billing period: storing 250 GB for a full month gives an average of 250 GB;
storing 250 GB for half the month gives an average of 125 GB. The free read
allowance is `3 × average stored GB` per month.

### Worked example: ~250 GB stored

Storage: `250 GB × $0.085 = $21.25/month`, independent of instance uptime.

Free download allowance: `3 × 250 = 750 GB/month`.

A full boot copies in ~150 GB of artifacts:

- Boots covered by the allowance: `750 / 150 = 5 boots/month`.
- Each boot **beyond** the allowance: `150 GB × $0.05 = $7.50`.
- 20 boots/month: `20 × 150 = 3000 GB` read; excess `3000 − 750 = 2250 GB`;
  transfer `2250 × $0.05 = $112.50`; plus storage `$21.25` = **$133.75/month**.
- 4 boots/month: `600 GB`, under the 750 GB allowance; total **$21.25/month**.

Copy-out to the volume is an **upload**, so the output safety net adds no
transfer cost; it only adds stored GB.

### First-run population cost

The very first boot against an empty volume pays a one-time population cost
instead of a volume copy-in: the ~110 GB of weights come from Hugging Face
(cold, network-bound) and both runtime images are built from their Dockerfiles
before being saved. Writing them to the volume is an **upload**, which is free,
and the HF download does not consume the volume's download allowance. Every
subsequent boot reads the now-populated volume and pays the ordinary copy-in
described below. Because population is resumable and skips completed artifacts,
an interrupted first boot does not restart the whole download. The practical
consequence is that the first launch of a fresh volume is slower and is not
representative of steady-state boot time; provisioners should not treat a long
first boot as a failure.

### Why this favors longer sessions

Transfer cost scales with **boots**, not with session length: every boot pays
~150 GB of artifact copy-in against the allowance. Consolidating work into
fewer, longer sessions keeps artifact reads under `3 × average stored GB` and
collapses transfer cost to near zero. Shorter, more frequent sessions multiply
the `$7.50` per-boot excess. Session sizing should therefore prefer fewer boots.

### How the pluggable artifact source mitigates it

If `models.h3`, `models.qwen`, and `image.*` are served by `control-server`,
`registry`, or `hf-download` instead of `massed-persistent`, the ~150 GB boot
copy-in never reads the volume, so it never consumes the download allowance.
The volume then only receives output uploads (free) and is read only for
recovery. This trades volume read charges for control-plane egress or cold
download time — the reason boot cost per source must be benchmarked (section
10). **(inference: control-server egress may itself carry cost; not specified in
the brief.)**

## 8. Durability and risk

- **Durability is unspecified.** Replication, snapshots, and durability
  guarantees are not documented for this beta. Treat the volume as
  **non-durable**.
- **Anything on the volume must be reproducible.** `models/`, `images/`, and
  `cases/` all have an authoritative source (upstream repo, control-server,
  registry). If the volume is lost, the system must be able to rebuild it from
  source. Nothing that exists only on the volume may be load-bearing.
- **Beta exit.** The API, permissions, pricing, and even availability may
  change or disappear when the beta ends. No SLA is assumed; the system must
  degrade to `hf-download`/`control-server` if the storage API is withdrawn.
- **Volume delete is irreversible.** There is no undo. Delete returns `409`
  while attached (even to a stopped instance); detach first. Multi-pass polling
  may be needed to confirm deletion.
- **Instance terminate with unsynced data loses it.** Unflushed writes are in
  RAM; terminating without `sync /persistent/<name>` discards them (section 6).
- **Concurrent attach can corrupt.** Single-writer is a hard constraint, not a
  hint (section 3).

## 9. Config keys (`settings.json`)

The config schema is single-sourced in `architecture.md` §10; this document does
not restate it. Artifact sources are `artifacts.<kind>.source` (`models`,
`image`, `cases`), each defaulting to `massed-persistent`; the selection is
passed to the host as a launch-command env var and the control plane never
fetches artifacts. Env-var placeholders only, and no real credentials, tokens,
or hostnames appear in configuration.

## 10. Known unknowns / must-benchmark

These are open and must be measured before the storage defaults are frozen.

| Unknown | Why it matters | How to resolve |
|---|---|---|
| Copy throughput `/persistent` -> local NVMe for ~150 GB | determines boot time and whether `massed-persistent` is viable as default | timed copy of the real artifact set |
| Region constraints between volume and instance | a volume may not attach outside its region, changing provisioning | launch tests across regions |
| Per-account volume count / total GB limits | caps how many artifacts and how much output the account can store | account-level probe |
| Filesystem type of the mount | affects `rsync` flags, `sync` semantics, marker atomicity | `stat`/`findmnt` on a live mount |
| Whether a launch `warning` identifies which volume failed | needed to fall back to the right artifact source | inspect launch responses |
| Whether user output downloads count against the 3× allowance | changes whether serving outputs from the volume is free | billing reconciliation |
| `sync` latency for large output sets | bounds `storage.syncTimeoutSec` and teardown time | timed teardown |
