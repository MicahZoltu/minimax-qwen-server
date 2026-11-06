# Host bootstrap and lifecycle contract

This document is the authoritative contract between the control plane (which orchestrates a transient instance over SSH) and the scripts that run **on** that instance.
It covers bootstrap, readiness, status, the up lifecycle, and teardown.
It does not describe the control-plane side of provisioning; see `provisioning.md`, `architecture.md`, `queue.md`, and `storage.md`.

The instance is ephemeral and per-minute billed.
It is created, bootstrapped, served, drained, and terminated inside one control-plane lifecycle.
All host state that must survive termination lives on the Massed persistent volume (`storage.md`); everything else is disposable.

## 1. Scope and division of labour

The control plane owns identity, the database, the queue, tunnels, artifact distribution, and output delivery.
It never exposes the instance publicly and never asks a user to reach it directly.
The host scripts own exactly one thing: turning a freshly booted GPU instance into a ready serving node, reporting its state, and shutting it down cleanly.

Rules that apply to every host script:

- **Idempotent.** Re-running a script converges to the same state; it never duplicates work it can detect as done.
- **Non-interactive.** No prompts, no TTY assumptions. Inputs arrive through `host/env.sh` and the environment.
- **Explicit cwd and absolute paths.** The caller sets the working directory and passes absolute paths. Scripts resolve their own directory from `BASH_SOURCE` and never assume the caller's cwd.
- **No secrets baked in.** Tokens arrive at runtime (`§8`, `§9`).
- **Fail fast.** A step that cannot succeed stops the sequence with a documented exit code (`§3`).

`host/` payload:

| Script | Responsibility |
| --- | --- |
| `bootstrap.sh` | Preflight, verify and (on first run) populate the persistent volume, fetch artifacts, load/build the ComfyUI image, start ComfyUI, signal readiness. |
| `up.sh` | Start or restart the ComfyUI container from the local NVMe artifact set. Called by `bootstrap.sh` and by the control plane to recover a crashed container. `up.sh` and `up.sh comfy` are equivalent. |
| `down.sh` | Gracefully stop the ComfyUI container (no output copy, no sync). Used for a container-level restart, not for teardown. |
| `teardown.sh` | Drain, stop the ComfyUI container, copy outputs to the volume, `sync` the volume, write the completion marker. |
| `status.sh` | Emit machine-readable status JSON; `--guard` is the queue admission check. |
| `env.sh` | Single source of truth for paths, ports, container names, GPU id, model file list, and guard thresholds. |

The control plane invokes every one of these over SSH with an explicit cwd and absolute paths. `teardown.sh` is part of the host payload even though the launch path does not require it.

There is exactly one runtime container, `comfy`, running ComfyUI on port `8188`.
It serves both the MiniMax H3 and Qwen-Image 2.1 workflows from the model files under `/opt/ComfyUI/models`.

## 2. The launch `command` entrypoint

Massed Compute's `POST /instance/launch` accepts a single `command` string and `sshKeys[]` (no cloud-init, no separate user-data channel).
The string is the only provisioning hook, so it must be self-contained and safe to re-run.

The control plane composes a one-line command that carries **non-secret** bootstrap parameters inline, fetches the host payload from the control plane's own origin, extracts it under `host.payloadDir`, and runs `bootstrap.sh`:

```bash
VOLUME_NAME="$VOLUME_NAME" WORK_DIR="$WORK_DIR" \
MODELS_SOURCE="$MODELS_SOURCE" IMAGE_SOURCE="$IMAGE_SOURCE" \
ARTIFACT_BASE_URL="$ARTIFACT_BASE_URL" MASSED_CP_URL="$MASSED_CP_URL" \
HOST_SESSION_ID="$HOST_SESSION_ID" HOST_LAUNCH_TOKEN="$HOST_LAUNCH_TOKEN" \
bash -lc 'set -euo pipefail; curl -fsSL -H "Authorization: Bearer $HOST_LAUNCH_TOKEN" "$MASSED_CP_URL/host/payload.tar.gz" -o /tmp/host-payload.tar.gz; mkdir -p /opt/massed; tar -xzf /tmp/host-payload.tar.gz -C /opt/massed; exec bash /opt/massed/host/bootstrap.sh'
```

The payload tarball contains `host/`, `tools/comfy/`, and `examples/`, so after extraction `HOST_ROOT` is `/opt/massed/host`, `COMFY_CONFIG_DIR` is `/opt/massed/tools/comfy`, and the ComfyUI build fallback can run.

Contract points:

- The command must be a single line; the control plane never sends a heredoc or embedded newline. The control plane invokes every host script by its absolute remote path (`/opt/massed/host/<script>`) over SSH, so no working directory is assumed.
- Massed runs the launch `command` as `root` from `/root` with `/bin/sh`, so the command wraps its sequence in `bash -lc` rather than relying on the caller's shell or working directory.
- Only non-secret values appear inline: `MASSED_CP_URL`, `HOST_SESSION_ID`, `VOLUME_NAME`, `WORK_DIR`, the artifact-source selectors (`§9`), and `ARTIFACT_BASE_URL`. The short-lived `HOST_LAUNCH_TOKEN` is a capability token, not the secret itself.
- The payload fetch carries `Authorization: Bearer $HOST_LAUNCH_TOKEN`: the control plane's `/host/*` and `/artifacts/*` routes are session-free but launch-token-gated, so the instance can fetch before any session exists without those routes being openly readable.
- **Secrets never appear inline.** `bootstrap.sh` exchanges `HOST_LAUNCH_TOKEN` at `GET $MASSED_CP_URL/host/secrets` for the runtime secrets (`HF_TOKEN`) and holds them only in the process environment; they are never logged or written to the status JSON.
- The payload is a versioned tarball served from the control plane, not from the instance. The instance makes an outbound HTTPS fetch with normal certificate validation; it never listens.
- `bootstrap.sh` is safe to re-run. If the payload fetch or any later step was interrupted, the control plane may re-issue the same command or run the script again over SSH.
- `sshKeys[]` installs the control plane's key so the control plane can SSH in immediately after boot to poll status (`§8`, `§9`). There is no other inbound path.

After the payload lands, `bootstrap.sh` reads `host/env.sh`, overlays any values the control plane supplied in the environment, and executes `§3`.

## 3. `bootstrap.sh` sequence

`bootstrap.sh` runs as the service user (non-root; see `§8`).
It executes the steps below in order, writing each result into the status JSON as it goes.
Any step that fails writes `phase: "failed"` with the step name and exits with the documented code.
Re-running resumes from the first incomplete step.

**Exit codes**

| Code | Meaning |
| --- | --- |
| `0` | Ready: ComfyUI is healthy, readiness signaled. |
| `2` | Usage/config error (missing required env, bad path). |
| `10` | Preflight failed. |
| `20` | Persistent volume not mounted, or population of an empty volume failed. |
| `30` | Artifact fetch failed. |
| `40` | Image build or load failed. |
| `50` | Container failed to start or never became healthy. |
| `70` | Readiness signal not written within the timeout. |

### 3a. Preflight

Verify the machine is the expected shape before touching the volume.
Fail with `10` on any mismatch.

- Exactly one GPU is visible and it is an H200 NVL (141 GB nominal, ~138 GB usable after driver/ECC/context overhead).
- NVIDIA driver present and new enough for the pinned CUDA in the image; `nvidia-smi` succeeds.
- Docker present with the NVIDIA container runtime registered. If either is missing, install them from the installer logic before continuing; the base image is whatever Massed boots, not a preconfigured GPU image.
- Local NVMe work area exists with enough free space for models + image + outputs + slack (`§7` out-of-disk).
- Outbound network to the control plane origin and to the configured artifact source.

After these checks, `bootstrap.sh` disables SSH password authentication so only the injected key can log in (`§8`).

### 3b. Verify and populate the persistent volume

The launch response is not trustworthy on this point: a launch `warning` means a volume **failed to attach**, and the instance still bills.
So bootstrap independently verifies the volume.
This section is the authoritative volume-warning policy; `provisioning.md` §4.1 and `storage.md` point here.

