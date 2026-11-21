# Work queue and the ComfyUI adapter

This file is authoritative for the control plane's work queue and the single `comfy` adapter.
If code and this document disagree, one of them is a bug; update this document in the same change as the code.
The implementation lives in `control/src/queue/` and `control/src/models/comfy.ts`.

Sibling contracts: `architecture.md` (service layout, SQLite schema, HTTP/SSE API), `provisioning.md` (Massed Compute lifecycle, launch, ready-gating, teardown), `storage.md` (persistent volume and artifact delivery), `bootstrap.md` (host payload and ComfyUI bring-up).
This document owns queueing, ordering, admission, dispatch, and the `ModelAdapter` contract.

## 0. Context

The control plane provisions one transient H200 NVL (141 GB) instance and reaches it only through the single `comfyui` reverse tunnel.
The instance runs one ComfyUI server on port `8188`; there is no second inference runtime.
Every queued job is a ComfyUI API prompt graph, and ComfyUI may load any of the Comfy-Org model files (INT8 diffusion and text encoders; FP16/FP32/BF16 VAEs) under `MODEL_DIR/{diffusion_models,text_encoders,vae}` while executing it.

All GPU work flows through this queue.
The queue is the single point of serialization for a resource (one GPU); global concurrency is fixed at 1 and is not configurable.
Instance lifecycle work (provision, teardown) does not occupy a queue slot; it gates the queue (sections 5 and 9).

## 1. Goals and non-goals

Goals:

- One shared, persistent, reorderable queue of ComfyUI workflow jobs for all trusted users.
- Per-user attribution: every job and output carries its owner.
- Cross-user visibility: every authenticated user can see and download every other user's outputs.
- Correctness under a single GPU: never two jobs executing at once; refuse work while the card is hot or ComfyUI is unhealthy.
- Resumability: killing and restarting the control plane must not corrupt queue state or lose a collected run.
- Structured status and timing recorded as data, not scraped from logs.

Non-goals:

- Fairness, quotas, rate limits, per-user concurrency caps, or anti-hogging.
- Per-user isolation, access control between users, or private outputs.
- Multi-instance or multi-GPU scheduling.
- Stopping ComfyUI or unloading a model to make room. The queue waits instead.
- Preempting a running job. A job runs to a terminal state or is cancelled cooperatively.

## 2. Job model

A job is one ComfyUI API prompt graph with one owner.
The persisted `model` is always `comfy`; `kind` is a free-form label supplied by the submitter (for example `t2i`, `edit`, `r2v`) and is not interpreted by the dispatcher.

`architecture.md` §8 defines the `jobs` table.
The queue relies on these columns:

| Column | Type | Meaning |
|---|---|---|
| `id` | TEXT PK | Opaque ULID-shaped id; lexicographic order is insertion order. |
| `owner_user_id` | INTEGER | The account that submitted the job (FK `users.id`). |
| `model` | TEXT | Always `comfy` in this build. |
| `kind` | TEXT | User-supplied workflow label. |
| `status` | TEXT | See the status table below. |
| `position` | INTEGER | Global queue order within the queued set. |
| `params` | TEXT | JSON containing `graph` and optional `tag`/`priority`. |
| `remote_id` | TEXT | ComfyUI `prompt_id`; `null` before dispatch. |
| `output_id` | INTEGER | First/primary output row; the full list comes from `outputs` by `job_id`. |
| `error` | TEXT | Failure message, if any. |
| `attempt` | INTEGER | Dispatch attempts so far. |
| `submitted_at` | TEXT | Enqueue time; FIFO basis. |
| `admitted_at` | TEXT | When the dispatcher admitted the job. |
| `started_at` | TEXT | When the adapter submitted the graph. |
| `finished_at` | TEXT | Terminal time. |

Two logical fields are carried inside `params` because the schema has no dedicated columns for them:

- `tag` -- an optional short user label shown in the UI (`params.tag`). Attribution is `owner_user_id`, not the tag.
- `priority` -- an optional coarse integer (`params.priority`, default `0`). It is a client annotation only and never affects order. Prioritizing a job is a position rewrite (section 3).

