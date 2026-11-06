# Work queue and model adapters

This file is authoritative for the control plane's work queue and its per-model job adapters.
If code and this document disagree, one of them is a bug; update this document in the same change as the code.
The implementation lives in `control/src/queue/` and `control/src/models/`.

Sibling contracts: `architecture.md` (service layout, SQLite schema, and the full HTTP/SSE API table), `provisioning.md` (Massed Compute lifecycle, launch, ready-gating, teardown), `storage.md` (local NVMe, Massed persistent volume, artifact delivery), `bootstrap.md` (host payload, readiness, warmup).
This document owns queueing, ordering, admission, dispatch, and the `ModelAdapter` contract.
It does not restate `architecture.md`'s schema or route table; it names the queue-relevant columns and routes and defines the queue and adapter types that `architecture.md` references but does not define.

## 0. Context

A control plane on an always-on host provisions a single transient H200 NVL (141 GB) instance on demand from Massed Compute (API base `https://vm.massedcompute.com/api/v1`), pushes the runtime over SSH, and reaches the instance only through reverse tunnels.
The instance is never publicly exposed.
On that one GPU, MiniMax H3 FP8 (~80 GB) and Qwen-Image 2.1 (Turbo) run co-resident, and ComfyUI is proxied to trusted users.

H3 runs with `--num-gpus 1`; there is no tensor or sequence parallelism.
All GPU work -- H3 jobs, Qwen-Image jobs, and ComfyUI workflows -- flows through the queue and dispatcher described here.
The queue is the single point of serialization for a resource (one GPU) that cannot host two activation peaks at once.
Instance lifecycle work (provision, warmup, teardown) does not occupy a queue slot; it gates the queue and is described in sections 2 and 5.

## 1. Goals and non-goals

Goals:

- One shared, persistent, reorderable queue of work for all trusted users.
- Per-user attribution: every job and every output carries its owner.
- Cross-user visibility: every authenticated user can see and download every other user's outputs; there is no per-user segregation.
- Correctness under a single GPU: never two jobs executing at once; never two activation peaks co-resident; refuse work rather than evict a resident model.
- Resumability: killing and restarting the control plane must not corrupt queue state or lose a completed run.
- Structured status and timing recorded as data, not scraped from logs.

Non-goals (explicitly out of scope):

- Fairness, quotas, rate limits, per-user concurrency caps, or anti-hogging. All users are trusted; any user may reorder any queued job.
- Per-user isolation, access control between users, or private outputs.
- Multi-instance or multi-GPU scheduling. One instance, one GPU.
- Stopping a resident model to make room. The queue refuses or waits instead.
- Preempting a running job. The running job runs to a terminal state, or is cancelled cooperatively; it is never preempted by a queued job.

## 2. Job model

A job is one unit of queued work with one owner.
Model jobs (`model` = `h3`, `qwen`, or `comfy`) hold a queue position and are ordered.
Instance lifecycle work (`provision`, `warmup`, `teardown`, `setup`) is not a queue row; it bypasses the ordering and gates admission (sections 5 and 10).

`architecture.md` §8 defines the `jobs` table.
This document relies on these columns:

| Column | Type | Meaning |
|---|---|---|
| `id` | TEXT PK | Opaque ULID-shaped id; lexicographic order is insertion order. |
| `owner_user_id` | INTEGER | The account that submitted the job (FK `users.id`). |
| `model` | TEXT | Adapter selector: `h3` \| `qwen` \| `comfy`. |
| `kind` | TEXT | Adapter-specific operation (e.g. `t2va`, `ref2va`, `t2i`, `edit`, or a ComfyUI workflow id). |
| `status` | TEXT | See the status table below. |
| `position` | INTEGER | Global queue order within the queued set. |
| `params` | TEXT | JSON request/workflow payload, validated by the adapter. |
| `remote_id` | TEXT | Adapter handle on the instance (H3 video id, ComfyUI `prompt_id`); `null` before dispatch and for synchronous Qwen jobs. |
| `output_id` | INTEGER | First/primary output row; full output list comes from the `outputs` table by `job_id`. |
| `error` | TEXT | Failure message, if any. |
| `attempt` | INTEGER | Dispatch attempts so far. |
| `submitted_at` | TEXT | Enqueue time; FIFO basis. |
| `admitted_at` | TEXT | When the dispatcher admitted the job. |
| `started_at` | TEXT | When the adapter reported the job running. |
| `finished_at` | TEXT | Terminal time. |

