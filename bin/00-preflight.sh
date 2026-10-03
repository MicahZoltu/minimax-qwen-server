#!/usr/bin/env bash
# Hardware / driver / topology / disk report. Run this FIRST.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/../env.sh"

hr() { printf '%s\n' "------------------------------------------------------------"; }

echo "=== OS ==="
grep -E '^(PRETTY_NAME|VERSION_ID)=' /etc/os-release 2>/dev/null
echo "kernel: $(uname -r)"

hr; echo "=== GPUs ==="
nvidia-smi --query-gpu=index,name,memory.total,memory.used,driver_version \
           --format=csv
echo
echo "usable budget assumed by these scripts: ~138 GB per card"
echo "(141 GB nominal minus ~3 GB driver/ECC/context overhead)"

hr; echo "=== Interconnect topology ==="
nvidia-smi topo -m 2>/dev/null || echo "(topo unavailable)"
echo
echo "  NV4/NV2 = NVLink bridge present  -> H3_TOPO will be 'ulysses'"
echo "  PIX/PXB = PCIe, same switch      -> H3_TOPO will be 'tp'"
echo "  PHB     = PCIe via host bridge   -> H3_TOPO will be 'tp'"
echo "  SYS     = cross-socket (worst)   -> H3_TOPO will be 'tp'"

hr; echo "=== NVLink status ==="
nvidia-smi nvlink --status -i 0 2>/dev/null | head -20 || echo "(no NVLink / not applicable)"

hr; echo "=== Selected topology ==="
echo "H3_TOPO = ${H3_TOPO}"
echo "H3_GPU  = ${H3_GPU}   QI_GPU = ${QI_GPU}"

hr; echo "=== CPU / RAM ==="
echo "vCPU: $(nproc)"
free -g | awk 'NR==1||NR==2'

hr; echo "=== Disk ==="
df -h "$MC_ROOT" / 2>/dev/null
echo
echo "need ~180 GB free for models + images + slack"

hr; echo "=== Docker ==="
if command -v docker >/dev/null 2>&1; then
  docker --version
  docker info 2>/dev/null | grep -iE 'runtime|nvidia' || echo "  (nvidia runtime not visible -- run 01-install-docker.sh)"
else
  echo "NOT INSTALLED -- run bin/01-install-docker.sh"
fi

hr; echo "=== Tooling ==="
for t in curl jq ffmpeg nvidia-smi git; do
  printf '%-10s %s\n' "$t" "$(command -v $t || echo MISSING)"
done

hr
echo "Next: bash bin/01-install-docker.sh   (then re-login for the docker group)"