### Submission payload

`POST /api/queue` accepts:

```ts
interface JobSubmit {
	model: "comfy";
	kind: string;
	params: {
		graph: Record<string, unknown>;
		tag?: string;
		priority?: number;
	};
}
```

`params.graph` is the ComfyUI API prompt format, an object keyed by node id where each node has `class_type` and `inputs`; it is not the ComfyUI UI workflow format.
The route rejects anything else with `400`:

- `model` must be exactly `comfy`;
- `kind` must be a non-empty string;
- `params` must be an object;
- `params.graph` must be an object.

The bundled examples in `examples/` cover text-to-image, image edit, and reference-to-video JobSubmit payloads.
The edit example uses a `LoadImage` node whose `image` input is a filename already present in ComfyUI's input directory.
Upload that image through the proxied ComfyUI editor at `/comfy/` before submitting the job; it is stored in the dedicated ComfyUI input directory and referenced by filename in the graph. The upload path is same-origin and does not require the control-plane CSRF header; the control plane does not stage input files itself.

### Instance lifecycle work

Provision and teardown bypass the queue.
They are owned by `src/provisioner/*` and the host scripts, not by `QueueStore`, and never appear in the ordering.

- `provision` -- started by the dispatcher when the queue is non-empty and no instance is live. `Provisioner.ensureInstance()` launches, opens the `comfyui` tunnel, and waits for `status.sh` to report the host ready with ComfyUI healthy (`provisioning.md`).
- `teardown` -- started by the watchdog when the queue is empty and users are idle. Drain, best-effort output copy, volume `sync`, terminate (`storage.md`, `provisioning.md`).

Provision and teardown hold an exclusive gate: while one runs, the dispatcher does not admit a job.

### Status transitions

```text
queued      -> running      dispatcher claims the job and adapter.submit succeeds
queued      -> queued       admission refused or submit failed transiently; retry later
queued      -> failed       admission/submit failed permanently
running     -> completed    adapter.collect durably wrote every output
running     -> failed       adapter error, timeout, write failure, or instance loss
running     -> cancelled    cooperative cancel acknowledged
running     -> interrupted  control-plane restart or instance loss mid-run
completed   -> interrupted  an available output's local file is found absent
interrupted -> queued       resume policy re-queues a fresh attempt
failed      -> queued       manual retry (attempt++), if under the attempt cap
```

`completed` is terminal for the dispatcher, but output reconciliation reopens it as `interrupted` if one of its output files is missing.
The attempt cap is a fixed `5`: a retry that would reach it fails the job instead of re-queuing it, both in the dispatcher and on `POST /api/jobs/:id/requeue`.
A retry reuses the same row and increments `attempt`; it never creates a second job.

## 3. Ordering and reordering

The queue is FIFO by submission.
There is no stored `priority` column; the ordering key is `position` with `id` as the deterministic tie-break:

```text
ORDER BY position ASC, id ASC
```

- New jobs receive `position` one greater than the current maximum.
- "Priority" and "bump" are realized by rewriting `position`; the physical order stays a single dense, monotonic sequence.
- Any authenticated user may move any `queued` job. There is no ownership check on reorder.
- `QueueStore.reorder(id, position)` sets the job's position and rewrites affected neighbours in one transaction.
- `bump` is a move to position 0.
- The `running` job is not part of the reorderable set; reordering never interrupts it.
- Terminal jobs are retained for history but excluded from `next()` and from the reorderable set.

## 4. Global concurrency 1 and admission

Exactly one job executes at a time.
Global concurrency is fixed at 1 and is not a policy knob.
The dispatcher holds one global permit from admission to release.

Admission (`src/queue/admission.ts`) runs after the permit is held and before dispatch:

1. Run `host/status.sh --guard` over SSH. A non-zero exit refuses admission with reason `vram`.
2. Read `host/status.sh --json` and require `host.ready`, `queue.guard_ok`, and `queue.admit`.
3. Find the single `models` entry named `comfy`. It must be present and its `health` must be `ok`; `starting` or `down` refuses admission with reason `model-down`.