Two logical fields the queue uses are carried in `params` because the `architecture.md` schema has no dedicated columns for them:

- `tag` -- an optional short user label shown in the UI (`params.tag`). Attribution is `owner_user_id`, not the tag; a user may reuse or omit it.
- `priority` -- an optional coarse integer carried in `params` (`params.priority`, default `0`). It is a client annotation only: it is never a column and never affects order. Prioritizing a job is a position rewrite (section 3).

The brief's "job kind" (`h3`, `qwen`, `comfy`) maps to the persisted `model` column; the persisted `kind` is the operation sub-type.

`ModelId`, `JobStatus`, `Job`, `NewJob`, `JobFilter`, and `JobView` are defined once in `architecture.md` §9 and are not restated here. `JobStatus` is exactly `queued | running | completed | failed | cancelled | interrupted`; there is no persisted `admitted` status (a claimed job is `running`). `JobView` is the API projection: `Job` plus `owner` (username), `tag`, and `outputs: OutputView[]` resolved by `job_id`; it is what `GET /api/queue` and `GET /api/jobs/:id` return.

### Instance lifecycle work

Provision, warmup, teardown, and setup bypass the queue.
They are owned by `src/provisioner/*` and the host scripts, not by `QueueStore`, and never appear in the ordering:

- `provision` -- started by the dispatcher when the queue is non-empty and no instance is live. `Provisioner.ensureInstance()` launches, waits for ready, and opens tunnels (`provisioning.md`).
- `warmup` -- `host/warmup.sh`, run once after readiness so CUDA graphs are captured (`bootstrap.md`).
- `teardown` -- started by the watchdog when the queue is empty and users are idle. Drain, best-effort output copy, volume `sync`, terminate (`storage.md`, `provisioning.md`).
- `setup` -- artifact/image/model preparation that does not touch the GPU (`storage.md`).

Provision, warmup, and teardown hold an exclusive gate: while one runs, the dispatcher does not admit a model job.
Warmup passes the VRAM guard; provision and teardown do not (there may be no instance, or the point is to remove it).

### Status transitions

```text
queued      -> running      dispatcher claims the job and adapter.submit succeeds
queued      -> queued       admission refused or submit failed transiently; retry later
queued      -> failed       admission/submit failed permanently
running     -> completed    adapter.collect durably wrote every output under the control-plane outputs directory
running     -> failed       adapter error, timeout, write failure, or instance loss
running     -> cancelled    cooperative cancel acknowledged
running     -> interrupted  control-plane restart or instance loss mid-run
completed   -> interrupted  an available output's local file is found absent
interrupted -> queued       resume policy re-queues a fresh attempt
failed      -> queued       manual retry (attempt++), if under the attempt cap
```

`completed` is terminal for the dispatcher, but output reconciliation reopens it as `interrupted` if one of its output files is found missing. `cancelled` and a `failed` job at the attempt cap are terminal. `interrupted` is resumable (section 9).
A retry reuses the same row and increments `attempt`; it never creates a second job.
Outputs collected on a prior attempt are retained.
The attempt cap is `queue.maxAttempts` (default `5`): when a retry would reach it, the job is failed instead of re-queued, both in the dispatcher and on the manual `POST /api/jobs/:id/requeue` path (section 11), so a permanently failing job cannot loop forever.

## 3. Ordering and reordering semantics

The queue is FIFO by submission.
There is no stored `priority` column; the ordering key is `position` alone, with `id` as the deterministic tie-break:

```text
ORDER BY position ASC, id ASC
```

