#!/usr/bin/env bash
# Launch MiniMax H3 across BOTH GPUs.
#   H3_TOPO=ulysses -> --num-gpus 2 --ulysses-degree 2
#   H3_TOPO=tp      -> --num-gpus 2 --tp-size 2 --ulysses-degree 1
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/../env.sh"
mkdir -p "$LOGS_DIR" "$OUT_DIR" "$TORCH_CACHE"

# --- topology ---------------------------------------------------------------
case "$H3_TOPO" in
  ulysses) PAR_ARGS=(--num-gpus "$H3_NGPUS" --ulysses-degree "$H3_NGPUS") ;;
  tp)      PAR_ARGS=(--num-gpus "$H3_NGPUS" --tp-size "$H3_NGPUS" --ulysses-degree 1) ;;
  *) echo "ERROR: H3_TOPO must be 'ulysses' or 'tp' (got '$H3_TOPO')" >&2; exit 1 ;;
esac

# --- near-lossless encoder --------------------------------------------------
ENC_ARGS=()
if [ "$H3_TEXT_ENCODER_FP8" = "1" ]; then
  ENC_ARGS+=(--component-paths.text_encoder /models/Qwen3-VL-32B-FP8)
fi

echo "launching H3"
echo "  variant   : $H3_VARIANT"
echo "  topology  : $H3_TOPO  (${PAR_ARGS[*]})"
echo "  gpus      : $H3_GPU"
echo "  port      : $H3_PORT"
echo "  quant     : fp8 (DiT)"
echo "  encoder   : $([ ${#ENC_ARGS[@]} -gt 0 ] && echo 'serialized FP8' || echo 'BF16')"

docker rm -f "$H3_CONTAINER" >/dev/null 2>&1 || true

# shellcheck disable=SC2086
docker run -d --name "$H3_CONTAINER" \
  --restart unless-stopped \
  --gpus "device=${H3_GPU}" \
  --ipc=host --shm-size=32g \
  --ulimit memlock=-1 --ulimit stack=67108864 \
  -e HF_HOME=/hf \
  -e TORCH_HOME=/cache/torch \
  -e PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True \
  -e NCCL_DEBUG="${NCCL_DEBUG:-WARN}" \
  -p "${H3_PORT}:${H3_PORT}" \
  -v "$MODELS_DIR":/models:ro \
  -v "$HF_HOME":/hf \
  -v "$TORCH_CACHE":/cache/torch \
  -v "$OUT_DIR":/outputs \
  -v "$LOGS_DIR":/logs \
  "$IMAGE_TAG" \
  sglang serve \
    --model-path /models/MiniMax-H3 \
    --model-variant "$H3_VARIANT" \
    "${PAR_ARGS[@]}" \
    --encoder-parallel auto \
    --performance-mode speed \
    --quantization fp8 \
    "${ENC_ARGS[@]}" \
    $H3_OPT_ARGS \
    --host 0.0.0.0 \
    --port "$H3_PORT" \
  >"$LOGS_DIR/h3.stdout.log" 2>&1

sleep 3
if [ "$(docker inspect -f '{{.State.Running}}' "$H3_CONTAINER" 2>/dev/null)" != "true" ]; then
  echo "ERROR: container exited immediately. Last 40 log lines:" >&2
  tail -40 "$LOGS_DIR/h3.stdout.log" >&2
  exit 1
fi

echo
echo "started. first load is ~2-4 min (INT8/FP8 weight conversion + graph capture)."
echo "follow:  tail -f $LOGS_DIR/h3.stdout.log"
echo "status:  bash bin/30-status.sh"
