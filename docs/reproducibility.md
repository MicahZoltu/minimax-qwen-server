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

PyPI and the PyTorch wheel index have no immutable snapshot, so the pip installs are not integrity-pinned and remain the one unverified input in these builds.
Closing that residual needs a hash-locked requirements file installed with `pip install --require-hashes`, generated in a trusted build and committed alongside the Dockerfile.

## How an operator verifies

Pull an image by digest, which is what the pins name, or build the Dockerfiles, which carry the pins and enforce them during the build.
