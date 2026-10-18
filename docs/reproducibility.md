# Reproducibility and supply-chain pinning

This project pins and verifies every external input a build consumes, so an operator can reason about exactly what a build contains.

## What is pinned

Every base image is pinned by digest, not by tag, so a build starts from the exact same root filesystem every time.
apt is pinned to an immutable distribution snapshot: Debian for `control/`, Ubuntu for the SGLang and ComfyUI images.
The snapshot's `InRelease` metadata is verified against committed SHA-256 digests, which gives strong hash-based pinning to every `apt-get` installed dependency.
Every source checkout is pinned by commit SHA, and where a release tag is used the resolved commit is asserted against a known hash, so a moved or retagged upstream source cannot change the build.
Every Python dependency is pinned to an exact version with a SHA-256 hash in a committed requirements lock (`tools/comfy/requirements.lock`), installed with `pip install --require-hashes`.
The SGLang image installs nothing from pip, because its base already contains the `all` extra (including `diffusion`).

## Host bootstrap pins

`host/bootstrap.sh` installs Docker, the NVIDIA container toolkit, and the Hugging Face CLI on the freshly booted instance.
The image builds above install from an immutable, hash-verified apt snapshot because they control their base image; the bootstrap does not, so it pins each installed package to an exact version instead.
Every pin lives in `host/env.sh`, the single source of truth for host knobs, and `bootstrap.sh` references it; nothing installs a floating `latest`.

| Variable | Pin | Upstream |
| --- | --- | --- |
| `DOCKER_CE_VERSION` | `5:29.9.1-1` | Docker Engine 29.9.1 |
| `DOCKER_CE_CLI_VERSION` | `5:29.9.1-1` | Docker Engine 29.9.1 |
| `CONTAINERD_VERSION` | `2.4.2-2` | containerd 2.4.2 |
| `DOCKER_BUILDX_VERSION` | `0.38.0-1` | buildx 0.38.0 |
| `DOCKER_COMPOSE_VERSION` | `5.6.0-1` | compose 5.6.0 |
| `NVIDIA_CONTAINER_TOOLKIT_VERSION` | `1.20.1-1` | NVIDIA Container Toolkit 1.20.1 |
| `HUGGINGFACE_HUB_VERSION` | `2.2.0` | huggingface_hub 2.2.0 |

Docker publishes each package per Ubuntu release, so `bootstrap.sh` appends the release suffix it detects in `/etc/os-release` (`~ubuntu.<VERSION_ID>~<VERSION_CODENAME>`) to the pinned upstream version; the Docker apt repository is added for the same detected codename.
The NVIDIA container toolkit package is not release-suffixed, so its pin is used as-is.
`huggingface_hub` is installed into a dedicated virtualenv at `$HF_VENV_DIR` (default `$SCRATCH_DIR/hf-venv`), created with `python3 -m venv` and then `"$HF_VENV_DIR/bin/pip" install "huggingface_hub==<version>"`, because Ubuntu 24.04 marks its system interpreter externally managed (PEP 668) and refuses a system or `--user` install; `bootstrap.sh` points the `hf` invocation at the virtualenv binary. The virtualenv's `pip` does not write outside the venv, so no `--break-system-packages` override is needed. This host install is version-pinned but not hash-pinned, unlike the image's requirements lock, because the host's Python version is not known ahead of time and a lock cannot be resolved in advance. The `hf` console script ships in the base wheel, so no extra is requested (the `cli` extra of earlier releases no longer exists).

Base-distro helper packages (`ca-certificates`, `curl`, `gnupg`, `jq`, `python3-venv`, `rsync`) are installed unpinned from the distribution archive.
Ubuntu removes superseded versions from that archive, so an exact pin would break the next time a security update lands; the host bootstrap therefore installs the archive's current version, and this is the documented exception rather than a silent float.
The strong hash-based guarantee applies to the reproducible image builds, which fetch from an immutable snapshot; the bootstrap's job is to install known versions of the few tools the host needs before those images run.

If a pinned version is unavailable, the install fails with apt's or pip's "no candidate" error and the bootstrap exits non-zero; it never falls back to an unpinned install.

To bump a pin, edit the variable in `host/env.sh`.
For the Docker and NVIDIA packages, list the versions the vendor repository offers once it is configured (`apt-cache madison <package>`, or the repository's `Packages` index) and take the desired exact version, including the Debian revision and, for Docker, the epoch.
For `huggingface_hub`, take the latest release from PyPI.
The values above were read from the Docker Engine release notes (`docs.docker.com/engine/release-notes/29`), the Docker Ubuntu `Packages` index (`download.docker.com/linux/ubuntu/dists/noble/stable/binary-amd64/Packages`), the NVIDIA container toolkit repository (`nvidia.github.io/libnvidia-container`), and the PyPI JSON API (`pypi.org/pypi/huggingface-hub/json`).

## What this defeats

A compromised package mirror or registry cannot change what a self-builder gets, because the mirror is replaced by the snapshot and the fetched metadata is hash-checked.
A compromised Python index cannot substitute a different artifact, because every dependency is pinned by version and hash.
A prebuilt image is pinned by digest, so pulling it cannot silently substitute different content.
A moved or retagged upstream source cannot change a build, because the build fetches a specific commit by SHA.

## Regenerating the snapshot digests

The `InRelease` digests are SHA-256 over the raw file bytes, so compute them without a shell that strips a trailing newline.
A `curl … | sha256sum` pipe is byte-exact, but capturing the body with `$(…)` command substitution strips the final newline and yields a digest that is off by one byte and fails the build.
The safest method is to let apt fetch the files and hash them in place:

```bash
docker run --rm --entrypoint bash <base-image> -c '
  sed -i "s|https\?://archive.ubuntu.com/ubuntu|https://snapshot.ubuntu.com/ubuntu/<timestamp>|g; s|https\?://security.ubuntu.com/ubuntu|https://snapshot.ubuntu.com/ubuntu/<timestamp>|g" /etc/apt/sources.list /etc/apt/sources.list.d/ubuntu.sources
  apt-get update -o Acquire::Check-Valid-Until=false
  sha256sum /var/lib/apt/lists/snapshot.ubuntu.com_*_InRelease'
```

## Regenerating the ComfyUI dependency lock

Run this inside the ComfyUI base image (so the resolved wheels match the target platform), then commit the result as `tools/comfy/requirements.lock`:

```bash
uv pip compile --generate-hashes --python-version 3.12 --python-platform x86_64-manylinux_2_28 --only-binary=:all: --no-annotate --no-header --no-emit-index-url --no-emit-find-links --extra-index-url https://download.pytorch.org/whl/cu128 --output-file requirements.lock requirements.in
```

## How an operator verifies

Pull an image by digest, which is what the pins name, or build the Dockerfiles, which carry the pins and enforce them during the build.
