# Deploying the control plane (Docker)

The control plane is a Bun service that speaks plain HTTP and runs behind a TLS-terminating reverse proxy; it must never be exposed directly to the public internet.
Everything runs in containers: the image carries the control service plus the `host/` payload, the `tools/comfy/` config it ships to the transient GPU instance, and the `examples/` request payloads.
The image is built by GitHub Actions and pulled from GitHub Container Registry; the Swarm host never builds it.
SQLite and the UI-supplied secrets live on mounted volumes.
There is no TLS and no secret baked into the image.

## Required external setup

These are operator responsibilities that live outside the system; the control plane is not usable until each is in place.
The control plane speaks plain HTTP only and must never be put directly on the public internet; all public traffic must reach it through the TLS-terminating reverse proxy below.

- **A Docker Swarm host** (single node is fine) with Docker Engine and the Compose/Swarm support, and network access to pull from `ghcr.io`. The host needs no build tooling.
- **A TLS-terminating reverse proxy** (nginx, Caddy, ...) with a certificate for the public hostname, reachable from the internet. It terminates TLS and forwards to the control service over the internal stack network; the control service never terminates TLS itself and is never published publicly.
- **DNS for the public hostname** pointing at the proxy.
- **A Massed Compute account** prepared as described in `docs/provisioning.md` §3: billing configured, a full-access API token, the "Manage persistent storage" permission and beta enrollment, and the named SSH key registered with its private key supplied to the control plane.
- **GHCR access on the host** so it can pull the published control-plane image, built by `.github/workflows/build-control-image.yml`.

No secrets are needed at build or start time. The Massed API token, the SSH private key, and the Hugging Face token are entered in the admin UI and stored as files on the `/secrets` volume.

## Build and publish the images (CI)

`.github/workflows/build-control-image.yml` builds both images and pushes them to GHCR:

- the control plane from the repository root with `control/Dockerfile`, to `ghcr.io/<owner>/<repo>`;
- the ComfyUI runtime from `tools/comfy` with `tools/comfy/Dockerfile.debian`, to `ghcr.io/<owner>/<repo>-comfyui`.