- New jobs receive `position` one greater than the current maximum, so submission order is preserved.
- "Priority" and "bump" are not stored values: they are realized by rewriting `position` so the job lands ahead of the others (see the reordering rules below). The physical order stays a single dense, monotonic sequence.
- `id` (ULID) is the deterministic tie-break when two rows share a position.

Reordering rules:

- Any authenticated user may move any `queued` job. There is no ownership check on reorder; ownership only affects attribution and display.
- `QueueStore.reorder(id, position)` sets the job's position and rewrites the positions of the affected neighbours in one transaction so the sequence stays dense and monotonic. `PATCH /api/queue/:id` takes `{ position }` (section 11).
- `bump` is a move to position 0; it is how a user prioritizes a job. It may raise `params.priority` as well, but the persisted effect is a position rewrite.
- The `running` job is not part of the reorderable set. Its position is frozen once claimed and moves never touch it. Reordering never interrupts, cancels, or delays the in-flight job.
- Reorder writes are single SQLite transactions. SQLite in WAL mode has one writer, so concurrent reorders serialize; the store recomputes neighbour positions inside the transaction, so a move cannot tear. The result is last-writer-wins per row, which is acceptable because there is no fairness guarantee to preserve.
- Terminal jobs are retained for history but are excluded from `next()` and from the reorderable set.

## 4. Global concurrency 1

Exactly one job executes at a time across all models.
This is not a policy knob; it is a correctness requirement of the deployment, and it is `queue.concurrency` in `architecture.md` §10 (fixed at 1).

Why: H3 FP8 (~80 GB) and Qwen-Image 2.1 (Turbo) are co-resident in one 141 GB H200 NVL, and H3 runs `--num-gpus 1` with no ulysses/tp sharding.
Residency only closes if the two activation peaks never coexist:

```text
sum(resident weights) + max(one model's activation peak) < usable VRAM
```

If an H3 job and a Qwen job executed together their peaks would add and the card would run out of margin.
The dispatcher therefore holds one global permit from admission to release, and admission is refused -- not forced -- when the card is hot.

Admission (`src/queue/admission.ts`, `Admission.admit(job)`) runs after the permit is held and before dispatch:

1. Confirm the instance is `ready` and the target server's health is `ok`. Never submit to a server whose health is `starting`.
2. Run the remote `host/status.sh --guard` over the SSH/tunnel path. The guard exits non-zero when the GPU exceeds `GPU_WARN_MB`, the single-GPU threshold (`bootstrap.md` §4 and §9).
3. Parse the status JSON from `bootstrap.md` §3g. Each `models` entry uses `name` (not `model`) and carries `port`, `running`, `health`, `vram_used_mb`, and `vram_used_gb`. On the single-GPU deployment the H3 row counts the whole card's usage, including Qwen's resident weights.

`Admission.admit` returns `AdmissionResult` (defined in `architecture.md` §9): `{ ok: true }`, or `{ ok: false; reason: "vram" | "model-down" | "instance-down"; detail: string }`.

When admission refuses:

- Do not fail the job. Leave it `queued` (it has not been claimed) and back off.
- Back off by `queue.defaultTimeoutSec`-independent guard cadence, growing exponentially to a ceiling, then re-run admission.
- Surface the state through SSE (`admission`) and in the queue UI with the guard's `detail` and the next retry time, so a user can see the queue is waiting on VRAM rather than stalled.
- If the instance is `instance-down`, the dispatcher requests a provision (section 5) instead of waiting.

The queue never stops a container to free VRAM.
Models stay resident while the instance is up; reload costs minutes and loses CUDA graph capture.

## 5. Dispatcher state machine

The dispatcher (`src/queue/dispatcher.ts`) is a single-flight pump and the only component that moves a job out of `queued` and the only holder of the global permit. `Dispatcher.pump()` performs one iteration:

