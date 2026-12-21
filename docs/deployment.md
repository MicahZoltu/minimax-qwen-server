# Deploying the control plane

The control plane is a Bun service that speaks plain HTTP and runs behind a TLS-terminating reverse proxy; never expose it directly to the public internet.
Everything runs in containers: the image carries the service and the `host/` payload it pushes to the transient GPU instance.
CI builds the image and the host pulls it from GitHub Container Registry; the host needs no build tooling.

## What the operator provides

- A Docker Swarm host, single node is fine, with network access to pull from `ghcr.io`.
- A TLS-terminating reverse proxy (nginx or Caddy) with a certificate for the public hostname, forwarding to the control service over the stack network.
- DNS for that hostname.
- A Massed Compute account with billing configured, a full-access API token, and one registered SSH key whose private key you paste into the control plane.
- GHCR credentials with `read:packages` so the host can pull the image.

No secret is needed at build or start time: the Massed token, the SSH private key, and the Hugging Face token are entered in the admin UI and stored as files under `/secrets`.

## Build and publish the control image

`.github/workflows/build-control-image.yml` builds `control/Dockerfile` from the repository root and pushes `ghcr.io/<owner>/<repo>`.
A push to `main` publishes `sha-<short-sha>` and `latest`; a `v<digits>` tag publishes `sha-<short-sha>` and that exact tag; pull requests and manual runs build without pushing.
Pin a deploy to a `sha-<short-sha>` tag or a digest rather than `latest`.
The build is also the validation gate: it runs `bun run typecheck` and `bun test` before the image is accepted.
The base image is pinned by digest, and the apt packages come from a Debian snapshot whose `InRelease` digests the Dockerfile verifies.

To reproduce the CI image locally:

```bash
docker build -f control/Dockerfile -t control-plane:local .
```

## Build and stage the Tela image

CI does not build the engine image and this repository does not vendor it: it is built from the operator's fork of Tela at the commit pinned in `host/env.sh`, which also carries the image and tarball names.

```bash
source host/env.sh
git clone "$TELA_REPO" /tmp/tela && git -C /tmp/tela checkout "$TELA_COMMIT"
docker build -t "$TELA_IMAGE" /tmp/tela
docker save -o "$TELA_IMAGE_TARBALL" "$TELA_IMAGE"
```

Confirm the built image's Tela commit equals `$TELA_COMMIT`, then stage the tarball in the control plane's artifact directory `paths.artifacts`, which is `/data/artifacts` on the `control-data` volume; a helper container is the simplest way to write it into the volume.
`GET /artifacts/<name>` serves the file to the instance on launch and `host/bootstrap.sh` runs `docker load` on it.
To change the engine version, bump `TELA_COMMIT`, `TELA_IMAGE`, and `TELA_IMAGE_TARBALL` in `host/env.sh` together, rebuild the control image so the new payload carries them, and stage the new tarball.

## Runtime images and models

The instance downloads its own model weights on every boot because there is no persistent volume: `tela pull ref2va --yes` fills `$MODEL_DIR` with the reference-to-video stack (~51.5 GB) and three Ideogram 4.6 files (~18 GB) come from Hugging Face using the `hfToken` secret.
`host/env.sh` owns the repository, file, and commit pins; change them there, not in a doc.

## Deploy on the Swarm host

```bash
echo "$GHCR_TOKEN" | docker login ghcr.io -u <github-username> --password-stdin
export CONTROL_IMAGE=ghcr.io/<owner>/<repo>:sha-<short-sha>
docker stack deploy --with-registry-auth -c control/docker-compose.yml control
```

The stack file pins the named volumes `control-data` and `control-secrets` with `name:` so Swarm does not prefix them with the stack name, mounts them at `/data` and `/secrets`, joins the attachable `control` overlay network without publishing a host port, and healthchecks `GET /healthz`.
`CONTROL_LOG_LEVEL` (`debug`, `info`, `warn`, `error`; default `info`) is the only application environment variable.
The container contract is fixed in the image: non-root `bun` user, listen `0.0.0.0:80`, SQLite at `/data/control.sqlite`, staged inputs at `/data/inputs`, collected media at `/data/outputs`, artifacts at `/data/artifacts`, secrets at `/secrets`.

