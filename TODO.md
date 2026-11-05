# TODO

Remaining validation and open decisions for the control plane, the host payload, the Massed Compute integration, and the runtime images.
Each item states what to verify and how to verify it.
This file is not part of the system contract; `docs/` describes the system as it is.

## Runtime images

**Validated on non-H200 hardware:**

- The SGLang image is a pinned source build: vendored v0.5.22 Dockerfile, digest-pinned CUDA and uv images, SHA-256-verified source tarball, no `flashinfer-cubin`, only the target-architecture FlashInfer JIT cache, and the runtime-unneeded dev tools, `sgl-model-gateway`, and `py-spy` removed. On an L40 it built to 25.9 GB on disk (34.6 GB for the prebuilt image) and generated a small model successfully with the `sm89` JIT provider used for that test.
- The ComfyUI Ubuntu slim image uses the digest-pinned `cuda:13.4.3-base` and a lock without the UI workflow templates: 7.86 GB on disk versus 11.94 GB for the original.
- The ComfyUI Debian prototype uses `python:3.12-slim-trixie`, the Debian snapshot over HTTPS, ComfyUI v0.44.0, and a freshly generated hash-locked requirements file: 7.14 GB on disk after bytecode and NVTX cleanup. It built and generated on an A6000.

**Open decisions and work:**

