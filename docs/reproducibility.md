# Reproducibility and supply-chain pinning

This project pins the inputs that can be pinned and documents the one input that cannot, so an operator can reason about what a build actually contains.

## What is pinned

Every base image is pinned by digest, not by tag, so a build starts from the exact same root filesystem every time.
Every source checkout is pinned by commit SHA, not by a movable branch or release tag, so the checkout cannot drift.
apt is pinned to an immutable distribution snapshot: Debian for `control/`, Ubuntu for the SGLang and ComfyUI images.
The snapshot's `InRelease` metadata is verified against committed SHA-256 digests, which gives strong hash-based pinning to every `apt-get` installed dependency.

## What this defeats

A compromised package mirror or registry cannot change what a self-builder gets, because the mirror is replaced by the snapshot and the fetched metadata is hash-checked.
A prebuilt image is pinned by digest, so pulling it cannot silently substitute different content.
A moved or retagged upstream source cannot change a build, because the build fetches a specific commit by SHA.

## The residual

PyPI and the PyTorch wheel index have no immutable snapshot, so the ComfyUI image's pip installs are not integrity-pinned and remain the one unverified input in these builds.
The SGLang image installs nothing from pip, because its base already contains the `all` extra (including `diffusion`).
Closing that residual needs a hash-locked requirements file installed with `pip install --require-hashes`, generated in a trusted build and committed alongside the Dockerfile.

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

## How an operator verifies

Pull an image by digest, which is what the pins name, or build the Dockerfiles, which carry the pins and enforce them during the build.
