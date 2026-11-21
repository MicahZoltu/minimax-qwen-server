# Host bootstrap and lifecycle contract

This document is the authoritative contract between the control plane (which orchestrates a transient instance over SSH) and the scripts that run **on** that instance.
It covers bootstrap, readiness, status, the up lifecycle, and teardown.
It does not describe the control-plane side of provisioning; see `provisioning.md`, `architecture.md`, `queue.md`, and `storage.md`.

The instance is ephemeral and per-minute billed.
It is created, bootstrapped, served, drained, and terminated inside one control-plane lifecycle.
Host state is disposable: authoritative state lives in SQLite on `/data`, the persistent volume holds only best-effort output copies, and the status file is local and not synced (`storage.md`; `architecture.md` §12).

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
| `bootstrap.sh` | Preflight, verify the persistent volume is mounted, fetch models and the ComfyUI image, load the image, start ComfyUI, signal readiness. |
| `up.sh` | Start or restart the ComfyUI container from the local NVMe artifact set. Called by `bootstrap.sh` and by the control plane to recover a crashed container. `up.sh` and `up.sh comfy` are equivalent. |
| `down.sh` | Gracefully stop the ComfyUI container (no output copy, no sync). Used for a container-level restart, not for teardown. |
| `teardown.sh` | Drain, stop the ComfyUI container, copy outputs to the volume, `sync` the volume, write the completion marker. |
| `status.sh` | Emit machine-readable status JSON; `--guard` is the queue admission check. |
| `env.sh` | Single source of truth for fixed paths, ports, container names, GPU id, model file list, thresholds, timeouts, and package pins. |

The control plane invokes every one of these over SSH with an explicit cwd and absolute paths. `teardown.sh` is part of the host payload even though the launch path does not require it.

There is exactly one runtime container, `comfy`, running ComfyUI on port `8188`.
It serves both the MiniMax H3 and Qwen-Image 2.1 workflows from the model files under `/opt/ComfyUI/models`.

## 2. The launch `command` entrypoint

Massed Compute's `POST /instance/launch` accepts a single `command` string and `sshKeys[]` (no cloud-init, no separate user-data channel).
The string is the only provisioning hook, so it must be self-contained and safe to re-run.

The control plane composes a one-line command that carries **non-secret** bootstrap parameters inline, fetches the host payload from the control plane's own origin, extracts it under `host.payloadDir`, and runs `bootstrap.sh`:

```bash
ARTIFACT_BASE_URL="$ARTIFACT_BASE_URL" MASSED_CP_URL="$MASSED_CP_URL" \
HOST_SESSION_ID="$HOST_SESSION_ID" HOST_LAUNCH_TOKEN="$HOST_LAUNCH_TOKEN" \
bash -lc 'set -euo pipefail; curl -fsSL -H "Authorization: Bearer $HOST_LAUNCH_TOKEN" "$MASSED_CP_URL/host/payload.tar.gz" -o /tmp/host-payload.tar.gz; mkdir -p /opt/massed; tar -xzf /tmp/host-payload.tar.gz -C /opt/massed; exec bash /opt/massed/host/bootstrap.sh'
```

The payload tarball contains `host/`, `tools/comfy/`, and `examples/`, so after extraction `HOST_ROOT` is `/opt/massed/host`, `COMFY_CONFIG_DIR` is `/opt/massed/tools/comfy`, and `up.sh` can mount the config directory.

Contract points:

- The command must be a single line; the control plane never sends a heredoc or embedded newline. The control plane invokes every host script by its absolute remote path (`/opt/massed/host/<script>`) over SSH, so no working directory is assumed.
- Massed runs the launch `command` as `root` from `/root` with `/bin/sh`, so the command wraps its sequence in `bash -lc` rather than relying on the caller's shell or working directory.
- Only per-launch values appear inline: `MASSED_CP_URL`, `HOST_SESSION_ID`, `HOST_LAUNCH_TOKEN`, and `ARTIFACT_BASE_URL`. Everything else is a fixed constant in `host/env.sh`. The short-lived `HOST_LAUNCH_TOKEN` is a capability token, not the secret itself.
- The payload fetch carries `Authorization: Bearer $HOST_LAUNCH_TOKEN`: the control plane's `/host/*` and `/artifacts/*` routes are session-free but launch-token-gated, so the instance can fetch before any session exists without those routes being openly readable.
- **Secrets never appear inline.** `bootstrap.sh` exchanges `HOST_LAUNCH_TOKEN` at `GET $MASSED_CP_URL/host/secrets` for the runtime secret (`HF_TOKEN`) and holds it only in the process environment; it is never logged or written to the status JSON.
- The payload is a versioned tarball served from the control plane, not from the instance. The instance makes an outbound HTTPS fetch with normal certificate validation; it never listens.
- `bootstrap.sh` is safe to re-run. If the payload fetch or any later step was interrupted, the control plane may re-issue the same command or run the script again over SSH.
- `sshKeys[]` installs the control plane's key so the control plane can SSH in immediately after boot to poll status (`§8`, `§9`). There is no other inbound path.

After the payload lands, `bootstrap.sh` reads the fixed constants from `host/env.sh`, layered with the per-launch values above, and executes `§3`.

## 3. `bootstrap.sh` sequence

`bootstrap.sh` runs as root (`§8`).
It executes the steps below in order, writing each result into the status JSON as it goes.
Any step that fails writes `phase: "failed"` with the step name and exits with the documented code.
Re-running is safe: it repeats the sequence, and work whose result is already present (such as a complete model file) is not repeated.

**Exit codes**

| Code | Meaning |
| --- | --- |
| `0` | Ready: ComfyUI is healthy, readiness signaled. |
| `2` | Usage/config error (unreadable `env.sh`, bad path, invalid image tarball name). |
| `10` | Preflight failed. |
| `30` | Artifact fetch failed. |
| `40` | Image load failed. |
| `50` | Container failed to start or never became healthy. |
| `70` | Readiness signal not written within the timeout. |

### 3a. Preflight

Verify the machine is the expected shape before touching the volume.
Fail with `10` on any mismatch.

- `HOST_SESSION_ID` is set to a real session id (not the `unknown` sentinel) and `HOST_LAUNCH_TOKEN` is non-empty; `bootstrap.sh` reaches the control plane and the artifact server with them.
- Exactly one GPU is visible and it is an H200 NVL (141 GB nominal, ~138 GB usable after driver/ECC/context overhead).
- NVIDIA driver present and new enough for the pinned CUDA in the image; `nvidia-smi` succeeds.
- Docker present with the NVIDIA container runtime registered. If either is missing, install them from the installer logic before continuing; the base image is whatever Massed boots, not a preconfigured GPU image.
- Local NVMe work area exists with enough free space for models + image + outputs + slack (`§7` out-of-disk).
- Outbound network to the control plane origin, the artifact server, and `huggingface.co`.

After these checks, `bootstrap.sh` disables SSH password authentication so only the injected key can log in (`§8`).

### 3b. Verify the persistent volume

The launch response is not trustworthy on this point: a launch `warning` means a volume **failed to attach**, and the instance still bills.
So bootstrap independently verifies the volume.

The volume holds only best-effort session output copies; all models and the runtime image are fetched independently on every boot (`§3c`).
Bootstrap therefore treats a missing mount as a degraded condition, not a fatal one:

- Assert `$PERSISTENT_MOUNT` is a mountpoint (`mountpoint -q`); it is `/persistent/comfy-artifacts`.
- Record the result in `host.volume.mounted`.
- If the volume is not mounted, set `host.degraded` and `phase: "degraded"`, then continue. Artifact fetching and serving do not depend on the volume; teardown records that outputs were not persisted if there were any (`§6`).