```text
idle
  |  instance absent and queue non-empty -> provision (exclusive), stay idle
  |  instance not ready                  -> wait (provision/readiness)
  |  queue empty                         -> idle
  v
admit
  |  Admission.admit(job)
  |  { ok:false } -> back off, re-admit, or provision if instance-down
  v
dispatch   claim the head atomically; adapter.submit(job, ctx) -> persist remote_id; setStatus("running")
  v
await      adapter.poll(handle) on the poll interval; heartbeat; honor cancel
  v
collect    adapter.collect(handle) -> atomically written control-plane files and `available` output rows; setStatus("completed")
  v
release    release permit; clear exclusive; loop
  v
idle
```

The claim is one transaction (`QueueStore.claimNext()`), so two pumps cannot claim the same job and a job already `running` is never claimed again.
The dispatcher registers the in-flight run before awaiting `adapter.submit`, so a cancel can abort a synchronous Qwen request that is still generating.

A failed `adapter.submit` is classified: a retryable error (network, timeout, `429`, `5xx`) returns the job to `queued` with `attempt + 1` and the admission backoff; a terminal error (validation, `4xx`) fails the job.
Only terminal adapter errors become `failed`.
An unexpected non-`AdapterError` from `preflight`, `submit`, `poll`, or `collect` is a programming error: the dispatcher finalizes the job as `failed` with a clear error, releases the adapter session and permit, then rethrows so the process fails fast rather than leaving the job `running`.

Interaction with provisioning (`provisioning.md`):

- The dispatcher does not provision eagerly. A non-empty queue is the signal.
- `Provisioner.ensureInstance()` is idempotent while an instance is live, so concurrent triggers are safe.
- While an exclusive lifecycle operation runs, admission is paused. When it completes, the pump re-enters `idle` and proceeds.
- If the instance is lost mid-run, the in-flight job becomes `interrupted` or `failed` (section 9) and the next pump may provision again.
- A terminal provisioning failure (`402`, `403`, `422`) is not re-driven every poll tick: the dispatcher applies the same `retryAt`/`failures` backoff it uses for admission, so the Massed API is not hammered while the cause persists.

Interaction with the watchdog (`src/provisioner/watchdog.ts`):

- The watchdog tears the instance down only when all of: queue depth is 0, no job is `running`, no exclusive lifecycle operation is active, and no user has been active for `watchdog.idleMinutes`.
- Queue depth is an activity signal: `Watchdog.evaluate` reads `QueueStore.depth()`. Submissions, job start/end, output views, and queue reorders are `activity` rows (`architecture.md` §8) and reset idle time.
- The watchdog never tears down to free VRAM and does not race the dispatcher: auto-teardown takes the same exclusive gate the dispatcher uses and re-checks work before the first host attempt; the dispatcher also re-checks the gate after admission before claiming. Manual terminate bypasses the queued-jobs check but waits for a `running` job to reach a terminal state, so it cannot kill a generation that is already in flight. The on-host teardown sequence is in `bootstrap.md` §6 and the control-plane trigger in `provisioning.md` §7.3.

Resumability at the loop level:

- The dispatcher is stateless beyond the DB. Its phase is derived from the current job, the instance state, and `QueueStore`, so a restart rebuilds it.
- `pump()` is re-invoked on queue change (submit, reorder, cancel), on instance state change, and on a timer; it never blocks the event loop.

## 6. Model and job adapters

Each `model` has a `ModelAdapter`.
The dispatcher is model-agnostic; all per-model differences live behind this interface (`architecture.md` §9).
An adapter reaches the instance through the reverse-tunnel base URL and never assumes the instance is directly reachable.

`ModelAdapter`, `AdapterContext`, `AdapterHandle`, and `AdapterProgress` are defined once in `architecture.md` §9 and are not restated here.

`submit` returns the handle whose `remoteId` is persisted to `jobs.remote_id`. `poll` reports status and coarse progress; the dispatcher treats a terminal `status` as the end of `await`. `collect` returns `OutputRef`s and durably writes media under `ctx.outputsDir`; it never returns a path outside it. For each artifact it upserts the output row in `copying`, writes a flushed temporary file and renames it into place, then marks the row `available`; a write failure marks the row `lost` and fails the job. `preflight` runs at adapter construction / first use and verifies the server is reachable and healthy. `ctx.baseUrl(port)` maps the stable in-instance port to a loopback tunnel URL. `ctx.mediaMount` is the in-instance media root that H3 `file://` URIs and ComfyUI input bindings reference. `ctx.signal` aborts the in-flight work on cancel or shutdown.

