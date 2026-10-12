# h3bench architecture and interface contract

This file is authoritative. If code and this document disagree, one of them is a
bug. Update the document in the same change as the code.

## 1. Goal

Measure MiniMax H3 quantization and acceleration arms on a 2x H200 NVL host
before production server sizing is frozen. We record **timing** (the primary
metric), **peak VRAM**, and the **generated media** for visual comparison.

Non-goals: Qwen-Image, production serving, model training, automated quality
scoring (there is no ground truth). Quality is judged by a human comparing
outputs.

## 2. Arms

Eight arms are defined in `config/arms.json`. Every arm is served through the
same SGLang-Diffusion HTTP API, so the engine is uniform.

| id | label | base | quantization | steps (NFE) | LoRA |
|----|-------|------|--------------|-------------|------|
| `bf16` | H3 BF16 (native) | H3 BF16 | none | 50 | — |
| `fp8` | H3 FP8 (near-lossless) | H3 BF16 | fp8 + FP8 text encoder | 50 | — |
| `bf16_8step` | H3 BF16 @ 8 steps (control) | H3 BF16 | none | 8 | — |
| `fp8_8step` | H3 FP8 @ 8 steps | H3 BF16 | fp8 + FP8 text encoder | 8 | — |
| `fp8_10step` | H3 FP8 @ 10 steps | H3 BF16 | fp8 + FP8 text encoder | 10 | — |
| `fp8_15step` | H3 FP8 @ 15 steps | H3 BF16 | fp8 + FP8 text encoder | 15 | — |
| `fp8_25step` | H3 FP8 @ 25 steps | H3 BF16 | fp8 + FP8 text encoder | 25 | — |
| `lightx2v_8step` | LightX2V Turbo 8-step | H3 BF16 | none | 8 | LightX2V |

The `fp8_*` arms form a step sweep on the FP8 path. `numInferenceSteps` stores
the endpoint-inclusive sigma grid point count, so the NFE column is one less
than the value in `arms.json` (8 → `9`, 10/15/25 → `11/16/26`; the 50-step
native arms pass `50`).

FastH3 and INT8 were evaluated and **excluded**:

- FastH3 (FastVideo) supports **T2VA only**; no FL2VA/Ref2VA checkpoint exists,
  so it cannot run 12 of the 13 cases.
- There is no near-lossless official INT8 for H3. SGLang `convrot_int8` is
  approximate (~23 dB PSNR); FP8 is the near-lossless arm.

## 3. H3 partitions

MiniMax H3 is split into two task partitions that must be served **separately**:

- `fl2va` serves `t2va` and `fl2va` requests.
- `ref2va` serves `ref2va` requests.

A single official-weights server cannot serve both. The engine therefore runs
each arm in two passes: launch `--model-variant fl2va`, run the FL2VA/T2VA
cases, stop it; launch `--model-variant ref2va`, run the Ref2VA cases, stop it.
Passes are sequential so the two full model copies never coexist in VRAM.

## 4. Components

```
bootstrap.sh ──installs──> system deps + Bun + TLS cert + password
     │
     └──starts──> Bun web app (systemd unit h3bench-web)
                    │
                    ├── HTTP API + static UI   (auth, SSE, upload, results)
                    ├── JobManager             (setup + benchmark jobs)
                    ├── CasePipeline           (zip -> manifest -> requests)
                    ├── BenchmarkEngine        (arms x cases x runs)
                    ├── SglangController       (docker run/stop/health)
                    └── MetricsCollector       (timing + nvidia-smi sampling)
```

Shell scripts are only used for host provisioning and model/image download;
everything stateful and interactive lives in the Bun app.

## 5. Directory layout

```
h3bench/
  bootstrap.sh
  env.sh
  config/{settings.json,arms.json,cases.overrides.json}
  scripts/*.sh
  docker/Dockerfile
  docs/*.md
  server/
    package.json  tsconfig.json
    src/{index.ts,types.ts,config.ts,db.ts,auth.ts,tls.ts,sse.ts,logger.ts}
    src/pipeline/{cases.ts,request.ts,sglang.ts,engine.ts,metrics.ts,jobs.ts,provision.ts}
    src/routes/*.ts
    src/web/{index.html,app.js,style.css}
    test/*.test.ts
  secrets/   (gitignored: password, cert, key, optional hf.env)
  logs/      (gitignored)
  data/      (gitignored: h3bench.sqlite, media/, uploads/)
  models/    (gitignored)
  outputs/   (gitignored)
```

