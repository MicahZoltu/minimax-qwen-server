# Tela control plane

A Bun service on an always-on host that provisions one transient Massed Compute `gpu_1x_pro_6000_blackwell` instance on demand, runs the Tela engine on that GPU, and terminates the instance when it goes idle.
Users submit through a queue-backed `/tela` HTTP façade: every submission becomes a queue job with an owner, and the control plane collects the resulting mp4 before the instance can be torn down.

## Repository layout

	control/   Bun service on the always-on host: queue, auth, provisioning, Tela façade, web UI
	host/      payload copied onto the transient instance: bootstrap, up, down, teardown, status, env
	docs/      deployment runbook and open ideas

## How a request travels

1. You submit over `POST /tela/v1/videos` and get a job id back.
2. The dispatcher launches the instance when the queue is non-empty and submits the job to the Tela engine.
3. The control plane collects the mp4 into its own `/data/outputs` directory and marks the job `completed`.
4. You read `GET /tela/v1/videos/{id}` for status and `GET /tela/v1/videos/{id}/content` for the file.

Global concurrency is 1, so one job runs at a time and the rest wait in queue order; any user can reorder a queued job in the Queue tab or with `PATCH /api/queue/{id}`.
The instance has no public inbound port: the control plane reaches it over SSH plus one reverse tunnel to the Tela port, and only the control plane terminates it.
Nothing on the instance survives it and there is no persistent volume, so every launch re-downloads the model stack (~70 GB) and a cold boot takes a long time.

## Submitting a job

An admin creates a per-user Tela link in Settings -> Tela links (or with `POST /api/users/{id}/tela-secret`); the link is `https://<secret>@<host>/tela`, and the same secret is the `Authorization: Bearer` token for `/tela/*`.

```bash
curl -sS "https://<host>/tela/v1/videos" -H "Authorization: Bearer <secret>" -H 'content-type: application/json' \
	-d '{"prompt": "a red fox in snow", "width": 1280, "height": 720, "frames": 81, "steps": 30, "seed": 7}'
```

`first_frame`, `last_frame`, and `refs[]` take base64 `data:` URIs (up to 256 MiB per request); the control plane stages them as files under `/data/inputs` before queuing, so no base64 is stored in the database.
The response is `202` with the video object; poll `GET /tela/v1/videos/{id}` until `status` is `completed`, then download `GET /tela/v1/videos/{id}/content`.
Anything the façade does not serve is a `404`, so a client can tell this server apart from a bare Tela engine.
A logged-in user can also queue the same Tela request with `POST /api/queue` as `params.request`, which enqueues it as it stands, without staging inputs; the Queue tab lists, reorders, and cancels jobs.

## Running it

The control plane ships as a Docker image built by CI and deployed on a Docker Swarm host behind a TLS-terminating reverse proxy; the Tela engine image is built by hand from the operator's fork and staged beside it.
`docs/deployment.md` is the operator runbook: required external setup, both image builds, the stack deploy, the runtime settings and secrets, the Tela links, and what is irreversible.

Checks before declaring work done:

```bash
cd control && bun test && bun run typecheck
for f in host/*.sh; do bash -n "$f"; done
```

`CONTRIBUTING.md` covers the development environment and conventions; `AGENTS.md` holds the engineering rules.
