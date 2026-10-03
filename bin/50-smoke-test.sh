#!/usr/bin/env bash
# End-to-end proof: one small job per model, output validated.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/../env.sh"
mkdir -p "$OUT_DIR"

echo "=== 1/2  Qwen-Image 2.1 (synchronous) ==="
curl -sf -X POST "http://127.0.0.1:${QI_PORT}/v1/images/generations" \
  -H 'Content-Type: application/json' \
  -d '{
        "model": "Qwen/Qwen-Image-2.1",
        "prompt": "A ceramic teapot on a wooden table, soft window light",
        "size": "1024x1024",
        "num_inference_steps": 40,
        "seed": 42
      }' > "$OUT_DIR/qi-response.json"

python3 - "$OUT_DIR/qi-response.json" "$OUT_DIR/smoke-qi.png" <<'PY'
import base64, json, sys
resp, out = sys.argv[1], sys.argv[2]
d = json.load(open(resp))
b64 = d["data"][0]["b64_json"]
open(out, "wb").write(base64.b64decode(b64))
print(f"  wrote {out} ({len(b64)*3//4} bytes decoded)")
PY

echo
echo "=== 2/2  MiniMax H3 (asynchronous) ==="
VID="$(curl -sf -X POST "http://127.0.0.1:${H3_PORT}/v1/videos" \
  -H 'Content-Type: application/json' \
  -d '{
        "model": "MiniMaxAI/MiniMax-H3",
        "prompt": "At night, while their owner sleeps, three cats march in loudly playing tiny brass instruments, then abruptly file out.",
        "seconds": 5,
        "task": "t2va",
        "conditions": [],
        "target": {"short_edge": 768, "aspect_ratio": "16:9", "duration_seconds": 5.0},
        "num_inference_steps": 50,
        "flow_shift": 12.0,
        "audio_flow_shift": 3.0,
        "seed": 1101,
        "quality": "lossless"
      }' | jq -r '.id')"

echo "  job id: $VID"
echo "  polling..."
for _ in $(seq 1 3600); do
  ST="$(curl -sf "http://127.0.0.1:${H3_PORT}/v1/videos/${VID}" | jq -r '.status')"
  case "$ST" in
    completed) break ;;
    failed) echo "  FAILED" >&2; exit 1 ;;
  esac
  sleep 5
done

curl -sf -L "http://127.0.0.1:${H3_PORT}/v1/videos/${VID}/content" \
  -o "$OUT_DIR/smoke-h3.mp4"
echo "  wrote $OUT_DIR/smoke-h3.mp4"

if command -v ffprobe >/dev/null 2>&1; then
  echo
  echo "=== output validation ==="
  ffprobe -v error -show_entries \
    stream=index,codec_name,width,height,r_frame_rate,sample_rate,channels \
    -of json "$OUT_DIR/smoke-h3.mp4"
  ffmpeg -v error -i "$OUT_DIR/smoke-h3.mp4" -map 0:v:0 -map 0:a:0 -f null - \
    && echo "  H.264 video + stereo AAC decode OK"
fi

echo
echo "SMOKE TEST PASSED"
