# syntax=docker/dockerfile:1

# The base image is pinned by digest, not by tag, so every build starts from the exact same root filesystem.
ARG BASE_IMAGE=nvidia/cuda:12.9.2-cudnn-runtime-ubuntu24.04@sha256:070f8f2672df1b05b84c0409a5fd1d54ddfd646e5b9d8dee7878131271b563fc
FROM ${BASE_IMAGE}

# ComfyUI is pinned to the release tag, and the resolved commit is checked against a known hash so a moved or retagged upstream tag fails the build.
ARG COMFYUI_REF=v0.3.60
ARG COMFYUI_COMMIT=b8730510db30c8858e1e5d8e126ef19eac395560

ENV DEBIAN_FRONTEND=noninteractive
ENV PYTHONUNBUFFERED=1

# The base is Ubuntu 24.04 (noble), so apt is pinned to the Ubuntu snapshot 20260521T000000Z.
# The snapshot's InRelease metadata is verified against the known SHA-256 digests below, giving strong hash-based pinning to every apt-get installed dependency.
RUN --mount=type=cache,target=/var/cache/apt <<-EOF
	set -eux
	for f in /etc/apt/sources.list /etc/apt/sources.list.d/ubuntu.sources; do
		[ -f "$f" ] || continue
		sed -i 's|https\?://archive.ubuntu.com/ubuntu|https://snapshot.ubuntu.com/ubuntu/20260521T000000Z|g; s|https\?://security.ubuntu.com/ubuntu|https://snapshot.ubuntu.com/ubuntu/20260521T000000Z|g' "$f"
	done
	apt-get update -o Acquire::Check-Valid-Until=false
	sha256sum -c <<-SUMS
		a7152b836452e7581bd62e61c9162dfbd5680e1eb705da52ab39359f3f94118a  /var/lib/apt/lists/snapshot.ubuntu.com_ubuntu_20260521T000000Z_dists_noble_InRelease
		9a3ce294481e6e4edde8eca2eea34381d36f2539a925ff6ffe3f266fbfbc2901  /var/lib/apt/lists/snapshot.ubuntu.com_ubuntu_20260521T000000Z_dists_noble-updates_InRelease
		0a091913d780e40d5f7503fad0b752a30b781aea1e30772bd0c2478a8e118558  /var/lib/apt/lists/snapshot.ubuntu.com_ubuntu_20260521T000000Z_dists_noble-security_InRelease
	SUMS
	apt-get install -y --no-install-recommends python3 python3-pip python3-venv git ffmpeg curl ca-certificates
	rm -rf /var/lib/apt/lists/*
EOF

# The tag ref is fetched and the resolved commit asserted against the known hash, so a moved or retagged upstream tag fails the build instead of silently changing the source.
# PyPI and the PyTorch wheel index have no immutable snapshot, so these pip installs are not integrity-pinned; a hash-locked requirements file from a trusted build would close that residual.
RUN --mount=type=cache,target=/root/.cache/pip <<-EOF
	set -eux
	git init /opt/ComfyUI
	cd /opt/ComfyUI
	git remote add origin https://github.com/Comfy-Org/ComfyUI.git
	git fetch --depth 1 origin "refs/tags/${COMFYUI_REF}"
	test "$(git rev-parse FETCH_HEAD^{commit})" = "${COMFYUI_COMMIT}"
	git checkout --detach "${COMFYUI_COMMIT}"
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
