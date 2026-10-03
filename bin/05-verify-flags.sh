#!/usr/bin/env bash
# Check which flags this SGLang build actually supports, so a launch does not
# die on an unknown argument. Run after 03-build-image.sh.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/../env.sh"

HELP="$(docker run --rm --gpus all "$IMAGE_TAG" sglang serve --help 2>&1 || true)"

if [ -z "$HELP" ]; then
  echo "ERROR: could not get 'sglang serve --help' from the image." >&2
  exit 1
fi

check() {
  if printf '%s' "$HELP" | grep -q -- "$1"; then
    printf '  OK      %s\n' "$1"
  else
    printf '  MISSING %s   <-- remove from the relevant *_OPT_ARGS in env.sh\n' "$1"
  fi
}

echo "=== flags used by these scripts ==="
for f in --model-path --model-variant --num-gpus --tp-size --ulysses-degree \
         --performance-mode --quantization --encoder-parallel --host --port \
         --batching-max-size --warmup-resolutions --warmup-num-frames \
         --component-paths.text_encoder --component-quantizations.transformer \
         --component-quantizations.text_encoder --stage-overrides; do
  check "$f"
done

echo
echo "=== memory / residency related flags (for the scheduler design) ==="
printf '%s\n' "$HELP" | grep -iE 'mem-fraction|residency|offload|layerwise|fsdp' \
  | sed 's/^/  /' | head -40

echo
echo "Full help dumped to: $LOGS_DIR/sglang-serve-help.txt"
printf '%s\n' "$HELP" > "$LOGS_DIR/sglang-serve-help.txt"
