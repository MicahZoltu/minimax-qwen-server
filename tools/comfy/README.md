# ComfyUI deployment config

ComfyUI runs as the `comfy` container on the transient GPU instance, co-resident
with the SGLang servers on the single H200. The control plane never exposes it
publicly; it is reached through the reverse tunnel on `127.0.0.1:8188`.

This directory is the deployment config. `host/up.sh comfy` is the runtime
launcher; `compose.yaml` is the equivalent documented compose form. Both derive
their values from `host/env.sh` (the single source of truth).

## Container

| Setting | Value |
| --- | --- |
| container name | `comfy` (`COMFY_CONTAINER`) |
| image | `massed/comfyui:h3-qi21` (`COMFY_IMAGE`) |
| port | `127.0.0.1:8188:8188` (`COMFY_PORT`) |
| GPU | `device=0` (`H3_GPU`), shared with both SGLang servers |

## Mounts

| Host path (`host/env.sh`) | Container path | Mode |
| --- | --- | --- |
| `$MODEL_DIR` | `/models` | read-only |
| `$OUTPUT_DIR` | `/outputs` | read-write |
| `$COMFY_WORK_DIR` | `/opt/ComfyUI/user` | read-write |
| `$COMFY_CONFIG_DIR` (this directory) | `/comfy-config` | read-only |

Model weights are bind-mounted read-only from local NVMe; the persistent volume
is never mounted into a container (`docs/storage.md` §6).

## Startup command

```bash
docker run -d --name comfy \
	--gpus device=0 \
	--ipc=host --shm-size=16g \
	-e PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True \
	-p 127.0.0.1:8188:8188 \
	-v "$WORK_DIR/models":/models:ro \
	-v "$WORK_DIR/outputs":/outputs \
	-v "$WORK_DIR/comfy":/opt/ComfyUI/user \
	-v "$TOOLS/comfy":/comfy-config:ro \
	massed/comfyui:h3-qi21 \
	python3 main.py --listen 0.0.0.0 --port 8188 --output-directory /outputs
```

`host/up.sh comfy` issues exactly this command (with the paths expanded from
`env.sh`). `compose.yaml` is the same configuration expressed for
`docker compose up`.

## Health

ComfyUI has no `/health` route; `host/status.sh` probes `GET /system_stats` and
treats a 200 as `ok`. There is no `--restart` policy: a container must not
silently restart after teardown begins (`docs/bootstrap.md` §5).

## Control-plane proxy

The control plane proxies ComfyUI under `/comfy/*` over **HTTP only**
(`control/src/routes/tools.ts`, `docs/architecture.md` §7). The ComfyUI
WebSocket path (`/ws`) is **not** proxied today: the proxy is a plain HTTP
request forwarder and does not perform the WebSocket upgrade. Clients therefore
read progress from the HTTP history/queue endpoints rather than a live
websocket. Adding upgrade proxying later is a control-plane change; the
container and tunnel configuration do not change.
