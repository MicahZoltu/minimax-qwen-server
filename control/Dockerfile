# syntax=docker/dockerfile:1

# The base image is pinned by digest, not by tag, so every build starts from
# the exact same root filesystem. That filesystem also bakes in a Debian
# snapshot: /etc/apt/sources.list.d/debian.sources lists the snapshot URLs
# commented out directly above the live mirrors.
FROM oven/bun:1.4.3-debian@sha256:923bedb355f7746666659f71e724998159a5c8c54bd1cb1030e1975a0698415b

# The RUN below pins apt to that snapshot so package metadata and archives are
# reproducible. It comments the live mirror URIs, re-enables the snapshot URIs,
# refreshes the lists from the snapshot, verifies the three InRelease files
# against known SHA-256 digests, installs the runtime packages, and drops the
# apt lists again.
#
# Snapshots are past their Valid-Until date, so apt is told not to reject them;
# the sha256sum -c heredoc is the real integrity gate. The digests and apt list
# paths embed the base image's Debian snapshot (20261005T000000Z, suites trixie,
# trixie-updates, trixie-security) and pin its InRelease metadata, so a changed
# archive fails the build instead of silently installing different bytes.
RUN --mount=type=cache,target=/var/cache/apt <<-EOF
	set -eux
	sed -i 's|^URIs: |# URIs: |' /etc/apt/sources.list.d/debian.sources
	sed -i 's|^# URIs: http://snapshot|URIs: http://snapshot|' /etc/apt/sources.list.d/debian.sources
	sed -i 's|^# http://snapshot|URIs: http://snapshot|' /etc/apt/sources.list.d/debian.sources
	apt-get update -o Acquire::Check-Valid-Until=false
	sha256sum -c <<-SUMS
		0584fba32e13e0ab8285fb16c27adea1ec03a73669c18702821094fd6ca86675  /var/lib/apt/lists/snapshot.debian.org_archive_debian_20261005T000000Z_dists_trixie_InRelease
		ef1bab53128b164c03c968625d0f2e8841e3e754ff358ab010ccc2c7dbf6124a  /var/lib/apt/lists/snapshot.debian.org_archive_debian_20261005T000000Z_dists_trixie-updates_InRelease
		1a25f10a8e266ba293823ac2c52325b7333e49dddbc2ef74de71f8d7c6d6b7f8  /var/lib/apt/lists/snapshot.debian.org_archive_debian-security_20261005T000000Z_dists_trixie-security_InRelease
	SUMS
	apt-get install -y --no-install-recommends ca-certificates gzip openssh-client rsync tar
	test -s /etc/ssl/certs/ca-certificates.crt
	rm -rf /var/lib/apt/lists/*
EOF

WORKDIR /app/control

# Install dependencies before copying source so the install layer is reused
# until the manifests change. Dev dependencies are needed by the validation
# gate below; the running app itself has no runtime dependencies. BUN_INSTALL
# is pointed at the user's home so the install cache lands in the cache mount.
COPY control/package.json control/bun.lock ./
RUN --mount=type=cache,target=/home/bun/.bun/install/cache <<-EOF
	set -eux
	BUN_INSTALL=/home/bun/.bun bun install --frozen-lockfile
EOF

# The control plane builds the host payload tarball from /app/host and
# /app/tools/comfy at runtime, so both must ship in the image.
COPY control/ /app/control/
COPY host/ /app/host/
COPY tools/ /app/tools/

# Build-time validation gate: run the same checks CI runs, then drop
# node_modules because `bun run start` executes src/index.ts directly.
RUN <<-EOF
	set -eux
	bun run typecheck
	bun test
	rm -rf node_modules
EOF

# Record the commit the image was built from. The substitutions are
# bash-specific, so run the snippet under bash explicitly.
ARG BUILD_SHA=unknown
RUN bash -c 'printf "{\"sha\":\"%s\"}\n" "${BUILD_SHA//[\"\\]/}" > /app/build-info.json'

# Writable runtime state lives on the two volumes, owned by the non-root user.
RUN mkdir -p /data/outputs /data/logs /secrets \
	&& chown -R bun:bun /data /secrets

ENV CONTROL_ROOT=/app
ENV CONTROL_DB_PATH=/data/control.sqlite
ENV CONTROL_SECRETS_DIR=/secrets
ENV CONTROL_OUTPUTS_DIR=/data/outputs
ENV CONTROL_LOGS_DIR=/data/logs
ENV CONTROL_HOST=0.0.0.0
ENV CONTROL_PORT=8080
ENV CONTROL_LOG_LEVEL=info

VOLUME /data
VOLUME /secrets

USER bun

EXPOSE 8080

ENTRYPOINT [ "bun", "run", "start" ]
