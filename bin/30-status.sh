#!/usr/bin/env bash
# =============================================================================
#  Scheduler introspection primitive.
#  Default: one JSON object per model on stdout (line-delimited).
#  --pretty : human readable
#  --p2p    : CUDA peer-to-peer matrix (run once after build)
#  --guard  : exit non-zero if a GPU is over its warn threshold
# =============================================================================
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/../env.sh"

gpu_used_mb() { # $1 = comma list of gpu ids
  local total=0 g v
  IFS=',' read -ra G <<<"$1"
  for g in "${G[@]}"; do
    v="$(nvidia-smi --id="$g" --query-gpu=memory.used --format=csv,noheader,nounits 2>/dev/null | tr -d ' ')"
    total=$(( total + ${v:-0} ))
  done
  printf '%s' "$total"
}

gpu_total_mb() {
  nvidia-smi --id="$1" --query-gpu=memory.total --format=csv,noheader,nounits 2>/dev/null | tr -d ' '
}

probe() { # name container port gpus
  local name="$1" ctr="$2" port="$3" gpus="$4"
  local running=false health=down used

  [ "$(docker inspect -f '{{.State.Running}}' "$ctr" 2>/dev/null)" = "true" ] && running=true
  if [ "$running" = true ]; then
    if curl -sf -m 3 "http://127.0.0.1:${port}/health" >/dev/null 2>&1; then
      health=ok
    else
      health=starting
    fi
  fi

  used="$(gpu_used_mb "$gpus")"
  jq -nc \
    --arg     model    "$name" \
    --argjson port     "$port" \
    --argjson running  "$running" \
    --arg     health   "$health" \
    --argjson used_mb  "$used" \
    --arg     gpus     "$gpus" \
    '{ model:$model,
       port:$port,
       running:$running,
       health:$health,
       gpus:($gpus|split(",")|map(tonumber)),
       vram_used_mb:$used_mb,
       vram_used_gb:($used_mb/1024|floor),
       endpoint:(if $model=="minimax-h3"
                 then "POST /v1/videos (async: poll /v1/videos/{id})"
                 else "POST /v1/images/generations (synchronous)" end) }'
}

case "${1:-}" in
  --p2p)
    docker run --rm --gpus all "$IMAGE_TAG" python3 - <<'PY'
import torch
n = torch.cuda.device_count()
print(f"devices: {n}")
for i in range(n):
    for j in range(n):
        if i != j:
            print(f"  p2p {i}->{j}: {torch.cuda.can_device_access_peer(i, j)}")
PY
    ;;

  --pretty)
    probe "minimax-h3"     "$H3_CONTAINER" "$H3_PORT" "$H3_GPU" | jq .
    probe "qwen-image-2.1" "$QI_CONTAINER" "$QI_PORT" "$QI_GPU" | jq .
    echo
    echo "GPU utilisation:"
    nvidia-smi --query-gpu=index,memory.used,memory.total,utilization.gpu \
               --format=csv
    ;;

  --guard)
    rc=0
    g1="$(nvidia-smi --id=1 --query-gpu=memory.used --format=csv,noheader,nounits 2>/dev/null | tr -d ' ')"
    if [ -n "$g1" ] && [ "$g1" -gt "$GPU1_WARN_MB" ]; then
      echo "WARN: GPU1 at ${g1} MiB > ${GPU1_WARN_MB} MiB -- approaching the cliff" >&2
      rc=1
    fi
    while read -r idx used; do
      if [ "${used:-0}" -gt "$GPU_WARN_MB" ]; then
        echo "WARN: GPU${idx} at ${used} MiB > ${GPU_WARN_MB} MiB" >&2
        rc=1
      fi
    done < <(nvidia-smi --query-gpu=index,memory.used --format=csv,noheader,nounits 2>/dev/null | tr -d ' ')
    exit $rc
    ;;

  *)
    probe "minimax-h3"     "$H3_CONTAINER" "$H3_PORT" "$H3_GPU"
    probe "qwen-image-2.1" "$QI_CONTAINER" "$QI_PORT" "$QI_GPU"
    ;;
esac