The single-writer rules still apply: never attach the volume to two instances (`storage.md` §3).

### 3c. Fetch artifacts

Artifacts are fetched into the local NVMe work area, because all live I/O must be local (`storage.md`).
The sources are fixed; there is no per-kind selector.

- **Models** are always fetched from Hugging Face into `$MODEL_DIR` (`/scratch/models`) with the Hugging Face CLI. The CLI uses `HF_TOKEN` from the bootstrap secret exchange (`§2`, `§8`) when one is configured and works against a public repository without one.
- **The runtime image** is always downloaded from the control plane's artifact server at `$ARTIFACT_BASE_URL/$COMFY_IMAGE_TARBALL` (`GET /artifacts/*`; `architecture.md` §7), using the launch token as the bearer. The download is written to a temporary file and renamed only after `curl` succeeds, so an interrupted transfer cannot leave a partial archive that is later `docker load`ed.

The model set is seven full, non-pruned Comfy-Org files: four INT8 diffusion/text-encoder files and three VAEs (FP16, FP32, BF16). They are not weight-pruned variants:

| Repository | File under `$MODEL_DIR` |
| --- | --- |
| `Comfy-Org/MiniMax-H3` | `diffusion_models/minimax_h3_ref2va_int8_convrot.safetensors` |
| `Comfy-Org/MiniMax-H3` | `text_encoders/qwen3vl_32b_minimax_h3_int8_convrot.safetensors` |
| `Comfy-Org/MiniMax-H3` | `vae/minimax_h3_video_vae_fp16.safetensors` |
| `Comfy-Org/MiniMax-H3` | `vae/minimax_h3_audio_vae_fp32.safetensors` |
| `Comfy-Org/Qwen-Image-2.1` | `diffusion_models/qwen_image_2.1_int8_convrot.safetensors` |
| `Comfy-Org/Qwen-Image-2.1` | `text_encoders/qwen3vl_8b_int8_convrot.safetensors` |
| `Comfy-Org/Qwen-Image-2.1` | `vae/qwen_image_2.1_vae_bf16.safetensors` |

The full BF16 H3 weights cannot co-reside with the Qwen-Image 2.1 set on the 141 GB card, which is why both families use the INT8 diffusion and text-encoder files.
The model fetch stages each file under `$SCRATCH_DIR/fetch/<basename>.$$` and then moves it into `$MODEL_DIR`, so an interrupted transfer never leaves a partial model file. A destination file that already exists and is non-empty is kept.
The image artifact is the single ComfyUI image (`COMFY_IMAGE` / `COMFY_IMAGE_TARBALL`).
The image tarball name (`COMFY_IMAGE_TARBALL`) is validated as a plain filename: non-empty, not absolute, and free of `..` and path separators (`storage.md` §5).
Model file paths are fixed constants from `host/env.sh`, not untrusted input.

### 3d. Load the runtime image

The runtime image tarball was downloaded in `§3c`; load it and verify the expected image is present.
A load failure is `40`.

```bash
docker load -i "$WORK_DIR/images/$COMFY_IMAGE_TARBALL"
docker image inspect "$COMFY_IMAGE" >/dev/null
```

The image is built off the instance from `tools/comfy/Dockerfile.debian`, which pins `python:3.12-slim-trixie` by digest, pins apt to the Debian snapshot over HTTPS, installs `requirements.v044.lock`, and pins `COMFYUI_REF` and `COMFYUI_COMMIT`; the host only downloads and loads the resulting tarball.
Free space is re-checked (`§7`) before and after the load.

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
This section is the canonical schema; `architecture.md` §7 and `queue.md` point here. `status.sh` emits exactly one JSON object with top-level keys `host`, `gpus`, and `models`.
Each `models` entry uses `name` (not `model`) and carries both `vram_used_mb` and `vram_used_gb`. There is exactly one entry, `comfy`:

```json
{
	"host": {
		"schema_version": 1,
		"phase": "ready",
		"ready": true,
		"degraded": false,
		"session_id": "HOST_SESSION_ID",
		"started_at": "2026-01-01T00:00:00Z",
		"updated_at": "2026-01-01T00:12:30Z",
		"bootstrap_step": "ready",
		"error": null,
		"volume": { "name": "comfy-artifacts", "mounted": true, "populated": false, "state": "empty", "populated_at": null, "synced_at": null, "progress": null },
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

`host.phase` is one of `bootstrapping`, `ready`, `degraded`, `draining`, `torn_down`, `failed`. `host.ready` is true only in `ready`. `host.degraded` is true when the instance is serving without the persistent volume.
The file lives on local NVMe under `$HOST_STATE_DIR` and is not synced to the volume.

`host.volume` reports the volume attachment and output-sync state:

- `mounted` is probed live with `mountpoint -q` on `/persistent/comfy-artifacts`; bootstrap and teardown also record it in the state file.
- `synced_at` is written by teardown after a durable `sync` (§6), and is the field the control plane verifies before terminating.
- `populated` is always `false`, `state` is always `empty`, and `populated_at` and `progress` are always `null`. The volume is not used to cache artifacts, so these fields carry no information in this build.

## 4. `host/status.sh` contract

`status.sh` emits the status JSON above on stdout, one object, and exits `0` when it can produce a reading.
It is the control plane's primary introspection primitive and the queue's admission probe.

- `health` for the model is `ok` when the container is running and `GET /system_stats` answers, `starting` while the container runs but health does not answer, and `down` otherwise. `running` comes from `docker inspect`; `health` from the HTTP probe.
- `vram_used_mb` is the summed GPU usage for the model's GPU, and `vram_used_gb` is the same value in GB. On the single-GPU host, the model uses GPU 0, so both are the **total** GPU usage, not the model's private share. The guard and the queue must interpret them that way (`queue.md`). When `nvidia-smi` does not return a non-negative integer, both fields are emitted as `0` rather than a non-numeric string, and the guard fails closed.
- `host.queue.guard_ok` mirrors the `--guard` result. `host.queue.admit` is true when the host is ready and VRAM is not hot.
- `host.outputs.pending_sessions` lists session ids whose outputs have been written to local NVMe but not yet copied to the volume (no `.complete` marker under `/persistent/comfy-artifacts/outputs/<session>`), so the control plane can see whether a teardown would risk data.
- `host.volume.mounted` and `host.volume.synced_at` are meaningful; `populated`, `state`, `populated_at`, and `progress` are inert placeholders (`false`, `empty`, `null`, `null`) because the volume no longer holds artifacts.

**`--guard` mode.** `status.sh --guard` is the queue admission check.
It exits non-zero when VRAM is hot relative to the fixed threshold (`GPU_WARN_MB`, and on a single-GPU host the same card is the combined budget).
It also exits non-zero when the VRAM reading is missing or not a non-negative integer, so an unreadable sensor cannot admit work.
The control plane calls it over SSH before admitting a job; a non-zero exit means "refuse work, do not stop the container" (`queue.md`, `§4`). `--guard` must be cheap and must not mutate anything.

Other modes: `--pretty` for a human-readable rendering plus an `nvidia-smi` table, and `--json` (default) for the machine-readable object.

## 5. Host lifecycle while up

- **Models stay resident.** ComfyUI loads the model weights once at startup and keeps them in VRAM for the life of the instance through `--highvram`. The control plane never stops the container to free VRAM; it refuses work instead (`queue.md`).
- **No container-level residency restart.** `up.sh` starts the container without a restart policy; a container does not silently restart after teardown begins.
- **Crash recovery.** If `status.sh` reports the container `down` while the instance should be serving, the control plane calls `up.sh comfy` over SSH to recreate it. `up.sh` removes any stale container of the same name, then starts fresh from the local NVMe artifacts. Recovery does not re-fetch artifacts or re-load the image unless they are missing.
- **Guard before admit.** Global concurrency is 1. The control plane admits a queued job only when `status.sh --guard` exits `0` and the host is `ready`.

## 6. `teardown.sh` sequence

Teardown runs only after the control plane has drained the queue and is ready to terminate the instance. `teardown.sh` never terminates the instance itself; it prepares the host and signals the control plane, which calls `POST /instance/terminate`.
The instance is per-minute billed through termination, so the sequence is ordered to minimize risk, not time.

1. **Stop accepting work.** Set the status `phase` to `draining` so the control plane's admission check fails closed. The control plane has already ensured the queue is empty; `teardown.sh` does not inspect the queue itself.
2. **Stop the container gracefully.** `docker stop` with a bounded timeout so in-flight writes flush, then remove it. Do not `docker rm -f` first.
3. **Copy outputs.** Only when `mountpoint -q /persistent/comfy-artifacts` succeeds. Copy completed outputs from local NVMe to `/persistent/comfy-artifacts/outputs/<session>`. The sync is still attempted when the copy fails, but a session with pending outputs is not reported clean unless the copy succeeds. Outputs are the volume's only role (`storage.md`); models and images are never stored there. If the volume is not mounted, nothing is copied, the local source is retained, and teardown records that outputs were not persisted.
4. **Sync the volume.** Run `sync /persistent/comfy-artifacts` and capture its exit status. Volume writes are asynchronous; unflushed RAM data is lost if the instance stops before this completes.
5. **Write the completion marker last.** Only when the copy and the sync both succeeded does teardown write `.complete` atomically and then set `phase` to `torn_down`. The copied session directory is deleted from local NVMe only after `.complete` is confirmed on disk, to bound disk growth (`storage.md` §2). If the marker write fails, teardown writes `.incomplete` with reason `marker_failed`, keeps the local source, and exits non-zero. A failed copy removes any stale `.complete` and writes `.incomplete` with reason `copy_failed` (or `copy_and_sync_failed`); a failed sync writes `sync_failed` and also leaves `.complete` absent, so the control plane treats the session's outputs as partial (`storage.md` §6). **`teardown.sh` exits non-zero when the volume is unmounted with pending outputs, or when the copy, sync, or completion marker fails**, so the control plane retries teardown and verifies `host.volume.synced_at` before terminating (`provisioning.md` §7.3); a partial outcome is surfaced, never silently treated as a clean teardown. A failed teardown sets `phase: failed` and `host.volume.synced_at` remains unset.
6. **Signal the control plane.** The control plane sees the marker via `status.sh` and calls `POST /instance/terminate`.

**What is lost if copy or `sync` does not complete.**
Any outputs still on local NVMe that were not copied, plus any outputs or volume writes still in the volume's write cache.
The completion marker is absent and an `.incomplete` marker records the real failure (`copy_failed`, `sync_failed`, `copy_and_sync_failed`, or `marker_failed`), so the control plane knows the session's outputs are possibly incomplete.
The volume holds no artifacts to re-sync; it is written only with output copies at teardown.

**Idempotency.** `teardown.sh` is safe to re-run.
Stopping an already-stopped container is a no-op; copying outputs that already exist overwrites them; a retained local source is copied again; the completion marker is written atomically and re-writing it is harmless.
If the instance is terminated mid-teardown, the next lifecycle simply finds no marker and proceeds normally.

## 7. Failure modes and recovery

| Failure | Detection | Response |
| --- | --- | --- |
| Volume not mounted | `mountpoint -q` fails, or launch `warning` present | Mark the host `degraded` and continue. Artifacts are fetched independently; outputs are not persisted. |
| Artifact fetch fails | Model download or image download returns non-zero | Stop with `30`; retry the step. The image fetch retries `FETCH_RETRIES` times with `FETCH_RETRY_SLEEP_SEC` spacing before failing. |
| Image load fails | `docker load` non-zero, or the expected image is absent | Stop with `40`; re-download the tarball on retry. |
| Container never healthy | Health poll timeout | Stop with `50`; record the container; the control plane may `up.sh` again once or give up and relaunch. |
| SSH loss | Control plane's SSH session drops | The host keeps running; the control plane reconnects using `GET /instance/{uuid}` to confirm `active`/`os_booted`, then re-polls `status.sh`. Bootstrap does not depend on SSH being continuously up. |
| Teardown interrupted by termination | No completion marker | The control plane treats outputs as possibly incomplete. |
| Out of disk on the 750 GB local NVMe | `df` below the reserve during fetch or serving | Stop the step in progress with the relevant code; the control plane may clear stale sessions or relaunch. Preflight reserves headroom; serving must not be allowed to fill the disk. |

## 8. Security

- The launch `command` runs as root (`§2`), so `bootstrap.sh` and the scripts it invokes run as root; privileged operations use `sudo`, which is a no-op when already root.
- **No secrets in scripts or in the launch command string.** The Hugging Face token is supplied at runtime: `bootstrap.sh` exchanges the short-lived `HOST_LAUNCH_TOKEN` at `GET $MASSED_CP_URL/host/secrets` and holds the result only in the process environment for the model fetch. Tokens are never echoed into logs or the status JSON.
- SSH key auth only, using the key from `sshKeys[]`. The control plane never uses password auth.
- Massed leaves SSH password authentication enabled and returns the password through the API, so after preflight `bootstrap.sh` disables password logins: `harden_ssh` writes `PasswordAuthentication no` and `KbdInteractiveAuthentication no` to `/etc/ssh/sshd_config.d/00-key-only.conf` and reloads `sshd`.
- The drop-in is named `00-` to sort before Massed's `50-cloud-init.conf`, because `sshd_config` keeps the first value it sees for a keyword.
- `harden_ssh` acts only when an authorized key is installed, so a missing key cannot lock the control plane out, and it is best-effort: if it cannot apply, it logs to stderr and the launch continues.
- The instance exposes nothing publicly. All user traffic reaches it through the control-plane origin; host services bind to loopback or to the reverse tunnel.
- The status JSON contains no credentials, hostnames, or tokens; only paths, ports, container names, and counts.

## 9. Config and environment

`host/env.sh` is the single source of truth for host constants.
Its values are fixed assignments, not operator-overridable defaults; changing behavior requires changing the scripts or the host payload, not setting environment variables.
No real credentials or hostnames appear here.
The only per-launch values arrive from the control plane environment, and `HF_TOKEN` arrives from the bootstrap secret exchange.

**Fixed constants (`host/env.sh`)**

| Variable | Value |
| --- | --- |
| `HOST_ROOT` | directory of `env.sh` |
| `HOST_PARENT` | parent of `HOST_ROOT` (the payload root) |
| `WORK_DIR` | `/scratch` |
| `HOST_STATE_DIR` | `/scratch/state` |
| `VOLUME_NAME` | `comfy-artifacts` |
| `PERSISTENT_MOUNT` | `/persistent/comfy-artifacts` |
| `MODEL_DIR` | `/scratch/models` |
| `IMAGE_DIR` | `/scratch/images` |
| `OUTPUT_DIR` | `/scratch/outputs` |
| `SCRATCH_DIR` | `/scratch/scratch` |
| `HF_VENV_DIR` | `/scratch/scratch/hf-venv` |
| `COMFY_WORK_DIR` | `/scratch/comfy` |
| `COMFY_INPUT_DIR` | `/scratch/comfy/input` |
| `COMFY_CONFIG_DIR` | `$HOST_PARENT/tools/comfy` |
| `GPU_ID` | `0` |
| `COMFY_PORT` | `8188` |
| `COMFY_CONTAINER` | `comfy` |
| `COMFY_IMAGE` | `massed/comfyui:v044` |
| `COMFY_IMAGE_TARBALL` | `comfyui-v044.tar` |
| `COMFY_IMAGE_REF` | `$COMFY_IMAGE` |
| `COMFYUI_REF` | `v0.44.0` (pinned tag) |
| `COMFYUI_COMMIT` | `2c75dc1b379a59e0880619d029607af5169a62ef` (pinned commit) |
| `COMFY_MODEL_REPO_H3` | `Comfy-Org/MiniMax-H3` |
| `COMFY_MODEL_REPO_QWEN` | `Comfy-Org/Qwen-Image-2.1` |
| `COMFY_MODEL_FILES_H3` | four H3 model paths under `MODEL_DIR` |
| `COMFY_MODEL_FILES_QWEN` | three Qwen-Image model paths under `MODEL_DIR` |
| `GPU_WARN_MB` | `120000` |
| `MIN_FREE_GB` | `200` |
| `HEALTH_TIMEOUT_SEC` | `1200` |
| `STOP_TIMEOUT_SEC` | `60` |
| `FETCH_RETRIES` / `FETCH_RETRY_SLEEP_SEC` | `3` / `15` |
| `DOCKER_CE_VERSION` / `DOCKER_CE_CLI_VERSION` | `5:29.9.1-1` |
| `CONTAINERD_VERSION` | `2.4.2-2` |
| `DOCKER_BUILDX_VERSION` / `DOCKER_COMPOSE_VERSION` | `0.38.0-1` / `5.6.0-1` |
| `NVIDIA_CONTAINER_TOOLKIT_VERSION` | `1.20.1-1` |
| `HUGGINGFACE_HUB_VERSION` | `2.2.0` |

**Per-launch values supplied by the control plane**

| Variable | Source |
| --- | --- |
| `MASSED_CP_URL` | Launch command environment; the control-plane origin. |
| `HOST_SESSION_ID` | Launch command environment; the session id. Required, and must not be the `unknown` sentinel. |
| `HOST_LAUNCH_TOKEN` | Launch command environment; short-lived capability token, and the `Authorization` bearer for `/host/*` and `/artifacts/*`. Required. |
| `ARTIFACT_BASE_URL` | Launch command environment; the artifact server base (`<publicOrigin>/artifacts`). Required for the image download. |
| `HF_TOKEN` | Optional runtime secret, fetched from `GET /host/secrets` with `HOST_LAUNCH_TOKEN` at bootstrap; used for the Hugging Face download when present. |

The seven model files are the full non-pruned Comfy-Org files: four INT8 diffusion/text-encoder files plus three VAEs (FP16, FP32, BF16); they are not weight-pruned variants.
They live under `MODEL_DIR` as `diffusion_models/`, `text_encoders/`, and `vae/` paths so the same layout is visible at `/opt/ComfyUI/models` in the container (`storage.md` §2).
The full BF16 H3 weights cannot co-reside with the Qwen-Image 2.1 set on a 141 GB card, so the runtime uses the INT8 diffusion and text-encoder files for both families.

**Pinning.** The ComfyUI image pins `python:3.12-slim-trixie` by digest in `tools/comfy/Dockerfile.debian`, installs a hash-locked dependency set, and pins `COMFYUI_REF` as a tag whose resolved commit is asserted against `COMFYUI_COMMIT`, so no build input floats (see `reproducibility.md`). The bootstrap's Docker pins are upstream versions to which `bootstrap.sh` appends the Ubuntu release suffix it detects (`~ubuntu.<VERSION_ID>~<VERSION_CODENAME>`); the NVIDIA toolkit and `huggingface_hub` pins are used verbatim, and the base-distro helper packages are the documented unpinned exception (`reproducibility.md` "Host bootstrap pins").