- Assert `$PERSISTENT_MOUNT` is a mountpoint (`mountpoint -q`); it equals `/persistent/<name>`.
- Define **populated**: `manifest.json` is present and valid, and the completion markers required for the kinds configured `massed-persistent` are present. When models are persistent, each of the seven model files that `up.sh` mounts under `models/` (listed in `host/env.sh` as `COMFY_MODEL_FILES_H3` and `COMFY_MODEL_FILES_QWEN`) must exist and have a matching `<file>.populate-complete` marker. When images are persistent, the ComfyUI image tarball `images/$COMFY_IMAGE_TARBALL` must have a matching `<tarball>.populate-complete` marker. A kind whose source is not `massed-persistent` is not required. `host/env.sh` owns this predicate (`volume_is_populated`), so `bootstrap.sh` and `status.sh` agree on it.
- **Legacy volumes.** When a valid manifest predates the completion markers, bootstrap backfills markers only for the artifact kinds configured `massed-persistent` and present under the current flat layout, so a pre-existing populated volume is adopted without re-downloading or rebuilding. A model file or image tarball is not adopted when the manifest is missing or invalid, or when it is absent or empty; that artifact is redone by POPULATE. Adoption is keyed to the exact names in `host/env.sh`, so retired directory layouts (`models/MiniMax-H3`, `models/Qwen-Image-2.1`) and the retired tarball names (`comfyui-h3-qi21.tar`, `comfyui-h3-qi21-v044.tar`) are ignored; the current image is built or fetched under `comfyui-v044.tar` instead.
- **Population (first run).** POPULATE runs only when at least one configured source is `massed-persistent`, and it processes only the kinds configured `massed-persistent`; a `control-server`, `registry`, or `hf-download` kind is never written to the volume. If such a volume is mounted but not populated, bootstrap enters the POPULATE phase (§3b.1) instead of failing, so the very first run needs no pre-seeding. Population is idempotent and resumable.
- **Policy.** If the volume did **not mount** and **any** configured `ArtifactSource` is `massed-persistent`, stop with `20`; the control plane alerts the operator and offers a relaunch. A missing mount is still fatal because population requires the volume, and a silent fallback to `hf-download` would burn unbudgeted time and egress.
- When no configured source is `massed-persistent`, POPULATE is skipped entirely: bootstrap neither downloads nor populates artifacts, and the volume is used only for best-effort outputs. If the volume is not mounted in that case, the launch continues degraded but artifact fetching proceeds from the configured non-persistent sources.
- If a `massed-persistent` source is configured and population fails, stop with `20`.

#### 3b.1 POPULATE phase

Runs only when at least one source is `massed-persistent`, the volume is mounted, and the volume is not populated.
Each configured persistent kind gets its own completion marker, and a step is skipped only when that artifact and its marker are both present, so re-running after an interruption resumes without redoing completed work.
A kind whose source is not `massed-persistent` is skipped entirely and is never written to the volume.

1. **Models (only when `MODELS_SOURCE=massed-persistent`).** Download each of the seven Comfy-Org files from its Hugging Face repository with `hf download <repo> <file> --local-dir <stage>` into `$SCRATCH_DIR/fetch/<basename>.$$` on local NVMe, then move it into `$MODEL_DIR/<file>`; from there, whole-file copy it into a temporary path on the volume and rename it into `/persistent/<name>/models/<file>` only after the copy succeeds. `<file>.populate-complete` is written only after the rename succeeds. The token comes from `GET /host/secrets` when available (the `hf-download` path, §2); it is never logged, and a public repository works without one. A file whose marker exists is skipped; a destination without the marker is replaced without deleting the previous file on a transient failure.
2. **Image (only when `IMAGE_SOURCE=massed-persistent`).** Build the ComfyUI runtime (`$COMFY_IMAGE`) from `$COMFY_CONFIG_DIR/Dockerfile.debian` when no prebuilt tarball is present in `$IMAGE_DIR`, then `docker save` it to `/persistent/<name>/images/<tarball>` through a temporary file and rename, and write `<tarball>.populate-complete` only after the rename succeeds. The tarball is skipped only when both the tarball and its marker exist. If a prebuilt tarball is already present in `$IMAGE_DIR`, it is loaded instead of rebuilt.
3. **Manifest.** Write `/persistent/<name>/manifest.json` **last**, only after every required artifact and completion marker is present, recording `version`, `populated_at`, the configured persistent model file list and image tarball list. Because the manifest is written last, a crash mid-populate leaves no manifest and the next run re-enters POPULATE.

Population progress is recorded in the status JSON (`host.volume.state` and `host.volume.progress`, §3g) so the control plane and UI can show first-run progress.
On failure the step stops the sequence with exit `20` because POPULATE only runs when a persistent source is configured.

### 3c. Fetch artifacts (ArtifactSource)

Artifacts are fetched into the local NVMe work area, because all live I/O must be local (`storage.md`).
The source is pluggable and selected by the control plane (`§9`).
This document owns the host-side mechanics; `storage.md` owns the source definitions.

- `hf-download` (default for models): fetch the seven model files from Hugging Face straight into local NVMe; uses a runtime token from `§8` when one is configured and works against a public repository without one. This is the only source that needs egress to HF, and it is model-only.
- `control-server` (default for images): the control plane serves the files at `$ARTIFACT_BASE_URL/*` (`GET /artifacts/*`; `architecture.md` §7). Each download is written to a temporary file and renamed only after `curl` succeeds, so an interrupted transfer cannot leave a partial archive that is later `docker load`ed.
- `massed-persistent`: whole-file copy from `/persistent/<name>/models` and `/persistent/<name>/images` to local NVMe. Whole-file copy is the only pattern that behaves well on the volume; do not copy directory trees file-by-file, and never run many small reads in parallel. Large model files are copied as whole files. It requires POPULATE.
- `registry`: pull the ComfyUI image from a registry instead of loading a tarball. A registry is image-only; the control plane rejects it for models rather than letting it become a silent volume read or no-op.