## 6. Config

### `config/settings.json`

```jsonc
{
  "web":     { "host": "0.0.0.0", "port": 8443, "sessionHours": 12 },
  // "gpus": { "h3": "0,1", "ngpus": 2 },   // optional; auto-detected when omitted
  "sglang":  {
    "ports": { "fl2va": 30010, "ref2va": 30011 },
    "image": "h3bench/sglang:h3",
    "healthTimeoutSec": 1200,
    "requestTimeoutSec": 3600,
    "mediaMount": "/data/media"
  },
  "benchmark": {
    "runsPerCase": 3, "seed": 1,
    "defaultShortEdge": 768, "defaultDurationSec": 5.0, "defaultAspect": "auto",
    "vramSampleMs": 500
  },
  "security": { "maxLoginAttempts": 5, "lockoutMinutes": 15, "trustProxy": false }
}
```

All keys are required except `security.trustProxy` (defaults to `false`) and
`gpus`. When `gpus` is omitted the server auto-detects the visible GPUs with
`nvidia-smi --query-gpu=index` and uses all of them (`h3` = their comma-joined
ids, `ngpus` = the count); a single GPU is supported and yields `--num-gpus 1`
with no `--ulysses-degree`. An explicit `gpus` block, or the `H3BENCH_GPUS`
environment variable (a comma list such as `0` or `0,1`), overrides detection.
This file is the server's source of truth for SGLang ports, image, and limits;
the knobs in `env.sh` configure host provisioning and the shell scripts, not the
server.

`scripts/02-fetch-models.sh` downloads only the FP8 model set — the base
`MiniMax-H3` weights (quantized to FP8 at serve time by `--quantization fp8`)
and the `Qwen3-VL-32B-FP8` text encoder — into `models/` with
`hf download --local-dir` and uses the default Hugging Face cache
(`~/.cache/huggingface`), so an `hf auth login` performed by the service user
is found. The systemd unit loads `secrets/hf.env` (optional) via
`EnvironmentFile=-`; bootstrap writes it with `HF_TOKEN=...` (mode 0600) when
`HF_TOKEN` is set in its environment. The Setup panel can also write it at
runtime via `POST /api/setup/hf-token`; `POST /api/setup/models` reads the file
at request time and spawns the download script with `HF_TOKEN` in its
environment, so a token set from the UI takes effect without restarting the
service. The token is never returned by the API.

### `config/arms.json`

```jsonc
{
  "arms": [
    {
      "id": "bf16",
      "label": "H3 BF16 (native)",
      "quantization": "none",          // none | fp8
      "textEncoderFp8": false,
      "numInferenceSteps": 50,          // sigma grid points sent to SGLang
      "lora": null,                     // or { fl2va: {...}, ref2va: {...} }
      "partitions": {
        "fl2va":  { "flowShift": 12.0, "audioFlowShift": 3.0 },
        "ref2va": { "flowShift": 12.0, "audioFlowShift": 3.0 }
      }
    }
  ]
}
```

A LoRA entry is `{ "path", "weightName", "scale", "alpha" }` and may differ per
partition (LightX2V ships separate FL2VA and Ref2VA LoRAs with different flow
shifts). `numInferenceSteps` is the number of sigma points, i.e. an 8-step
adapter uses `9`.

`lora.path` is the Hugging Face repo id. `scripts/02-fetch-models.sh` no longer
fetches LoRA repos (the Setup button targets the FP8 arms only), so a LoRA arm
such as `lightx2v_8step` needs its repo fetched manually into
`models/<lora.path>`; `models/` is bind-mounted read-only at `/models`, so the
container is launched with `--lora-path /models/<lora.path>`. Keeping
`lora.path` as the repo id means the download directory and the container path
stay in sync.