The job's `model` does not change the checks: there is only one runtime and one health row.
`AdmissionResult` is `{ ok: true }` or `{ ok: false; reason: "vram" | "model-down" | "instance-down"; detail }`.

When admission refuses:

- The job is not failed and remains `queued`.
- The dispatcher backs off exponentially and retries.
- The state is surfaced through the `admission` SSE event (`{jobId, ok, reason, detail}`) and the UI with the guard detail.
- An `instance-down` result makes the dispatcher request a provision.

The queue never stops ComfyUI to free VRAM.

## 5. Dispatcher state machine

The dispatcher (`src/queue/dispatcher.ts`) is a single-flight pump and the only component that moves a job out of `queued`.

```text
idle
  |  instance absent and queue non-empty -> provision (exclusive), stay idle
  |  instance not ready                  -> wait
  |  queue empty                         -> idle
  v
admit      Admission.admit(job)
  |  { ok:false } -> back off, re-admit, or provision if instance-down
  v
dispatch   claim the head atomically; adapter.submit(job, ctx) -> persist prompt_id; setStatus("running")
  v
await      adapter.poll(handle) on the poll interval; honor cancel
  v
collect    adapter.collect(handle) -> atomically written files and `available` output rows; setStatus("completed")
  v
release    release adapter session and global permit; loop
```

The claim is one transaction (`QueueStore.claimNext()`), so two pumps cannot claim the same job.
The dispatcher registers the in-flight run before awaiting `adapter.submit`, so a cancel can abort a submission still in flight.

A failed `adapter.submit` is classified: a retryable error (network, timeout, `429`, `5xx`) returns the job to `queued` with `attempt + 1`; a terminal error (`4xx`, malformed response) fails the job.
An unexpected non-`AdapterError` from `preflight`, `submit`, `poll`, or `collect` is a programming error: the dispatcher finalizes the job as `failed`, releases the permit, then rethrows so the process fails fast.

The dispatcher preflights the ComfyUI adapter once per instance lifecycle by calling `GET /system_stats`.
A successful preflight is cached until the instance leaves `ready`.

Interaction with provisioning:

- The dispatcher provisions lazily when the queue is non-empty.
- `Provisioner.ensureInstance()` is idempotent while an instance is live.
- While an exclusive lifecycle operation runs, admission is paused.
- If the instance is lost mid-run, the in-flight job becomes `interrupted` or `failed`.

Interaction with the watchdog:

- The watchdog tears down only when the queue is empty and no job is running, after 20 minutes of inactivity.
- Queue depth, submissions, reorders, output views, and proxied ComfyUI traffic are activity signals.
- Auto-teardown takes the same exclusive gate as the dispatcher and re-checks work before the first host attempt.

## 6. The ComfyUI adapter

`ModelAdapter` is model-agnostic; this build registers exactly one adapter, `ComfyAdapter`, for `model = "comfy"`.
It reaches the instance through the `comfyui` tunnel base URL (`ctx.baseUrl(port)`) and never assumes the instance is directly reachable.
`ModelAdapter`, `AdapterContext`, `AdapterHandle`, and `AdapterProgress` are defined in `control/src/types.ts`.

| Step | Wire call |
|---|---|
| Health | `GET /system_stats` |
| Submit | `POST /prompt` with `{prompt: <graph>, client_id: <job id>}` -> `{prompt_id}` |
| Progress | `GET /history/{prompt_id}` |
| Fetch | `GET /view?filename=&subfolder=&type=` for each history output descriptor |
| Cancel | `POST /interrupt`, then `POST /queue` with `{delete:[prompt_id]}` |

