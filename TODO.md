# TODO

Remaining validation and open decisions for the control plane, the host payload, the Massed Compute integration, and the runtime images.
Each item states what to verify and how to verify it.
This file is not part of the system contract; `docs/` describes the system as it is.

## Landing state

- The control-plane follow-ups are complete: the CI test fixture is self-contained, `resolveClientIp` trusts only the rightmost `X-Forwarded-For` entry, adapters use a typed JSON boundary and typed preflight errors, an `unhandledRejection` guard is installed, and output durability is implemented with `copying`/`available`/`lost`, collect-upsert through migration 5, atomic fsync plus rename, startup reconciliation, and a missing file becoming `lost`/`410`.
- Artifact sourcing is fixed: models default to `hf-download`, images to `control-server`, and `cases` is removed from `ArtifactKind`, settings, the schema, the UI, the host scripts, and the docs.
- Legacy `cases` metadata is preserved in `artifacts_legacy`; POPULATE runs only for configured `massed-persistent` kinds; `GET /artifacts/*` streams with `Content-Length`; and `tools/build-runtime-images.sh` writes host-named tarballs through `ARTIFACTS_OUT_DIR`.
- Startup settings normalization is memory-only: a legacy `runtime.settings` document is normalized in memory, the stored document is left intact, and a structured warning repeats each boot until the operator saves a settings update.
- The Debian 13 ComfyUI image (`Dockerfile.debian`, `requirements.v044.lock`, ComfyUI v0.44.0) replaced the retired Ubuntu image, and the old Ubuntu Dockerfile and `requirements.lock` were deleted.
- The SGLang image is a pinned source build, and the SGLang and Debian ComfyUI images have built and generated on non-H200 hardware; neither has been published yet.
- H3 defaults to `H3_FRAMES=360` (15.0 s), and both accepted request duration fields are clamped to the server's 4-15 s range.
- Manual terminate drains the running job; auto-teardown finishes termination after host teardown; and a persisted `tearing-down` record retries terminate, treating `404` as gone.

## Runtime images

