# Tela control plane

A Bun service on an always-on host that provisions one transient Massed Compute `gpu_1x_pro_6000_blackwell_low_storage` instance on demand, falling back to `gpu_1x_pro_6000_blackwell` when the low-storage SKU has no capacity, runs the Tela engine on that GPU, and terminates the instance when it goes idle.
Users submit through a queue-backed `/tela` HTTP façade: every submission becomes a queue job with an owner, and the control plane proxies the engine's mp4 through its own routes while the instance that holds it runs.

## Repository layout

	control/   Bun service on the always-on host: queue, auth, provisioning, Tela façade, web UI
	host/      payload copied onto the transient instance
	docs/      deployment runbook and open ideas

## How a request travels

1. You submit over `POST /tela/v1/videos` and get a job id back.
2. The dispatcher launches the instance when the queue is non-empty and submits the job to the Tela engine.
3. The engine reports the render `completed`; the job keeps the engine video id, and the control plane stores no media.
4. You read `GET /tela/v1/videos/{id}` for status and `GET /tela/v1/videos/{id}/content`, which proxies the engine's content through the tunnel.

The control plane keeps no work state: the jobs, the queue, and the output list live in its memory and the videos on the instance, so restarting it clears those lists and signs everyone out, while the instance it launched is found again from its record and adopted.

Global concurrency is 1, so one job runs at a time and the rest wait in queue order; any user can reorder a queued job in the Queue view or with `PATCH /api/queue/{id}`.
The instance's only public inbound port is SSH on 22, which the control plane uses for running its commands, for pushing the payload archive and the secrets document, and for forwarding the Tela port; the engine binds the instance's loopback only, and only the control plane terminates it.
Nothing on the instance survives it and there is no persistent volume, so every launch re-downloads the model stack and a cold boot takes a long time.

## Submitting a job

A signed-in user mints, rotates, and revokes their own Tela link in the Tela link view, or with `POST /api/users/me/tela-secret` and `DELETE /api/users/me/tela-secret`, while an admin mints, rotates, and revokes any user's link with `POST /api/users/{id}/tela-secret` and `DELETE /api/users/{id}/tela-secret` over the API, because the Admin view's Users table lists identity and role alone; `docs/deployment.md` "Tela links" gives the link form and the bearer secret the example below sends.

```bash
curl -sS "https://<host>/tela/v1/videos" -H "Authorization: Bearer <secret>" -H 'content-type: application/json' -d '{"prompt": "a red fox in snow", "width": 1280, "height": 720, "frames": 81, "steps": 30, "seed": 7}'
```

`first_frame`, `last_frame`, and `refs[]` take base64 `data:` URIs (at most 220 MiB of decoded media inside a body of at most 300 MiB); the control plane stages them in its memory under a reference the job names before queuing, so no base64 media lands in a job, and releases the bytes once the job settles, while a value it cannot stage, including an array in a frame target, stays in the stored request.
The control plane stages and queues the request and lets the engine judge the rest, keeping only the caps it needs to do that: at most 64 staged inputs and at most 256 KiB of serialized `params.request`.
Prompt length and the numeric field ranges of `width`, `height`, `frames`, `steps`, and `seed` are the engine's to refuse.
The engine's refusal reaches the job error.
The response is `202` with the video object; poll `GET /tela/v1/videos/{id}` until `status` is `completed`, then download `GET /tela/v1/videos/{id}/content`.
Every path under `/tela/` answers `OPTIONS` with `200` and otherwise needs the bearer secret, so an unknown path answers `404` to a valid secret and `401` without one, and a route the façade does not serve never reaches the engine.
A signed-in user can also queue a Tela request with `POST /api/queue` as `params.request`, which validates it with the same parser and stages its data-URI inputs the same way, but the session router caps that body at 1 MiB, so a request carrying reference frames belongs on the façade; the Queue view lists, reorders, and cancels jobs.

## Running it

The control plane ships as a Docker image built by CI and deployed on a Docker Swarm host behind a TLS-terminating reverse proxy; each instance pulls the digest-pinned Tela engine image from `ghcr.io/micahzoltu/tela` at boot with no registry credential.
`docs/deployment.md` is the operator runbook: required external setup, the control image build, the Tela engine image, the stack deploy, the runtime settings and secrets, the Tela links, and what is irreversible.

`CONTRIBUTING.md` covers the development environment, the commands that validate a change, and the conventions; `AGENTS.md` holds the engineering rules.
