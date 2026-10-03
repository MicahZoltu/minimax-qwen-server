#!/usr/bin/env bash
# Download all weights into models/ (~110 GB total).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/../env.sh"

mkdir -p "$MODELS_DIR" "$HF_HOME" "$LOGS_DIR" "$OUT_DIR" "$TORCH_CACHE"

python3 -m pip install -q -U "huggingface_hub[cli]"
export HF_HUB_ENABLE_HF_TRANSFER=1

# --- auth -------------------------------------------------------------------
# MiniMax-H3 is gated: request access on the model card first, then either
# export HF_TOKEN or run `hf auth login`.
if [ -n "${HF_TOKEN:-}" ]; then
  echo "using HF_TOKEN from environment"
elif ! hf auth whoami >/dev/null 2>&1; then
  echo "ERROR: not authenticated. Run 'hf auth login' or export HF_TOKEN." >&2
  exit 1
fi

echo "=== [1/3] MiniMax H3 -- Ref2VA partition only ==="
hf download "$H3_MODEL_ID" \
  --include "model_index.json" "Ref2VA/*" \
  --local-dir "$MODELS_DIR/MiniMax-H3"

echo "=== [2/3] Qwen-Image 2.1 (BF16; FP8 applied online at load) ==="
hf download "$QI_MODEL_ID" --local-dir "$MODELS_DIR/Qwen-Image-2.1"

echo "=== [3/3] H3 text encoder (serialized FP8) ==="
if [ "$H3_TEXT_ENCODER_FP8" = "1" ]; then
  hf download Qwen/Qwen3-VL-32B-Instruct-FP8 \
    --local-dir "$MODELS_DIR/Qwen3-VL-32B-FP8"
else
  echo "skipped (H3_TEXT_ENCODER_FP8=0) -- H3 will use the BF16 encoder"
fi

echo
echo "=== disk usage ==="
du -sh "$MODELS_DIR"/* 2>/dev/null || true
echo "total: $(du -sh "$MODELS_DIR" | cut -f1)"

echo
echo "=== H3 layout check ==="
echo "expected: model_index.json  Ref2VA/{transformer,text_encoder,video_vae,audio_vae}"
ls -1 "$MODELS_DIR/MiniMax-H3" 2>/dev/null || echo "MISSING"
echo
ls -1 "$MODELS_DIR/MiniMax-H3/Ref2VA" 2>/dev/null || \
  echo "WARNING: Ref2VA/ not found -- adjust the --include glob and re-run"
