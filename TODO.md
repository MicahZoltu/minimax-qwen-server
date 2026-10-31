# TODO

Facts and behaviors of the system that are unmeasured or unconfirmed and must be verified against reality.
This file is not part of the system contract; the authoritative documents describe the system as it is.

## Boot and storage throughput

- Full boot-to-ready time on the H200 with a populated volume (the first-run POPULATE measured about 63 min for 199 GB of models plus image tarballs; the subsequent volume-to-NVMe fetch of about 219 GB was not completed).
- Whether serving the runtime image from `control-server` is cheaper than reading it from the volume.

## Volume behavior

- The per-account total-GB storage limit (13 volumes were created with no count limit hit, and the API documents no account-wide limit).
- Whether a launch `warning` identifies which volume failed to attach (a volume attached across regions with no warning, so a mismatch was not triggerable).
- Whether user output downloads count against the 3x download allowance.