The source matrix is fixed:

| Artifact kind | Default | Allowed sources |
| --- | --- | --- |
| `models` | `hf-download` | `hf-download`, `massed-persistent` |
| `image` | `control-server` | `control-server`, `registry`, `massed-persistent` |

The model set is seven full, non-pruned Comfy-Org INT8 files (not weight-pruned variants):

| Repository | File under `$MODEL_DIR` |
| --- | --- |
| `Comfy-Org/MiniMax-H3` | `diffusion_models/minimax_h3_ref2va_int8_convrot.safetensors` |
| `Comfy-Org/MiniMax-H3` | `text_encoders/qwen3vl_32b_minimax_h3_int8_convrot.safetensors` |
| `Comfy-Org/MiniMax-H3` | `vae/minimax_h3_video_vae_fp16.safetensors` |
| `Comfy-Org/MiniMax-H3` | `vae/minimax_h3_audio_vae_fp32.safetensors` |
| `Comfy-Org/Qwen-Image-2.1` | `diffusion_models/qwen_image_2.1_int8_convrot.safetensors` |
| `Comfy-Org/Qwen-Image-2.1` | `text_encoders/qwen3vl_8b_int8_convrot.safetensors` |
| `Comfy-Org/Qwen-Image-2.1` | `vae/qwen_image_2.1_vae_bf16.safetensors` |

The full BF16 H3 weights cannot co-reside with the Qwen-Image 2.1 set on the 141 GB card, which is why both families use the INT8 files.
The `hf-download` path stages each file under `$SCRATCH_DIR/fetch/<basename>.$$` and then moves it into `MODEL_DIR`, so an interrupted transfer never leaves a partial model file.

Image handling depends on the source: `control-server` and `massed-persistent` load a prebuilt tarball with `docker load`; `registry` pulls; a source that supplies neither builds the image from `$COMFY_CONFIG_DIR/Dockerfile.debian`.
The image artifact is the single ComfyUI image (`COMFY_IMAGE` / `COMFY_IMAGE_TARBALL`).
The image tarball name (`COMFY_IMAGE_TARBALL`) is validated as a plain filename: non-empty, not absolute, and free of `..` and path separators (`storage.md` §5).
Model file paths are fixed relative constants from `host/env.sh`, not untrusted input.

Copy throughput from `/persistent` to local NVMe is the dominant term in boot time when a persistent source is selected.
Emit progress into the status JSON so the control plane can distinguish "copying" from "stuck".

### 3d. Build or load the runtime image

Prefer loading a prebuilt ComfyUI image tarball; build only as a fallback.
A build failure is `40`.
The per-`ArtifactSource` rule is: `control-server` downloads `images/<tarball>` and `docker load`s it, `massed-persistent` copies it from the volume and `docker load`s it, and `registry` pulls.
The host retains its Dockerfile build fallback for a source that supplies neither a tarball nor a registry reference.

```bash
if [ -f "$WORK_DIR/images/$COMFY_IMAGE_TARBALL" ]; then
	docker load -i "$WORK_DIR/images/$COMFY_IMAGE_TARBALL"
elif [ "$IMAGE_SOURCE" = registry ]; then
	docker pull "$COMFY_IMAGE"
else
	docker build --build-arg COMFYUI_REF="$COMFYUI_REF" --build-arg COMFYUI_COMMIT="$COMFYUI_COMMIT" \
		-f "$COMFY_CONFIG_DIR/Dockerfile.debian" -t "$COMFY_IMAGE" "$COMFY_CONFIG_DIR"
fi
docker image inspect "$COMFY_IMAGE" >/dev/null
```

The ComfyUI Dockerfile is `Dockerfile.debian` in `tools/comfy/` (`$COMFY_CONFIG_DIR`); it pins `python:3.12-slim-trixie` by digest, pins apt to the Debian snapshot over HTTPS, installs `requirements.v044.lock`, and pins `COMFYUI_REF` and `COMFYUI_COMMIT`.
Because a build can consume tens of GB of layer store, free space is re-checked (`§7`) before and after each load/build.

### 3e. Start the server on the single GPU

One GPU, one runtime.
Start the ComfyUI container with `--highvram` so the INT8 diffusion and text-encoder weights stay resident instead of being unloaded between prompts.

```bash
bash "$HOST_ROOT/up.sh" comfy
```

