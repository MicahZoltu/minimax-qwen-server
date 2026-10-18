# Reproducibility and supply-chain pinning

This project pins and verifies every external input a build consumes, so an operator can reason about exactly what a build contains.

## What is pinned

Every base image is pinned by digest, not by tag, so a build starts from the exact same root filesystem every time.
apt is pinned to an immutable distribution snapshot: Debian for `control/`, Ubuntu for the SGLang and ComfyUI images.
The snapshot's `InRelease` metadata is verified against committed SHA-256 digests, which gives strong hash-based pinning to every `apt-get` installed dependency.
Every source checkout is pinned by commit SHA, and where a release tag is used the resolved commit is asserted against a known hash, so a moved or retagged upstream source cannot change the build.
Every Python dependency is pinned to an exact version with a SHA-256 hash in a committed requirements lock (`tools/comfy/requirements.lock`), installed with `pip install --require-hashes`.
The SGLang image installs nothing from pip, because its base already contains the `all` extra (including `diffusion`).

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