It publishes on pushes to `main` and on version tags of the form `v<digits>`; pull requests and manual runs build without pushing, and a tag that is not `v<digits>` (for example `v1.2`) does not publish.
Published tags are `sha-<short-sha>`, `latest` on `main`, and the exact git tag on `v<digits>` tags. Pin a deploy to a `sha-<short-sha>` tag or an image digest rather than `latest`.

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
docker build -f control/Dockerfile -t control-plane:local .
```

The image:

- runs as the non-root `bun` user from `/app/control`;
- contains `/app/control`, `/app/host`, `/app/tools`, and `/app/examples`; the root is derived from the module location and resolves to `/app`, so the host payload, ComfyUI config, and example request payloads are found without an environment override;
- declares `VOLUME /data` and `VOLUME /secrets`, and creates `/data/outputs`, `/data/artifacts`, and `/secrets` owned by `bun`;
- exposes `80` and starts with `bun run start`; it listens on the fixed `0.0.0.0:80`.

## Building the ComfyUI runtime image

CI publishes the ComfyUI image to `ghcr.io/<owner>/<repo>-comfyui` on the same triggers and tags as the control image.
`tools/build-comfy-image.sh` remains for building the image outside CI, for producing the `control-server` tarball, and for a builder that needs more disk than a hosted runner.
The image is roughly 7–8 GB on disk, so use a builder with enough free space for the image, its layers, and the build cache; the CI job frees the runner's preinstalled toolchains first and uses the GHA build cache.
`BUILD_CACHE_REF` points the script at a tagless registry repository (for example `ghcr.io/<owner>/<repo>`) and appends `/comfy:cache`; it requires a buildx builder that supports registry cache export.
Set `PUSH=1` to push the built image, then pin the pushed image by digest wherever it is deployed.
The host artifact source is fixed: the runtime image is always a `control-server` tarball downloaded from the control plane, never pulled from a registry by the instance.
`COMFY_IMAGE` and `COMFY_IMAGE_REF` in `host/env.sh` are fixed pins; update them only when the runtime image changes, then rebuild the control payload.

The host therefore downloads the runtime tarball from the control plane rather than building on the instance.
Have the build produce that exact tarball by setting `ARTIFACTS_OUT_DIR`:

```bash
export ARTIFACTS_OUT_DIR=/srv/control-artifacts
tools/build-comfy-image.sh
# -> $ARTIFACTS_OUT_DIR/$COMFY_IMAGE_TARBALL
```

The fixed file name (`comfyui-v044.tar`) comes from `host/env.sh`; do not rename it.
`ARTIFACTS_OUT_DIR` implies `--load` so the image can be saved, and `PUSH=1` still publishes it first; without `ARTIFACTS_OUT_DIR`, `PUSH` and `BUILD_CACHE_REF` behave as before.
Stage the tarball into the control plane's fixed `/data/artifacts` directory on the `control-data` volume (the same durable volume as SQLite).
For example, copy it into the running control container or into the volume with a helper container; `GET /artifacts/*` streams it to the host on launch.

Models are not staged: they are always fetched from Hugging Face (`hf-download`), so the instance pulls the seven full non-pruned Comfy-Org artifacts (INT8 diffusion and text-encoder weights plus FP16/FP32/BF16 VAEs) from `Comfy-Org/MiniMax-H3` and `Comfy-Org/Qwen-Image-2.1` at boot.
The persistent volume is used only for best-effort output storage; it is not populated with artifacts at boot.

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
- sets only `CONTROL_LOG_LEVEL` (default `info`); the root, `/data`, `/data/control.sqlite`, `/data/outputs`, `/data/artifacts`, `/secrets`, the `0.0.0.0:80` listen address, and the always-on trust proxy are fixed in the image;
- joins the attachable `control` overlay network and does **not** publish a host port;
- healthchecks the unauthenticated liveness endpoint `GET /healthz` at `http://127.0.0.1:80/healthz`.

On a Swarm-enabled host the same file works with Compose v2 (the overlay network requires Swarm mode):

```bash
export CONTROL_IMAGE=ghcr.io/<owner>/<repo>:sha-<short-sha>
docker compose -p control -f control/docker-compose.yml up -d
```

Compose creates the named volumes itself, under the same exact names (`control-data`, `control-secrets`). `deploy.restart_policy` governs restarts in both Swarm and Compose v2, so the file has no top-level `restart:` key.
Compose names the project network `<project>_control`, where the project defaults to the working-directory basename; pass `-p control` (as above) so the network is `control_control` and matches the external-network name a reverse-proxy stack references below.

## Volumes

| Mount | Contents | Notes |
|---|---|---|
| `/data` | `control.sqlite` (queue, users, jobs, outputs, settings), `artifacts/`, and `outputs/` | The only durable control-plane state. Back it up while the service is stopped. |
| `/secrets` | `massed.token`, `ssh_key`, `hf_token` (mode `0600`) | Written through the admin UI; never in the image, the stack file, or the database. |

The image pre-creates `/data`, `/data/outputs`, `/data/artifacts`, and `/secrets` owned by the non-root `bun` user the service runs as, so a fresh named volume is writable by the service.
A bind mount instead of a named volume requires the host directory to be writable by the same uid.
The paths are fixed: adapter outputs always live under `/data/outputs`, and the logger writes structured logs to stdout.

The artifact directory is `paths.artifacts` in `control/src/config.ts`, fixed to `/data/artifacts` on the `control-data` volume.
This is the directory served read-only at `GET /artifacts/*` for the `control-server` runtime-image tarball; an operator can place artifact files there and they survive container recreation.

## Reverse proxy

Terminate TLS at the proxy and forward to the control service over the stack network.
A proxy container attached to the `control` network reaches the service at `http://control:80`; the host port is not involved because none is published.

nginx (proxy container on the stack network):

```nginx
server {
	listen 443 ssl;
	server_name control.example;
	client_max_body_size 256m;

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

To run the proxy directly on the host instead, publish a localhost port on the `control` service in the stack file (choose any free host port; the container still listens on `80`):

```yaml
    ports:
      - target: 80
        published: "<host-port>"
        host_ip: 127.0.0.1
        protocol: tcp
        mode: host
```

Then the host proxy forwards to `http://127.0.0.1:<host-port>`:

```caddyfile
control.example {
	reverse_proxy 127.0.0.1:<host-port>
}
```

Set `web.publicOrigin` to the external HTTPS URL (`https://control.example`) in the admin UI (Settings).
The service builds the host fetch base URL (`<publicOrigin>/host/...`, `<publicOrigin>/artifacts/...`) and its `Secure` session cookies from it, so it must be the exact public origin.
Client identity always honours the rightmost `X-Forwarded-For` entry, because the service is always behind this TLS-terminating proxy.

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
Paste the contents of the **private** key file (`~/.ssh/massed_control`) into the control plane UI (`PUT /api/settings/secrets/sshPrivateKey`); it is stored at `/secrets/ssh_key` (mode `0600`) and never leaves the always-on host.
The control plane uses key authentication only: it never uses password auth and never falls back to another account key (docs/provisioning.md §3).

## Runtime config and secrets

Operator-editable configuration is limited to four DB-backed runtime settings, edited through the admin UI (`GET`/`PUT /api/settings`) or API and backed by SQLite:

- `web.publicOrigin` -- the exact external HTTPS origin.
- `massed.imageId` or `massed.imageName` -- the launch image; the two are mutually exclusive.
- `massed.sshKeyName` -- the name of the SSH key registered with Massed.

Everything else is a fixed code constant in `control/src/constants.ts` and `control/src/config.ts`; `docs/architecture.md` §10 lists the values.
Model artifacts are always fetched from Hugging Face (`hf-download`) and the runtime image is always served as a control-plane tarball (`control-server`).
The listen address, container paths, and trust-proxy behavior are fixed, and `CONTROL_LOG_LEVEL` is the only application environment variable.

- Settings -> secrets (`PUT /api/settings/secrets/:name` for `massedToken`, `sshPrivateKey`, `hfToken`) to write the secret files on `/secrets`. Secret values are never returned by the API, written to the database, or logged.
- Settings -> Prerequisites -> "Re-check prerequisites" (`POST /api/prerequisites`) to re-run the token / product / image / SSH-key probe after changing settings or secrets. The probe is also re-run automatically after any settings or secret write, so the dashboard panel and `GET /api/status` stop showing stale failures without a restart.

Deployment varies only the container mounts, published ports, and volumes through the compose/run invocation; application configuration has no deployment env vars beyond `CONTROL_LOG_LEVEL`.