`up.sh` is the single place that knows the container launch pattern (GPU device, `--ipc=host`, shared memory, `PYTORCH_CUDA_ALLOC_CONF`, bind mounts, and the ComfyUI config under `../tools/comfy/`).
It is called by bootstrap and by the control plane to recover a crashed container (`§5`).
Container name, port, and the GPU id come from `env.sh`.
Container mounts are:

| Host path | Container path | Mode | Purpose |
| --- | --- | --- | --- |
| `$MODEL_DIR` | `/opt/ComfyUI/models` | read-only | seven model files in `diffusion_models/`, `text_encoders/`, and `vae/` |
| `$COMFY_INPUT_DIR` | `/opt/ComfyUI/input` | read-write | uploaded reference images, durable across container recovery |
| `$OUTPUT_DIR` | `/outputs` | read-write | generated outputs, passed as `--output-directory /outputs` |
| `$COMFY_WORK_DIR` | `/opt/ComfyUI/user` | read-write | ComfyUI user state |
| `$COMFY_CONFIG_DIR` | `/comfy-config` | read-only | this deployment config |

### 3f. Wait for health

Poll ComfyUI's `GET /system_stats` endpoint until it reports ready or the timeout expires.
On timeout, stop with `50` and record that the container never became healthy.
There is no post-health phase: ComfyUI has no graph-capture phase to exercise, so bootstrap goes straight from health to readiness.

### 3g. Signal readiness

Readiness is a status file, not a process exit.
After the health check, `bootstrap.sh` removes any stale status file, writes the status JSON atomically (write to a temp file in the same directory, then `mv` it into place), and exits `0` only when the on-disk JSON matches this session and the just-written `updated_at` and reports `phase: "ready"` with `ready: true`.
The control plane polls this file, or runs `status.sh`, over SSH.
The status JSON is the machine-readable readiness signal; the `host.phase` and `host.ready` fields are authoritative.

The control plane opens the ComfyUI reverse tunnel (`comfyui`) after SSH is reachable and before it polls the health JSON, so it can reach the host service without any public exposure (`architecture.md`; failure to open a tunnel marks the launch `error` — `provisioning.md` §4.5).

**Status JSON** (also the output of `status.sh`, `§4`).
This section is the canonical schema; `architecture.md` §3 and `queue.md` point here. `status.sh` emits exactly one JSON object with top-level keys `host`, `gpus`, and `models`.
Each `models` entry uses `name` (not `model`) and carries both `vram_used_mb` and `vram_used_gb`. There is exactly one entry, `comfy`:

```json
{
	"host": {
		"schema_version": 1,
		"phase": "ready",
		"ready": true,
		"session_id": "HOST_SESSION_ID",
		"started_at": "2026-01-01T00:00:00Z",
		"updated_at": "2026-01-01T00:12:30Z",
		"bootstrap_step": "ready",
		"error": null,
		"volume": { "name": "VOLUME_NAME", "mounted": true, "populated": true, "state": "populated", "populated_at": "2026-01-01T00:01:00Z", "synced_at": null, "progress": null },
		"docker": { "available": true, "runtime": "nvidia", "containers_running": 1 },
		"disk": { "local_free_gb": 412, "local_total_gb": 750 },
		"queue": { "guard_ok": true, "busy": false, "admit": true },
		"outputs": { "pending_sessions": [] }
	},
	"gpus": [
		{ "index": 0, "name": "H200 NVL", "vram_total_mb": 143771, "vram_used_mb": 100352 }
	],
	"models": [
		{ "name": "comfy", "container": "comfy", "port": 8188, "running": true, "health": "ok", "vram_used_mb": 100352, "vram_used_gb": 98.0 }
	]
}
```

`host.phase` is one of `bootstrapping`, `ready`, `degraded`, `draining`, `torn_down`, `failed`. `host.ready` is true only in `ready`.
The file lives on local NVMe under `$HOST_STATE_DIR` and is not synced to the volume.

`host.volume.state` is one of `empty`, `populating`, `populated`, `error`. `empty` means the mount is present but not populated (or not mounted) and is deliberately distinct from an error, so the control plane can show "volume not yet populated" without treating the launch as failed. `populating` carries a coarse `progress` marker (`step`, `index`, `total`) for first-run progress; `populated` carries `populated_at`; `error` means population was attempted and failed. `host.volume.synced_at` is written by teardown after a durable `sync` (§6).

## 4. `host/status.sh` contract

`status.sh` emits the status JSON above on stdout, one object, and exits `0` when it can produce a reading.
It is the control plane's primary introspection primitive and the queue's admission probe.