- Adopt the Debian ComfyUI prototype or keep the Ubuntu slim image. If adopted, point `tools/build-runtime-images.sh` at `tools/comfy/Dockerfile.debian` and `requirements.v044.lock`, drop `COMFY_BASE_IMAGE` from `host/env.sh`, and update `docs/reproducibility.md` and `docs/bootstrap.md`.
- SGLang still installs apt packages from `snapshot.ubuntu.com`, which failed intermittently during testing. Retry the snapshot-pinned build while the service is healthy, or build a digest-pinned Ubuntu apt base once and use it by digest, or switch SGLang to a Debian CUDA base (NVIDIA publishes no Debian CUDA image, so that requires building one from NVIDIA's Debian CUDA repository and revalidating the compiled stack).
- Fetch Debian snapshots over HTTPS. The HTTP path to `snapshot.debian.org` was unreachable from the Massed network, and `snapshot-cloudflare.debian.org` rate-limits apt's package flood with `TooManyRequests`.
- Build the runtime images off the instance and publish them. The SGLang source build needs a builder with at least ~100 GB free; the standard 14 GB GitHub-hosted runner cannot build it. Publish to GHCR (or stage the tarballs for `control-server`) and use the registry cache.
- `provision.bootTimeoutSec` is 240 s, far below the measured boot path (volume copy-in alone is 10-68 min). Raise it from measured boot data before any real launch.

## Control-plane fixes

- **CI image build gate:** `control/test/config.test.ts` reads `README.md` from the repository root, but `control/Dockerfile` does not copy it, so `bun test` fails inside the image and the GHCR build never pushes. Make the fixture self-contained or copy the file.
- **Client IP trust:** `resolveClientIp` takes the leftmost `X-Forwarded-For` entry, so with `CONTROL_TRUST_PROXY=true` and the documented nginx `$proxy_add_x_forwarded_for`, login lockout can be evaded. Trust the nearest hop or fix the proxy sample.
- **Adapter failures:** adapters call `res.json()` unguarded and `preflight` throws plain `Error`, so a malformed model response can escape classification, and there is no `unhandledRejection` guard. Route these through the typed boundary and classify retryable versus terminal.
- **Output durability:** `docs/queue.md` promises a persistent-volume copy, the `lost` state, and collect-upsert; the code always inserts and never sets `lost`. Implement the contract or correct the docs; silent loss is a defect.
- **H3 production shape:** `H3_FRAMES=362` is 15.08 s, above the server's 15 s maximum, and only `warmup.sh` clamps it. Clamp the request path or lower the default.

## Artifact source and storage

The agreed direction is models from Hugging Face, images from `control-server`, `cases` removed, and the volume kept only as best-effort output storage.
The code still defaults every artifact kind to `massed-persistent` and still carries `cases`; implement the direction:

- Set models to `hf-download` and images to `control-server`, and remove `cases` from `ArtifactKind`, the settings schema, the DB CHECK, `host/bootstrap.sh`, and the docs.
- Skip POPULATE unless a `massed-persistent` source is configured.
- The `control-server` artifact route reads whole files into memory; it must stream the image tarballs, and the build must produce the tarballs the operator stages in `storage.artifactsDir`.
- Exercise `control-server` and time it against Hugging Face and the volume; then set the defaults and update `control/src/settings.ts`, `control/config/settings.example.json`, `docs/storage.md`, and `docs/architecture.md`.

## Running an H200 window

`gpu_1x_h200_nvl` is available only rarely, so once it is up, run every H200 item below to completion before terminating; do not stop early.

- The Massed token is read by scripts from `/dev/shm/massed-token` via `/tmp/opencode/massed-api.sh`; never print it. The registered test SSH key is `opencode test`, private key `/tmp/opencode/massed_test_key`.
- Poll for capacity with `bash /tmp/opencode/h200-poll.sh <seconds>`; it writes `/tmp/opencode/h200-found` and appends `GET /gpu-inventory` to `/workspace/availability-log.csv` (a heat map is generated by `/tmp/opencode/gen-heatmap.js`).
- Launch with a volume: `POST /instance/launch` `{imageId:184, productName:"gpu_1x_h200_nvl", regionName:"us-east-1", sshKeys:["opencode test"], volumeIds:[<id>]}`.
- Stage the payload: `tar -czf payload.tgz -C /workspace host tools examples`; `scp` it to the instance; `sudo tar -xzf payload.tgz -C /opt/massed`; `sudo mkdir -p /scratch && sudo chown Ubuntu /scratch`; `sudo apt-get install -y python3-venv`; `python3 -m venv /scratch/hf-venv && /scratch/hf-venv/bin/pip install huggingface_hub==2.2.0`.
- The model repos are public, so a dummy `HF_TOKEN` works (`HF_TOKEN=dummy`).

## Host bootstrap to `ready`

**What:** POPULATE (models, image build, cases, manifest) was validated with the prebuilt image, but the fetch → load-image → start-containers → wait-healthy → warmup → `host.phase == "ready"` path, the new source-built SGLang image, the chosen ComfyUI image, and the full boot-to-ready time are unverified on the H200.
The SGLang image is now a source build, so the first build downloads the pinned source tarball and compiles the stack; the ComfyUI build uses the chosen base and lock.
**How:** run the real bootstrap on the H200 and let it finish:

```bash
sudo env WORK_DIR=/scratch VOLUME_NAME=h3-artifacts PERSISTENT_MOUNT=/persistent/h3-artifacts \
  MASSED_CP_URL=https://vm.massedcompute.com HOST_SESSION_ID=test HF_TOKEN=dummy \
  bash /opt/massed/host/bootstrap.sh
```

Record each `host.bootstrap_step` transition and the `updated_at` timestamps from `/scratch/state/status.json` through `ready`, to set `provision.bootTimeoutSec`.
This also exercises the `warmup.sh` fix (it sends the `H3_VARIANT` task with a reference condition and clamps the duration to the server's 4-15 s range), which is not yet run.
The first-run POPULATE writes about 219 GB to the volume; the subsequent volume-to-NVMe fetch is the boot bottleneck.
The artifact-source direction above would skip POPULATE and remove the volume copy-in; re-measure boot after it lands.

## H3 production-shape activation peak

**What:** the H3 `ref2va` activation peak is measured only at 5 s / 1344x768; the production shape is unmeasured.
`H3_FRAMES=362` is 15.08 s, above the server's 15 s maximum, so the production default is rejected by the server and must be clamped or reduced.
**How:** run an H3 `ref2va` generation at the production resolution and duration (clamped to <=15 s) on the H200 with the slim source-built image, sample `nvidia-smi` `memory.used`, and set `GPU_WARN_MB` above the observed H3/Qwen peak while keeping both under the card's usable VRAM.
Confirm the image starts and generates without `flashinfer-cubin` and with only the `sm90a` JIT cache.

## ComfyUI on the H200

**What:** the chosen slim ComfyUI image (Ubuntu or Debian, per the adoption decision) has been built and generated on an A6000 but never started on the H200.
**How:** `cd /opt/massed/host && sudo bash up.sh comfy`; poll `http://127.0.0.1:8188/system_stats`; then `docker exec comfy python3 -c "import torch; print(torch.cuda.is_available(), torch.cuda.get_device_name(0))"`, and run one workflow that exercises a video node.

## Volume behavior

- **Per-account total-GB storage limit:** create volumes and fill them until the API refuses, to find the limit the docs do not state.
- **Launch-warning volume identity:** force a volume-attach failure and read the launch `warning` to see whether it names the volume.
- **Output downloads vs the 3x allowance:** confirm from the Massed billing/usage view (or Massed support) whether an instance's reads of the persistent volume are what count against the 3x download allowance, and whether control-plane-served user downloads are metered at all.

## Whole-system end-to-end (dogfood)

**What:** the control plane runs and serves correctly (boot, login, CSRF, forced password change, and `GET /api/status` are verified), but it has never been deployed, never provisioned a real instance, and never run a job through the queue.
**How:** fix the control-plane fixes above, then build and deploy the image behind a TLS-terminating proxy (`docs/deployment.md`); set `web.publicOrigin`, the Massed token, the SSH key, and the HF token; set `massed.productName` and `massed.imageName`; launch; submit a job with `POST /api/queue`; and verify the whole flow: provisioning, the launch `command` payload fetch, bootstrap to `ready`, dispatcher → adapter → output collection, SSE progress, and watchdog teardown.

## Deployment prerequisites not yet exercised

- The control image built and pulled from GHCR, and `docker stack deploy` on the target host. The image build gate must pass first (see the control-plane fixes).
- The reverse proxy, TLS, `web.publicOrigin`, `Secure` cookies, and `CONTROL_TRUST_PROXY`.
- The first-run admin flow in the container.
