#!/usr/bin/env bash
# =============================================================================
#  env.sh -- single source of truth for the 2x H200 NVL host.
#  Sourced by every script in bin/. The future scheduler should source this
#  rather than hardcoding ports, GPU ids, paths or shapes.
# =============================================================================

MC_ROOT="${MC_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
export MC_ROOT

export HF_HOME="$MC_ROOT/hf"
export MODELS_DIR="$MC_ROOT/models"
export LOGS_DIR="$MC_ROOT/logs"
export OUT_DIR="$MC_ROOT/outputs"
export CACHE_DIR="$MC_ROOT/cache"
export TORCH_CACHE="$CACHE_DIR/torch"

# --- GPU placement ----------------------------------------------------------
# H3 spans BOTH GPUs; Qwen-Image is pinned to GPU 1 and stays resident there.
export H3_GPU="${H3_GPU:-0,1}"
export QI_GPU="${QI_GPU:-1}"
export H3_NGPUS="${H3_NGPUS:-2}"

# --- H3 parallel topology ---------------------------------------------------
# "ulysses": halves the per-rank activation term; replicates the DiT on every
#            rank; encoder folding wants peer-to-peer. Best for long sequences.
# "tp":      shards the DiT AND shards the encoder over the TP group, so it
#            does not depend on the fold decision. Slightly lower weights/rank.
# Auto-detected from nvidia-smi topo -m. Override with H3_TOPO=ulysses|tp.
_detect_h3_topo() {
  local link
  link="$(nvidia-smi topo -m 2>/dev/null | awk '$1=="GPU0"{print $2; exit}')"
  case "$link" in
    NV*) printf 'ulysses' ;;
    *)   printf 'tp' ;;
  esac
}
export H3_TOPO="${H3_TOPO:-$(_detect_h3_topo)}"

# --- ports (scheduler contract: stable) -------------------------------------
export H3_PORT="${H3_PORT:-30010}"
export QI_PORT="${QI_PORT:-30011}"

# --- container names (scheduler contract: stable) ---------------------------
export H3_CONTAINER="${H3_CONTAINER:-h3}"
export QI_CONTAINER="${QI_CONTAINER:-qwen-image}"

# --- models -----------------------------------------------------------------
export H3_MODEL_ID="${H3_MODEL_ID:-MiniMaxAI/MiniMax-H3}"
# ref2va is the partition that serves image / video / audio reference inputs.
export H3_VARIANT="${H3_VARIANT:-ref2va}"
# 1 = use the serialized FP8 Qwen3-VL-32B encoder (LM linears only; embeddings,
#     norms and the vision tower keep their declared precision).
export H3_TEXT_ENCODER_FP8="${H3_TEXT_ENCODER_FP8:-1}"
export QI_MODEL_ID="${QI_MODEL_ID:-Qwen/Qwen-Image-2.1}"
# "full"    = DiT + text encoder FP8  (max saving; ~3.6 dB PSNR cost on the DiT)
# "te-only" = text encoder FP8 only, DiT stays BF16 (better quality, ~7 GB more)
export QI_FP8_MODE="${QI_FP8_MODE:-full}"
# bf16 | fp8_v (~41 dB PSNR) | fp8 (~35 dB PSNR). Applies to long-prompt /
# multi-reference work only; plain short-prompt T2I barely uses the prefix cache.
export QI_PREFIX_KV_DTYPE="${QI_PREFIX_KV_DTYPE:-bf16}"

# --- served shapes (warmup MUST match production or graphs get re-captured) --
export H3_W="${H3_W:-1344}"
export H3_H="${H3_H:-768}"
export H3_FRAMES="${H3_FRAMES:-362}"          # 15 s @ 24 fps
export H3_STEPS="${H3_STEPS:-50}"
export QI_W="${QI_W:-2752}"
export QI_H="${QI_H:-1536}"                   # 2K 16:9
export QI_STEPS="${QI_STEPS:-40}"

# --- optional flags ---------------------------------------------------------
# Empty these if a server refuses to start (see bin/05-verify-flags.sh).
export H3_OPT_ARGS="${H3_OPT_ARGS:---batching-max-size 1 --warmup-resolutions ${H3_W}x${H3_H} --warmup-num-frames ${H3_FRAMES}}"
export QI_OPT_ARGS="${QI_OPT_ARGS:-}"

# --- images -----------------------------------------------------------------
export IMAGE_TAG="${IMAGE_TAG:-massed/sglang-diffusion:h3-qi21}"
export BASE_IMAGE="${BASE_IMAGE:-lmsysorg/sglang:latest}"

# --- safety -----------------------------------------------------------------
# Warn threshold (MiB) for combined usage on GPU 1.
export GPU1_WARN_MB="${GPU1_WARN_MB:-120000}"
# Warn threshold (MiB) for any GPU.
export GPU_WARN_MB="${GPU_WARN_MB:-128000}"