- `health` for the model is `ok` when the container is running and `GET /system_stats` answers, `starting` while the container runs but health does not answer, and `down` otherwise. `running` comes from `docker inspect`; `health` from the HTTP probe.
- `vram_used_mb` is the summed GPU usage for the model's GPU, and `vram_used_gb` is the same value in GB. On the single-GPU host, the model uses GPU 0, so both are the **total** GPU usage, not the model's private share. The guard and the queue must interpret them that way (`queue.md`). When `nvidia-smi` does not return a non-negative integer, both fields are emitted as `0` rather than a non-numeric string, and the guard fails closed.
- `host.queue.guard_ok` mirrors the `--guard` result. `host.queue.admit` is true when the host is ready and VRAM is not hot.
- `host.outputs.pending_sessions` lists session ids whose outputs have been written to local NVMe but not yet copied to the volume, so the control plane can see whether a teardown would risk data.
- `host.volume` reports the artifact-cache state. `mounted` and `populated` are probed live with the same `volume_is_populated` predicate bootstrap uses; `state` comes from the bootstrap state file (`empty`, `populating`, `populated`, `error`), falling back to the live probe; `populated_at` is read from the manifest; and `progress` is non-null only while `state` is `populating`. `synced_at` is set by teardown. This is how the UI shows first-run population progress.

**`--guard` mode.** `status.sh --guard` is the queue admission check.
It exits non-zero when VRAM is hot relative to the configured thresholds (`GPU_WARN_MB`, and on a single-GPU host the same card is the combined budget).
It also exits non-zero when the VRAM reading is missing or not a non-negative integer, so an unreadable sensor cannot admit work.
The control plane calls it over SSH before admitting a job; a non-zero exit means "refuse work, do not stop the container" (`queue.md`, `§5`). `--guard` must be cheap and must not mutate anything.

Other modes: `--pretty` for a human-readable rendering plus an `nvidia-smi` table, and `--json` (default) for the machine-readable object.

## 5. Host lifecycle while up

- **Models stay resident.** ComfyUI loads the INT8 weights once at startup and keeps them in VRAM for the life of the instance through `--highvram`. The control plane never stops the container to free VRAM; it refuses work instead (`queue.md`).
- **No container-level residency restart.** `up.sh` starts the container without a permanent-host restart policy; a container must not silently restart itself after teardown begins. If the control plane wants the container to survive a daemon restart while the instance is up, it sets the policy explicitly; the default is not `unless-stopped`.
- **Crash recovery.** If `status.sh` reports the container `down` while the instance should be serving, the control plane calls `up.sh comfy` over SSH to recreate it. `up.sh` removes any stale container of the same name, then starts fresh from the local NVMe artifacts. Recovery does not re-fetch artifacts or re-load the image unless they are missing.
- **Guard before admit.** Global concurrency is 1. The control plane admits a queued job only when `status.sh --guard` exits `0` and the host is `ready`.

## 6. `teardown.sh` sequence

Teardown runs only after the control plane has drained the queue and is ready to terminate the instance. `teardown.sh` never terminates the instance itself; it prepares the host and signals the control plane, which calls `POST /instance/terminate`.
The volume is per-minute billed through termination, so the sequence is ordered to minimize risk, not time.

1. **Stop accepting work.** Set the status `phase` to `draining` so the control plane's admission check fails closed. The control plane has already ensured the queue is empty; `teardown.sh` does not inspect the queue itself.
2. **Stop the container gracefully.** `docker stop` with a bounded timeout so in-flight writes flush, then remove it. Do not `docker rm -f` first.
3. **Copy outputs.** Only when `mountpoint -q /persistent/<name>` succeeds. Copy completed outputs from local NVMe to `/persistent/<name>/outputs/<session>`. The sync is still attempted when the copy fails, but a session with pending outputs is not reported clean unless the copy succeeds. Outputs are not the volume's primary purpose (`storage.md`); the volume's job is reproducible artifacts. If the volume is not mounted, nothing is copied, the local source is retained, and teardown records that outputs were not persisted.
4. **Sync the volume.** Run `sync /persistent/<name>` and capture its exit status. Volume writes are asynchronous; unflushed RAM data is lost if the instance stops before this completes.
5. **Write the completion marker last.** Only when the copy and the sync both succeeded does teardown write `.complete` atomically and then set `phase` to `torn_down`. The copied session directory is deleted from local NVMe only after `.complete` is confirmed on disk, to bound disk growth (`storage.md` §2). If the marker write fails, teardown writes `.incomplete` with reason `marker_failed`, keeps the local source, and exits non-zero. A failed copy removes any stale `.complete` and writes `.incomplete` with reason `copy_failed` (or `copy_and_sync_failed`); a failed sync writes `sync_failed` and also leaves `.complete` absent, so the control plane treats the session's outputs as partial (`storage.md` §6). **`teardown.sh` exits non-zero when the volume is unmounted with pending outputs, or when the copy, sync, or completion marker fails**, so the control plane retries teardown and verifies `host.volume.synced_at` before terminating (`provisioning.md` §7.3); a partial outcome is surfaced, never silently treated as a clean teardown. A failed teardown sets `phase: failed` and `host.volume.synced_at` remains unset.
6. **Signal the control plane.** The control plane sees the marker via `status.sh` and calls `POST /instance/terminate`.

