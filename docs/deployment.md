# Deploying the control plane

The control plane is a Bun service that speaks plain HTTP and runs behind a TLS-terminating reverse proxy; never expose it directly to the public internet.
Everything runs in containers: the image carries the service and the `host/` payload it pushes to the transient GPU instance.
CI builds the image and the host pulls it from GitHub Container Registry; the host needs no build tooling.
On a Massed Ubuntu host the login user is not in the `docker` group, so the `docker` commands below need `sudo` there.

## What the operator provides

- A Docker Swarm host, single node is fine, with network access to pull from `ghcr.io`.
- A TLS-terminating reverse proxy (nginx or Caddy) with a certificate for the public hostname, forwarding to the control service over the stack network.
- DNS for that hostname.
- A Massed Compute account with billing configured and a full-access API token that also has the account's "View billing" permission, which the dashboard's account balance read needs (without that permission the balance row reads as unavailable with the reason), and that may register SSH keys: the control plane generates its own key on first boot and registers it with Massed under the name `tela control`, so no SSH key is part of the setup. Massed's key-name field accepts only letters, digits, and spaces, which is why the name carries a space rather than punctuation. An account used by more than one deployment — a local test deployment beside production — holds one entry per name, so only one deployment can keep the unsuffixed `tela control`. `CONTROL_SSH_KEY_SUFFIX` gives the others a name of their own, as "Deploy on the Swarm host" describes. A token that cannot register keys leaves that key unregistered: the SSH-key prerequisite row names `tela control` as not registered in Massed and carries the vendor's reason for the refusal, and each re-check retries the registration. An SSH key of your own is optional and is covered in "Massed key, runtime settings, and secrets".
- No launch-image setting: `control/src/constants.ts` pins Massed's image id 184 ("Ubuntu Server 24.04 w/ Drivers"), which carries the NVIDIA drivers the host payload preflight requires and whose login user `Ubuntu` has passwordless `sudo`, so the control plane SSHes as the user Massed reports for the instance and the host payload runs its privileged steps through `sudo -n`; changing the image means editing that constant and re-deploying the control plane.
- GHCR credentials with `read:packages` so the Swarm host can pull the control plane image.

No secret is needed at build or start time: the Massed token and the Hugging Face token are entered in the admin UI and stored as files under `/secrets`, and the control plane writes the SSH private key it uses into the same volume on its first boot.

## Build and publish the control image

`.github/workflows/build-control-image.yml` builds `control/Dockerfile` from the repository root and pushes `ghcr.io/<owner>/<repo>`.
A push to `main` publishes `sha-<short-sha>` and `latest`; a `v<digits>` tag publishes `sha-<short-sha>` and that exact tag; a pull request builds without pushing, and a manual run publishes when its ref is `main` and only builds otherwise.
Pin a deploy to a `sha-<short-sha>` tag or a digest rather than `latest`.
The build is also the validation gate: the `RUN` block in `control/Dockerfile` runs `bun run typecheck` and `bun test`, and the workflow itself runs no test step.
The base image is pinned by digest, and the apt packages come from a Debian snapshot whose `InRelease` digests the Dockerfile verifies.

To reproduce the CI image locally:

```bash
docker build -f control/Dockerfile -t control-plane:local .
```

To run that image on a workstation against the same Massed account a production deployment uses, pass it a key-name suffix, so it registers `tela control <suffix>` instead of reporting production's `tela control` entry as a different key under that name:

```bash
docker run --rm -p 8080:80 \
	-v control-data-local:/data \
	-v control-secrets-local:/secrets \
	-e CONTROL_SSH_KEY_SUFFIX=local \
	control-plane:local
```

The run above registers `tela control local`; the suffix has to satisfy Massed's letters, digits, and spaces rule, and any other character stops the container at startup with the rule it broke rather than reaching the vendor. A suffix of only spaces stops it too, because the composed name compares as the default under the control plane's own normalized lookup.

## Tela engine image

The engine image is published to `ghcr.io/micahzoltu/tela` and each instance pulls the digest-pinned `TELA_IMAGE` in `host/env.sh` with `docker pull` at boot, anonymously: no registry credential is given to instances.
Instances therefore need egress to `ghcr.io`, and the `ghcr.io/micahzoltu/tela` package must be publicly readable.
A private package fails every boot with the registry's `unauthorized` message, which the dashboard error and the control plane log carry.
To move the engine version, bump the digest in `host/env.sh` and `controlConstants.host.telaImage` together.

## Runtime images and models

The instance fetches its own model weights on every boot because there is no persistent volume: `host/bootstrap.sh` `fetch_hf_models` downloads the seven files `TELA_HF_DOWNLOADS` in `host/env.sh` lists into `$MODEL_DIR` with `hf download` using the `hfToken` secret — the four reference-to-video files from `Comfy-Org/MiniMax-H3` (51.5 GB) that the one checkpoint `host/up.sh` launches the engine with loads, and the three Ideogram 4.6 files from `ideogram-ai/Ideogram-4.6-dev-Comfy` (about 18 GB) that hold the image-generation models, about 70 GB in all. The façade routes video only for now, so no request loads the Ideogram files yet.
`host/env.sh` owns the model download pins; change them there, not in a doc.
The same `fetch-models` step downloads the LoRA that `tela.loraUrl` names, through the same `hf` CLI and `hfToken`, into `$MODEL_DIR/loras` at the revision the link pins; a download that fails ends the boot with the CLI's exit status, because the CLI's own excerpt names the configured repository and file and can echo the token while the dashboard error every signed-in member reads carries neither, so that excerpt is printed on the instance's stderr for the admin instead, and a blank link downloads nothing.
`host/up.sh` launches the engine with `--spark on` (`TELA_SPARK` in `host/env.sh`), upstream's recommended block-sparse top-k attention setting, which saves compute at near-parity quality and must be passed explicitly because `--checkpoint` disables the engine's default preset.
A configured LoRA starts the engine with `--lora /models/loras/<file>:<strength>:fold` from `tela.loraUrl` and `tela.loraStrength`, plus `--sampler`, `--knots`, `--steps`, `--shift`, and `--cfg` for whichever of `tela.sampler`, `tela.sigmaKnots`, `tela.steps`, `tela.shift`, and `tela.cfg` is not blank, with `fold` the placement mode for the INT8 checkpoint.
A blank link passes none of those flags, leaving the engine on its base checkpoint with its own sampler, sigma schedule, steps, shift, and cfg.