### `config/cases.overrides.json`

Keyed by case id. Any subset of `{ partition, task, durationSeconds,
aspectRatio, shortEdge, numInferenceSteps, conditions, notes }` overrides the
auto-generated manifest entry. `conditions` replaces the generated list
entirely. This is how hand-verified mappings win over heuristics.

An override condition uses `file` (the media basename) instead of `uri`; the
pipeline resolves `file` to `file://` + `mediaMount` + `relPath` and rejects a
`file` that is not present in the case's media list. `frameIndex` and
`startTimeSeconds` are copied through when present.

## 7. Case pipeline

### Input

`quality-tests/*.zip`. Each zip contains one prompt text file and zero or more
media files. Filenames are human-written and inconsistent (zero padding,
"Video 1" vs "Video 01.mp4", plain vs bracketed tags), so mapping is
heuristic + override.

### Output: manifest (`data/manifest.json`)

```jsonc
{
  "generatedAt": "2026-10-03T00:00:00Z",
  "cases": [
    {
      "id": "jellyfish_02",
      "label": "JellyFish_02",
      "zip": "JellyFish_02.zip",
      "partition": "ref2va",             // fl2va | ref2va
      "task": "ref2va",                  // t2va | fl2va | ref2va
      "promptFile": "Jellyfish_Minimax_H3_Prompt.txt",
      "promptText": "...",
      "durationSeconds": 10.0,
      "aspectRatio": "1:1",
      "shortEdge": 768,
      "media": [ { "name": "Picture 1.png", "type": "image",
                   "relPath": "jellyfish_02/Picture 1.png" } ],
      "conditions": [
        { "type": "image", "uri": "file:///data/media/jellyfish_02/Picture 1.png",
          "role": "reference", "tag": "<Picture 1>" }
      ],
      "notes": "six ordered reference images"
    }
  ]
}
```

### Extraction

Media is extracted to `data/media/<case_id>/` with original filenames preserved.
`uri` is always `file://` + the in-container path (`mediaMount` + `relPath`).
The host directory is bind-mounted read-only at `mediaMount`.

### Task/partition inference

- If the case has exactly two images and the prompt mentions start/end or
  first/last framing -> `partition=fl2va`, `task=fl2va`, conditions are
  keyframes `frame_index 0` and `-1`.
- If it has one image and the prompt calls it a first frame -> `ref2va`
  reference (safe default; keyframe-only is rejected by ref2va validation).
- Zero media -> `task=t2va`, `partition=fl2va`, empty conditions.
- Everything else with media -> `ref2va`, ordered references in prompt-tag
  order.
- `cases.overrides.json` always wins.

### SGLang condition rules (hard constraints from the server)

- Allowed keys exactly: `type`, `uri`, `role`, `frame_index`,
  `start_time_seconds`.
- `type` in `image | video | video_audio | audio`.
- `role` in `keyframe | reference`.
- `frame_index` is required for keyframe images, allowed values `-1` or
  `0 <= i < alignedFrameCount`; duplicates rejected. FL2VA signatures are
  exactly `(0)`, `(-1)`, `(0, -1)`.
- `start_time_seconds` is only valid on `video`/`video_audio` references.
- Ref2VA requires at least one `reference`; a keyframe may also appear only if
  it matches an FL2VA signature.
- Multi-image ordered sets (JellyFish, Raven, Porcupine storyboard) cannot be
  keyframes; they become ordered `role:"reference"` conditions.
- `<Picture N>` / `<Video N>` / `<Audio N>` are one-based per modality and
  define condition order.

## 8. HTTP API

All routes are under `/api` and require an authenticated session except
`POST /api/login` and `GET /healthz`. Mutating routes also require the
`X-H3Bench: 1` header (CSRF guard) and a `SameSite=Strict` cookie.

