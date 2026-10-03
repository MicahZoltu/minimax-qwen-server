#!/usr/bin/env bash
# Launch Qwen-Image 2.1 pinned to GPU 1, where it stays resident alongside
# H3 rank 1. Only one model executes at a time, so the two activation peaks
# never coexist and no memory partitioning is required.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/../env.sh"
mkdir -p "$LOGS_DIR" "$OUT_DIR" "$TORCH_CACHE"

# --- FP8 selection ----------------------------------------------------------
QUANT_ARGS=(--component-quantizations.text_encoder fp8)
if [ "$QI_FP8_MODE" = "full" ]; then
  QUANT_ARGS+=(--component-quantizations.transformer fp8)
fi

# --- prefix KV dtype --------------------------------------------------------
STAGE_ARGS=()
if [ "$QI_PREFIX_KV_DTYPE" != "bf16" ]; then
  STAGE_ARGS+=(--stage-overrides "{\"0\":{\"extras\":{\"prefix_kv_cache_dtype\":\"${QI_PREFIX_KV_DTYPE}\"}}}")
fi

echo "launching Qwen-Image 2.1"
echo "  gpu       : $QI_GPU"
echo "  port      : $QI_PORT"
echo "  fp8 mode  : $QI_FP8_MODE"
echo "  prefix kv : $QI_PREFIX_KV_DTYPE"

docker rm -f "$QI_CONTAINER" >/dev/null 2>&1 || true

# shellcheck disable=SC2086
docker run -d --name "$QI_CONTAINER" \
  --restart unless-stopped \
  --gpus "device=${QI_GPU}" \
  --ipc=host --shm-size=16g \
  --ulimit memlock=-1 --ulimit stack=67108864 \
  -e HF_HOME=/hf \
  -e TORCH_HOME=/cache/torch \
  -e PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True \
  -p "${QI_PORT}:${QI_PORT}" \
  -v "$MODELS_DIR":/models:ro \
  -v "$HF_HOME":/hf \
  -v "$TORCH_CACHE":/cache/torch \
  -v "$OUT_DIR":/outputs \
  -v "$LOGS_DIR":/logs \
  "$IMAGE_TAG" \
  sglang serve \
    --model-path /models/Qwen-Image-2.1 \
    --performance-mode speed \
    "${QUANT_ARGS[@]}" \
    "${STAGE_ARGS[@]}" \
    $QI_OPT_ARGS \
    --host 0.0.0.0 \
    --port "$QI_PORT" \
  >"$LOGS_DIR/qi.stdout.log" 2>&1

sleep 3
if [ "$(docker inspect -f '{{.State.Running}}' "$QI_CONTAINER" 2>/dev/null)" != "true" ]; then
  echo "ERROR: container exited immediately. Last 40 log lines:" >&2
  tail -40 "$LOGS_DIR/qi.stdout.log" >&2
  exit 1
fi

echo
echo "started. follow:  tail -f $LOGS_DIR/qi.stdout.log"