## Deploy on the Swarm host

```bash
echo "$GHCR_TOKEN" | docker login ghcr.io -u <github-username> --password-stdin
docker stack deploy --with-registry-auth -c control/docker-compose.yml control
```

The stack file names the image by tag and digest on its `image:` line, so a deploy runs exactly that digest and moving to another build means editing that line and deploying again; there is no `CONTROL_IMAGE` substitution to export.
It mounts the volumes `control-data` and `control-secrets` at `/data` and `/secrets`, and because it declares them without `name:` Swarm prefixes each with the stack name, so they exist as `control_control-data` and `control_control-secrets`.
It joins the two external overlay networks `traefik` and `internet-access` without publishing a host port, and announces itself on `traefik` through the Traefik labels the file carries: their router rule names the placeholder hostname `diffusion.example.com` and the service port 80, and both are the operator's to change.
It caps the container at 2 GiB of memory and healthchecks `GET /healthz`.
`CONTROL_LOG_LEVEL` (`debug`, `info`, `warn`, `error`; default `info`) and `CONTROL_SSH_KEY_SUFFIX` are the only application environment variables; the stack file's `environment:` block sets `CONTROL_LOG_LEVEL: 'info'` and carries no `CONTROL_SSH_KEY_SUFFIX`, which a deployment wanting a suffix adds there as `CONTROL_SSH_KEY_SUFFIX: '<suffix>'`, because a variable exported in the shell that runs the deploy never reaches the container.
`CONTROL_SSH_KEY_SUFFIX` is optional and not a runtime setting: it is appended to the name the control plane registers its own generated key under, so a deployment sharing a Massed account with another registers `tela control <suffix>` and stops colliding on one key name, while leaving it unset or empty keeps the name `tela control` that a deployment already has registered.
The container contract is fixed in the image: non-root `bun` user, listen `0.0.0.0:80`, SQLite at `/data/control.sqlite`, staged inputs at `/data/inputs`, collected media at `/data/outputs`, the pinned instance host keys in `/data/known_hosts`, secrets at `/secrets`.

| Mount | Contents |
| --- | --- |
| `/data` | `control.sqlite` (queue, users, jobs, outputs, settings), `inputs/`, `outputs/`, `known_hosts` (one pinned host key per instance uuid) |
| `/secrets` | `massed.token`, `ssh_key`, `hf_token` |

Both volumes outlive the container, so the durable control-plane state is the whole of `/data` and `/secrets`; back up `control.sqlite` while the service is stopped.
With no job running and the queue empty, the idle watchdog (`watchdog` in `control/src/constants.ts`) polls every 30 s, reminds at 15, 10, and 5 minutes idle, and terminates the instance at 20 minutes idle.

## Reverse proxy

nginx in another stack, joined to the external `traefik` network the control stack attaches to:

```nginx
server {
	listen 443 ssl;
	server_name control.example;

	ssl_certificate     /etc/letsencrypt/live/control.example/fullchain.pem;
	ssl_certificate_key /etc/letsencrypt/live/control.example/privkey.pem;

	location / {
		proxy_pass http://control_control:80;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
		proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
		proxy_set_header X-Forwarded-Proto $scheme;
		proxy_read_timeout 3600s;
	}

	location = /tela/v1/videos {
		client_max_body_size 300m;
		proxy_request_buffering off;
		proxy_pass http://control_control:80;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
		proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
		proxy_set_header X-Forwarded-Proto $scheme;
		proxy_read_timeout 3600s;
	}
}
```

The service caps every request body at 300 MiB on every path (`MAX_TELA_BODY_BYTES` in `control/src/constants.ts`, applied as `maxRequestBodySize` on `Bun.serve`), so no proxy setting can widen it and a body over the cap is refused whichever path it targets.
The Tela request parser stages and queues the request and lets the engine judge the rest: any well-formed base64 `data:` URI in `first_frame`, `last_frame`, or a string entry of `refs` becomes a staged file, and every other value reaches the engine as the client sent it, including an array in `first_frame` or `last_frame`, which has no staged form.
A `data:` URI whose media-type section exceeds `MAX_TELA_MEDIA_TYPE_CHARS` in `control/src/constants.ts` (256) is not staged either and reaches the engine as the client sent it, and neither is one whose media-type section carries a control character, so no client text reaches the staged mime, the replayed `data:` prefix, or a job view.
A value the control plane does not stage stays in the stored request, so it is bounded by the 256 KiB params cap `MAX_TELA_REQUEST_PARAMS_BYTES` in `control/src/constants.ts`, and a request that value pushes past the cap is refused with a `400` whose message names the cap.
The caps that remain are what the control plane needs to stage and queue a request: `MAX_STAGED_INPUTS` in `control/src/tela-request.ts` bounds the staged inputs of one request (one file and one `params.inputs` row entry each), `MAX_TELA_INPUT_BYTES` in `control/src/constants.ts` bounds the decoded media one request may carry, and `MAX_TELA_REQUEST_PARAMS_BYTES` in `control/src/constants.ts` bounds the stored request that is re-serialized into every queue event.
Prompt length and the numeric ranges of `width`, `height`, `frames`, `steps`, and `seed` are the engine's to refuse.
The engine's refusal reaches the job error.
The `/tela/v1/videos` location matches that cap because a submission body carries base64 reference frames, while every other path keeps nginx's 1m default, and each path admits the credential named for it: `/healthz`, `/api/auth/login`, and the web UI's static files need none, `/tela/*` stands outside the session router and needs a Tela link's bearer secret, and every other `/api/*` route needs the session cookie.
No path is served to the instances: the control plane is a client to the instance rather than the other way round, so the payload and the secrets reach an instance over the SSH channel the control plane opens to it, and the control plane needs no address an instance can reach.
The startup command Massed stores and echoes back on instance reads therefore carries no credential: it names the session id, the delivered secrets file, and the launch-time `tela` settings, and waits for the control plane to push the payload archive and the secrets document over that channel.
The SSH channel pins each instance's host key under its instance uuid in `/data/known_hosts`: the secret-free SSH probe is the one connection allowed to record a key, and every later connection — the push, the status read, the admission guard, the tunnel — verifies that pin, so a reused instance address cannot be talked to with an earlier instance's key and no credential crosses an unpinned connection.
The session router caps a body at its own 1 MiB (`MAX_ROUTER_BODY_BYTES`) on every path it serves: a declared `content-length` over that cap is refused with a 413 before a byte is read and before the route lookup, auth, and CSRF checks, and an observed body is cancelled at the same cap with the same 413 once a matched route reads it; a body sent without a declared length to a path that reads none is still bounded only by `Bun.serve`'s 300 MiB `maxRequestBodySize`, and on the paths above the proxy refuses such a body at its 1m default before the service sees it.
`proxy_request_buffering off` hands the submission body to the control plane as it arrives instead of spooling up to 300 MiB per connection into the proxy's temp files, and the façade reads a submission body only after it has accepted the bearer secret.
Caddy applies no default body limit, so the block below sets one on each path.