| Method | Path | Body / params | Returns |
|--------|------|---------------|---------|
| GET | `/healthz` | — | `{ ok: true }` |
| POST | `/api/login` | `{ password }` | sets session cookie |
| POST | `/api/logout` | — | `{ ok }` |
| GET | `/api/session` | — | `{ authenticated, expiresAt }` |
| GET | `/api/status` | — | host, GPU, docker, model, image, active job summary |
| GET | `/api/arms` | — | configured arm list |
| GET | `/api/events` | SSE | `event: <type>\ndata: <json>` |
| GET | `/api/setup/log` | `?name=install-deps\|build` | `{ name, text }`, last 64 KB of `logs/<name>.log`; 404 if absent |
| POST | `/api/setup/host` | — | starts host provisioning job; 409 with guidance unless the service has passwordless sudo |
| POST | `/api/setup/models` | — | starts download job, passing the stored `HF_TOKEN` to the script |
| POST | `/api/setup/hf-token` | `{ token }` | writes `secrets/hf.env` (mode 0600); returns `{ ok, hfTokenSet }` |
| POST | `/api/setup/image` | — | starts image build job |
| GET | `/api/cases` | — | manifest |
| POST | `/api/cases/upload` | multipart `files[]` | uploaded zip names |
| POST | `/api/cases/rescan` | — | regenerated manifest |
| POST | `/api/benchmark/start` | `{ arms?, cases?, runs? }` | job id |
| POST | `/api/benchmark/stop` | — | `{ ok }` |
| GET | `/api/jobs` | — | job list |
| GET | `/api/jobs/:id` | — | job detail |
| GET | `/api/jobs/:id/log` | `?offset=` | `{ offset, lines[] }` for one job |
| GET | `/api/logs` | `?offset=` | `{ offset, lines[] }` across all jobs, each line carries `jobId` |
| GET | `/api/runs` | `?arm=&case=&partition=` | run rows |
| GET | `/api/runs/:id/output` | — | MP4 stream |
| GET | `/api/results/summary` | — | per arm x case aggregates |

Response bodies are JSON using the camelCase field names of the matching
interfaces in `src/types.ts` (`Run`, `Job`, `RunSummary`, `StatusSnapshot`,
`CaseManifest`, `Case`). List endpoints return `{ items: T[] }`. Errors return
`{ error: string }` with an appropriate 4xx/5xx status. `POST
/api/benchmark/start` returns `400` if any requested arm or case id is unknown;
`GET /api/runs/:id/output` returns `404` for an unknown run or a run with no
output, and rejects any stored path outside `outputs/`.

Host provisioning runs during `bootstrap.sh` because it needs root; the web
service usually has no passwordless sudo, so `POST /api/setup/host` returns
`409` and directs the operator to re-run bootstrap from a terminal.
`GET /api/setup/log` lets the UI follow that progress (and image builds) in the
browser; `name` is restricted to the `install-deps` and `build` allowlist.

Requests whose path does not start with `/api` are served as static files from
`src/web`; unknown paths fall back to `index.html` so the single-page UI can
handle client-side routing.

## 9. SSE events

`GET /api/events` emits newline-delimited `event:`/`data:` frames:

- `log`   `{ jobId, stream: "stdout"|"stderr", line }`
- `job`   `{ jobId, kind, status, startedAt, finishedAt, error, progress }`,
  where `progress` is `{ current, total, step }` or `null`
- `run`   `{ runId, armId, caseId, partition, runIndex, status, durationMs }`
- `status` `{ gpus, host, models, hfTokenSet, activeJob }`, emitted every 10 seconds
  while the server runs and backed by the same 2-second status cache as
  `GET /api/status`; `activeJob` is
  `{ id, kind, status, startedAt, progress }` or `null`. `activeJob` and
  `hfTokenSet` are recomputed on every call even when the rest of the snapshot
  is served from the 2-second cache, so a job that starts or finishes is
  reflected immediately.

`gpus` carries per-device `utilization`, `memoryUtilization`, `usedMb`,
`totalMb`, `temperatureC`, `powerDrawW`, and `powerLimitW` (the last three may be
`null` when the driver reports `[N/A]`). `host` carries `docker`, `nvidia`,
`bun`, plus `cpuPercent` (delta of `os.cpus()` times, `null` on the first
sample), `cpuCores`, `load1`, `memUsedMb`, and `memTotalMb` from `node:os`. This
is what the Host utilization panel renders.

