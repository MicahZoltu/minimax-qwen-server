# Reproducibility and supply-chain pinning

This project pins and verifies every external input a build consumes, so an operator can reason about exactly what a build contains.

## What is pinned

Every base image is pinned by digest, not by tag, so a build starts from the exact same root filesystem every time.
apt is pinned to an immutable distribution snapshot: Debian for `control/` and the ComfyUI image, Ubuntu for the SGLang image.
The snapshot's `InRelease` metadata is verified against committed SHA-256 digests, which gives strong hash-based pinning to every `apt-get` installed dependency.
Every source checkout is pinned by commit SHA, and where a release tag is used the resolved commit is asserted against a known hash, so a moved or retagged upstream source cannot change the build.
Every Python dependency is pinned to an exact version with a SHA-256 hash in a committed requirements lock (`tools/comfy/requirements.v044.lock`), installed with `pip install --require-hashes`; the ComfyUI workflow-template meta package and its core and JSON packages are pinned the same way in `tools/comfy/templates.requirements`.
The SGLang runtime image is built from a pinned source tarball rather than a prebuilt base image.

## SGLang runtime image

The SGLang runtime image is a pinned source build.
The source tarball is fetched from `SGLANG_SOURCE_URL` and verified against `SGLANG_SOURCE_SHA256` before extraction.
The build uses that verified tarball with `BRANCH_TYPE=local` and `SETUPTOOLS_SCM_PRETEND_VERSION`, not a clone of the moving `v0.5.22` tag.
The `base` and `runtime` stages both use the digest-pinned `SGLANG_CUDA_BASE_IMAGE` (`nvidia/cuda:13.0.3-cudnn-devel-ubuntu24.04`), and the uv helper image is digest-pinned as well.
Both stages pin apt to the Ubuntu snapshot `20261017T000000Z` and verify the snapshot `InRelease` files against committed SHA-256 digests, so every `apt-get` dependency comes from immutable, hash-checked metadata.
`flashinfer-cubin` is deliberately not installed, because the runtime does not consume it.
The FlashInfer JIT cache installs the `flashinfer-jit-cache` umbrella shim plus only the `flashinfer-jit-cache-<arch>` provider for the architecture named by `FLASHINFER_JIT_CACHE_ARCH`, so the image carries no JIT cache for a GPU it will never run on.
The image is diffusion-only: the upstream dev-tools install (`pytest`, `black`, `pandas`, the cloud `runai` extras, and the rest) is omitted because it is not needed to serve and it conflicts with the pinned dependency set, and the `sgl-model-gateway` binary and `py-spy` are omitted because the diffusion server does not use them.

The vendored SGLang Dockerfile still resolves a few inputs at build time, and those are known residual floats to pin in a follow-up rather than examples of the digest, tarball, and architecture pins above.
`MSCCLPP_VERSION` is cloned by tag, `ai-dynamo` is installed as a prerelease from NVIDIA's package index, and `.[all]` is resolved from PyPI into the in-build `constraints.txt`, so each of those can change between builds of the same source tarball.

## ComfyUI runtime image

