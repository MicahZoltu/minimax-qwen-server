# TODO

Facts and behaviors of the system that are unmeasured or unconfirmed and must be verified against reality.
This file is not part of the system contract; the authoritative documents describe the system as it is.

## Hardware and co-residency

- Whether H3 FP8 (~80 GB) plus Qwen-Image 2.1 (Turbo) weights plus one model's activation peak fit within the H200 NVL's 141 GB; the global-concurrency-1 design assumes they do.
- The correct `GPU_WARN_MB` admission threshold for the single card, derived from the measured activation peak rather than a guess.

## Boot and storage throughput

- Sustained copy throughput from `/persistent` to local NVMe for the ~150 GB artifact set, and the resulting boot-to-ready time.
- Real boot time, to set `provision.bootTimeoutSec` from measurement rather than the documented 90 s–4 min range.
- Whether serving the runtime image from `control-server` is cheaper than reading it from the volume.
- `sync /persistent/<name>` latency for large output sets, which bounds `storage.syncTimeoutSec` and teardown time.
- The filesystem type of the persistent mount, which affects `rsync` flags, `sync` semantics, and marker atomicity.

## Volume behavior

- Volume mount latency and the frequency of `EIO` on the mount under production-sized copies.
- Whether a volume is region-constrained, which interacts with `regionName: "any"`.
- Per-account volume count and total-GB limits.
- Whether a launch `warning` identifies which volume failed to attach.
- Whether user output downloads count against the 3x download allowance.

## Admission, cancellation, and progress

- Whether the pinned SGLang build can abort H3 between denoise steps, or whether cancel is best-effort with discarded output.
- Whether aborting the Qwen-Image HTTP request stops server-side compute or only discards the result.
- Whether ComfyUI's websocket is reliable enough to be the primary progress source, or whether `GET /history/{prompt_id}` polling must be the source of record.
- Whether reorder position rewrites hold up under rapid concurrent moves; the fallback is a whole-lane renumber in one transaction.
- Whether ComfyUI workflow schemas are stable across versions.

## Restart and re-attach

- Whether H3 and ComfyUI jobs can truly resume after a control-plane restart on a still-live instance, and how long a `remote_id` remains valid.
- Provisioning latency, teardown guarantees, and whether the persistent volume is reliably mounted on a fresh instance.

## Massed API

- Whether a balance endpoint exists and its response shape; `BillingClient.balance()` returns `unavailable` meanwhile.
- The semantics of `403`, `404`, `409`, `422`, and `503` on the launch and storage paths, which are inferred from standard REST behavior.
- Whether `GET /instance` lists all account instances or only one, which determines how launch reconciliation works.
- Whether the default password remains valid when SSH keys are injected; the control plane uses key auth and redacts the password either way.
- The user and working directory the single launch `command` string runs under on first boot.

## Host bootstrap

- Whether the pinned SGLang build accepts `H3_OPT_ARGS=--batching-max-size 1`; clear `H3_OPT_ARGS` if the server rejects it.

## Reverse proxy

- The reverse proxy's forwarding headers and whether `CONTROL_TRUST_PROXY` should be enabled, which depends on the deployed proxy topology.

## Secrets

- Whether secret rotation should invalidate live sessions or in-flight launches; a rotated token or key is picked up on the next use-time read without restarting the service.
