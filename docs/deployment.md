# Deploying the control plane (Docker)

The control plane is a Bun service that speaks plain HTTP and runs behind a TLS-terminating reverse proxy.
Everything runs in containers: the image carries the control service plus the `host/` payload, the `tools/comfy/` config it ships to the transient GPU instance, and the `examples/` request payloads.
The image is built by GitHub Actions and pulled from GitHub Container Registry; the Swarm host never builds it.
SQLite and the UI-supplied secrets live on mounted volumes.
There is no TLS and no secret baked into the image.

## Prerequisites

- A Docker Swarm host (single node is fine) with the Compose v2 plugin and network access to pull from `ghcr.io`. The host needs no build tooling.
- A published control-plane image in GHCR, built by `.github/workflows/build-control-image.yml`.
- A TLS-terminating reverse proxy (nginx, Caddy, ...) with a certificate for the external hostname. The control service never terminates TLS itself.
- No secrets are needed at build or start time. The Massed API token, the SSH private key, and the Hugging Face token are entered in the admin UI and stored as files on the `/secrets` volume.

## Build the image (CI)

`.github/workflows/build-control-image.yml` builds the image from the repository root with `control/Dockerfile` and pushes it to `ghcr.io/${{ github.repository }}` (lowercased).
It runs on pushes to `main`, on `v*` tags, and on `workflow_dispatch`; pull requests build without pushing.
Tags are `sha-<short-sha>` always, `latest` on `main`, and the tag name (`vX.Y.Z`) on version tags. Pin a deploy to a `sha-<short-sha>` tag or an image digest rather than `latest`.

The build is also a validation gate: `control/Dockerfile` runs `bun run typecheck` and `bun test` before the image is accepted.
The build context is the repository root so `host/`, `tools/`, and `examples/` are available.
Docker reads only the ignore file at the **build-context root**, so the repo-root `.dockerignore` is the effective one; `control/.dockerignore` is inert.
The root file keeps `node_modules`, local `data`/`secrets`, and databases out of the image. `control/test/` is deliberately **included** so the gate can run.

The base image is pinned by digest, not by tag, so a rebuild always starts from the same root filesystem:

```text
oven/bun:1.4.3-debian@sha256:923bedb355f7746666659f71e724998159a5c8c54bd1cb1030e1975a0698415b
```

The full supply-chain model (base digests, apt snapshots, commit pins, and the pip residual) is documented in `docs/reproducibility.md`.
That base image bakes in a Debian snapshot: its `/etc/apt/sources.list.d/debian.sources` lists the snapshot URLs commented out directly above the live mirrors.
The build comments the live `URIs:` lines, re-enables the snapshot URLs, refreshes the lists from the snapshot with `Acquire::Check-Valid-Until=false`, verifies the three snapshot `InRelease` files against known SHA-256 digests, installs the runtime packages (`ca-certificates gzip openssh-client rsync tar`, `--no-install-recommends`), asserts `/etc/ssl/certs/ca-certificates.crt` is non-empty, and drops the apt lists again.

The three `InRelease` digests (and the apt list paths, which embed the snapshot timestamp) pin the base image's Debian snapshot (`20261005T000000Z`, suites `trixie`, `trixie-updates`, `trixie-security`) and are baked into the Dockerfile.
When the base image digest is bumped, re-extract them from the new image and replace the three lines in the `sha256sum -c` heredoc:

```bash
docker run --rm --entrypoint bash \
	<new-base-image> \
	-c 'sed -i "s|^URIs: |# URIs: |" /etc/apt/sources.list.d/debian.sources; \
	    sed -i "s|^# http://snapshot|URIs: http://snapshot|" /etc/apt/sources.list.d/debian.sources; \
	    apt-get update -o Acquire::Check-Valid-Until=false >/dev/null; \
	    sha256sum /var/lib/apt/lists/*_dists_trixie_InRelease \
	              /var/lib/apt/lists/*_dists_trixie-updates_InRelease \
	              /var/lib/apt/lists/*_dists_trixie-security_InRelease'
```

A maintainer with build tooling can reproduce the CI image locally:

```bash
docker build -f control/Dockerfile -t control-plane:latest .
```

The image:

- runs as the non-root `bun` user (uid 1000) from `/app/control`;
- contains `/app/control`, `/app/host`, `/app/tools`, and `/app/examples` so `CONTROL_ROOT=/app` resolves the host payload, ComfyUI config, and example request payloads;
- declares `VOLUME /data` and `VOLUME /secrets`, and creates both (plus `/data/outputs` and `/data/logs`) owned by `bun`;
- exposes `80` and starts with `bun run start` (the image sets `CONTROL_PORT=80`).

## Deploy on the Swarm host

Authenticate to GitHub Container Registry on the host with a GitHub username and a personal access token (classic) that has `read:packages`:

```bash
echo "$GHCR_TOKEN" | docker login ghcr.io -u <github-username> --password-stdin
```

