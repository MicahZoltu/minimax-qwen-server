# syntax=docker/dockerfile:1

# The base image is pinned by digest, not by tag, so every build starts from the exact same root filesystem.
ARG BASE_IMAGE=nvidia/cuda:12.8.1-cudnn-runtime-ubuntu24.04@sha256:ac55d124da4882b497f732d8dfd9a702d5447a5f29d08d56da6f64f0a1eb34bc
FROM ${BASE_IMAGE}

# The source is pinned by commit, not by the movable release tag, so the checkout cannot drift.
ARG COMFYUI_REF=b8730510db30c8858e1e5d8e126ef19eac395560

ENV DEBIAN_FRONTEND=noninteractive
ENV PYTHONUNBUFFERED=1

# The base is Ubuntu 24.04 (noble), so apt is pinned to the Ubuntu snapshot 20250313T000000Z.
# The snapshot's InRelease metadata is verified against the known SHA-256 digests below, giving strong hash-based pinning to every apt-get installed dependency.
RUN --mount=type=cache,target=/var/cache/apt <<-EOF
	set -eux
	for f in /etc/apt/sources.list /etc/apt/sources.list.d/ubuntu.sources; do
		[ -f "$f" ] || continue
		sed -i 's|https\?://archive.ubuntu.com/ubuntu|https://snapshot.ubuntu.com/ubuntu/20250313T000000Z|g; s|https\?://security.ubuntu.com/ubuntu|https://snapshot.ubuntu.com/ubuntu/20250313T000000Z|g' "$f"
	done
	apt-get update -o Acquire::Check-Valid-Until=false
	sha256sum -c <<-SUMS
		a7152b836452e7581bd62e61c9162dfbd5680e1eb705da52ab39359f3f94118a  /var/lib/apt/lists/snapshot.ubuntu.com_ubuntu_20250313T000000Z_dists_noble_InRelease
		b6e6d1554536b0713636fc1d2e76a0000be467e848be4e02842ad2b3ea101990  /var/lib/apt/lists/snapshot.ubuntu.com_ubuntu_20250313T000000Z_dists_noble-updates_InRelease
		3a56d9d31b5b239bb1f522bc74a44c852b82a8ead1d30ea67693cfe79bd23c7e  /var/lib/apt/lists/snapshot.ubuntu.com_ubuntu_20250313T000000Z_dists_noble-security_InRelease
	SUMS
	apt-get install -y --no-install-recommends python3 python3-pip python3-venv git ffmpeg curl ca-certificates
	rm -rf /var/lib/apt/lists/*
EOF

# The pinned commit is fetched by SHA and checked out detached so the checkout cannot drift.
# PyPI and the PyTorch wheel index have no immutable snapshot, so these pip installs are not integrity-pinned; a hash-locked requirements file from a trusted build would close that residual.
RUN --mount=type=cache,target=/root/.cache/pip <<-EOF
	set -eux
	git init /opt/ComfyUI
	cd /opt/ComfyUI
	git remote add origin https://github.com/Comfy-Org/ComfyUI.git
	git fetch --depth 1 origin "${COMFYUI_REF}"
	git checkout --detach FETCH_HEAD
	python3 -m pip install --upgrade pip
	python3 -m pip install -r /opt/ComfyUI/requirements.txt
	python3 -m pip install torch torchvision torchaudio --index-url https://download.pytorch.org/whl/cu128
EOF

# These paths are bind-mounted by the host at runtime, so declaring them documents the container's writable surface.
VOLUME /models
VOLUME /outputs
VOLUME /opt/ComfyUI/user
VOLUME /comfy-config

EXPOSE 8188

WORKDIR /opt/ComfyUI

CMD ["python3", "main.py", "--listen", "0.0.0.0", "--port", "8188"]
