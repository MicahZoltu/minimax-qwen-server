#!/usr/bin/env bash
# Build the runtime image and sanity-check GPU visibility + P2P.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/../env.sh"
cd "$MC_ROOT"
mkdir -p "$LOGS_DIR"

docker build \
  --build-arg BASE_IMAGE="$BASE_IMAGE" \
  -f docker/Dockerfile.sglang-diffusion \
  -t "$IMAGE_TAG" . 2>&1 | tee "$LOGS_DIR/build.log"

echo
echo "=== GPU sanity check inside the image ==="
docker run --rm --gpus all "$IMAGE_TAG" python3 - <<'PY'
import torch, sglang
print("torch      :", torch.__version__)
print("torch cuda :", torch.version.cuda)
print("sglang     :", getattr(sglang, "__version__", "unknown"))
n = torch.cuda.device_count()
print("devices    :", n)
for i in range(n):
    p = torch.cuda.get_device_properties(i)
    print(f"  cuda:{i} {p.name} {p.total_memory/1024**3:.1f} GiB")
for i in range(n):
    for j in range(n):
        if i != j:
            print(f"  p2p {i}->{j}: {torch.cuda.can_device_access_peer(i, j)}")
PY