- `submit` posts `job.params.graph` and returns a handle with `remoteId = prompt_id`. It sends only the graph and `client_id` and never a client-supplied prompt id.
- `poll` reports `running` while the prompt is absent from history, `failed` when `status.status_str` is `error`, and `completed` otherwise. ComfyUI does not expose a reliable step count here, so `current`/`total` may be `null` and the UI shows an indeterminate state. The proxied `/comfy/ws` WebSocket may show richer per-node progress in the editor, but HTTP history is the queue's source of record.
- `collect` reads the history entry's output descriptors and downloads each artifact with `GET /view`. Descriptor lists are recognized by content (objects with a valid `filename`) under any key, so metadata arrays such as `animated`, `text`, `3d`, and `camera_info` are ignored while real file outputs are collected. It fails with a typed `AdapterError` for a malformed descriptor, a local filename collision, or zero outputs. Local filenames encode the job, type, subfolder, and filename into a safe hex alphabet (hashing long names), so same-named files from different folders cannot collapse.
- `cancel` aborts the local request, posts `/interrupt`, and deletes the prompt from the ComfyUI queue. The generation may already have started; cancel is best-effort and never stops the container.
- `resume` reattaches to a persisted `prompt_id` when history still has it, so an interrupted job can continue polling after a control-plane restart. If the prompt id is gone, the poll cannot complete and the job hits its timeout; the user can requeue it.

## 7. Per-user tagging and cross-user visibility

Attribution is `owner_user_id`; `tag` (`params.tag`) is an optional display label.
Every output row carries the owner and the model (`comfy`).

`architecture.md` §8 defines the `outputs` table.
`state` is `copying`, `available`, or `lost`.
The `(job_id, filename)` pair is unique when `job_id` is not null.
A repeated collect for the same job and filename upserts that row, so a retry cannot create a duplicate.
The row starts in `copying` before the file is written, moves to `available` only after the control-plane file is complete, and moves to `lost` if the write fails or the file later disappears.
`persistent_path` stays `null` unless a durable copy to the persistent volume actually happened and was verified; the control plane makes no such copy.

Visibility rules:

- Any authenticated user may list every output from every user (`GET /api/outputs`).
- Any authenticated user may download any output by id (`GET /api/outputs/:id/content`).
- Only the owner or an admin may delete an output.
- Listing supports `?user=` and `?model=` filters; the only model value is `comfy`.
- Outputs are regenerable by design, so no content checksum or hash-based dedup is required.

## 8. Output handling and teardown interaction

The control plane is the authoritative output store.
ComfyUI writes media on the instance; the adapter collects it over the tunnel into `ctx.outputsDir` before teardown.

- `collect` writes each artifact atomically into the control-plane outputs directory (flushed temporary file, rename, then directory fsync) and only then marks the output row `available`.
- A write failure marks the row `lost` and fails the job; the adapter never reports a successful collect with a missing file.
- Teardown runs only when the queue is empty and no job is running, so the queue drains before the instance goes away. Manual terminate waits for a running job, bounded by the fixed 600 s teardown timeout.
- If an `available` row's local file is later found absent by `GET /api/outputs/:id/content`, the row becomes `lost` and a `completed` job becomes `interrupted`; the same reconciliation runs at startup.

## 9. Persistence and resumability

Queue state lives in SQLite (WAL mode, foreign keys on) on the control plane.
`architecture.md` §8 owns the canonical DDL; the queue-relevant tables are `jobs`, `outputs`, and `activity`.

Boot and resume policy (`architecture.md` §12):

1. Migrate the DB, reconcile output rows, then mark every `running` job `interrupted`.
2. Refresh the persisted instance record (re-reading state from Massed) and reconcile the `comfyui` tunnel to a live instance if one exists; there is no separate SSH transport reconnect step at boot.
3. For each `interrupted` job, using the instance state:
   - If the instance is `ready` and the job has a persisted `remote_id`, the dispatcher re-enters `await` through `ComfyAdapter.resume` without a new submit.
   - If the instance is `ready` but the job has no `remote_id`, the dispatcher re-queues it as a fresh attempt, incrementing `attempt`.
   - If no instance is ready, the job stays `interrupted` and is not auto-retried. A user or operator may requeue it.
4. The attempt cap bounds automatic and manual retries.

Idempotency:

- Claiming a job is the `queued -> running` transition in one transaction.
- `remote_id` makes poll and collect idempotent; collecting the same remote output twice upserts the same `outputs` row.
- An output row only moves `copying -> available` after the atomic write, and to `lost` on a write failure or missing file.
- Lifecycle host scripts are idempotent and safe to re-run (`bootstrap.md`).

## 10. TypeScript interfaces

Every queue and adapter interface -- `QueueStore`, `Dispatcher`, `Admission`, `ModelAdapter`, `AdapterContext`, `AdapterHandle`, `AdapterProgress`, `DispatcherPhase`, and `Job`, `NewJob`, `JobFilter`, `JobView`, `ModelId`, `JobStatus`, `OutputRef`, `AdmissionResult` -- is defined in `control/src/types.ts`.
`ModelId` is exactly `"comfy"`.

`QueueStore.next()` returns the lowest-position `queued` job, or `null` when the queued set is empty.

## 11. HTTP and SSE surface

All routes are under `/api` and require an authenticated session.
Mutating API routes require the CSRF header (`x-control-csrf: 1`) and the `SameSite=Strict` cookie; the proxied ComfyUI image upload paths are the exception documented in `architecture.md` §7.
`architecture.md` §7 owns the full API table; the queue contributes these routes.

| Method | Path | Request | Response | Notes |
|---|---|---|---|---|
| GET | `/api/queue` | -- | `{jobs:JobView[]}` | Global order, all users. |
| POST | `/api/queue` | `JobSubmit` | `{job}` | Owner = caller; validates `model`, `kind`, `params.graph`. |
| PATCH | `/api/queue/:id` | `{position}` | `{job}` | Any user may reorder a queued job. |
| POST | `/api/queue/:id/bump` | -- | `{job}` | Move a queued job to position 0. |
| DELETE | `/api/queue/:id` | -- | `{ok:true}` | Owner or admin. |
| GET | `/api/jobs` | `?status=&model=&owner=` | `{jobs:JobView[]}` | Cross-user job list. |
| GET | `/api/jobs/:id` | -- | `JobView` | Includes `outputs`. |
| GET | `/api/jobs/:id/log` | -- | `{jobId,lines}` | Structured lifecycle log lines. |
| POST | `/api/jobs/:id/cancel` | -- | `{job}` | Owner or admin. |
| POST | `/api/jobs/:id/requeue` | -- | `{job}` | Owner or admin; `interrupted`/`failed` under the attempt cap. |
| GET | `/api/outputs` | `?status=&user=&model=` | `{outputs:OutputView[]}` | Cross-user visible; `status` filters `copying`, `available`, `lost`. |
| GET | `/api/outputs/:id/content` | -- | binary stream | Download. |

`DELETE /api/queue/:id` cancels a job before dispatch; cancelling a running job goes through `POST /api/jobs/:id/cancel` and the adapter's best-effort `/interrupt`.

SSE (`GET /api/events`) event types are single-sourced in `architecture.md` §7.
The queue contributes `queue.updated`, `job.updated`, `job.progress`, `output.updated`, `admission`, and `instance.status`; `watchdog.reminder` is the watchdog's escalating teardown reminder.

## 12. Queue limits and timing

The config schema is single-sourced in `architecture.md` §10.
Queue and lifecycle limits are fixed code constants, not runtime settings:

- Concurrency: fixed at 1; the single global permit.
- Maximum queue depth: `1000`. `POST /api/queue` returns `429` (`queue is full`) at or beyond this depth.
- Per-job dispatch/await timeout: `3600` s.
- Attempt cap: `5` for automatic and manual retries.
- Watchdog idle time before teardown: `20` minutes.
- Watchdog reminders: `[15, 10, 5]` minutes of idle.
- Watchdog evaluation cadence: every `30` s.
- `comfyui` tunnel: the only tunnel, mapping loopback `127.0.0.1:8188` to the instance's ComfyUI port.
- Teardown drain: `600` s bound on the pre-teardown drain and the host teardown invocation.

Guard thresholds are host constants, not runtime settings: `host/env.sh` defines `GPU_WARN_MB` (`120000`) used by `host/status.sh --guard`.