```caddyfile
control.example {
	@videos path /tela/v1/videos
	@other not path /tela/v1/videos

	request_body @videos {
		max_size 300MiB
	}
	request_body @other {
		max_size 1MiB
	}

	reverse_proxy control_control:80
}
```

`request_body` needs Caddy 2.10 or newer; on an older Caddy the service's own caps are the only enforcement.

A hosting edge in front of the origin, such as Cloudflare, adds limits the blocks above do not describe, because they belong to the edge's plan rather than to this service; the repository cannot detect an edge, so confirm your plan's current numbers.
The edge's proxy write timeout — about 30 s on Cloudflare — bounds how long the upload of one request body may take, so a submission near the 300 MiB cap finishes inside it only at roughly 84 Mbit/s of upload and is otherwise cut mid-flight, which the browser shows as a failed request with no response.
No ~30 s timer bounds the control plane's submission upload path: the only 30 s timeouts the control plane holds — `STATUS_TIMEOUT_MS` in `control/src/provisioner/instance.ts` for an instance status read and `DEFAULT_GUARD_TIMEOUT_MS` in `control/src/queue/admission.ts` for a host admission guard — bound no request body, and the service bounds a submission body read with its own two-minute deadline, `MAX_TELA_BODY_READ_MS` in `control/src/routes/tela.ts`, past which that read ends and the request is answered `400 invalid_request_error` with the message `request body read timed out`.
`Bun.serve`'s `idleTimeout` of 60 s in `control/src/index.ts` closes that connection first: the timer runs from the start of the request rather than from the last byte received, so a submission body still in flight at about a minute is cut with no response from the service, and the `400` above reaches a caller only where the runtime's idle timeout sits above the two-minute deadline.
Of those limits the edge's write timeout is the one that binds first, so a ~30 s upload failure is the edge's timeout and not the service's: the upload has to outlast 60 s to meet the service's idle timeout, and two minutes to meet its read deadline.
Its request-body ceiling sits near 100 MB on the common plans, well under the service's 300 MiB cap (about 314.6 MB), so on those plans the edge's ceiling is the tighter of the two and a body in the band between them is refused by the edge rather than by the service.
Its origin read timeout — about 100 s — makes the edge answer its own HTML page when the origin has not replied by then.

Because an edge's read timeout is shorter than a boot, `POST /api/instance/launch` answers `202` as soon as the request is admitted rather than waiting for the boot.
`POST /api/instance/restart` answers `202` once Massed has accepted the reboot.
Follow either boot through `GET /api/instance` and the `instance.status` events.
The launch `202` body carries the instance view as of the request, before the queued boot starts, so a fresh launch reports the pre-launch state.
The restart `202` body carries the record already moved to `booting`.
A launch refusal — a failed precondition, an unregistered SSH key, no capacity, or a vendor error — lands in the record's `lastError` rather than in the answer.
A restart refusal answers `409` with its reason, as "Irreversible steps" describes.
Unlike the launch path, which detaches before any vendor call, the restart answer awaits the Massed `restart` RPC, and that RPC is retried with backoff that honours the vendor's `Retry-After` — four attempts by default with a 15 s timeout each and a `Retry-After` capped at 300 s (`DEFAULT_MAX_ATTEMPTS`, `DEFAULT_TIMEOUT_MS`, and `MAX_RETRY_AFTER_MS` in `control/src/massed/http.ts`) — so a vendor 429 or 5xx carrying a long `Retry-After` can still hold the Restart request past an edge's ~100 s read limit.
A manual `POST /api/instance/terminate` may wait for a running job, so it can still outlast an edge's read limit.

The web UI has to reach the browser at a URL whose path ends with a slash, because the page resolves every request it makes (its assets, `/api/*`, and the event stream) against its own document URL's directory: a document served at `https://control.example/prefix` hands them all to `https://control.example/` instead of the prefix.
A mount under a path prefix therefore needs the proxy to redirect `/prefix` to `/prefix/`, and a block that instead forwards `/prefix` itself to the service's `/` returns the page at a slash-less URL and breaks every request the page makes.
The single-origin blocks above serve the UI at `/`, which already ends with a slash.

A proxy in its own stack joins the stack's external `traefik` network, where the control service answers to `control_control`: that is what `docker stack deploy` names `<stack>_<service>`, and the Swarm service name is what another stack resolves on a shared overlay network.
Set `web.publicOrigin` to the exact external HTTPS origin: the service builds its `Secure` session cookie and the Tela links it hands out from it, and it trusts the rightmost `X-Forwarded-For` entry because it is always behind this proxy.

## First-run admin and users

While the `users` table is empty the service creates the `admin` user with a random password and logs it once:

```bash
docker service logs control_control | grep "initial admin password"
```

Log in as `admin`; the user is flagged `mustChangePassword`, so every authenticated route except `POST /api/auth/logout`, `GET /api/auth/session`, and `POST /api/auth/change-password` is rejected until you change the password, and a Tela link minted for such a user is refused the same way.
The account menu in the top bar — the button showing the signed-in username, holding "Change password" and "Log out" — opens that same form for a voluntary change at any time after sign-in, where the form carries Cancel and returns to the app; a forced change offers no way past it.
A wrong current password keeps that form open with the route's own message, while a session that has expired meanwhile answers `401 unauthorized` and returns the page to the sign-in form, so the two failures are told apart.
Create further users in Admin -> Users with a username, a password of at least 8 characters, and an administrator box that stays unticked for a normal user, or over the API with `POST /api/users` as `{username, password, isAdmin}`, which holds the password to the same minimum as `POST /api/users/{id}/password` and the change-password route; disable or re-password them with `PATCH /api/users/{id}` and `POST /api/users/{id}/password`; every mutating `/api` call other than `POST /api/auth/login` needs the session cookie plus the `x-control-csrf: 1` header, while `/tela/*` authenticates with its bearer secret alone.

