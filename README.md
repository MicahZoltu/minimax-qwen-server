# Massed Compute control plane

A control plane that provisions a single transient H200 NVL (141 GB) instance from Massed Compute on demand and runs one ComfyUI runtime on that GPU.
It exposes ComfyUI to multiple trusted users through a persistent, reorderable work queue with per-user output tagging and cross-user visibility, and automatically tears the instance down when it goes idle.
Persistent storage is the safety net across instance lifecycles.

## Architecture

- **Control plane** runs on an always-on host: it owns the queue, auth, model catalog, storage, and the ComfyUI front end, and it is the only component users talk to.
- **Transient instance**: on demand the control plane provisions one H200 NVL (141 GB) instance from Massed Compute and pushes a slim `host/` payload that starts the ComfyUI container with `host/up.sh comfy`. There is no separate inference server and no separate model-loading phase.
- **One ComfyUI runtime**: ComfyUI listens on `127.0.0.1:8188` on the instance, reached through the single `comfyui` reverse tunnel. The control plane never exposes the instance directly.
- **Generic jobs**: every queue entry is `{model:"comfy", kind:<label>, params:{graph:<ComfyUI API prompt>}}`. The control plane adapter submits the graph to ComfyUI's `/prompt` and collects results from `/history` and `/view`.
- **Queue**: a persistent, reorderable work queue tags outputs per user and keeps them visible across users. Global concurrency is fixed at 1.
- **Tools**: ComfyUI, proxied at `/comfy/` and `/comfy/ws`.
- **Auto-teardown**: the instance is released when idle, and persistent storage carries state safely across lifecycles.

Models are the full, non-pruned Comfy-Org INT8 artifacts under `MODEL_DIR/{diffusion_models,text_encoders,vae}`. The control plane does not fetch model files; the host handles artifact population, and a workflow graph references those filenames.

## Repository layout

    control/      Bun service on the always-on host (queue, auth, provisioning)
    host/         slim payload copied onto the transient instance
    tools/comfy/  ComfyUI deployment config
    docs/         authoritative architecture contracts
    examples/     ComfyUI API prompt JobSubmit payloads

## Submitting a workflow

Submit through the queue API or the Queue tab in the UI:

```json
{
  "model": "comfy",
  "kind": "t2i",
  "params": {
    "graph": {
      "3": { "class_type": "KSampler", "inputs": {} }
    },
    "tag": "optional label"
  }
}
```

`params.graph` must be the ComfyUI API prompt format (`class_type`/`inputs`), not the UI workflow format.
Input images for `LoadImage` nodes must already exist in the dedicated ComfyUI input directory: upload them through the proxied ComfyUI editor (`/comfy/`), then reference the uploaded filename in the graph. The upload is a same-origin browser request and does not require the control-plane CSRF header.
The files in `examples/` are complete JobSubmit payloads for text-to-image, image edit, and reference-to-video, using the verified Comfy-Org INT8 filenames.

## Running the control plane (Docker)

The control service ships as a Docker image (`control/Dockerfile`) that CI builds and pushes to GitHub Container Registry (`.github/workflows/build-control-image.yml`).
The same workflow builds the ComfyUI runtime image (`tools/comfy/Dockerfile.debian`) and pushes it as `ghcr.io/<owner>/<repo>-comfyui`.
On a push to `master` or `main` both images get `latest`; on a `v<digits>` tag both get that exact tag.
The Swarm host pulls the control image and deploys the stack (`control/docker-compose.yml`); the host needs no build tooling.
The container runs as a non-root user, listens on plain HTTP port `80`, and keeps SQLite (`/data`) and secrets (`/secrets`) on named volumes.
The service speaks plain HTTP only and must never be exposed directly to the public internet.
A TLS-terminating reverse proxy with a certificate for the public hostname is a required component that the operator provides and runs outside the system; it terminates TLS and forwards to the control service over the stack's internal overlay network, which is the only network on which the service is reachable.
Set `web.publicOrigin` to the exact public HTTPS URL.

```bash
docker login ghcr.io
export CONTROL_IMAGE=ghcr.io/<owner>/<repo>:latest
docker stack deploy -c control/docker-compose.yml control
```

See `docs/deployment.md` for the required external setup, the CI image tags, GHCR authentication, the reverse-proxy sample, first-run admin, and runtime config.

## Docs

    docs/architecture.md    system overview and component boundaries
    docs/provisioning.md    Massed Compute instance lifecycle and teardown
    docs/queue.md           persistent reorderable queue and ComfyUI workflow jobs
    docs/storage.md         persistent storage and the cross-lifecycle safety net
    docs/bootstrap.md       host payload bootstrap and ComfyUI bring-up
    docs/deployment.md      Docker image and stack deployment runbook
    docs/reproducibility.md supply-chain model for the control image

Start with `docs/architecture.md`.

## Contributing

See `CONTRIBUTING.md` for the repository layout, conventions, development environment, and the full validation policy.
Run these checks before declaring work done:

```bash
cd control && bun test && bun run typecheck
bash -n host/bootstrap.sh && for f in host/*.sh; do bash -n "$f"; done
```

Open work and ideas live in `TODO.md` and `docs/good-ideas.md`.
