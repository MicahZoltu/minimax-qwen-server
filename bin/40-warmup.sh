#!/usr/bin/env bash
# Submit one job per model at the production shape so CUDA graphs are captured
# and the first real request is not a cold one. Results are discarded.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/../env.sh"

echo "=== warming H3 at ${H3_W}x${H3_H}, ${H3_FRAMES} frames, ${H3_STEPS} steps ==="
curl -sf -X POST "http://127.0.0.1:${H3_PORT}/v1/videos" \
  -H 'Content-Type: application/json' \
  -d "{
        \"model\": \"${H3_MODEL_ID}\",
        \"prompt\": \"warmup\",
        \"seconds\": 15,
        \"task\": \"t2va\",
        \"conditions\": [],
        \"target\": {\"short_edge\": 768, \"aspect_ratio\": \"16:9\", \"duration_seconds\": 15.0},
        \"num_inference_steps\": ${H3_STEPS},
        \"flow_shift\": 12.0,
        \"audio_flow_shift\": 3.0,
        \"seed\": 1,
        \"quality\": \"lossless\"
      }" | jq -c . || echo "  (H3 warmup submit failed -- is it healthy?)"

echo "=== warming Qwen-Image at ${QI_W}x${QI_H}, ${QI_STEPS} steps ==="
curl -sf -X POST "http://127.0.0.1:${QI_PORT}/v1/images/generations" \
  -H 'Content-Type: application/json' \
  -d "{
        \"model\": \"${QI_MODEL_ID}\",
        \"prompt\": \"warmup\",
        \"size\": \"${QI_W}x${QI_H}\",
        \"num_inference_steps\": ${QI_STEPS},
        \"seed\": 1
      }" | jq -c '{created:.created, n:(.data|length)}' || echo "  (QI warmup submit failed)"

echo
echo "Warmup submitted. H3 is async -- poll with bin/30-status.sh --pretty,"
echo "or watch the container log for the denoise stage to finish."