Two optional hooks support session lifetime and restart recovery. `release` drops the adapter's per-job session after a terminal state; the dispatcher calls it whenever a run reaches a terminal outcome, and the adapters also drop the session themselves once `collect` or `cancel` completes. `resume` rebuilds a session from a persisted `remote_id` so a job can re-enter `await` after a control-plane restart without a new `submit`; it returns `null` when the job cannot be reattached (Qwen, or a missing handle).

Ports come from `ssh.tunnels` (`architecture.md` §10): H3 `30010`, Qwen-Image `30011`, ComfyUI `8188`.
The host scripts read the same values from `host/env.sh` (`H3_PORT`, `QWEN_PORT`, `COMFY_PORT`).
The container names are fixed: `h3`, `qwen-image`, and `comfy`.
Each server handles one request in flight: H3 is launched with `--batching-max-size 1` and Qwen-Image batching is off.
Ports, container names, and GPU assignments are baked into the launch scripts and are not changed at runtime.

### H3 adapter (asynchronous)

MiniMax H3 is asynchronous: submit, poll, then fetch content.

| Step | Wire call |
|------|-----------|
| Submit | `POST /v1/videos` -> `{ id }` |
| Poll | `GET /v1/videos/{id}` -> `.status` |
| Fetch | `GET /v1/videos/{id}/content` -> media bytes |
| Busy | `.status` not `completed`/`failed` |
| Cancel | no server-side abort; abort the local fetch |

- `submit` maps `params` to the H3 wire payload, posts it, and returns a handle with `remoteId = id`.
- The request path clamps any requested duration in `seconds` or `target.duration_seconds` to the server's supported 4-15 s range before posting, so an oversized value such as `H3_FRAMES=362` (15.08 s) cannot produce a rejected request.
- `poll` reads `.status`, maps `completed`/`failed` to the corresponding `JobStatus`, and reports a coarse `step`. H3 does not expose a reliable step count, so `current`/`total` may be `null` and the UI shows an indeterminate spinner.
- `collect` downloads `/v1/videos/{id}/content` into `outputsDir`, records the output row, and returns the `OutputRef`.
- `cancel` aborts the adapter's local fetch, reports the job `cancelled`, and discards the eventual output, because H3 exposes no server-side abort: the generation runs to completion on the server, and the adapter must not stop the container.
- Timeout: the dispatcher applies `queue.defaultTimeoutSec`; a heartbeat gap larger than the configured window fails the job.
- The pinned SGLang build serves only the `ref2va` partition (a `t2va` request is rejected), and starting the server with `H3_VARIANT=t2va` crashes it (`EOFError`); the deployment uses `ref2va`.
- The server's job store is in memory, so a `remote_id` is addressable only while the H3 server process lives: `GET /v1/videos/{id}` returned `200` while running and `404` after a container restart. A control-plane restart on a still-live instance can re-attach; an H3 container restart loses the handle.

### Qwen-Image adapter (synchronous)

Qwen-Image 2.1 is synchronous: one request returns the image inline.

| Step | Wire call |
|------|-----------|
| Submit | `POST /v1/images/generations` |
| Result | response body, base64 in `.data[0].b64_json` |
| Busy | the HTTP request is open |
| Cancel | abort the request |

- `submit` posts the request and blocks until the response, under `ctx.signal`. The handle's `remoteId` is `null`; the adapter uses the job id as its handle.
- `poll` returns a terminal `JobStatus` derived from the completed `submit`; there is no server-side job to poll.
- `collect` decodes `.data[0].b64_json` to a file in `outputsDir`, records the output row, and returns the `OutputRef`.
- `cancel` aborts the in-flight request with `ctx.signal`. The server continues computing to completion regardless of the client disconnect (verified against a live server: GPU usage stays elevated and peaks after the abort, then drops); the adapter discards the result and reports `cancelled`. It must not stop the container.
- Because the request is synchronous, a Qwen job cannot be resumed; an interrupted Qwen job is re-queued as a fresh attempt (section 9).