## A user who queues without administering

Create the user in Admin -> Users with the administrator box unticked, or with `POST /api/users` as an admin session, sending `{username, password, isAdmin: false}` with the `x-control-csrf: 1` header; only `"isAdmin": true` makes an admin, so omitting the field gives the same non-admin user.
With the admin session's `control_session` cookie copied from the browser's developer tools, that call is:

```bash
curl -sS https://control.example/api/users \
	-H 'content-type: application/json' \
	-H 'x-control-csrf: 1' \
	-H 'cookie: control_session=<admin-session-cookie>' \
	-d '{"username": "<username>", "password": "<password>", "isAdmin": false}'
```

A user created this way is not forced to change their password — `mustChangePassword` is false — so their first sign-in goes straight to the UI.

- **What the user cannot do.** Every admin route answers `403 forbidden`: every `/api/settings` route, `POST /api/prerequisites`, `GET /api/logs`, and every other `/api/users` route — `/api/users/me/tela-secret` is the only one without an admin gate, and its `GET`, `POST`, and `DELETE` manage the caller's own link. The UI hides the Admin view for the user, with its Runtime, Secrets, and Users sections; the control plane log section of the Logs view is hidden the same way.
- **What the user can do.** The user queues a job with `POST /api/queue` or through their own Tela link, which the Tela link view or `POST /api/users/me/tela-secret` mints; a non-empty queue is what makes the dispatcher provision and launch the shared instance, so the first submission starts the instance with no admin action.
- **What the user can do to the shared instance.** The user launches, restarts, and terminates the instance with `POST /api/instance/launch`, `POST /api/instance/restart`, and `POST /api/instance/terminate`, or with the Overview's Launch, Restart, and Terminate buttons, which the user sees under the same rules an admin does; the answers are the admin ones — `202` from a launch or restart, `200` from a terminate, and `409` from a launch or restart the instance's state refuses, a restart refusal, a terminate with no live instance, a busy instance, or a drain timeout. The three routes carry no admin gate, so each needs the session cookie and the `x-control-csrf: 1` header, and a session with a password change pending is refused `403 password change required`. Because the instance is shared, the user can start paid GPU time and settle the instance either way: a launch is refused `409` while the instance is launching, booting, ready, or tearing down, a terminate waits for the running job up to `provision.teardownTimeoutSec` and answers `409` when that drain times out, and a restart is a troubleshooting control accepted whenever an instance exists to reboot — while it boots, while jobs are queued or running, and as often as the user asks. A restart is refused `409` only for the cases that leave nothing to reboot, hold the shared gate, or fail at the vendor: no instance (no record, or no vendor id while a launch has not yet received one), an instance already terminated (a record carrying a termination time, or one the vendor no longer has), a record being torn down (`the instance is being terminated; launch a new one once it is gone`), another instance operation holding the shared gate — an in-flight terminate drain, or another restart's vendor call — which answers `another instance operation is in progress; try again once it finishes`, or a vendor restart call that fails. A restart holds that gate across its vendor restart RPC, for up to the retry window, and neither the dispatcher nor the idle watchdog can act meanwhile: the dispatcher claims no queued job, and the watchdog's teardown answers busy; a job already running when the instance reboots is left for the dispatcher to settle as failed. A terminate with no live instance — an absent record or one already terminated — is refused `409` without a drain, so a repeat cannot rewrite the stored termination time or the reason the record settled with, while a terminate on a launching record is accepted: the provisioner settles the record terminated and the launch chain abandons itself at its next step, tearing down any vendor instance it created (or created while the vendor call was in flight) and never writing a live status over the terminated record, so an accidental launch stops spending at the earliest opportunity. The Overview's Restart and Terminate buttons each ask for confirmation before sending their request, and the confirmation names the work the shared instance holds — the queued, running, and interrupted jobs of every user, read from `queueDepth`, `runningJobs`, and `interruptedJobs` in `GET /api/status?host=skip` as the dialog opens rather than from the member's own queue, and named as unreadable when that read fails, so a member with no jobs of their own still sees another member's queued, running, or interrupted work; the `host=skip` read leaves out the host status probe, so an instance slow to answer SSH cannot hold the prompt; Launch asks for no confirmation. Restart is a secondary, quiet control inside the Troubleshooting disclosure, which stays visible whenever a live instance exists, including while it boots, and Terminate stays visible while a launch is in progress even before the vendor has returned an instance id, so an accidental launch can be stopped from the Overview. A launch on a record in `error` that still carries a vendor id and no termination time answers `202` with that record and launches nothing; the watchdog tears that record down, and a later launch starts a new instance. A restart on such a record is accepted and rewrites its status to `booting`, which self-heals: `awaitReady` settles the record out of band with a termination time once Massed no longer lists the instance, and terminates the instance when the boot runs out its window. A refused instance operation does not touch the watchdog's idle clock, while a launch admitted over a pending error record does touch it: that launch answers `202` and counts as an admitted operation even though it launches nothing. A launch body's `regionName` must be one of the regions Massed reports capacity in for the product a launch would buy: any other value is refused `400`, a value over 64 characters is refused `400`, and a check that cannot run because the inventory read failed is refused `503`, so a member's value cannot ride along into a later launch; when no preferred product has capacity, the override is ignored and the launch proceeds with the configured region so the capacity refusal lands in the record's `lastError`.
- **What the user can still see.** The user sees the shared instance summary (`GET /api/instance`, whose `priceCentsPerHour` fills the Overview's Price row while the record carries one), the availability and balance reads (`GET /api/instance/availability`, `GET /api/instance/balance`), the status snapshot (`GET /api/status`), and their own jobs and logs (`GET /api/jobs`, `GET /api/jobs/{id}/log`); the queue and output lists show the user only their own jobs and outputs. The Overview's Refresh reloads the instance and status reads for the user too, while the prerequisite re-check it runs for an admin (`POST /api/prerequisites`) is skipped, so the prerequisite rows the user reads are the report the last probe stored.

The status snapshot carries `queueDepth`, the queued job count, and `pendingJobs`, `runningJobs`, and `interruptedJobs`, the counts of queued, running, and interrupted jobs together, of running jobs, and of interrupted jobs; the four counts span every user's jobs because the instance is shared. A `host=skip` query leaves out the host status read, so that read answers with those counts and an empty `models` list without waiting on the instance's SSH probe, and with `modelsReadReason` null as it is for any read that did not run. It carries the prerequisite report under `prerequisites`: each item's `name`, `ok`, and `detail`, where a detail names configured state such as the image id and the SSH key name. The Overview lists those item rows and the Logs view prints the whole snapshot as raw JSON, so a non-admin user reads the same prerequisite report an admin does. The Logs view also shows the control plane's recent log lines in an admin-only section (`GET /api/logs`); that view is an in-memory buffer, so it is empty when the control plane restarts.
The report's `launch` item reads `launch preconditions satisfied` when a launch would go ahead, and otherwise carries the first check that refuses one — a `web.publicOrigin` served in the open without TLS (`settings.web.publicOrigin is not an https URL; set the public origin in the admin UI, because the session cookie's Secure flag and the Tela links are built from it`), a stored `tela.loraUrl` link that does not parse (`settings.tela.loraUrl <reason>`), stored `tela.steps` beside `tela.sigmaKnots` (`settings.tela.steps and settings.tela.sigmaKnots must not both be set`), or an engine image reference that is not digest-pinned — which is the same reason a refused launch records on the instance.

## Dashboard readings that are not faults

- **The token prerequisite row reads `token validated`.** Massed's `POST /account/token/validation` answers only whether the account token is accepted and reports no scope, so the row states exactly that verdict: an earlier scope reading beside it was deleted because Massed never reports a scope, and the row would otherwise assert something the vendor does not answer. A token Massed rejects reads `token rejected by Massed`, and a probe whose read fails carries that failure's own message instead.
- **The SSH-key prerequisite row reads `SSH key not registered in Massed: tela control`.** Nothing is misconfigured: the control plane generates its own key on the first boot and registers it with Massed under that name, so this row reports a registration that has not happened — a token that may not register keys answers `403`, the row and a refused launch carry the vendor's reason beside that name, and the log carries the same reason — and the next settings write, secret change, prerequisite re-check, or control-plane restart retries the registration with the same key. The row reads `Massed holds a different key under that name` followed by the name this deployment registers — `tela control`, or `tela control <suffix>` where `CONTROL_SSH_KEY_SUFFIX` is set — when Massed holds a different key under that name, or lists that name without a public key to compare against the one the control plane holds: the control plane leaves the vendor's entry untouched and does not attach a key it does not hold, so every launch refuses instead of booting a paid instance it could not reach over SSH until you delete the vendor's entry under that name in the Massed console and let the next settings write, secret change, prerequisite re-check, or control-plane restart register the control plane's own key. A second deployment sharing the account with production — a local test deployment beside it — reads the mismatch row for a different reason: the account holds one entry under `tela control` and only one deployment can own it, so the second deployment sets `CONTROL_SSH_KEY_SUFFIX` to a suffix of its own and registers `tela control <suffix>` instead. A row that says the stored key was not generated by this control plane means a key of your own is stored and still needs its Massed name in `massed.extraSshKeyName`; with a key of your own stored whose public half the control plane can derive, the row reads `Massed holds a different key under that name` under a name Massed holds another key under, so pick the account key whose public half is that stored key; a stored key the control plane cannot express as an `ssh-ed25519` line — a standard OpenSSH-container paste, which is `ssh-keygen`'s default output — has no public line to compare, so the name it is given in `massed.extraSshKeyName` is attached as it is, with the operator left to confirm that the Massed entry under that name is that key. "Massed key, runtime settings, and secrets" covers both.
- **The `launch` prerequisite row names a `web.publicOrigin` served in the open without TLS.** Nothing on the instance calls the control plane, so the origin no longer has to be reachable from anywhere but the browser; what it still decides is the session cookie's `Secure` flag and the Tela links the dashboard hands out, so an origin on a public address must be https. An origin served over loopback on plain http is accepted, which is what lets a control plane on a workstation (`http://localhost:8080`) launch and operate an instance with no TLS proxy in front of it: the shipped `http://localhost` placeholder and any other loopback origin clear the precondition, and a launch goes ahead. The row reads `launch preconditions satisfied` once the origin is https or a loopback http origin, any stored Hugging Face LoRA link parses, no stored `tela.steps` sits beside `tela.sigmaKnots`, and the pinned engine image reference is digest-pinned.
- **The Balance row shows a reason instead of an amount.** The balance is Massed's `balanceCents` from `GET /account/billing` — the same answer also carries a dollar-formatted `balance` string of that amount, which the control plane does not read — and a read that cannot fill it in answers as unavailable with the reason: the payload's own `balanceError` when the account balance could not be read, the missing "View billing" permission when Massed answers `403`, or the transport or decode failure when the read itself fails. A `GET /api/instance/balance` that fails outright, a `500` or an unreachable server, still leaves the Balance and Session spend rows in place with that failure as their reason, so neither row silently disappears. An unknown balance is never shown as `$0.00`, and the Session spend row beside it is computed locally from the instance record rather than reported by Massed.
- **The first page load logs a `401` from `GET /api/auth/session`.** That route needs a session cookie, so before sign-in it answers `401 unauthorized` and the browser logs the failed request; the page reads any non-OK answer from it as "no session" and shows the sign-in form, which makes the 401 the expected answer on a first visit. Until that read answers, the page shows a session-check line rather than the sign-in card, so a session that is already signed in never flashes the sign-in form on its way in.
- **The Queue view's head names whose work its count spans.** The count is `queueDepth` from `GET /api/status?host=skip`, which the `depth` a `queue.updated` event carries replaces as the queue changes. Both span every user's jobs, while the table below the head lists the viewer's own jobs for a member and every user's for an admin, so the head reads `3 jobs queued across all users` instead of a bare count that reads as the rows shown. A head with no count yet stays blank, and a read that fails leaves the last count it was given there and names the failure on the Queue view's error line.
- **A region shows a state only once a read has answered it.** The Admin view's Secrets rows ship `unread` and return to it when the secrets read fails, with that failure on the Secrets card's own line, so a pending or failed read never reads as `not set`; the Tela link view holds its loading line rather than a Status row and offers no link action until its first read answers, so a user who does hold a link never reads `none`; and the Overview's Launch, Restart, and Terminate buttons appear only once the instance read answers, so a live instance never shows a Launch button the page then takes away. Each failure names itself in the region that asked for it: the secrets read on the Secrets card, the Tela link read on the Tela link view, and the jobs listing the Logs view reads for its job selector on the job log card.
- **The Admin re-check result names each failing check on its own row.** A re-check that answers `some checks failed` lists every failing check beneath that verdict, one row per check, labelled with the check's own name — `token`, `product`, `image`, `ssh-key`, `launch` — and carrying that check's own reason: an `ssh-key` row reading `Massed holds a different key under that name: tela control` and a `launch` row reading `settings.web.publicOrigin is not an https URL; set the public origin in the admin UI, because the session cookie's Secure flag and the Tela links are built from it` each need their own fix. The Overview's Prerequisites card lists the same checks the same way.

A launch is refused, with its reason shown on the dashboard, while `web.publicOrigin` names a public address without https, a stored `tela.loraUrl` link does not parse, stored `tela.steps` sits beside `tela.sigmaKnots`, or the pinned engine image reference is not digest-pinned.
The web UI keeps an error visible until the Dismiss button beside it is pressed, the session ends, or a retry of the action that wrote it comes back without an error of its own: switching views leaves the line standing, while the Overview's Refresh clears `dashboardError` and `instanceError`, the Admin Reload clears `settingsError`, `secretsError`, `sshKeysError`, and `telaLinksError`, the Tela link Reload clears `telaLinkError`, and reopening the Logs view clears `controlLogError` once its log read has come back.
Ending a session — signing out, or a session that expired — closes the event stream and clears every region, credential field, unsent input, error line, revealed link, and loaded answer the page was holding, so the account that signs in next starts on an empty Overview instead of inheriting the previous account's rows, credentials, and half-typed settings.

## Massed key, runtime settings, and secrets

The control plane configures no SSH key of yours. On a boot where `/secrets` holds no `ssh_key`, it generates an ed25519 key pair, writes the PKCS#8 private PEM to `ssh_key` (mode `0600`), and registers the public half with Massed under the control-plane key name (`controlConstants.massed.controlKeyName` in `control/src/constants.ts`, which is `tela control` on a deployment with no suffix; `controlKeyNameForSuffix` in `control/src/provisioner/control-key.ts` composes and validates the name that replaces it at boot).
`CONTROL_SSH_KEY_SUFFIX` appends a space and the operator's suffix to that name, so a deployment that sets it registers `tela control <suffix>`; unset or empty, the name is `tela control` and a deployment that already registered its key under that name keeps matching it with nothing to delete at the vendor. A suffix Massed's key-name rule cannot accept, or one of only spaces, stops the container at startup with the reason it was refused instead of reaching the vendor.
Every later boot finds that same key, reuses it, and registers nothing more, so control-plane restarts never pile up keys in the Massed account; a registration that failed on an earlier boot is retried with the same stored key on the next settings write, secret change, prerequisite re-check, or control-plane restart rather than a new one.
A suffix set or changed after the key was registered registers that same stored key under the new name on the next boot or re-check and leaves the entry under the previous name in the Massed account, where it is yours to delete; nothing is regenerated, and the ownership marker records no key name, so a suffix change neither loses the stored key nor claims a key of yours.
A launch attaches the control-plane key's name — `tela control`, or `tela control <suffix>` where `CONTROL_SSH_KEY_SUFFIX` is set — which is what lets the control plane run its host scripts and its tunnel over SSH with no user setup at all.
The suffix belongs to that key alone: a key of your own named in `massed.extraSshKeyName` is attached under the name you gave it at Massed, never suffixed.
The kv row `control.ssh-key-public-line` in `control.sqlite` holds the public line of the key the control plane generated, which is how a later boot tells its own key from one an operator pasted: a stored `ssh_key` the control plane did not generate — a key pasted before this behavior, or one in a format it cannot read — is left exactly as it is and is never registered or overwritten.
Deleting the `sshPrivateKey` secret with `DELETE /api/settings/secrets/sshPrivateKey` (admin session cookie plus the `x-control-csrf: 1` header) empties that marker with it, so the control plane never claims ownership of a key it no longer holds, and the re-check that delete starts generates a fresh pair and tries to register it under the control-plane key name: an entry the vendor already holds under that name is not this new key, so the registration logs the collision, the SSH-key prerequisite row reads `Massed holds a different key under that name` followed by the name this deployment registers (`tela control` on a deployment with no suffix), and launches refuse until the vendor's entry under that name is deleted in the Massed console and the next re-check registers the new key.
The ownership marker is a `kv` row in `control.sqlite` on the `control-data` volume while the key itself is the `ssh_key` file on `control-secrets`, so recreating `control-data` while `control-secrets` survives leaves the stored key with no marker: the control plane then reads the key it generated as one an operator supplied, registers nothing, and refuses every launch until you either set `massed.extraSshKeyName` to that key's Massed name or delete the `sshPrivateKey` secret with `DELETE /api/settings/secrets/sshPrivateKey` so the re-check that delete starts generates and registers a fresh pair.

Your own SSH key is optional and is for reaching the instance yourself when you need to troubleshoot.
Register it in the Massed console or with `POST https://vm.massedcompute.com/api/v1/ssh-keys` as `{name, publicKey}` using the account token as `Authorization: Bearer <token>`, pick it in Admin -> Runtime from the "SSH key to attach to every instance" dropdown, which sets `massed.extraSshKeyName` to that key's `name`, and every launch attaches it beside the control plane's key.
A stored key of your own needs that setting: the control plane attaches no key it cannot name, so the SSH-key prerequisite row reports a stored key it did not generate until `massed.extraSshKeyName` names it.

The Admin view edits the nine runtime settings, which live in SQLite:

| Setting | Meaning |
| --- | --- |
| `web.publicOrigin` | The exact external HTTPS origin. |
| `massed.extraSshKeyName` | Optional. The Massed name of your own SSH key to attach to every instance, chosen in Admin -> Runtime from the account's registered keys; the empty "attach no extra key" choice attaches none. |
| `tela.loraUrl` | Optional. The Hugging Face LoRA link in Admin -> Runtime; default `null`, which runs the engine on its base checkpoint with no LoRA. |
| `tela.loraStrength` | The LoRA strength in Admin -> Runtime; default `1.0`. |
| `tela.sampler` | Optional. The sampler in Admin -> Runtime, letters, digits, dots, dashes, and underscores: upstream's ten samplers are `lcm`, `euler`, `piflow`, `res_2s`, `euler_ancestral`, `res_multistep`, `dpmpp_2m`, `dpmpp_2m_sde`, `er_sde`, and `dpmpp_3m_sde`; default `lcm`, and blank omits `--sampler`. |
| `tela.sigmaKnots` | Optional. The comma-separated sigma schedule in Admin -> Runtime, at least two finite numbers; default `1.0,0.972973,0.923077,0.8,0.571429,0.333333,0.0`, and blank omits `--knots`. |
| `tela.steps` | Optional. The step count in Admin -> Runtime, a positive whole number; default `null`, which omits `--steps`, and it cannot be set beside `tela.sigmaKnots`. |
| `tela.shift` | Optional. The shift in Admin -> Runtime in upstream's `--shift <video/audio>` form, two finite numbers above zero separated by `/` such as `12/3`; default `null`, which omits `--shift`. |
| `tela.cfg` | Optional. The CFG scale in Admin -> Runtime, a finite number above zero, where upstream's own default for the flag is `1.0`; default `null`, which omits `--cfg`. A cfg above `1.0` requires a non-empty negative prompt: upstream refuses a render whose request carries none, and neither the launch command nor the façade supplies a `--prompt-neg` default, so the client must send it. |

`tela.loraStrength`, `tela.sampler`, `tela.sigmaKnots`, `tela.steps`, `tela.shift`, and `tela.cfg` apply only while `tela.loraUrl` is set: a blank link starts the engine with none of `--lora`, `--sampler`, `--knots`, `--steps`, `--shift`, or `--cfg`, so in the default deployment, where no link is set, changing them does nothing until a link is saved.
A blank `tela.sampler` or `tela.sigmaKnots` is stored as `null` and omits that flag instead of passing an empty value, while `tela.steps`, `tela.shift`, and `tela.cfg` refuse blank text, so clearing one of those three over the API sends `null`, and an omitted key keeps the stored value; `tela.steps` and `tela.sigmaKnots` cannot both be set because upstream reads `--knots` and `--steps` as mutually exclusive with the last flag winning, and `host/env.sh` refuses a launch that sets both whether or not a link is set.
Those shipped defaults — strength `1.0`, sampler `lcm`, and sigma schedule `1.0,0.972973,0.923077,0.8,0.571429,0.333333,0.0` — are Pika Flex's published recipe, so a Pika Flex deployment needs only its Hugging Face LoRA link saved in Admin -> Runtime.
The LoRA placement is not a setting: `host/env.sh` passes `fold` (`TELA_LORA_MODE`), the placement mode the instance's INT8 `minimax_h3_ref2va_pruned_int8_convrot.safetensors` checkpoint runs, while NVFP4 weights are the ones that need `branch`.
Choose a LoRA's engine settings from the LoRA's own recipe: upstream's distiller table lists the values for Pika Flex, AnyFlow 2.0, LightX2V, and Viggle, and the LoRA author's model card or workflow JSON carries the values for any other LoRA.
Never reuse Pika Flex's sigma schedule with a different LoRA, and never stack two distilled LoRAs.
For a non-distilled style or realism LoRA, keep its Hugging Face link set — a blank link starts the engine with none of the tuning flags, so this recipe cannot be used without a link — leave the sigma schedule blank, and use sampler `euler` with 25–32 steps and cfg 1.0–5.0 on the base checkpoint.
The `tela` settings reach the engine through the environment of the launch command that starts the instance's payload, so a saved change applies to a new launch and not to an instance already running: a Massed restart re-runs that launch-time startup command and keeps `/scratch`, so the engine comes back on the launch-time link, strength, sampler, sigma schedule, steps, shift, and cfg while the settings page reports the saved ones.
Applying a saved `tela` setting therefore means terminating the instance and launching again.
The launch image is not one of them: the `imageId` and `imageName` settings an earlier build offered named Massed's own boot image for the GPU instance — the vendor's VM image id and its name, not a Docker image, so neither the control image this repository builds nor the Tela engine image was ever set there — and `control/src/constants.ts` pins Massed's image id 184 ("Ubuntu Server 24.04 w/ Drivers") instead, so every launch uses it and changing it means editing that constant and re-deploying the control plane.
Massed's plain Ubuntu 24.04 base image is the other 24.04 choice and would not do: `host/bootstrap.sh` fails preflight with `nvidia-smi not found` on an instance without the driver, and the payload installs only the NVIDIA container toolkit for Docker and never a driver, so the image has to carry one.
The image prerequisite row reports that built-in id, and a `runtime.settings` row stored by an earlier build keeps working: its image keys and any stored `massed.sshKeyName` are simply dropped when the document is re-validated, so a deployment that stored `massed.sshKeyName` sets that key's Massed name in `massed.extraSshKeyName` instead to keep attaching it.

`GET https://vm.massedcompute.com/api/v1/ssh-keys` with the account token as `Authorization: Bearer <token>` lists the registered keys with their `name` and `public_key`, and that listing is what every key name is checked against: a launch attaches the control plane's own name plus `massed.extraSshKeyName` only when Massed lists each of them, and attaches a name only when the listing's `public_key` for it matches the public line derived from the stored private key: the control-plane name against the line the control plane generated, and, while the stored key is your own, every name it attaches against the line derived from that key. An entry holding another key therefore refuses rather than attaches, and the SSH-key prerequisite row reports whichever name the listing is missing or holds another key under. A stored key this build cannot express as an `ssh-ed25519` line has no line to compare, so the name you gave it in `massed.extraSshKeyName` is attached as it is.
The Admin view's SSH-key dropdown offers that same listing through `GET /api/settings/ssh-keys`, and a read that fails leaves the saved name as the only key on offer, shown by its plain name rather than as unregistered, with a line saying the listing could not be read.

The three secrets are `massedToken`, `sshPrivateKey`, and `hfToken` (`PUT /api/settings/secrets/{name}`), stored as mode-`0600` files under `/secrets`; the Admin view's Secrets table carries `massedToken` and `hfToken` only, while `sshPrivateKey` is written by the control plane itself and is set or cleared over the API with `PUT` and `DELETE /api/settings/secrets/sshPrivateKey`, so it has no row there, and a pasted value must be PEM/OpenSSH private-key text (a `.ppk` or any other format is refused when it is saved).
The service reads them at use time and never writes them to the database or the logs: the only response that carries any of the three is the launch hand-off `GET /host/secrets`, which hands the instance `HF_TOKEN` for its model download and `TELA_API_KEY` for its engine.
The per-launch engine key it generates for the instance (`TELA_API_KEY`) is not one of the three; the service keeps it under `control.tela-api-key.<session-id>` in the `kv` table of `control.sqlite` so a restarted control plane can still reach the instance it launched.
That `kv` table also holds the runtime settings (`runtime.settings`), the control plane's own session id (`control.session-id`), and the public line of the SSH key it generated (`control.ssh-key-public-line`), which deleting the `ssh_key` secret empties along with the key.
`POST /api/prerequisites` (Admin -> "Re-check prerequisites") re-runs the token, product, image, SSH-key, and launch probe; the probe also re-runs automatically after any settings or secret write, and the next `GET /api/status` waits for the probe that write started so the dashboard rows show the new settings instead of the report the write invalidated. The Overview's Refresh button runs that same re-check before it reloads the instance and status reads, and keeps the button disabled with a spinner until the re-check and that reload settle; the re-check is admin-only, so a member's Refresh reloads the instance and status reads alone.

## Tela links

A Tela link is one user's credential for the façade: `https://<secret>@<host>/tela`, and the same secret is the bearer secret for `/tela/*`.
Only a SHA-256 hash is stored in `users.tela_secret_hash`, so a link cannot be recovered after the response that minted it.

- An admin mints or rotates another user's link in Admin -> Users, which also lists every user with their role and whether they are disabled, or with `POST /api/users/{id}/tela-secret`, which returns `201` with the link; the freshly minted link shows in that user's row beside a Copy button, and a link minted earlier shows only that it exists.
- Any signed-in user manages their own link in the Tela link view: the view reports whether the user holds a link and when it was created, from `GET /api/users/me/tela-secret`, whose answer carries neither the secret nor its hash, and its Reload re-reads that response.
- The view holds Reload and two link actions: one reads Mint link while the user holds none and Rotate link once they hold one, minting with `POST /api/users/me/tela-secret` and answering `201` with the link, and it appears only once the view's first read has answered; the other, Revoke link, appears only while a link exists and clears it with `DELETE /api/users/me/tela-secret`; an admin revokes another user's link with `DELETE /api/users/{id}/tela-secret`. Copy is not a control of the view itself: it sits beside the revealed link in the readonly field a mint in this session fills, so it appears only while that link is on screen.
- A minted link appears in the page that minted it and nowhere else, because a mint's `201` body is the only response that ever carries a secret: the view reveals the new link in a `readonly` field beside a Copy button, and that link stays in the page's memory only — never in browser storage — until the session ends, a later read reports a different creation time (a rotation performed elsewhere), or a later read reports no link at all (a revocation performed elsewhere). Both mint routes answer `201` with the link's `telaSecretCreatedAt` beside the link, so the page holds the creation time the revealed secret belongs to and drops it on a later read that reports another value or none. The mint response carries `cache-control: no-store`, so no cache holds the live secret, and the `GET /api/users/me/tela-secret` read that reports the link's creation time carries the same header, so a cached answer cannot keep a link state on the page that a rotation or revocation elsewhere has already changed.
- Rotating or revoking invalidates the previous secret at once, and disabling or deleting a user clears their secret, so re-enabling that user needs a new link. A password reset through `POST /api/users/{id}/password` clears the secret too, because the link authenticates without a session, so the user needs a new link after one.

## Irreversible steps

- **Moving the engine digest changes every later instance boot.** Each instance pulls the digest-pinned `TELA_IMAGE` from `ghcr.io/micahzoltu/tela` at boot, so an instance already running keeps the image it pulled, and rolling the digest back means restoring the previous reference in `host/env.sh` and `controlConstants.host.telaImage` and redeploying the control plane.
- **A migration runs on start.** A new image migrates `control.sqlite` in place, migrations are immutable, and there is no down migration; back up the database before deploying if you may need the old one.
- **Terminating the instance destroys everything on it.** `POST /api/instance/terminate` waits for the in-flight job — up to `provision.teardownTimeoutSec` (600 s in `control/src/constants.ts`) — tears the host down, and terminates; queued jobs stay queued for the next instance, media already collected under `/data/outputs` survives, and anything uncollected does not.
- **A record whose vendor instance was torn down is not restartable.** A record left in `error` with a termination time keeps the vendor id it had, so the dashboard offers Launch for it instead of Restart and Terminate, and `POST /api/instance/restart` answers `409` with its reason rather than asking Massed about an instance that is gone.
- **Revoking a Tela link cannot be undone.** Mint a new link instead.
- **Booting an instance re-downloads the model weights.** The engine is unavailable until that finishes, and two timeouts bound the boot: on the instance, `wait_healthy` in `host/bootstrap.sh` gives the engine `HEALTH_TIMEOUT_SEC` (1200 s in `host/env.sh`) after the model fetch and fails the step when it runs out; on the control plane, `provision.bootTimeoutSec` (2400 s in `control/src/constants.ts`, set from a measured cold boot of 371 s from launch to ready, 310 s of it the ~70.8 GB fetch of all seven files, but held above the host's own ~1570 s ceiling — that fetch plus its 1200 s `HEALTH_TIMEOUT_SEC` plus about 60 s of preflight and docker — so 2400 s leaves real headroom over both) bounds each wait for Massed to report the instance booted and for the host to report ready, and `provision.sshTimeoutSec` (300 s) bounds each SSH reachability window. A wait that outlasts its window terminates the instance and marks the launch failed. Tunnel setup is attempted `TUNNEL_OPEN_ATTEMPTS` (3) times, `TUNNEL_RETRY_DELAY_MS` (5000 ms) apart, both in `control/src/provisioner/instance.ts`, and the instance is terminated with the launch marked failed when every attempt fails; that teardown is itself retried up to `DEFAULT_MAX_TEARDOWN_ATTEMPTS` (5) times, and a teardown that still fails leaves the record in `error` with no termination time, naming both failures and saying the vendor instance may still be live. The ssh control master a tunnel multiplexes over is checked `MASTER_CHECK_ATTEMPTS` (60) times, `MASTER_CHECK_INTERVAL_MS` (500 ms) apart, both in `control/src/remote/tunnel.ts`, so the wait runs at least 30 s — longer than `ssh.connectTimeoutSec` (20 s in `control/src/constants.ts`) — and a connection that genuinely fails arrives as ssh's own stderr in the launch's error instead of a bare master-check timeout.
