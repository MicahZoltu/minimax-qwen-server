# TODO

Facts and behaviors of the system that are unmeasured or unconfirmed and must be verified against reality.
This file is not part of the system contract; the authoritative documents describe the system as it is.

## Hardware and co-residency

- Whether H3 FP8 (~80 GB) plus Qwen-Image 2.1 (Turbo) weights plus one model's activation peak fit within the H200 NVL's 141 GB; the global-concurrency-1 design assumes they do.
- The correct `GPU_WARN_MB` admission threshold for the single card, derived from the measured activation peak rather than a guess.

## Boot and storage throughput

- Full boot-to-ready time on the H200 (the host payload bootstrap and model load), to set `provision.bootTimeoutSec` from measurement rather than the documented 90 s–4 min range.
- Whether serving the runtime image from `control-server` is cheaper than reading it from the volume.

## Volume behavior

- The frequency of `EIO` on the mount under production-sized copies.
- The per-account total-GB storage limit (13 volumes were created with no count limit hit, and the API documents no account-wide limit).
- Whether a launch `warning` identifies which volume failed to attach.
- Whether user output downloads count against the 3x download allowance.

## Cancellation

- Whether aborting the Qwen-Image HTTP request stops server-side compute or only discards the result.

## Restart and re-attach

- Whether H3 and ComfyUI jobs can truly resume after a control-plane restart on a still-live instance, and how long a `remote_id` remains valid.