**What is lost if copy or `sync` does not complete.**
Any outputs still on local NVMe that were not copied, plus any outputs or volume writes still in the volume's write cache.
The completion marker is absent and an `.incomplete` marker records the real failure (`copy_failed`, `sync_failed`, `copy_and_sync_failed`, or `marker_failed`), so the control plane knows the session's outputs are possibly incomplete.
Reproducible artifacts on the volume are assumed to have been written in earlier sessions and are not re-synced here.

**Idempotency.** `teardown.sh` is safe to re-run.
Stopping an already-stopped container is a no-op; copying outputs that already exist overwrites them; a retained local source is copied again; the completion marker is written atomically and re-writing it is harmless.
If the instance is terminated mid-teardown, the next lifecycle simply finds no marker and proceeds normally.

## 7. Failure modes and recovery

| Failure | Detection | Response |
| --- | --- | --- |
| Volume not mounted | `mountpoint -q` fails, or launch `warning` present | If any source is `massed-persistent`, stop with `20`; do not trust the launch. With no persistent source, continue degraded with no volume; artifacts still come from their configured sources and outputs are not persisted. |
| Volume mounted but empty | `manifest.json` absent or incomplete | With a `massed-persistent` source, enter POPULATE (§3b.1) and seed the volume; failure stops with `20`. With no persistent source, skip POPULATE and use the volume only for outputs. |
| Artifact fetch fails | Copy/pull returns non-zero, or volume `EIO` after the 15s/3-retry window | Stop with `30`; retry the step. Volume I/O `EIO` usually means the volume detached — re-check `§3b`. |
| Image build/load fails | `docker load`/`build` non-zero | Stop with `40`; prefer the prebuilt tarball on retry; a build failure may be a transient network or base-image issue. |
| Container never healthy | Health poll timeout | Stop with `50`; record the container; the control plane may `up.sh` again once or give up and relaunch. |
| SSH loss | Control plane's SSH session drops | The host keeps running; the control plane reconnects using `GET /instance/{uuid}` to confirm `active`/`os_booted`, then re-polls `status.sh`. Bootstrap does not depend on SSH being continuously up. |
| Teardown interrupted by termination | No completion marker | The control plane treats outputs as possibly incomplete; volume artifacts are assumed safe from earlier syncs. |
| Out of disk on the 750 GB local NVMe | `df` below the reserve during fetch or serving | Stop the step in progress with the relevant code; the control plane may clear stale sessions or relaunch. Preflight reserves headroom; serving must not be allowed to fill the disk. |

## 8. Security

- The launch `command` runs as root (`§2`), so `bootstrap.sh` and the scripts it invokes run as root; privileged operations use `sudo`, which is a no-op when already root.
- **No secrets in scripts or in the launch command string.** Model and HF tokens are supplied at runtime: `bootstrap.sh` exchanges the short-lived `HOST_LAUNCH_TOKEN` at `GET $MASSED_CP_URL/host/secrets` and holds the result only in the process environment for the step that needs it. Tokens are never echoed into logs or the status JSON.
- SSH key auth only, using the key from `sshKeys[]`. The control plane never uses password auth.
- Massed leaves SSH password authentication enabled and returns the password through the API, so after preflight `bootstrap.sh` disables password logins: `harden_ssh` writes `PasswordAuthentication no` and `KbdInteractiveAuthentication no` to `/etc/ssh/sshd_config.d/00-key-only.conf` and reloads `sshd`.
- The drop-in is named `00-` to sort before Massed's `50-cloud-init.conf`, because `sshd_config` keeps the first value it sees for a keyword.
- `harden_ssh` acts only when an authorized key is installed, so a missing key cannot lock the control plane out, and it is best-effort: if it cannot apply, it logs to stderr and the launch continues.
- The instance exposes nothing publicly. All user traffic reaches it through the control-plane origin; host services bind to loopback or to the reverse tunnel.
- The status JSON contains no credentials, hostnames, or tokens; only paths, ports, container names, and counts.

## 9. Config and environment

`host/env.sh` is the single source of truth.
The control plane overlays session-specific values through the environment at bootstrap; the rest keep their defaults.
No real credentials or hostnames appear here.
This is the canonical host env-var table; the control-plane env-var table is `architecture.md` §5.