### Comfy adapter (workflow jobs)

ComfyUI is driven through its HTTP API; a workflow submission is a job.
ComfyUI is proxied by the control plane (`ANY /comfy/*` and the `/comfy/ws` WebSocket, `architecture.md` §7); the adapter talks to it over the reverse tunnel to `127.0.0.1:8188`.

| Step | Wire call |
|------|-----------|
| Submit | `POST /prompt` -> `{ prompt_id }` |
| Progress | poll `GET /history/{prompt_id}` |
| Fetch | `GET /view` with the history output descriptors |
| Cancel | `POST /interrupt`, then `POST /queue` delete |

- `submit` posts the workflow and returns a handle with `remoteId = prompt_id`.
- `poll` polls `GET /history/{prompt_id}` and reports an indeterminate progress; the UI's ComfyUI WebSocket subscription is proxied at `/comfy/ws` (`architecture.md` §7), but the queue adapter treats HTTP polling as its source of record.
- `collect` reads the history outputs and downloads each artifact via `GET /view` into `outputsDir`, returning one `OutputRef` per artifact. Descriptor lists are recognized by content (objects with a valid `filename`) under any key, so metadata arrays such as `animated`, `text`, `3d`, and `camera_info` are ignored while real file outputs are collected; it fails with a typed `AdapterError` for a malformed descriptor, a local filename collision, or zero outputs. Local filenames encode the job, type, subfolder, and filename into a safe hex alphabet (hashing long names) so same-named files from different folders cannot collapse.
- `cancel` posts `POST /interrupt` and removes the item from `POST /queue`.
- A ComfyUI workflow references input files under `ctx.mediaMount`; `params` carries the graph plus input bindings.
- The adapter sends only `{ prompt, client_id }` and never a client-supplied `prompt_id`, so the `v0.25.0` tightening that a `prompt_id` be a canonical lowercase UUID does not affect it; the `POST /prompt` request schema and the `/history` output schema are otherwise unchanged across the pinned ComfyUI range (`v0.3.60` -> `v0.44.0`).

## 7. Per-user tagging and cross-user visibility

Attribution is `owner_user_id`; `tag` (`params.tag`) is an optional display label.
Every output row carries the owner and the model.

`architecture.md` §8 defines the `outputs` table; the queue relies on `id`, `job_id`, `owner_user_id`, `model`, `filename`, `mime`, `size_bytes`, `state`, `local_path`, `persistent_path`, and `created_at`. `state` is `copying`, `available`, or `lost`.

The `(job_id, filename)` pair is unique when `job_id` is not null (partial unique index `idx_outputs_job_filename`).
A repeated collect for the same job and filename upserts that row in one transaction, so a retry or resume cannot create a duplicate.
The row starts in `copying` before the file is written, moves to `available` only after the control-plane file is complete, and moves to `lost` if the write fails or the file later disappears.
`persistent_path` stays `null` unless a durable copy to the persistent volume actually happened and was verified; the control plane currently makes no such copy.

`OutputRef` and `OutputView` are defined once in `architecture.md` §9 and are not restated here.

Visibility rules:

- Any authenticated user may list every output, from every user and every model (`GET /api/outputs`, `architecture.md` §7).
- Any authenticated user may download any output by id (`GET /api/outputs/:id/content`).
- There is no access control between users and no private outputs. Only the owner or an admin may delete an output.
- Listing supports `?user=` and `?model=` filters. Filters are conveniences, not restrictions.
- The `outputs` table has no content checksum; deduplication is by `(job_id, filename)` and outputs are regenerable by design (`architecture.md` §12), so no hash-based dedup is required.

## 8. Output handling and teardown interaction

The control plane is the authoritative output store.
During a session, media is produced on the instance's local NVMe and the adapter collects it over the reverse tunnel into `ctx.outputsDir` on the control plane before the instance is torn down.
The control plane owns delivery; the instance is never publicly exposed.