- SGLang still installs apt packages from `snapshot.ubuntu.com`, which failed intermittently during testing; retry the snapshot-pinned build while the service is healthy, build a digest-pinned Ubuntu apt base once and use it by digest, or switch SGLang to a Debian CUDA base (NVIDIA publishes no Debian CUDA image, so that requires building one from NVIDIA's Debian CUDA repository and revalidating the compiled stack).
- Build the runtime images off the instance and publish them; the SGLang source build needs a builder with at least ~100 GB free, and the standard ~14 GB GitHub-hosted runner cannot build it.
- Publish the images to GHCR and use the registry cache in CI; `tools/build-runtime-images.sh` writes the host-named `control-server` tarballs through `ARTIFACTS_OUT_DIR`, and `BUILD_CACHE_REF` drives the registry cache.

## ComfyUI-only bake-off

Tested on non-H200 hardware with ComfyUI v0.44.0 native nodes and the full, non-pruned Comfy-Org weights:

- Qwen-Image 2.1: full BF16 and full INT8 both load and generate, and native image edit works. On an A6000, ComfyUI was faster than SGLang (BF16 17.1 s versus SGLang 27.3 s for 1024x1024/25 steps; INT8 129.0 s versus SGLang 211.7 s for 2752x1536/40 steps), but SGLang on the A6000 uses weight-only FP8 via Marlin, so this is not an H200 comparison.
- MiniMax H3 Ref2VA: full INT8 loads and runs at 1344x768, 124 frames, 50 steps, with two reference images; the output is MP4 H.264 with AAC stereo audio, reference conditioning works, and `GET /history` plus `/view` expose the output. On an H100 NVL it took 648-668 s with a ~70 GB peak; SGLang with the same official weights and its forced layerwise offload took 931 s on the same GPU. Full BF16 H3 is ~123.6 GB of weights and cannot co-reside with Qwen on the 141 GB H200.
- ComfyUI evicted Qwen when H3 ran even with `--highvram`; both models were not resident together on 94 GB, so alternating jobs pay a model reload unlike SGLang's two resident containers.
- ComfyUI does not load the official Diffusers `MiniMaxAI/MiniMax-H3` and `Qwen/Qwen-Image-2.1` trees directly; it uses the Comfy-Org repackaged single-file full BF16 and full INT8 variants. Those are the same weights, not pruned, but they are a different artifact layout.
- The Debian ComfyUI image needed `gcc` and `libc6-dev` for torch's native JIT; that is now in `tools/comfy/Dockerfile.debian`.
- The published ComfyUI Qwen templates depend on a prompt-enhancer checkpoint, which the image still omits; the image now installs the `comfyui-workflow-templates` core and JSON packages, so the template definitions are available, but the media preview bundles are deliberately omitted. The native API graph needs neither the checkpoint nor the templates package.

Remaining before choosing ComfyUI-only:

- Run the H200 A/B at production shapes: Qwen 2752x1536/40 and H3 15 s/1344x768/50 steps, ComfyUI full INT8 against SGLang. The H100 NVL numbers are not an H200 comparison, and the published SGLang figure may be an 8-GPU result.
- Confirm whether ComfyUI keeps H3 and Qwen resident together on 141 GB with `--highvram` (plus `--reserve-vram`/`--disable-smart-memory` as needed), or whether alternating jobs pay reloads.
- Decide whether the Comfy-Org repackaged full BF16/INT8 artifacts are acceptable as the target weights versus the official Diffusers trees.
- If ComfyUI-only is chosen, rebuild the Qwen/H3 job paths as native workflows: add `POST /upload/image`, video/audio muxing, and history/view collection; the existing ComfyUI adapter covers graph submit and polling.

## Very cheap non-H200 validation

- Build and publish the runtime images on a builder with at least ~100 GB free disk.
- Deploy the control image to a cheap CPU host behind a TLS-terminating proxy, run `docker stack deploy`, and exercise the first-run admin flow; the CI image build gate now passes with the self-contained test fixture.
- Verify the default no-POPULATE `hf-download`/`control-server` boot on non-H200 hardware with the staged tarballs.

## Running an H200 window

`gpu_1x_h200_nvl` is available only rarely, so once it is up, run every H200 item below to completion before terminating; do not stop early.

- The Massed token is read by scripts from `/dev/shm/massed-token` via `/tmp/opencode/massed-api.sh`; never print it. The registered test SSH key is `opencode test`, private key `/tmp/opencode/massed_test_key`.
- Poll for capacity with `bash /tmp/opencode/h200-poll.sh <seconds>`; it writes `/tmp/opencode/h200-found` and appends `GET /gpu-inventory` to `/workspace/availability-log.csv` (a heat map is generated by `/tmp/opencode/gen-heatmap.js`).
- Launch with a volume: `POST /instance/launch` `{imageId:184, productName:"gpu_1x_h200_nvl", regionName:"us-east-1", sshKeys:["opencode test"], volumeIds:[<id>]}`.
- Stage the payload: `tar -czf payload.tgz -C /workspace host tools examples`; `scp` it to the instance; `sudo tar -xzf payload.tgz -C /opt/massed`; `sudo mkdir -p /scratch && sudo chown Ubuntu /scratch`; `sudo apt-get install -y python3-venv`; `python3 -m venv /scratch/hf-venv && /scratch/hf-venv/bin/pip install huggingface_hub==2.2.0`.
- The model repos are public, so a dummy `HF_TOKEN` works (`HF_TOKEN=dummy`).
- Add the ComfyUI-only A/B to this window: run the native ComfyUI H3 R2V and Qwen workflows at production shapes, compare against SGLang on the same H200, and verify whether both models stay resident on 141 GB.

### Host bootstrap to `ready`

**What:** the fetch, load-image, start-containers, wait-healthy, warmup, and `host.phase == "ready"` path is unverified on the H200 with the source-built SGLang image and the production Debian ComfyUI image, including the full boot-to-ready time.
The default sources skip POPULATE (models come from Hugging Face, images from `control-server`), so this run also verifies the no-POPULATE boot path with the staged tarballs.
**How:** run the real bootstrap on the H200 and let it finish:

```bash
sudo env WORK_DIR=/scratch VOLUME_NAME=h3-artifacts PERSISTENT_MOUNT=/persistent/h3-artifacts \
  MASSED_CP_URL=https://vm.massedcompute.com HOST_SESSION_ID=test HF_TOKEN=dummy \
  bash /opt/massed/host/bootstrap.sh
```

Record each `host.bootstrap_step` transition and the `updated_at` timestamps from `/scratch/state/status.json` through `ready`, to set `provision.bootTimeoutSec`.
This also exercises the H3 warmup path, which sends the `H3_VARIANT` task with a reference condition and clamps the duration to the server's 4-15 s range.
The optional `massed-persistent` path still writes about 219 GB to the volume on first-run POPULATE, and its volume-to-NVMe fetch is the boot bottleneck; the default path skips both.

### H3 production-shape activation peak

**What:** the H3 `ref2va` activation peak is measured only at 5 s / 1344x768; the production shape is unmeasured.
The production default is `H3_FRAMES=360` (15.0 s), at the server's 15 s maximum, and the request path clamps both duration fields to the 4-15 s range.
**How:** run an H3 `ref2va` generation at the production resolution and duration on the H200 with the slim source-built image, sample `nvidia-smi` `memory.used`, and set `GPU_WARN_MB` above the observed H3/Qwen peak while keeping both under the card's usable VRAM.
Confirm the image starts and generates without `flashinfer-cubin` and with only the `sm90a` JIT cache.

### ComfyUI on the H200

**What:** the production Debian 13 ComfyUI image has been built and generated on an A6000 but never started on the H200.
**How:** `cd /opt/massed/host && sudo bash up.sh comfy`; poll `http://127.0.0.1:8188/system_stats`; then `docker exec comfy python3 -c "import torch; print(torch.cuda.is_available(), torch.cuda.get_device_name(0))"`, and run one workflow that exercises a video node.

### Volume behavior

- **Per-account total-GB storage limit:** create volumes and fill them until the API refuses, to find the limit the docs do not state.
- **Launch-warning volume identity:** force a volume-attach failure and read the launch `warning` to see whether it names the volume.
- **Output downloads vs the 3x allowance:** confirm from the Massed billing/usage view (or Massed support) whether an instance's reads of the persistent volume are what count against the 3x download allowance, and whether control-plane-served user downloads are metered at all.

### Whole-system end-to-end (dogfood)

**What:** the control plane runs and serves correctly (boot, login, CSRF, forced password change, and `GET /api/status` are verified), but a full deployment has not yet provisioned a real instance or run a job through the queue.
**How:** deploy the control image behind a TLS-terminating proxy (`docs/deployment.md`); set `web.publicOrigin`, the Massed token, the SSH key, and the HF token; set `massed.productName` and `massed.imageName`; launch; submit a job with `POST /api/queue`; and verify the whole flow: provisioning, the launch `command` payload fetch, bootstrap to `ready`, dispatcher to adapter to output collection, SSE progress, and watchdog teardown.

### Deployment prerequisites not yet exercised

- The control image pulled from GHCR and `docker stack deploy` on the target host.
- The reverse proxy, TLS, `web.publicOrigin`, `Secure` cookies, and `CONTROL_TRUST_PROXY`.
- The first-run admin flow in the container.

## `provision.bootTimeoutSec` measured-boot decision

`provision.bootTimeoutSec` is currently 240 s, a value inherited from an older boot path where a `massed-persistent` volume copy-in alone took 10-68 min.
With the no-POPULATE default the boot path is much shorter, so measure bootstrap-to-`ready` on the H200 and on the cheap non-H200 run, then set the value from that data.
Do not carry the old volume copy-in assumption into the default path; only the optional `massed-persistent` path has that cost.