| Variable | Default | Supplied by control plane at bootstrap |
| --- | --- | --- |
| `HOST_ROOT` | dir of `env.sh` | no |
| `WORK_DIR` | local NVMe work area | yes (absolute path) |
| `HOST_STATE_DIR` | `$WORK_DIR/state` | no |
| `PERSISTENT_MOUNT` | `/persistent/<name>` | no |
| `VOLUME_NAME` | `comfy-artifacts` | yes |
| `HOST_SESSION_ID` | — | yes |
| `MODELS_SOURCE` | `hf-download` | yes (`hf-download` or `massed-persistent`) |
| `IMAGE_SOURCE` | `control-server` | yes (`control-server`, `registry`, or `massed-persistent`) |
| `ARTIFACT_BASE_URL` | — | yes (control-server source) |
| `COMFY_IMAGE` | `massed/comfyui:v044` | no |
| `COMFY_IMAGE_TARBALL` | `comfyui-v044.tar` | no |
| `COMFY_IMAGE_REF` | `$COMFY_IMAGE` | no |
| `COMFYUI_REF` | `v0.44.0` (pinned tag) | no |
| `COMFYUI_COMMIT` | `2c75dc1b379a59e0880619d029607af5169a62ef` (pinned commit) | no |
| `COMFY_MODEL_REPO_H3` | `Comfy-Org/MiniMax-H3` | no |
| `COMFY_MODEL_REPO_QWEN` | `Comfy-Org/Qwen-Image-2.1` | no |
| `COMFY_MODEL_FILES_H3` | four H3 INT8 model paths under `MODEL_DIR` | no |
| `COMFY_MODEL_FILES_QWEN` | three Qwen-Image INT8 model paths under `MODEL_DIR` | no |
| `GPU_ID` | `0` | no |
| `COMFY_PORT` | `8188` | no |
| `COMFY_CONTAINER` | `comfy` | no |
| `MODEL_DIR` | `$WORK_DIR/models` | no |
| `COMFY_WORK_DIR` | `$WORK_DIR/comfy` | no |
| `COMFY_INPUT_DIR` | `$COMFY_WORK_DIR/input` | no |
| `HF_VENV_DIR` | `$SCRATCH_DIR/hf-venv` | no |
| `GPU_WARN_MB` | guard threshold | no |
| `MIN_FREE_GB` | `200` | no |
| `HEALTH_TIMEOUT_SEC` | `1200` | no |
| `STOP_TIMEOUT_SEC` | `60` | no |
| `FETCH_RETRIES` / `FETCH_RETRY_SLEEP_SEC` | `3` / `15` | no |
| `DOCKER_CE_VERSION` / `DOCKER_CE_CLI_VERSION` | `5:29.9.1-1` | no |
| `CONTAINERD_VERSION` | `2.4.2-2` | no |
| `DOCKER_BUILDX_VERSION` / `DOCKER_COMPOSE_VERSION` | `0.38.0-1` / `5.6.0-1` | no |
| `NVIDIA_CONTAINER_TOOLKIT_VERSION` | `1.20.1-1` | no |
| `HUGGINGFACE_HUB_VERSION` | `2.2.0` | no |
| `MASSED_CP_URL` | — | yes (launch command string) |
| `HOST_LAUNCH_TOKEN` | — | yes (launch command string; short-lived capability token; also the `Authorization` bearer for `/host/*` and `/artifacts/*`) |
| `HF_TOKEN` | unset | runtime secret, fetched from `GET /host/secrets` with `HOST_LAUNCH_TOKEN`; used for `hf-download` when present |

The seven model files are the full non-pruned Comfy-Org files, quantized to INT8; they are not weight-pruned variants.
They live under `MODEL_DIR` as `diffusion_models/`, `text_encoders/`, and `vae/` paths so the same layout is visible at `/opt/ComfyUI/models` in the container (`storage.md` §2, §3).
The full BF16 H3 weights cannot co-reside with the Qwen-Image 2.1 set on a 141 GB card, so the runtime uses the INT8 files for both families.

**Pinning.** The ComfyUI image pins `python:3.12-slim-trixie` by digest in `tools/comfy/Dockerfile.debian`, installs a hash-locked dependency set, and pins `COMFYUI_REF` as a tag whose resolved commit is asserted against `COMFYUI_COMMIT`, so no build input floats (see `reproducibility.md`). The bootstrap's Docker pins are upstream versions to which `bootstrap.sh` appends the Ubuntu release suffix it detects (`~ubuntu.<VERSION_ID>~<VERSION_CODENAME>`); the NVIDIA toolkit and `huggingface_hub` pins are used verbatim, and the base-distro helper packages are the documented unpinned exception (`reproducibility.md` "Host bootstrap pins").
