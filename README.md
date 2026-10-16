# Massed Compute control plane

A control plane that provisions a single transient H200 NVL (141 GB) instance
from Massed Compute on demand and runs MiniMax H3 FP8 + Qwen-Image 2.1
co-resident on that one GPU. It exposes ComfyUI and future tools to multiple
trusted users through a persistent, reorderable work queue with per-user output
tagging and cross-user visibility, and automatically tears the instance down
when it goes idle. Persistent storage is the safety net across instance
lifecycles.

## Architecture

- **Control plane** runs on an always-on host: it owns the queue, auth, model
  catalog, storage, and the ComfyUI front end, and it is the only component
  users talk to.
- **Transient instance**: on demand the control plane provisions one H200 NVL
  (141 GB) instance from Massed Compute and pushes a slim `host/` payload
  (`bootstrap.sh`, `up.sh`, `down.sh`, `teardown.sh`, `status.sh`, `warmup.sh`,
  `env.sh`) that brings up SGLang-Diffusion.
- **One GPU, two models**: MiniMax H3 FP8 and Qwen-Image 2.1 are co-resident on
  the single GPU; execution is serialized by the queue.
- **Queue**: a persistent, reorderable work queue tags outputs per user and
  keeps them visible across users.
- **Tools**: ComfyUI today; further tools are expected.
- **Auto-teardown**: the instance is released when idle, and persistent storage
  carries state safely across lifecycles.

## Repository layout

    control/      Bun service on the always-on host (queue, auth, provisioning)
    host/         slim payload copied onto the transient instance
    tools/comfy/  ComfyUI deployment config
    docs/         authoritative architecture contracts
    examples/     request payloads
    h3bench/      LEGACY benchmark harness (to be removed)
    env.sh bin/ deploy.sh   LEGACY 2x-H200 runbook (to be removed)
    docs/scheduler-contract.md  LEGACY, superseded by docs/queue.md (to be removed)

`h3bench/` and the root scripts are legacy: they may be read and mined for reuse
but must not be extended, and they will be deleted once the new system lands.

## Status

Implemented. The control plane (`control/`), the host payload (`host/`), the
ComfyUI config (`tools/comfy/`), and the contracts in `docs/` exist. The
GPU-free suite is the executable contract:

```bash
cd control && bun test && bun run typecheck
bash -n host/bootstrap.sh && for f in host/*.sh; do bash -n "$f"; done
```

Start with `docs/architecture.md`.

## Docs

    docs/architecture.md   system overview and component boundaries
    docs/provisioning.md   Massed Compute instance lifecycle and teardown
    docs/queue.md          persistent reorderable queue, tagging, visibility
    docs/storage.md        persistent storage and the cross-lifecycle safety net
    docs/bootstrap.md      host payload bootstrap and model bring-up
