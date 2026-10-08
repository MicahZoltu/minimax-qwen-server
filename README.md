Benchmark harness: `h3bench/` measures MiniMax H3 quantization/acceleration arms.
From your machine run `./deploy.sh [user@]host`, then follow `h3bench/README.md`.
The rest of this file documents the root co-resident deployment.

# Massed Compute 2x H200 NVL -- MiniMax H3 (INT8/FP8) + Qwen-Image 2.1 (FP8)

Two near-lossless quantized diffusion models, both resident in VRAM, on one
2x H200 NVL host (282 GB HBM), serialized by an external queue.

## Architecture

    GPU 0 : MiniMax H3 rank 0                    (Ulysses2 or TP2)
    GPU 1 : MiniMax H3 rank 1  +  Qwen-Image 2.1 (resident)

H3 spans BOTH GPUs. Qwen-Image 2.1 is pinned to GPU 1 and stays resident
there. Execution is serial (one request in flight across both servers), so the
two activation peaks never coexist. Residency therefore only needs:

    sum(resident weights) + max(one model's activation peak)  <  usable VRAM

    ~69 GB (resident) + ~30-36 GB (peak) = ~105 GB  of ~138 GB usable

Measured/estimated budget at 1344x768 / 362 frames / max references:

    GPU 0 : 50.8 GB H3 rank 0 weights + ~30 GB act        -> ~81 GB
    GPU 1 : 50.8 GB H3 rank 1 + 18 GB Qwen + ~30 GB act   -> ~99 GB
    GPU 1 worst case (1080p reference clips, ~275k tokens)-> ~105 GB

Why H3 is NOT on a single GPU: on one H200, H3 weights are ~67 GB and the
unsharded activation set at max reference length is ~44-58 GB, giving
111-125 GB against ~138 GB usable -- a 13-27 GB margin with no sharding
fallback. Spanning both GPUs roughly doubles the margin.

## Topology note (important)

Your 2x SKU is almost certainly *unbridged* H200 NVL (PCIe, no NVLink bridge).
`env.sh` auto-detects this and picks:

  * NVLink present (topo shows NV2/NV4)  -> Ulysses2  (halves per-rank activations)
  * PCIe only    (topo shows PIX/PXB/PHB/SYS) -> TP2   (shards DiT + encoder)

Both fit. Override with `H3_TOPO=ulysses|tp` if you disagree with the detection.

## Prerequisites

  * Ubuntu 24.04, NVIDIA driver new enough for your target CUDA
  * A Hugging Face token with access to the gated MiniMax-H3 repo
  * ~180 GB free disk (models ~110 GB + images ~40 GB + slack)
  * Docker (installed by 01-install-docker.sh)

## Runbook

    # 0. get the files onto the box (committed files only)
    ./deploy.sh [user@]host
    ssh user@host
    cd massed-h3-qi21
    chmod +x bin/*.sh

    # 1. inspect the hardware FIRST -- read the output, note NVLink/P2P
    bash bin/00-preflight.sh

    # 2. docker + nvidia container toolkit  (then re-login for the docker group)
    bash bin/01-install-docker.sh

    # 3. authenticate and pull models (~110 GB, tens of minutes)
    read -rp 'HF_TOKEN: ' HF_TOKEN && export HF_TOKEN
    bash bin/02-fetch-models.sh

    # 4. build the runtime image
    bash bin/03-build-image.sh

    # 5. confirm the flags this SGLang build actually supports
    bash bin/05-verify-flags.sh

    # 6. bring both models up
    bash bin/10-up-h3.sh
    bash bin/11-up-qwen-image.sh

    # 7. wait for both to report healthy, then warm them
    watch -n2 bash bin/30-status.sh
    bash bin/40-warmup.sh

    # 8. prove it works end to end
    bash bin/50-smoke-test.sh

`deploy.sh` transfers only the files committed to git (`git archive HEAD`), so
untracked and ignored paths -- `quality-tests/`, `node_modules/`, `secrets/`,
`data/`, `logs/`, `models/`, `outputs/` -- never leave your machine and `.git`
is never sent. Run it from the repository root:

    ./deploy.sh [user@]host

The raw equivalent is:

    git archive --format=tar.gz HEAD | ssh user@host \
        'mkdir -p ~/massed-h3-qi21 && tar -xzf - -C ~/massed-h3-qi21'

`node_modules/` is installed on the host by bootstrap (`bun install`), and
benchmark case archives under `quality-tests/` are uploaded through the web UI.

## Keeping the GPUs hot

`--restart unless-stopped` plus `--performance-mode speed` keeps both models
loaded permanently; the queue never pays a reload. `40-warmup.sh` captures CUDA
graphs at your production shapes so the first real request is not a cold one.
Model caches are bind-mounted (`hf/`, `cache/torch`) so container restarts do
not re-download or re-JIT.

## Files

    env.sh                      single source of truth (ports, GPU ids, shapes)
    bin/00-preflight.sh         hardware/driver/topology/disk report
    bin/01-install-docker.sh    docker + nvidia-container-toolkit
    bin/02-fetch-models.sh      HF downloads into models/
    bin/03-build-image.sh       build + GPU sanity check
    bin/05-verify-flags.sh      grep sglang serve --help for the flags we use
    bin/10-up-h3.sh             launch H3 (topology-aware)
    bin/11-up-qwen-image.sh     launch Qwen-Image 2.1 (pinned to GPU 1)
    bin/20-down.sh              stop both
    bin/30-status.sh            scheduler introspection primitive (JSON)
    bin/40-warmup.sh            submit production-shape warmup jobs
    bin/50-smoke-test.sh        one real job per model + output validation
    docker/Dockerfile...        runtime image
    examples/*.json             request payloads
    docs/scheduler-contract.md  what the future scheduler can rely on

## Things to verify on your box before trusting this

The scripts are written against the published SGLang-Diffusion docs, but
several flags could not be confirmed for your exact build. `05-verify-flags.sh`
checks them; if a launch fails, empty the corresponding `*_OPT_ARGS` variable
in env.sh and retry.

  1. `--batching-max-size`         may not exist on the diffusion server
  2. `--warmup-resolutions` / `--warmup-num-frames`
  3. `--component-quantizations.{transformer,text_encoder}`
  4. `--stage-overrides` (prefix KV dtype)
  5. `--component-paths.text_encoder` accepting a local path vs a Hub repo id
  6. comfy-kitchen needs PyTorch cu130. The FP8 path does not need it, so if
     the driver is older, stay on FP8 -- same footprint, equally near-lossless.
  7. The H3 file layout: must be model_index.json + Ref2VA/{transformer,
     text_encoder, video_vae, audio_vae}. 02-fetch-models.sh prints what landed.