- `collect` writes the artifact atomically into the control-plane outputs directory (flushed temporary file, rename, then directory fsync) and only then marks the output row `available`. `outputs.local_path` is that control-plane path. The job cannot become `completed` before every output it collected is durably written there.
- A write failure marks the row `lost` (when the row exists) and fails the job; the adapter never reports a successful collect with a partial or missing file.
- `outputs.persistent_path` is `null` unless a durable copy to the Massed persistent volume actually happened and was verified. The control plane does not copy outputs to the volume and does not claim that durability. The host teardown may copy the session's local output tree to the volume as a best-effort, host-side safety net; that copy is never load-bearing for an output the control plane already collected. `storage.md` §6 owns that host-side copy-out and its markers.
- Teardown ordering: the watchdog starts auto-teardown only when the queue is empty and no job is `running` (section 5), so the queue drains before the instance goes away. Manual terminate bypasses the queued-jobs check but waits for any `running` job to reach a terminal state, bounded by `provision.teardownTimeoutSec`, before host teardown.
- If an output write fails, its row is `state = lost` and the job is `failed`, never `completed`. If an `available` row's local file is later found absent by `GET /api/outputs/:id/content`, the row becomes `lost` and a `completed` job becomes `interrupted`; the same reconciliation runs at control-plane startup. A lost output remains visible with its state, and the job is not shown as successfully complete.

## 9. Persistence and resumability

