#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/../env.sh"
cd "$H3BENCH_ROOT"
mkdir -p "$H3BENCH_LOGS"

echo "=== building $H3_IMAGE (SGLANG_REF=$H3_SGLANG_REF) ==="
docker build \
	--build-arg BASE_IMAGE="$H3_BASE_IMAGE" \
	--build-arg SGLANG_REF="$H3_SGLANG_REF" \
	-f docker/Dockerfile \
	-t "$H3_IMAGE" . 2>&1 | tee "$H3BENCH_LOGS/build.log"

echo
echo "=== GPU sanity check inside the image ==="
docker run --rm --gpus all "$H3_IMAGE" python3 - <<'PY' 2>&1 | tee -a "$H3BENCH_LOGS/build.log"
import torch
print("torch      :", torch.__version__)
print("torch cuda :", torch.version.cuda)
try:
    import sglang
    print("sglang     :", getattr(sglang, "__version__", "unknown"))
except Exception as exc:
    print("sglang     : import failed:", exc)
n = torch.cuda.device_count()
print("devices    :", n)
for i in range(n):
    p = torch.cuda.get_device_properties(i)
    print(f"  cuda:{i} {p.name} {p.total_memory / 1024**3:.1f} GiB")
for i in range(n):
    for j in range(n):
        if i != j:
            print(f"  p2p {i}->{j}: {torch.cuda.can_device_access_peer(i, j)}")
PY
