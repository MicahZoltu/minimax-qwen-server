# Deploying the control plane (Docker)

The control plane is a Bun service that speaks plain HTTP and runs behind a
TLS-terminating reverse proxy. Everything runs in containers: the image carries
the control service plus the `host/` payload and `tools/comfy/` config it ships
to the transient GPU instance. SQLite and the UI-supplied secrets live on
mounted volumes. There is no TLS and no secret baked into the image.

## Prerequisites

- Docker Engine with the Compose v2 plugin (or a single-node Swarm).
- A TLS-terminating reverse proxy (nginx, Caddy, ...) with a certificate for the
  external hostname. The control service never terminates TLS itself.
- No secrets are needed at build or start time. The Massed API token, the SSH
  private key, and the Hugging Face token are entered in the admin UI and stored
  as files on the `/secrets` volume.

## Build the image

The build context is the repository root so `host/` and `tools/` are available.
Docker reads only the ignore file at the **build-context root**, so the
repo-root `.dockerignore` is the effective one; `control/.dockerignore` is
inert. The root file keeps `node_modules`, local `data`/`secrets`, databases,
and test artifacts out of the image:

```bash
docker build -f control/Dockerfile -t control-plane:latest .
```

The image:

- runs as the non-root `bun` user (uid 1000) from `/app/control`;
- contains `/app/control`, `/app/host`, and `/app/tools` so `CONTROL_ROOT=/app`
  resolves the host payload and ComfyUI config;
- exposes `8080` and starts with `bun run start`.

## Run with Docker Compose

```bash
docker compose -f control/docker-compose.yml up -d --build
docker compose -f control/docker-compose.yml logs -f control
```

The compose file:

- publishes `127.0.0.1:8080` only, so the service is reachable by the reverse
  proxy on the same host and not from the network;
- mounts named volumes `control-data` at `/data` (SQLite) and `control-secrets`
  at `/secrets` (secret files, mode `0600`);
- sets `CONTROL_ROOT=/app`, `CONTROL_DB_PATH=/data/control.sqlite`,
  `CONTROL_SECRETS_DIR=/secrets`, `CONTROL_HOST=0.0.0.0`, `CONTROL_PORT=8080`,
  `CONTROL_LOG_LEVEL=info`, and `CONTROL_TRUST_PROXY=true`;
- healthchecks the unauthenticated liveness endpoint `GET /healthz`.

## Run as a Swarm stack

`docker stack deploy` ignores `build`; build and publish the image first, then
point `image:` at the registry reference. Named volumes are not created by
Swarm, so create them up front:

```bash
docker build -f control/Dockerfile -t registry.example/control-plane:latest .
docker push registry.example/control-plane:latest
docker volume create control-data
docker volume create control-secrets
docker stack deploy -c control/docker-compose.yml control
```

The service's `deploy.restart_policy` governs restarts in Swarm; `restart:` is
used by plain Compose.

## Volumes

| Mount | Contents | Notes |
|---|---|---|
| `/data` | `control.sqlite` (queue, users, jobs, outputs, settings) and `artifacts/` | The only durable control-plane state. Back it up while the service is stopped. |
| `/secrets` | `massed.token`, `ssh_key`, `hf_token` (mode `0600`) | Written through the admin UI; never in the image, the compose file, or the database. |

The image pre-creates `/data` and `/secrets` owned by uid 1000, so a fresh named
volume is writable by the service. A bind mount instead of a named volume
requires the host directory to be owned by uid 1000.

`storage.artifactsDir` defaults to the `artifacts/` subdirectory of the
database directory, so under the compose layout it is `/data/artifacts` and
lives on the `control-data` volume. This is the directory served read-only at
`GET /artifacts/*` for the `control-server` artifact source; an operator can
place artifact files there and they survive container recreation. It is not
created eagerly (an absent directory simply yields `404`), so create it before
populating it.

## Reverse proxy

Terminate TLS at the proxy and forward to the control service. A proxy container
attached to the stack's Docker network reaches the service at
`http://control:8080` (the published port is not involved). A proxy running
directly on the host uses the localhost binding, `http://127.0.0.1:8080`.

nginx (proxy container on the stack network):

```nginx
server {
	listen 443 ssl;
	server_name control.example;

	ssl_certificate     /etc/letsencrypt/live/control.example/fullchain.pem;
	ssl_certificate_key /etc/letsencrypt/live/control.example/privkey.pem;

	location / {
		proxy_pass http://control:8080;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
		proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
		proxy_set_header X-Forwarded-Proto $scheme;
		proxy_read_timeout 3600s;
	}
}
```

Caddy (proxy running on the host):

```caddyfile
control.example {
	reverse_proxy 127.0.0.1:8080
}
```

Set `web.publicOrigin` to the external HTTPS URL (`https://control.example`) in
the admin UI (Settings) or by seeding `control/config/settings.json`. The
service builds the host fetch base URL (`<publicOrigin>/host/...`,
`<publicOrigin>/artifacts/...`) and its `Secure` session cookies from it, so it
must be the exact public origin. Leave `CONTROL_TRUST_PROXY=true` (the compose
default) so client identity honours `X-Forwarded-For`; if the proxy is not in
front, set it to `false`.

## First-run admin

On first boot, while the `users` table is empty, the service creates the
hardcoded `admin` user with a randomly generated password and prints it once as
a structured log:

```bash
docker compose -f control/docker-compose.yml logs control | grep "initial admin password"
```

Log in as `admin` with that password; the account is flagged
`mustChangePassword`, so every authenticated route is rejected until the
password is changed (the UI forces the change screen).

## Runtime config and secrets

Everything except the listen address is configured through the admin UI, backed
by SQLite and the `/secrets` volume:

- Settings -> runtime (`GET`/`PUT /api/settings`) for `web.publicOrigin`, the
  Massed product/region/volume names, watchdog and queue knobs, and so on.
  `control/config/settings.example.json` documents the full runtime document
  and the seeded defaults.
- Settings -> secrets (`PUT /api/settings/secrets/:name` for `massedToken`,
  `sshPrivateKey`, `hfToken`) to write the secret files on `/secrets`. Secret
  values are never returned by the API, written to the database, or logged.
- Settings -> Prerequisites -> "Re-check prerequisites" (`POST
  /api/prerequisites`) to re-run the token / product / image / SSH-key probe
  after changing settings or secrets. The probe is also re-run automatically
  after any settings or secret write, so the dashboard panel and
  `GET /api/status` stop showing stale failures without a restart.

Deployment-only knobs (`deployment.host`, `deployment.port`,
`deployment.trustProxy`) are set by the `CONTROL_HOST`, `CONTROL_PORT`, and
`CONTROL_TRUST_PROXY` environment variables in the compose file.