The stack file pins each named volume to an exact name with the `name:` field (`control-data` and `control-secrets`), so `docker stack deploy` creates them under those names and does not prefix them with the stack name.
Pre-creating them is optional; if you do, use the same exact names:

```bash
docker volume create control-data
docker volume create control-secrets
```

The stack file creates the overlay network; deploy the stack with `CONTROL_IMAGE` pointing at the published tag or digest:

```bash
export CONTROL_IMAGE=ghcr.io/<owner>/<repo>:sha-<short-sha>
docker stack deploy --with-registry-auth -c control/docker-compose.yml control
```

`--with-registry-auth` propagates the GHCR login to every node; on a multi-node swarm this (or logging in to GHCR on each node) is required so each node can pull the private image.
`docker stack deploy` names the network `<stack>_control`, here `control_control`; a reverse-proxy stack joins it as an external network (see below).

The stack file (`control/docker-compose.yml`):

- pulls `${CONTROL_IMAGE}` and never builds; the stack fails fast if `CONTROL_IMAGE` is unset;
- mounts named volumes `control-data` at `/data` (SQLite) and `control-secrets` at `/secrets` (secret files, mode `0600`);
- sets `CONTROL_ROOT=/app`, `CONTROL_DB_PATH=/data/control.sqlite`, `CONTROL_SECRETS_DIR=/secrets`, `CONTROL_OUTPUTS_DIR=/data/outputs`, `CONTROL_LOGS_DIR=/data/logs`, `CONTROL_HOST=0.0.0.0`, `CONTROL_PORT=80`, `CONTROL_LOG_LEVEL=info`, and `CONTROL_TRUST_PROXY=true`;
- joins the attachable `control` overlay network and does **not** publish a host port;
- healthchecks the unauthenticated liveness endpoint `GET /healthz` on `CONTROL_PORT` (default `80`).

On a Swarm-enabled host the same file works with Compose v2 (the overlay network requires Swarm mode):

```bash
export CONTROL_IMAGE=ghcr.io/<owner>/<repo>:latest
docker compose -p control -f control/docker-compose.yml up -d
```

Compose creates the named volumes itself, under the same exact names (`control-data`, `control-secrets`). `deploy.restart_policy` governs restarts in both Swarm and Compose v2, so the file has no top-level `restart:` key.
Compose names the project network `<project>_control`, where the project defaults to the working-directory basename; pass `-p control` (as above) so the network is `control_control` and matches the external-network name a reverse-proxy stack references below.

## Volumes

| Mount | Contents | Notes |
|---|---|---|
| `/data` | `control.sqlite` (queue, users, jobs, outputs, settings), `artifacts/`, `outputs/`, and `logs/` | The only durable control-plane state. Back it up while the service is stopped. |
| `/secrets` | `massed.token`, `ssh_key`, `hf_token` (mode `0600`) | Written through the admin UI; never in the image, the stack file, or the database. |

The image pre-creates `/data`, `/data/outputs`, `/data/logs`, and `/secrets` owned by uid 1000 (the non-root `bun` user the service runs as), so a fresh named volume is writable by the service.
A bind mount instead of a named volume requires the host directory to be owned by uid 1000. `CONTROL_OUTPUTS_DIR` points the adapter output directory at the `/data` volume; without it outputs would default under `/app/control` and be lost when the container is recreated. `CONTROL_LOGS_DIR` overrides the log directory path the same way (the service currently writes structured logs to stdout, so the directory is reserved).

`storage.artifactsDir` defaults to the `artifacts/` subdirectory of the database directory, so under the stack layout it is `/data/artifacts` and lives on the `control-data` volume.
This is the directory served read-only at `GET /artifacts/*` for the `control-server` artifact source; an operator can place artifact files there and they survive container recreation.
It is not created eagerly (an absent directory simply yields `404`), so create it before populating it.

## Reverse proxy

Terminate TLS at the proxy and forward to the control service over the stack network.
A proxy container attached to the `control` network reaches the service at `http://control:80`; the host port is not involved because none is published.

nginx (proxy container on the stack network):

```nginx
server {
	listen 443 ssl;
	server_name control.example;

	ssl_certificate     /etc/letsencrypt/live/control.example/fullchain.pem;
	ssl_certificate_key /etc/letsencrypt/live/control.example/privkey.pem;

	location / {
		proxy_pass http://control:80;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
		proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
		proxy_set_header X-Forwarded-Proto $scheme;
		proxy_read_timeout 3600s;
	}
}
```

Caddy (proxy container on the stack network):

```caddyfile
control.example {
	reverse_proxy control:80
}
```

A proxy container in a separate stack joins the network by declaring it external under the name `docker stack deploy` gave it:

```yaml
networks:
  control:
    external: true
    name: control_control
```

To run the proxy directly on the host instead, publish a localhost port on the `control` service in the stack file:

```yaml
    ports:
      - target: 80
        published: "8080"
        host_ip: 127.0.0.1
        protocol: tcp
        mode: host
```

Then the host proxy forwards to `http://127.0.0.1:8080`:

```caddyfile
control.example {
	reverse_proxy 127.0.0.1:8080
}
```

Set `web.publicOrigin` to the external HTTPS URL (`https://control.example`) in the admin UI (Settings) or by seeding `control/config/settings.json`.
The service builds the host fetch base URL (`<publicOrigin>/host/...`, `<publicOrigin>/artifacts/...`) and its `Secure` session cookies from it, so it must be the exact public origin.
Leave `CONTROL_TRUST_PROXY=true` (the stack default) so client identity honours `X-Forwarded-For`; if the proxy is not in front, set it to `false`.

## First-run admin

On first boot, while the `users` table is empty, the service creates the hardcoded `admin` user with a randomly generated password and prints it once as a structured log.
Read it from the service logs (the command is independent of the listen port):

```bash
docker service logs control_control | grep "initial admin password"
```

With Compose v2:

```bash
docker compose -p control -f control/docker-compose.yml logs control | grep "initial admin password"
```

Log in as `admin` with that password; the account is flagged `mustChangePassword`, so every authenticated route is rejected until the password is changed (the UI forces the change screen).

## Create the SSH key for Massed Compute

Generate a dedicated key pair for the control plane; ed25519 is preferred:

```bash
ssh-keygen -t ed25519 -a 100 -C "control-plane" -f ~/.ssh/massed_control
```

RSA 4096 is the alternative if ed25519 is unavailable:

```bash
ssh-keygen -t rsa -b 4096 -C "control-plane" -f ~/.ssh/massed_control
```

Register the **public** key (`~/.ssh/massed_control.pub`) through the Massed Compute management UI, and set the name you give it there as the runtime `massed.sshKeyName` (Settings -> runtime, or `PUT /api/settings`).
Paste the contents of the **private** key file (`~/.ssh/massed_control`) into the control plane UI (`PUT /api/settings/secrets/sshPrivateKey`); it is stored at `<CONTROL_SECRETS_DIR>/ssh_key` (mode `0600`) and never leaves the always-on host.
The control plane uses key authentication only: it never uses password auth and never falls back to another account key (docs/provisioning.md §3).

## Discover the Massed product name

The Massed API token has the form `<user_uuid>.<api_key>` and is sent as a bearer token:

```bash
export MASSED_TOKEN='<user_uuid>.<api_key>'
```

List the candidate products, their price in cents per hour, and their capacity:

```bash
curl -fsSL -H "Authorization: Bearer $MASSED_TOKEN" \
	https://vm.massedcompute.com/api/v1/gpu-inventory \
	| jq -r '.gpu_inventory | to_entries[] | "\(.key)\t\(.value.instance_type.price_cents_per_hour)\t\(.value.capacity_available)"'
```

The response envelope is:

```text
{ "gpu_inventory": { "<instance_type.name>": { "instance_type": { "name", "price_cents_per_hour", "specs": {...} }, "capacity_available", "regions_with_capacity_available" }, ... } }
```

The first column is the candidate product name, the second is the price, and the third is capacity.
Set the chosen name as `massed.productName` (Settings -> runtime, or `PUT /api/settings`).
The exact H200 NVL 1x name is a known unknown (docs/provisioning.md §11) and must be confirmed from this output rather than guessed.

Find the image name for `massed.imageName` (or the numeric id for `massed.imageId`):

```bash
curl -fsSL -H "Authorization: Bearer $MASSED_TOKEN" \
	https://vm.massedcompute.com/api/v1/images \
	| jq -r '.images[] | "\(.vm_image_id)\t\(.vm_image_name)"'
```

## Runtime config and secrets

Everything except the listen address is configured through the admin UI, backed by SQLite and the `/secrets` volume:

- Settings -> runtime (`GET`/`PUT /api/settings`) for `web.publicOrigin`, the Massed product/region/volume names, watchdog and queue knobs, and so on. `control/config/settings.example.json` documents the full runtime document and the seeded defaults.
- Settings -> secrets (`PUT /api/settings/secrets/:name` for `massedToken`, `sshPrivateKey`, `hfToken`) to write the secret files on `/secrets`. Secret values are never returned by the API, written to the database, or logged.
- Settings -> Prerequisites -> "Re-check prerequisites" (`POST /api/prerequisites`) to re-run the token / product / image / SSH-key probe after changing settings or secrets. The probe is also re-run automatically after any settings or secret write, so the dashboard panel and `GET /api/status` stop showing stale failures without a restart.

Deployment-only knobs (`deployment.host`, `deployment.port`, `deployment.trustProxy`) are set by the `CONTROL_HOST`, `CONTROL_PORT`, and `CONTROL_TRUST_PROXY` environment variables in the stack file.