| Mount | Contents |
| --- | --- |
| `/data` | `control.sqlite` (queue, users, jobs, outputs, settings), `inputs/`, `outputs/`, `artifacts/` |
| `/secrets` | `massed.token`, `ssh_key`, `hf_token`, mode `0600` |

`/data` is the only durable control-plane state; back up `control.sqlite` while the service is stopped.

## Reverse proxy

nginx on the stack network:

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

`client_max_body_size 256m` is required: a `POST /tela/v1/videos` body carries base64 reference frames and the service accepts up to 256 MiB.
Caddy needs no equivalent setting:

```caddyfile
control.example {
	reverse_proxy control:80
}
```

A proxy in its own stack joins the network as an external network named `control_control`, which is what `docker stack deploy` names `<stack>_control`.
Set `web.publicOrigin` to the exact external HTTPS origin: the service builds the host fetch URLs (`<publicOrigin>/host/...`, `<publicOrigin>/artifacts/...`) and its `Secure` session cookie from it, and it trusts the rightmost `X-Forwarded-For` entry because it is always behind this proxy.

## First-run admin and users

While the `users` table is empty the service creates the `admin` user with a random password and logs it once:

```bash
docker service logs control_control | grep "initial admin password"
```

Log in as `admin`; the account is flagged `mustChangePassword`, so every authenticated route is rejected until you change the password.
There is no user form in the UI: create further accounts with `POST /api/users` as `{username, password, isAdmin}`, and disable or re-password them with `PATCH /api/users/{id}` and `POST /api/users/{id}/password`; every mutating `/api` call needs the session cookie plus the `x-control-csrf: 1` header, while `/tela/*` authenticates with its bearer secret alone.

## Massed key, runtime settings, and secrets

Generate a dedicated key pair, register the public half in the Massed console, and paste the private half into the control plane:

```bash
ssh-keygen -t ed25519 -a 100 -C "control-plane" -f ~/.ssh/massed_control
```

The admin Settings tab edits the four runtime settings, which live in SQLite:

| Setting | Meaning |
| --- | --- |
| `web.publicOrigin` | The exact external HTTPS origin. |
| `massed.imageId` or `massed.imageName` | The Massed launch image; the two are mutually exclusive and neither has a default. |
| `massed.sshKeyName` | The name you gave the key above in the Massed console. |

The three secrets are `massedToken`, `sshPrivateKey`, and `hfToken` (`PUT /api/settings/secrets/<name>`), stored as mode-`0600` files under `/secrets`.
The service reads them at use time and never writes them to the database, logs, or any API response.
`POST /api/prerequisites` (Settings -> "Re-check prerequisites") re-runs the token, product, image, and SSH-key probe; the probe also re-runs automatically after any settings or secret write.

## Tela links

A Tela link is one user's credential for the façade: `https://<secret>@<host>/tela`, and the same secret is the `Authorization: Bearer` token for `/tela/*`.
Only a SHA-256 hash is stored in `users.tela_secret_hash`, so a link cannot be recovered after the response that created it.

- An admin creates or rotates another user's link in Settings -> Tela links, or with `POST /api/users/{id}/tela-secret`, which returns `201` with the link.
- A user manages their own link with `POST /api/users/me/tela-secret` and `DELETE /api/users/me/tela-secret`; an admin revokes with `DELETE /api/users/{id}/tela-secret`.
- Rotating or revoking invalidates the previous secret at once, and a disabled user's secret stops resolving.

## Irreversible steps

- **A migration runs on start.** A new image migrates `control.sqlite` in place, migrations are immutable, and there is no down migration; back up the database before deploying if you may need the old one.
- **Terminating the instance destroys everything on it.** `POST /api/instance/terminate` waits for the in-flight job, tears the host down, and terminates; queued jobs stay queued for the next instance, media already collected under `/data/outputs` survives, and anything uncollected does not.
- **Revoking a Tela secret cannot be undone.** Issue a new link instead.
- **Booting an instance re-downloads ~70 GB of weights.** The engine is unavailable until that finishes, and the launch fails as a boot timeout if it outlasts `provision.bootTimeoutSec` in `control/src/constants.ts`.