Queue state lives in SQLite (WAL mode, foreign keys on) on the control plane. `architecture.md` §8 owns the canonical DDL; the queue-relevant tables are `jobs` (columns in section 2), `outputs` (columns in section 7), and `activity` (the watchdog's source of truth for per-user idle time).
The queue also uses `kv` for the dispatcher's last-known phase if a durable marker is needed.

Boot and resume policy (`architecture.md` §12):

1. On boot, migrate the DB, reconcile output rows (recover a stale `copying` row whose file exists as `available`; mark `copying` or `available` rows whose local file is absent as `lost`, reopening an affected `completed` job as `interrupted`), then mark every `running` job `interrupted`.
2. Reconnect SSH/tunnels to a live instance if one exists and re-read instance state from Massed.
3. For each `interrupted` job, using the instance state re-read in step 2:
   - If the instance is `ready` and the adapter can reattach to a live `remote_id`, the dispatcher re-enters `await` without a new dispatch (H3 and ComfyUI); `ModelAdapter.resume` rebuilds the session from the persisted handle.
   - If the instance is `ready` but there is no recoverable handle -- Qwen always, because its request is synchronous, and any H3/ComfyUI job whose `remote_id` is `null` -- the dispatcher re-queues it as a fresh attempt, which increments `attempt`.
   - If no instance is ready, the job stays `interrupted` and is not auto-retried. A user or an operator may re-queue it, which increments `attempt`.
4. The attempt cap bounds automatic and manual retries.

The automatic step 3 pass runs on boot (`resumeInterrupted` defaults to `true`); the manual re-queue path `POST /api/jobs/:id/requeue` (section 11) is always available and is the operator/user path when no instance is ready and the job stays `interrupted`.

Idempotency:

- Claiming a job is the `queued -> running` transition performed in one transaction; a job already `running` is not claimed again.
- `remote_id` makes poll and collect idempotent; collecting the same remote output twice upserts the same `outputs` row rather than creating a second, and the partial unique index on `(job_id, filename)` enforces the invariant in the database.
- An output row's state only moves `copying -> available` after the atomic control-plane write, and to `lost` on a write failure or a later missing-file check.
- Lifecycle host scripts are idempotent and safe to re-run (`bootstrap.md`).

## 10. TypeScript interfaces

Every queue and adapter interface — `QueueStore`, `Dispatcher`, `Admission`, `ModelAdapter`, `AdapterContext`, `AdapterHandle`, `AdapterProgress`, `DispatcherPhase`, and the supporting `Job`, `NewJob`, `JobFilter`, `JobView`, `ModelId`, `JobStatus`, `OutputRef`, and `AdmissionResult` types — is defined once in `architecture.md` §9 and is not restated here. `InstanceStatus` is the `instances.status` enum in `architecture.md` §8.

`QueueStore.next()` returns the lowest-position `queued` job, or `null` when the queued set is empty.

## 11. HTTP and SSE surface

All routes are under `/api` and require an authenticated session.
Mutating routes require the CSRF header (`x-control-csrf: 1`) and the `SameSite=Strict` cookie. `architecture.md` §7 owns the full API table; the queue contributes these routes.

| Method | Path | Request | Response | Notes |
|---|---|---|---|---|
| GET | `/api/queue` | — | `{jobs:JobView[]}` | Global order, all users. |
| POST | `/api/queue` | `JobSubmit` | `{job}` | Owner = caller. |
| PATCH | `/api/queue/:id` | `{position}` | `{job}` | Any user may reorder. |
| POST | `/api/queue/:id/bump` | — | `{job}` | Move a queued job to position 0. |
| DELETE | `/api/queue/:id` | — | `{ok:true}` | Owner or admin. |
| GET | `/api/jobs` | `?status=&model=&owner=` | `{jobs:JobView[]}` | Cross-user job list. |
| GET | `/api/jobs/:id` | — | `JobView` | Includes `outputs`. |
| GET | `/api/jobs/:id/log` | — | `{jobId,lines}` | Structured lifecycle log lines. |
| POST | `/api/jobs/:id/cancel` | — | `{job}` | Owner or admin. |
| POST | `/api/jobs/:id/requeue` | — | `{job}` | Owner or admin; `interrupted`/`failed` under the attempt cap. |
| GET | `/api/outputs` | `?user=&model=` | `{outputs:OutputView[]}` | Cross-user visible. |
| GET | `/api/outputs/:id/content` | — | binary stream | Download. |

`JobSubmit` carries `{model, kind, params}`; `tag` and `priority` are optional fields inside `params`. `PATCH /api/queue/:id` accepts a non-negative `position`; `position: 0` is a bump to the head. `DELETE /api/queue/:id` is the cancel-before-dispatch path and maps to `QueueStore.cancel`.

SSE (`GET /api/events`) event types are single-sourced in `architecture.md` §7 (hub: ring buffer, `Last-Event-ID` replay, heartbeat).
The queue contributes `queue.updated`, `job.updated`, `job.progress`, `output.updated`, `admission`, and `instance.status`; `watchdog.reminder` is the watchdog's escalating teardown reminder.

## 12. Config keys

The config schema is single-sourced in `architecture.md` §10, and the control-plane env-var table in `architecture.md` §5.
This document does not restate the schema.
The queue-relevant keys are:

- `queue.concurrency` -- fixed at 1; the single global permit (section 4).
- `queue.maxDepth` -- reject `POST /api/queue` with `429` beyond this depth.
- `queue.defaultTimeoutSec` -- per-job dispatch/await timeout.
- `queue.maxAttempts` -- attempt cap for automatic and manual retries (default `5`); a retry that would reach the cap fails the job (sections 2 and 11).
- `watchdog.idleMinutes` -- idle time before teardown.
- `watchdog.reminderMinutes` -- escalating reminders before teardown.
- `watchdog.pollIntervalSec` -- watchdog evaluation cadence.
- `watchdog.activityDebounceSec` -- minimum spacing between activity resets.
- `ssh.tunnels` -- stable in-instance ports the adapters target (`comfyui`, `h3`, `qwen`; the `comfyui` tunnel key maps to the `comfy` container).
- `provision.teardownTimeoutSec` -- bound on the pre-teardown drain and on the host teardown invocation, including its copy and `sync` steps.

Guard thresholds are host knobs, not runtime settings: `host/env.sh` defines the single `GPU_WARN_MB` used by `host/status.sh --guard` (`bootstrap.md` §9).
Secrets are supplied through the admin UI and stored as mode-`0600` files under `CONTROL_SECRETS_DIR`; they are never committed and never env vars (`architecture.md` §5).