### Job progress

Every job exposes a coarse progress value so the UI can show what is running
without interpreting logs. `JobProgress` is `{ current, total, step }`, where
`total` and `step` may be `null` when the fraction is unknown. It is held
in-memory by `JobManager` (not persisted), reported through `JobHandle.progress`,
and surfaced on every `job` SSE event and in `GET /api/status` as
`activeJob.progress`. Sources:

- `setup-models`: `readLines` parses the scripts' own `=== [n/N] label ===`
  stage markers into `current`/`total`/`step`; other setup scripts contribute a
  `step` label from their `=== label ===` headers with an unknown total.
- `benchmark`: `BenchmarkEngine` reports completed runs against the planned
  `arms x cases x runs` total. The `step` moves through `starting container`,
  then `loading model (Ns)` (heartbeat from `waitHealthy`'s `onWait`), then
  `case (run i/n)` before each run and `case complete` after it, so the panel
  shows motion during the multi-minute model load, not only between runs.

A `null` or `total: null` progress is indeterminate and the UI shows a spinner
instead of a percentage.

The client reconnects with `Last-Event-ID`; the server replays from a ring
buffer of the last 500 events. The stream opens with a `: connected` comment
and the hub sends a `: ping` comment every 15 seconds to keep intermediaries
from closing an idle connection. `Bun.serve` runs with `idleTimeout: 0` so
long-lived SSE connections are never reaped.

## 10. SQLite schema (`data/h3bench.sqlite`)

```sql
CREATE TABLE jobs (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL,
  params TEXT NOT NULL DEFAULT '{}', error TEXT,
  started_at TEXT, finished_at TEXT, created_at TEXT NOT NULL);
CREATE TABLE runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  arm_id TEXT NOT NULL, case_id TEXT NOT NULL, partition TEXT NOT NULL,
  run_index INTEGER NOT NULL, seed INTEGER NOT NULL,
  status TEXT NOT NULL, duration_ms INTEGER, vram_peak_mb INTEGER,
  load_ms INTEGER, output_path TEXT, error TEXT,
  started_at TEXT, finished_at TEXT,
  UNIQUE(arm_id, case_id, run_index));
CREATE TABLE job_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL,
  ts TEXT NOT NULL, stream TEXT NOT NULL, line TEXT NOT NULL);
CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY, expires_at TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE login_attempts (
  client_key TEXT PRIMARY KEY, count INTEGER NOT NULL, locked_until TEXT);
```

Job log lines are also persisted in `job_logs` so the UI can page them; the SSE
ring buffer is only a live convenience.

`status` values: `queued | running | completed | failed | cancelled |
interrupted`. On startup any `running` job/run becomes `interrupted` so it can
be resumed or retried. A job that fails writes `job failed: <message>` to its
own log (stderr) in addition to storing the message in `jobs.error`, so the
Logs panel is never empty when a job dies before producing output.

## 11. Benchmark engine

For each selected arm, for each partition that has selected cases:

1. Ensure media extracted and manifest built.
2. Start SGLang container for `(arm, partition)`; wait for `GET /health` to
   return 200 (timeout `healthTimeoutSec`).
3. Optionally warm up with a small request; record `load_ms` separately.
4. For each case, for `runsPerCase` runs: build request from the manifest +
   arm params, POST `/v1/videos`, poll `GET /v1/videos/{id}` until
   `completed|failed`, then GET `/v1/videos/{id}/content`.
5. Record `duration_ms` = submit-to-content wall clock, `vram_peak_mb` from
   sampling, `output_path`, `seed`, and any structured stage timings parsed
   from the server log.
6. Stop the container; move to the next pass.

Run `i` (0-based) uses `seed = benchmark.seed + i`, so the seed depends only on
the run index and is identical across arms and cases; this is what makes the
runs comparable.

Results are written to `outputs/<arm>/<case>/run-<n>.mp4`. The engine is
idempotent: a `completed` run is skipped on resume unless `force` is set.

## 12. Metrics

- `duration_ms`: wall clock from POST to downloaded content. Primary metric.
- `vram_peak_mb`: max `memory.used` across owned GPUs sampled every
  `vramSampleMs` during the run.
- `load_ms`: container start to first healthy response.
- Structured per-stage timings when the server emits them; stored as JSON in
  `runs.error` is forbidden — use a dedicated `stage_timings` column if added
  (document it here first).
- Aggregates per `(arm, case)`: median, min, max over successful runs.

## 13. Security

- Password: 5 random words from an embedded English list, generated at
  bootstrap, stored as a scrypt hash in `secrets/password.hash`; plaintext
  printed once to the terminal and never persisted. Verification uses the
  asynchronous `scrypt` (never the blocking form) and is capped at 4 concurrent
  verifications so a burst of login attempts cannot stall the event loop.
- Sessions: random 32-byte token, HttpOnly + Secure + SameSite=Strict cookie,
  expiry `sessionHours`, stored hashed in SQLite.
- Login lockout after `maxLoginAttempts` failures for `lockoutMinutes`. Attempts
  are keyed by a client key derived from the socket peer address
  (`server.requestIP(req)`, passed into `Router.handle`).
- `security.trustProxy` defaults to `false`. When `true`, the router honours the
  first `X-Forwarded-For` entry as the client key instead of the socket address;
  enable it only behind a trusted reverse proxy, since the header is otherwise
  spoofable.
- TLS: `ensureTls(secretsDir, host)` generates a self-signed cert at
  `secrets/tls.crt` + `secrets/tls.key` (0600) with `openssl` and reuses it if
  present. The SAN covers `DNS:localhost` and `IP:127.0.0.1` plus the first
  non-loopback IPv4 address (or `127.0.0.1` when none exists) as an `IP:` or
  `DNS:` entry. The UI shows a one-time trust notice.
- No secret is ever logged or returned by the API.

## 14. Resumability

- Killing the web app mid-run leaves `running` rows; on boot they become
  `interrupted` and the engine can resume (skips `completed` runs).
- Model downloads and image build are idempotent shell scripts; re-running is
  safe.
- SQLite is opened in WAL mode.

## 15. Testing (GPU-free)

- `server/test/mock-sglang.ts`: an HTTP server implementing `/health`,
  `POST /v1/videos`, `GET /v1/videos/:id`, `GET /v1/videos/:id/content`,
  returning a tiny deterministic MP4-ish payload and configurable latency.
- Unit tests for the case parser, request builder, auth, session, job state
  machine, metrics aggregation, and config validation.
- One end-to-end test: build a manifest from fixture zips, run the engine
  against the mock with a fake `SglangController`, assert run rows, outputs,
  and summary aggregates.
- `SglangController` is injected so tests never invoke Docker.

## 16. Module interfaces (TypeScript contract)

These signatures are fixed so workstreams can be built in parallel. Types live
in `src/types.ts`.

```ts
// config.ts
interface Paths { root; config; data; logs; secrets; models; outputs; cases; media; dbPath; manifestPath }
function resolvePaths(root: string): Paths
function loadSettings(root: string, options?: { detectedGpuIds?: number[] }): LoadedSettings
function detectGpuIds(): number[]   // nvidia-smi --query-gpu=index, [] on failure
function parseGpuIndices(stdout: string): number[]   // newline list, skips blanks
function loadArms(root: string): Arm[]
function loadOverrides(root: string): CasesOverrides
// LoadedSettings = Settings with security.trustProxy resolved to a boolean
// (default false). Validation rejects missing keys, non-integer or
// non-positive values where integers are required, and out-of-range ports.

// db.ts  (bun:sqlite, WAL)
class Store {
  static open(path: string): Store
  createJob(job: Job): void; updateJob(id: string, patch: Partial<Job>): void
  getJob(id: string): Job | null; listJobs(limit?: number): Job[]
  markRunningInterrupted(): number
  appendJobLog(jobId: string, stream: string, line: string): void
  getJobLogs(jobId: string, offset: number, limit?: number): { lines: {stream;line;ts}[]; nextOffset: number }
  getJobLogsAll(offset: number, limit?: number): { lines: {jobId;stream;line;ts}[]; nextOffset: number }
  createRun(run: Omit<Run, "id">): number; updateRun(id: number, patch: Partial<Run>): void
  getRun(id: number): Run | null
  listRuns(filter: { armId?; caseId?; partition? }): Run[]
  findRun(armId: string, caseId: string, runIndex: number): Run | null
  markRunningRunsInterrupted(): number
  getKv(key: string): string | null; setKv(key: string, value: string): void
  createSession(tokenHash: string, expiresAt: string): void
  getSession(tokenHash: string): { expiresAt: string } | null
  deleteSession(tokenHash: string): void
  deleteExpiredSessions(now: string): void
  getLoginAttempts(clientKey: string): { count: number; lockedUntil: string | null }
  recordLoginFailure(clientKey: string, max: number, lockoutMinutes: number): void
  clearLoginFailures(clientKey: string): void
}

// auth.ts
class Auth {
  static ensurePassword(secretsDir: string): { created: boolean; password?: string }
  login(password: string, clientKey: string): Promise<{ token: string } | { error: string }>
  validate(token: string | undefined): Promise<boolean>
  logout(token: string): Promise<void>
  expiry(token: string | undefined): string | null
}

// sse.ts
class SseHub { stream(req: Request): Response; emit(event: SseEvent): void }

// pipeline/jobs.ts
class JobManager {
  start(kind: JobKind, params: Record<string, unknown>, runner: (h: JobHandle) => Promise<void>): string
  cancel(id: string): void
  active(): Job | null
  isRunning(): boolean
  resumeOnBoot(): void
  progressOf(id: string): JobProgress | null
}
interface JobHandle {
  id: string
  log(stream: "stdout" | "stderr", line: string): void
  progress(patch: Partial<JobProgress>): void
  throwIfCancelled(): void
}

// router.ts
interface RequestInfo { clientIp: string }
class Router {
  add(method: string, pattern: string, handler: Handler, opts?: { public?: boolean }): void
  handle(req: Request, clientIp?: string): Promise<Response>
}
type Handler = (req: Request, params: Record<string, string>, ctx: AppContext, info: RequestInfo) => Promise<Response> | Response

// pipeline/cases.ts
class CaseService {
  scan(): Promise<CaseManifest>                       // re-extract + build manifest
  manifest(): CaseManifest
  uploadZips(files: { name: string; bytes: Uint8Array }[]): Promise<string[]>
}
function runSeed(settings: Settings, runIndex: number): number
function buildRequest(c: Case, arm: Arm, seed: number): BenchmarkRequest

// pipeline/sglang.ts
interface SglangLaunchSpec {
  armId; partition; port; modelVariant; quantization; textEncoderFp8; lora
  arm?: Arm            // the real arm, passed through to buildSglangArgs
}
interface SglangController {
  launch(spec: SglangLaunchSpec): Promise<void>
  waitHealthy(port: number, signal?: AbortSignal, onWait?: (elapsedMs: number) => void): Promise<void>
  submit(port: number, body: BenchmarkRequest): Promise<string>
  poll(port: number, id: string): Promise<{ status: string; error?: string }>
  fetchContent(port: number, id: string, destPath: string): Promise<number>
  stop(armId: string, partition: Partition): Promise<void>
}

// pipeline/metrics.ts
interface MetricsCollectorLike {
  start(): void
  stop(): Promise<number>   // peak MB over the owned GPUs, awaits any in-flight sample
  peakMb(): number
}

// pipeline/engine.ts
class BenchmarkEngine {
  run(selection: BenchmarkSelection, h: JobHandle): Promise<void>
  stop(): void
  resume(h: JobHandle): Promise<void>
}
```

`SglangController.submit` maps each manifest condition to the SGLang wire
format: `frameIndex` -> `frame_index`, `startTimeSeconds` ->
`start_time_seconds`, and the internal `tag` field is stripped (only `type`,
`uri`, `role`, and the two optional numeric fields are sent).
`SglangController.fetchContent` resolves to the number of bytes written.

`AppContext` carries `{ settings, arms, overrides, paths, store, auth, sse,
jobs, cases, engine }`. Route modules receive it and register onto the shared
`Router`.