The ComfyUI runtime image is built from `tools/comfy/Dockerfile.debian` on the digest-pinned Debian 13 (`trixie`) base `python:3.12-slim-trixie`.
apt is pinned to the Debian snapshot `20261027T000000Z` through the Cloudflare mirror (`snapshot-cloudflare.debian.org`) rather than `snapshot.debian.org`.
The Fastly frontend for `snapshot.debian.org` kept serving stale cached 404s for package pool objects that exist in the snapshot, so it cannot rebuild reliably, while the Cloudflare mirror caches the same snapshot data independently.
The origin switch does not change the snapshot metadata: the `trixie`, `trixie-updates`, and `trixie-security` `InRelease` files are verified against the same committed SHA-256 digests, so every `apt-get` dependency comes from immutable, hash-checked metadata.
Because the Cloudflare mirror can rate-limit apt's package flood, the Dockerfile configures apt retries (`Acquire::Retries=5`).
The image installs `tools/comfy/requirements.v044.lock` with `pip install --require-hashes` before checking out ComfyUI `v0.44.0`, and the resolved tag commit is asserted against `2c75dc1b379a59e0880619d029607af5169a62ef`.
It then installs `tools/comfy/templates.requirements` with `pip install --no-compile --no-deps --require-hashes`, which installs the `comfyui-workflow-templates` meta package alongside its core and JSON packages.
The template file pins `comfyui-workflow-templates==0.11.101` (`sha256:ce332cd1267ce3f10b805ed91dce1def69cfc65b76a47daa0954d1391ca0a8c1`, 10,890-byte wheel), `comfyui-workflow-templates-core==0.3.392` (`sha256:43870fae65cfbb2d209e302b65fac49bbadced3dab50f18b9d6dc9576e545346`, 87,355-byte wheel), and `comfyui-workflow-templates-json==0.1.127` (`sha256:a3dc52abc392846d301a0fa129e23a770b2e68379955dd9413f814bdd03ec3fe`, 4,308,601-byte wheel), which total about 4.2 MiB.
`--no-deps` is what keeps pip from following the meta-package's hard dependency on the media bundles; those bundles add roughly 520 MB of preview assets and are deliberately omitted.
The frontend template list is served from `/templates/index.json` and `/templates/*` using the JSON bundle, while `/api/workflow_templates` is the custom-node examples route; both still work, but template preview media may be unavailable because the asset handler skips assets whose media bundle is not installed.
The base is Debian's Python 3.12 slim image rather than a CUDA base, so the CUDA runtime is whatever the hash-locked torch wheels bundle; there is no separate CUDA base image to keep in step with the torch build.
The image is 7.14 GB on disk after removing pip bytecode and the unused NVTX profiler shim, versus 7.86 GB for the retired Ubuntu slim image, and it built and generated on an A6000.
The image also installs `gcc` and `libc6-dev` because torch 2.14's native JIT compiles a C extension at the first MiniMax H3 text encode; without a compiler and the libc headers, generation fails with `Failed to find C compiler`.

The control image has a separate Debian snapshot pin: `20261005T000000Z` from `snapshot.debian.org`, with its own committed digests in `control/Dockerfile`; it is independent of the ComfyUI snapshot above.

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
`huggingface_hub` is installed into a dedicated virtualenv at `$HF_VENV_DIR` (default `$SCRATCH_DIR/hf-venv`), created with `python3 -m venv` and then `"$HF_VENV_DIR/bin/pip" install "huggingface_hub==<version>"`, because Ubuntu 24.04 marks its system interpreter externally managed (PEP 668) and refuses a system or `--user` install; `bootstrap.sh` points the `hf` invocation at the virtualenv binary. The virtualenv's `pip` does not write outside the venv, so no `--break-system-packages` override is needed. This host install is version-pinned but not hash-pinned, unlike the image's requirements lock, because the host's Python version is not known ahead of time and a lock cannot be resolved in advance. The `hf` console script ships in the base wheel, so no extra is requested (there is no `cli` extra to request).

Base-distro helper packages (`ca-certificates`, `curl`, `gnupg`, `jq`, `python3-venv`, `rsync`) are installed unpinned from the distribution archive.
Ubuntu removes replaced versions from that archive, so an exact pin would break the next time a security update lands; the host bootstrap therefore installs the archive's current version, and this is the documented exception rather than a silent float.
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
The safest method is to let apt fetch the files and hash them in place.
For the Ubuntu SGLang base:

```bash
docker run --rm --entrypoint bash <base-image> -c '
  sed -i "s|https\?://archive.ubuntu.com/ubuntu|https://snapshot.ubuntu.com/ubuntu/<timestamp>|g; s|https\?://security.ubuntu.com/ubuntu|https://snapshot.ubuntu.com/ubuntu/<timestamp>|g" /etc/apt/sources.list /etc/apt/sources.list.d/ubuntu.sources
  apt-get update -o Acquire::Check-Valid-Until=false
  sha256sum /var/lib/apt/lists/snapshot.ubuntu.com_*_InRelease'
```

For the Debian ComfyUI base, point the deb822 sources at the Cloudflare snapshot mirror over HTTPS, matching the `tools/comfy/Dockerfile.debian` sed pair:

```bash
docker run --rm --entrypoint bash <base-image> -c '
  sed -i "s|^URIs:|# URIs:|" /etc/apt/sources.list.d/debian.sources
  sed -i "s|^# http://snapshot|URIs: https://snapshot-cloudflare|" /etc/apt/sources.list.d/debian.sources
  apt-get update -o Acquire::Check-Valid-Until=false -o Acquire::Retries=5
  sha256sum /var/lib/apt/lists/snapshot-cloudflare.debian.org_*_InRelease'
```

For the control-plane Debian base, use its separate `snapshot.debian.org` pin (`20261005T000000Z`) and the sed sequence in `control/Dockerfile`:

```bash
docker run --rm --entrypoint bash <base-image> -c '
  sed -i "s|^URIs: |# URIs: |" /etc/apt/sources.list.d/debian.sources
  sed -i "s|^# URIs: http://snapshot|URIs: http://snapshot|" /etc/apt/sources.list.d/debian.sources
  sed -i "s|^# http://snapshot|URIs: http://snapshot|" /etc/apt/sources.list.d/debian.sources
  apt-get update -o Acquire::Check-Valid-Until=false
  sha256sum /var/lib/apt/lists/snapshot.debian.org_*_InRelease'
```

## Regenerating the ComfyUI dependency lock

The lock is generated for ComfyUI `v0.44.0` with `uv` `0.13.1`.
Run this inside the built ComfyUI image (built from `tools/comfy/Dockerfile.debian`, which provides python3, pip, curl, and git) or another Python 3.12 image with the same platform (so the resolved wheels match the target platform), then commit the result as `tools/comfy/requirements.v044.lock`:

```bash
# uv is not part of the built ComfyUI image, so install the pinned version first.
pip install "uv==0.13.1"
# Drop the bare torch/torchvision lines; requirements.in pins them by direct wheel URL instead.
# Also drop the workflow-template meta package; the separate templates.requirements pins the meta package plus core+JSON, while its media bundles stay out of the image.
curl -fsSL https://raw.githubusercontent.com/Comfy-Org/ComfyUI/v0.44.0/requirements.txt | grep -vxE 'torch|torchvision' | grep -v '^comfyui-workflow-templates' > /opt/ComfyUI/requirements.txt
uv pip compile --generate-hashes --python-version 3.12 --python-platform x86_64-manylinux_2_28 --only-binary=:all: --no-annotate --no-header --no-emit-index-url --no-emit-find-links --output-file requirements.v044.lock requirements.in
```

`torch` and `torchvision` are pinned in `requirements.in` by direct wheel URL from the PyTorch CUDA 13.0 index, so no PyTorch index is added as a package source.
A bare `torch`/`torchvision` requirement alongside a torch URL makes uv treat the URL's directory as a source and resolve common pure-Python packages from the PyTorch index's stale copies (for example `requests 2.28.1` and `urllib3 1.26.13` instead of their current releases), so those lines are filtered out above and PyPI stays authoritative for every other package.
`torchaudio` is deliberately absent: ComfyUI `v0.44.0` does not list or import it, and it would otherwise pair a `2.11.0` wheel with the `2.14.1` torch build.
The generated lock excludes the `comfyui-workflow-templates` meta-package, so the lock itself stays media-free; the separate `tools/comfy/templates.requirements` is intentional and installs the meta package with its core and JSON dependencies.
The media bundles are still omitted, so template previews that rely on them may be unavailable even though the template definitions are installed and served.

The torch wheels are pinned by direct URL to the CUDA 13.0 index, and the Debian base carries no CUDA of its own, so the wheels' bundled CUDA runtime is the one the image uses.

Changing these pins does not by itself invalidate an image tarball already saved on the persistent volume, because the POPULATE phase loads a tarball that exists instead of rebuilding it; remove or rename the cached tarball (or bump `COMFY_IMAGE_TARBALL`) when the pins change.
The image and tarball names carry the ComfyUI version (`comfyui-h3-qi21-v044.tar`) so a cached tarball from the retired Ubuntu image cannot be adopted under the Debian image's name.

## How an operator verifies

Pull an image by digest, which is what the pins name, or build the Dockerfiles, which carry the pins and enforce them during the build.
