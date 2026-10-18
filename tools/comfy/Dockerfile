# syntax=docker/dockerfile:1

# The base image is pinned by digest, not by tag, so every build starts from the exact same root filesystem.
ARG BASE_IMAGE=nvidia/cuda:13.4.3-cudnn-runtime-ubuntu24.04@sha256:534ea2e94fd17f053b4422d094f50a43a7e75a03240c4b89cbe9ad42085ec1c3
FROM ${BASE_IMAGE}

# ComfyUI is pinned to a release tag, and the resolved commit is asserted against a known hash so a moved or retagged upstream tag fails the build.
ARG COMFYUI_REF=v0.41.0
ARG COMFYUI_COMMIT=98cc0bf84b7cb1383654c5b402e7612d875d6d22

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
		cdb2f31d809f589719a53c6ad15f255b27569c4059542ada282aaa21b8e164b0  /var/lib/apt/lists/snapshot.ubuntu.com_ubuntu_20260521T000000Z_dists_noble_InRelease
		d4e72fabcf4342b65f535437409d0d177b31a30c7496a37420f795f8a2898168  /var/lib/apt/lists/snapshot.ubuntu.com_ubuntu_20260521T000000Z_dists_noble-updates_InRelease
		9f5433c9c961bed9f4d088aec4da79caa2158b4d5651f237abbd8e8a89ce3bbe  /var/lib/apt/lists/snapshot.ubuntu.com_ubuntu_20260521T000000Z_dists_noble-security_InRelease
	SUMS
	apt-get install -y --no-install-recommends python3 python3-pip python3-venv git ffmpeg curl ca-certificates
	rm -rf /var/lib/apt/lists/*
EOF

# A dedicated virtual environment isolates ComfyUI's dependencies from the system Python and avoids Ubuntu 24.04's PEP 668 externally-managed restriction, so no --break-system-packages flag is needed.
RUN python3 -m venv /opt/comfy-venv
ENV PATH="/opt/comfy-venv/bin:${PATH}"

# requirements.lock pins every Python dependency to an exact version with a SHA-256 hash, so a compromised package index cannot substitute a different artifact.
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
