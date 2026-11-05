# syntax=docker/dockerfile:1

# The base image is pinned by digest, not by tag, so every build starts from the exact same root filesystem.
# The torch wheels bundle their own CUDA/cuDNN libraries, so the smaller `-base` CUDA image is sufficient.
ARG BASE_IMAGE=nvidia/cuda:13.4.3-base-ubuntu24.04@sha256:07adb6792c59025f2c45bfb1a3f1d1148bf6d48bf2326d604a6b2e24c4f04d6f
FROM ${BASE_IMAGE}

# ComfyUI is pinned to a release tag, and the resolved commit is asserted against a known hash so a moved or retagged upstream tag fails the build.
ARG COMFYUI_REF=v0.41.0
ARG COMFYUI_COMMIT=98cc0bf84b7cb1383654c5b402e7612d875d6d22

ENV DEBIAN_FRONTEND=noninteractive
ENV PYTHONUNBUFFERED=1

# The base is Ubuntu 24.04 (noble), so apt is pinned to the Ubuntu snapshot 20261017T000000Z.
# The snapshot's InRelease metadata is verified against the known SHA-256 digests below, giving strong hash-based pinning to every apt-get installed dependency.
RUN --mount=type=cache,target=/var/cache/apt <<-EOF
	set -eux
	for f in /etc/apt/sources.list /etc/apt/sources.list.d/ubuntu.sources; do
		[ -f "$f" ] || continue
		sed -i 's|https\?://archive.ubuntu.com/ubuntu|https://snapshot.ubuntu.com/ubuntu/20261017T000000Z|g; s|https\?://security.ubuntu.com/ubuntu|https://snapshot.ubuntu.com/ubuntu/20261017T000000Z|g' "$f"
	done
	apt-get update -o Acquire::Check-Valid-Until=false -o Acquire::Retries=5
	sha256sum -c <<-SUMS
		cdb2f31d809f589719a53c6ad15f255b27569c4059542ada282aaa21b8e164b0  /var/lib/apt/lists/snapshot.ubuntu.com_ubuntu_20261017T000000Z_dists_noble_InRelease
		9d4f4371a10ab9d6210c4cc1c2be3bce6f650aaabce43c654bf1b810adb0b915  /var/lib/apt/lists/snapshot.ubuntu.com_ubuntu_20261017T000000Z_dists_noble-updates_InRelease
		48244416c2ef14cc7aff0da4cd845bfcdcc89173c817ae1fced363831098663b  /var/lib/apt/lists/snapshot.ubuntu.com_ubuntu_20261017T000000Z_dists_noble-security_InRelease
	SUMS
	apt-get install -y --no-install-recommends python3 python3-pip python3-venv git ffmpeg curl ca-certificates
	rm -rf /var/lib/apt/lists/*
EOF

# A dedicated virtual environment isolates ComfyUI's dependencies from the system Python and avoids Ubuntu 24.04's PEP 668 externally-managed restriction, so no --break-system-packages flag is needed.
RUN python3 -m venv /opt/comfy-venv
ENV PATH="/opt/comfy-venv/bin:${PATH}"

# requirements.lock pins every Python dependency to an exact version with a SHA-256 hash, so a compromised package index cannot substitute a different artifact.
# The lock excludes `comfyui-workflow-templates*` because those packages are UI-only sample content; ComfyUI logs an error and serves without templates.
COPY requirements.lock /opt/comfy-requirements.lock

# Fetch the pinned ComfyUI commit by tag, assert the commit hash, then install the hash-locked dependency set.
RUN --mount=type=cache,target=/root/.cache/pip <<-EOF
	set -eux
	git init /opt/ComfyUI
	cd /opt/ComfyUI
	git remote add origin https://github.com/Comfy-Org/ComfyUI.git
	git fetch --depth 1 origin "refs/tags/${COMFYUI_REF}"
	commit="$(git rev-parse FETCH_HEAD^{commit})"
	if [ "$commit" != "${COMFYUI_COMMIT}" ]; then
		echo "ComfyUI tag ${COMFYUI_REF} resolved to ${commit}, expected ${COMFYUI_COMMIT}" >&2
		exit 1
	fi
	git checkout --detach "${COMFYUI_COMMIT}"
	pip install --require-hashes -r /opt/comfy-requirements.lock
EOF

# These paths are bind-mounted by the host at runtime, so declaring them documents the container's writable surface.
VOLUME /models
VOLUME /outputs
VOLUME /opt/ComfyUI/user
VOLUME /comfy-config

EXPOSE 8188

WORKDIR /opt/ComfyUI

CMD ["python3", "main.py", "--listen", "0.0.0.0", "--port", "8188"]
