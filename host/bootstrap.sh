#!/usr/bin/env bash
set -euo pipefail

EXIT_USAGE=2
EXIT_PREFLIGHT=10
EXIT_SECRETS=30
EXIT_IMAGE=40
EXIT_CONTAINERS=50
EXIT_MODELS=60
EXIT_READINESS=70

HOST_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if ! source "$HOST_ROOT/env.sh" 2>/dev/null; then
	printf 'usage: cannot load %s/env.sh\n' "$HOST_ROOT" >&2
	exit "$EXIT_USAGE"
fi
source "$HOST_ROOT/state.sh"
source "$HOST_ROOT/disk.sh"
source "$HOST_ROOT/health.sh"
source "$HOST_ROOT/containers.sh"

if [ -z "$WORK_DIR" ] || [ "${WORK_DIR#/}" = "$WORK_DIR" ]; then
	printf 'usage: WORK_DIR must be an absolute path (got: %s)\n' "$WORK_DIR" >&2
	exit "$EXIT_USAGE"
fi

# Explains why a root payload has no login-user owner to switch to: the login user resolved to root, or no non-root login user was found, or its owner cannot be resolved.
missing_login_user_reason() {
	local user
	user="$(login_user_name)"
	if [ "${HOST_LOGIN_USER:-}" = "root" ]; then
		printf 'login user is root'
		return 0
	fi
	if [ -z "$user" ]; then
		printf 'no non-root login user found'
		return 0
	fi
	printf 'cannot resolve the owner of login user %s' "$user"
}

# The startup command that starts this payload may run as root while the control plane SSHes in as the instance's login user, so the payload re-runs itself once as that user, which leaves the payload and every later SSH-invoked script working as one owner. A switch that cannot start leaves this process as root, which can still finish the boot; login_user_owner refuses a second switch.
reexec_as_login_user() {
	local owner login_user assignments=() name status=0
	owner="$(login_user_owner)"
	if [ -z "$owner" ]; then
		if [ "$(id -u)" -eq 0 ]; then
			printf 'bootstrap: %s; staying root, so the control plane login user cannot read %s over SSH\n' "$(missing_login_user_reason)" "$STATE_FILE" >&2
		fi
		return 0
	fi
	login_user="$(login_user_name)"
	if [ -z "$login_user" ]; then
		return 0
	fi
	if ! command -v sudo >/dev/null 2>&1; then
		return 1
	fi
	# One probe tests both that sudo accepts the switch and that the login user can read the payload, because a payload it cannot read would abort the boot instead of reaching this fallback.
	if ! sudo -n -u "$login_user" test -r "$HOST_ROOT/bootstrap.sh" >/dev/null 2>&1; then
		return 1
	fi
	# sudo resets the environment it hands the command, and this payload reads every injected variable by name, so each one travels by value on the env command line; HOST_LOGIN_USER carries the account this process resolved, which the re-run needs to name in its own diagnostics.
	for name in "${HOST_INJECTED_NAMES[@]}"; do
		if [ -n "${!name:-}" ]; then
			assignments+=("$name=${!name}")
		fi
	done
	assignments+=("HOST_LOGIN_USER=$login_user")
	sudo -n -u "$login_user" env "${assignments[@]}" bash "$HOST_ROOT/bootstrap.sh" || status=$?
	exit "$status"
}

if ! reexec_as_login_user; then
	printf 'bootstrap: cannot run as login user %s; continuing as root\n' "$(login_user_name)" >&2
fi

HOST_PHASE=bootstrapping
HOST_READY=false
HOST_STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
HOST_UPDATED_AT="$HOST_STARTED_AT"
HOST_BOOTSTRAP_STEP=start
HOST_ERROR=""
SECRETS_FAILURE=""
PULL_FAILURE=""
MODELS_FAILURE=""
CONTAINERS_FAILURE=""

step() {
	HOST_BOOTSTRAP_STEP="$1"
	write_host_state "$STATE_FILE" || true
	signal_status
}

fail() {
	local code="$1" step_name="$2" message="$3"
	HOST_PHASE=failed
	HOST_READY=false
	HOST_BOOTSTRAP_STEP="$step_name"
	HOST_ERROR="$message"
	write_host_state "$STATE_FILE" || true
	signal_status
	printf 'bootstrap failed at %s: %s\n' "$step_name" "$message" >&2
	exit "$code"
}

# The work root sits directly under a root-owned /, so it is created through the privileged runner and handed to this user; everything below it is then created unprivileged, which keeps every later payload write root-free.
ensure_work_dirs() {
	if [ ! -d "$WORK_DIR" ] || [ ! -w "$WORK_DIR" ]; then
		privileged mkdir -p "$WORK_DIR" || return 1
		privileged chown "$(id -un):$(id -gn)" "$WORK_DIR" || return 1
	fi
	mkdir -p "$HOST_STATE_DIR" "$MODEL_DIR" "$SCRATCH_DIR"
}

# A payload that stayed root owns the state directory itself, while the control plane runs status.sh over SSH as the login user, which reads host.env and writes status.json here.
ensure_state_dir_owner() {
	local owner
	owner="$(login_user_owner)"
	if [ -z "$owner" ]; then
		if [ "$(id -u)" -eq 0 ]; then
			printf 'bootstrap: %s; leaving %s owned by root, which the control plane login user cannot write over SSH\n' "$(missing_login_user_reason)" "$HOST_STATE_DIR" >&2
		fi
		return 0
	fi
	chown "$owner" "$HOST_STATE_DIR" || return 1
	return 0
}

if ! ensure_work_dirs; then
	printf 'preflight: cannot create work directories under %s\n' "$WORK_DIR" >&2
	exit "$EXIT_PREFLIGHT"
fi

if ! ensure_state_dir_owner; then
	printf 'preflight: cannot hand %s to login user %s\n' "$HOST_STATE_DIR" "$(login_user_name)" >&2
	exit "$EXIT_PREFLIGHT"
fi

# Base-distro helper packages (ca-certificates, curl, gnupg, jq, python3-venv) are installed unpinned: Ubuntu removes superseded versions from the archive, so an exact pin would break the next time a security update lands.
ensure_pkg() {
	local pkg="$1" cmd="${2:-$1}"
	if command -v "$cmd" >/dev/null 2>&1; then
		return 0
	fi
	privileged apt-get update || return 1
	privileged apt-get install -y "$pkg" || return 1
}

# Sourcing /etc/os-release is the only way to learn the release; it is read once here and reused for both the apt codename and the Docker package version suffix.
os_release_values() {
	local values version_id codename
	values="$(. /etc/os-release 2>/dev/null && printf '%s %s' "${VERSION_ID:-}" "${VERSION_CODENAME:-}")" || return 1
	version_id="${values%% *}"
	codename="${values#* }"
	if [ -z "$version_id" ] || [ -z "$codename" ] || [ "$codename" = "$values" ]; then
		return 1
	fi
	printf '%s %s' "$version_id" "$codename"
}

# Docker publishes each package per Ubuntu release, so the pinned version is combined with the release suffix of the machine bootstrap runs on.
ubuntu_apt_suffix() {
	local version_id="$1" codename="$2"
	printf '~ubuntu.%s~%s' "$version_id" "$codename"
}

install_docker() {
	privileged apt-get update || return 1
	privileged apt-get install -y ca-certificates curl gnupg || return 1
	privileged install -m 0755 -d /etc/apt/keyrings || return 1
	if [ ! -f /etc/apt/keyrings/docker.gpg ]; then
		curl -fsSL https://download.docker.com/linux/ubuntu/gpg | privileged gpg --dearmor -o /etc/apt/keyrings/docker.gpg || return 1
	fi
	local arch codename suffix values version_id
	arch="$(dpkg --print-architecture)" || return 1
	values="$(os_release_values)" || return 1
	version_id="${values%% *}"
	codename="${values#* }"
	printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu %s stable\n' "$arch" "$codename" | privileged tee /etc/apt/sources.list.d/docker.list >/dev/null || return 1
	privileged apt-get update || return 1
	suffix="$(ubuntu_apt_suffix "$version_id" "$codename")"
	privileged apt-get install -y \
		"docker-ce=${DOCKER_CE_VERSION}${suffix}" \
		"docker-ce-cli=${DOCKER_CE_CLI_VERSION}${suffix}" \
		"containerd.io=${CONTAINERD_VERSION}${suffix}" \
		"docker-buildx-plugin=${DOCKER_BUILDX_VERSION}${suffix}" \
		"docker-compose-plugin=${DOCKER_COMPOSE_VERSION}${suffix}" || return 1
	return 0
}

ensure_docker_daemon() {
	if docker_cmd info >/dev/null 2>&1; then
		return 0
	fi
	privileged systemctl start docker >/dev/null 2>&1 || true
	# Installing docker or starting its daemon changes whether this user reaches the socket at all, so the runner is chosen again before the next probe.
	HOST_DOCKER_VIA="$(docker_runner)"
	if docker_cmd info >/dev/null 2>&1; then
		return 0
	fi
	return 1
}

configure_docker_data_root() {
	local current daemon merged
	current="$(docker_cmd info -f '{{.DockerRootDir}}' 2>/dev/null || true)"
	if [ "$current" = "$WORK_DIR/docker" ]; then
		return 0
	fi
	mkdir -p "$WORK_DIR/docker" || return 1
	ensure_pkg jq || return 1
	daemon=/etc/docker/daemon.json
	merged="$(mktemp)" || return 1
	if privileged test -f "$daemon"; then
		privileged cat "$daemon" >"$merged" 2>/dev/null || printf '{}' >"$merged"
	else
		printf '{}' >"$merged"
	fi
	if [ ! -s "$merged" ]; then
		printf '{}' >"$merged"
	fi
	if ! jq --arg root "$WORK_DIR/docker" '. + {"data-root": $root}' "$merged" >"$merged.new"; then
		rm -f "$merged" "$merged.new"
		return 1
	fi
	if ! privileged install -m 0644 "$merged.new" "$daemon"; then
		rm -f "$merged" "$merged.new"
		return 1
	fi
	rm -f "$merged" "$merged.new"
	privileged systemctl restart docker || return 1
	return 0
}

install_nvidia_toolkit() {
	curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey | privileged gpg --dearmor -o /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg || return 1
	curl -fsSL https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list | sed 's#deb https://#deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg] https://#g' | privileged tee /etc/apt/sources.list.d/nvidia-container-toolkit.list >/dev/null || return 1
	privileged apt-get update || return 1
	privileged apt-get install -y "nvidia-container-toolkit=${NVIDIA_CONTAINER_TOOLKIT_VERSION}" || return 1
	return 0
}

configure_nvidia_runtime() {
	command -v nvidia-ctk >/dev/null 2>&1 || return 1
	privileged nvidia-ctk runtime configure --runtime=docker || return 1
	privileged systemctl restart docker || return 1
	return 0
}

harden_ssh() {
	# Massed leaves SSH password authentication enabled and returns the password through the API, so disable password logins once an authorized key is installed; skip when no key is present so a missing key cannot lock the control plane out.
	# The drop-in is named to sort before Massed's 50-cloud-init.conf because sshd_config keeps the first value it sees for a keyword.
	local dir key_found=false
	for dir in /root/.ssh /home/*/.ssh; do
		if [ -s "$dir/authorized_keys" ]; then
			key_found=true
			break
		fi
	done
	if [ "$key_found" != true ]; then
		return 0
	fi
	local conf=/etc/ssh/sshd_config.d/00-key-only.conf
	privileged mkdir -p /etc/ssh/sshd_config.d || return 1
	printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\n' | privileged tee "$conf" >/dev/null || return 1
	if ! privileged sshd -t 2>/dev/null; then
		privileged rm -f "$conf"
		return 1
	fi
	privileged systemctl reload ssh 2>/dev/null || privileged systemctl reload sshd 2>/dev/null || true
	return 0
}

reachable() {
	local url="$1" code
	if [ -z "$url" ]; then
		return 1
	fi
	code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 10 "$url" 2>/dev/null || true)"
	if [ -n "$code" ] && [ "$code" != "000" ]; then
		return 0
	fi
	return 1
}

check_disk() {
	local code="$1" step_name="$2" measured free_gb
	measured="$(disk_space_gb "$WORK_DIR")"
	free_gb="${measured%% *}"
	if [ "${free_gb:-0}" -lt "$MIN_FREE_GB" ]; then
		fail "$code" "$step_name" "insufficient local disk: ${free_gb:-0} GiB < ${MIN_FREE_GB} GiB"
	fi
}

# Ubuntu 24.04 marks the system interpreter externally managed (PEP 668), so `pip install --user` is refused; the CLI is installed into an isolated virtualenv instead, and a failed install is left to fail loudly.
ensure_hf_cli() {
	if [ -x "$HF_VENV_DIR/bin/hf" ]; then
		return 0
	fi
	if command -v hf >/dev/null 2>&1; then
		return 0
	fi
	command -v python3 >/dev/null 2>&1 || return 1
	# There is no python3-venv executable to test for, so its absence is detected by importing ensurepip.
	if ! python3 -c 'import ensurepip' >/dev/null 2>&1; then
		ensure_pkg python3-venv || return 1
	fi
	python3 -m venv "$HF_VENV_DIR" || return 1
	"$HF_VENV_DIR/bin/pip" install "huggingface_hub==${HUGGINGFACE_HUB_VERSION}" || return 1
	return 0
}

hf_cli() {
	if [ -x "$HF_VENV_DIR/bin/hf" ]; then
		"$HF_VENV_DIR/bin/hf" "$@"
	elif command -v hf >/dev/null 2>&1; then
		hf "$@"
	else
		return 1
	fi
}

# A loud fetch: every way it cannot deliver ends in a non-zero return with the reason in SECRETS_FAILURE, so the caller's fail names the real cause; curl's stderr is captured into a file the excerpt reads, while the response body that carries HF_TOKEN never leaves the resp variable.
load_launch_secrets() {
	local resp curl_error curl_status=0 errfile token key
	if [ -z "${HOST_LAUNCH_TOKEN:-}" ]; then
		SECRETS_FAILURE="HOST_LAUNCH_TOKEN is not set"
		return 1
	fi
	if [ -z "${CONTROL_URL:-}" ]; then
		SECRETS_FAILURE="CONTROL_URL is not set"
		return 1
	fi
	errfile="$(mktemp)" || {
		SECRETS_FAILURE="could not create a temporary file for curl's error output"
		return 1
	}
	resp="$(curl -fsSL --max-time 30 -H "Authorization: Bearer ${HOST_LAUNCH_TOKEN}" "$CONTROL_URL/host/secrets" 2>"$errfile")" || curl_status=$?
	curl_error="$(failure_excerpt "$(cat "$errfile" 2>/dev/null || true)")"
	rm -f "$errfile"
	if [ "$curl_status" -ne 0 ]; then
		if [ -n "$curl_error" ]; then
			SECRETS_FAILURE="request failed: ${curl_error}"
		else
			SECRETS_FAILURE="request failed with curl exit ${curl_status}"
		fi
		return 1
	fi
	if [ -z "$resp" ]; then
		SECRETS_FAILURE="response was empty"
		return 1
	fi
	token="$(printf '%s' "$resp" | sed -n 's/.*"HF_TOKEN"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
	if [ -n "$token" ]; then
		HF_TOKEN="$token"
		export HF_TOKEN
	fi
	key="$(printf '%s' "$resp" | sed -n 's/.*"TELA_API_KEY"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
	if [ -n "$key" ]; then
		TELA_API_KEY="$key"
		export TELA_API_KEY
	fi
	if [ -z "$token" ] && [ -z "$key" ]; then
		SECRETS_FAILURE="response included neither HF_TOKEN nor TELA_API_KEY"
		return 1
	fi
	return 0
}

# Docker's own pull output becomes the step's error message through the excerpt, which is scrubbed like the model paths because a registry or transport error can echo a credential, while the registry's own reason stays readable beside the public image reference.
pull_tela_image() {
	local output status=0 excerpt
	output="$(docker_cmd pull "$TELA_IMAGE" 2>&1)" || status=$?
	if [ "$status" -eq 0 ]; then
		return 0
	fi
	excerpt="$(failure_excerpt "$(scrub_hf_tokens "$output")")"
	if [ -z "$excerpt" ]; then
		excerpt="docker pull exited $status"
	fi
	PULL_FAILURE="$excerpt"
	return 1
}

fetch_hf_file() {
	local repo="$1" repo_path="$2" dest_path="$3" revision="${4:-}"
	local dest="$MODEL_DIR/$dest_path"
	# The repository, repository path, and revision the downloaded bytes came from are recorded beside them, so one destination holds two links' bytes only when the link that would fetch it is the one already there, and any change to the link downloads again.
	local identity="$repo|$repo_path|$revision"
	local marker="$dest.identity"
	local stage="$SCRATCH_DIR/fetch/$(basename "$repo_path").$$"
	local tmp="$dest.tmp.$$"
	if [ -s "$dest" ] && [ -f "$marker" ] && [ "$(cat "$marker")" = "$identity" ]; then
		return 0
	fi
	mkdir -p "$(dirname "$dest")" || return 1
	rm -rf "$stage"
	mkdir -p "$stage" || return 1
	local args=(download "$repo" "$repo_path" --local-dir "$stage")
	if [ -n "$revision" ]; then
		args+=(--revision "$revision")
	fi
	if ! hf_cli "${args[@]}"; then
		rm -rf "$stage"
		return 1
	fi
	if [ ! -s "$stage/$repo_path" ]; then
		rm -rf "$stage"
		return 1
	fi
	if ! mv -f "$stage/$repo_path" "$tmp"; then
		rm -f "$tmp"
		rm -rf "$stage"
		return 1
	fi
	if ! mv -f "$tmp" "$dest"; then
		rm -f "$tmp"
		rm -rf "$stage"
		return 1
	fi
	if ! printf '%s' "$identity" >"$marker"; then
		rm -rf "$stage"
		return 1
	fi
	rm -rf "$stage"
	return 0
}

fetch_hf_models() {
	local triple repo repo_path dest_path
	ensure_hf_cli || return 1
	for triple in "${TELA_HF_DOWNLOADS[@]}"; do
		IFS='|' read -r repo repo_path dest_path <<<"$triple"
		if [ -z "$repo" ] || [ -z "$repo_path" ] || [ -z "$dest_path" ]; then
			return 1
		fi
		fetch_hf_file "$repo" "$repo_path" "$dest_path" || return 1
	done
	return 0
}

# Instance stderr lands in the vendor console log the admin reads, and the HF CLI echoes the token it authenticated with, so every token-shaped run becomes a placeholder while the repository, revision, and exit status beside it stay readable.
# The configured tokens' shapes are constrained nowhere, so the scrub is the only gate and each configured one is replaced literally as well, by shell substitution rather than a sed pattern because a token's own characters would break a pattern built from it; the Tela API key joins the HF token here because the engine is started with it and a line of its log can echo it.
# The scrub runs before the excerpt is capped, because a cap cutting inside a token would leave a prefix of the credential standing.
scrub_hf_tokens() {
	local text="${1:-}" token
	for token in "${HF_TOKEN:-}" "${TELA_API_KEY:-}"; do
		if [ -n "$token" ]; then
			text="${text//"$token"/[redacted]}"
		fi
	done
	printf '%s' "$text" | sed -E 's/hf_[A-Za-z0-9_]+/[redacted]/g'
}

# The HF CLI's own output names the configured model repositories and files and can echo the HF token, while MODELS_FAILURE becomes HOST_ERROR and therefore lastError, which every signed-in member reads, so the detail stays on this instance's stderr for the admin and the step error carries only the exit status beside the step name the record already holds.
fetch_tela_models() {
	local output status=0 excerpt
	output="$(fetch_hf_models 2>&1)" || status=$?
	if [ "$status" -eq 0 ]; then
		return 0
	fi
	excerpt="$(failure_excerpt "$(scrub_hf_tokens "$output")")"
	if [ -n "$excerpt" ]; then
		printf 'bootstrap: model fetch failed with exit %s: %s\n' "$status" "$excerpt" >&2
	fi
	MODELS_FAILURE="model fetch failed with exit ${status}"
	return 1
}

# parse_tela_lora_download in host/env.sh refuses a quadruple whose destPath is not under loras/, so a stored link cannot place a downloaded file anywhere else under the models root.
fetch_hf_lora() {
	local fields_text fields repo repo_path dest_path revision
	if ! fields_text="$(parse_tela_lora_download)"; then
		return 1
	fi
	mapfile -t fields <<<"$fields_text"
	repo="${fields[0]}"
	repo_path="${fields[1]}"
	dest_path="${fields[2]}"
	revision="${fields[3]}"
	ensure_hf_cli || return 1
	fetch_hf_file "$repo" "$repo_path" "$dest_path" "$revision"
}

# The CLI's output names the configured repository and file and can echo the HF token, while MODELS_FAILURE becomes HOST_ERROR and therefore lastError, which every signed-in member reads, so the detail stays on this instance's stderr for the admin and the step error carries only the exit status; a blank quadruple downloads nothing so the engine runs on its base checkpoint.
fetch_tela_lora() {
	local output status=0 excerpt
	if [ -z "$TELA_LORA_DOWNLOAD" ]; then
		return 0
	fi
	output="$(fetch_hf_lora 2>&1)" || status=$?
	if [ "$status" -eq 0 ]; then
		return 0
	fi
	excerpt="$(failure_excerpt "$(scrub_hf_tokens "$output")")"
	if [ -n "$excerpt" ]; then
		printf 'bootstrap: lora fetch failed with exit %s: %s\n' "$status" "$excerpt" >&2
	fi
	MODELS_FAILURE="lora fetch failed with exit ${status}"
	return 1
}

# up.sh names a refused start on stderr and dumps the container log behind it, whose lines the engine started with the Tela API key can echo, while CONTAINERS_FAILURE becomes HOST_ERROR and therefore lastError, which every signed-in member reads, so the scrubbed detail stays on this instance's stderr for the admin and the step error carries only the exit status beside the step name the record already holds.
start_tela_container() {
	local output status=0 excerpt
	output="$(bash "$HOST_ROOT/up.sh" tela 2>&1)" || status=$?
	if [ "$status" -eq 0 ]; then
		return 0
	fi
	excerpt="$(failure_excerpt "$(scrub_hf_tokens "$output")")"
	if [ -n "$excerpt" ]; then
		printf 'bootstrap: container start failed with exit %s: %s\n' "$status" "$excerpt" >&2
	fi
	CONTAINERS_FAILURE="up.sh exited ${status}"
	return 1
}

wait_healthy() {
	local waited=0
	while [ "$waited" -lt "$HEALTH_TIMEOUT_SEC" ]; do
		if engine_health_ready; then
			return 0
		fi
		sleep 5
		waited=$((waited + 5))
	done
	return 1
}

step preflight

if [ -z "$HOST_SESSION_ID" ] || [ "$HOST_SESSION_ID" = unknown ]; then
	fail "$EXIT_PREFLIGHT" preflight "HOST_SESSION_ID is not set"
fi
if [ -z "$HOST_LAUNCH_TOKEN" ]; then
	fail "$EXIT_PREFLIGHT" preflight "HOST_LAUNCH_TOKEN is not set"
fi

if ! command -v nvidia-smi >/dev/null 2>&1; then
	fail "$EXIT_PREFLIGHT" preflight "nvidia-smi not found"
fi

GPU_COUNT="$(nvidia-smi --query-gpu=index --format=csv,noheader 2>/dev/null | grep -c . || true)"
if [ "${GPU_COUNT:-0}" -ne 1 ]; then
	fail "$EXIT_PREFLIGHT" preflight "expected exactly 1 GPU, found ${GPU_COUNT:-0}"
fi

GPU_NAME="$(nvidia-smi --id="$GPU_ID" --query-gpu=name --format=csv,noheader 2>/dev/null | sed 's/^ *//; s/ *$//')"
case "$GPU_NAME" in
*"PRO 6000"*) ;;
*) fail "$EXIT_PREFLIGHT" preflight "unexpected GPU: ${GPU_NAME:-none}" ;;
esac

GPU_TOTAL_MB="$(nvidia-smi --id="$GPU_ID" --query-gpu=memory.total --format=csv,noheader,nounits 2>/dev/null | tr -d ' ')"
if [ "${GPU_TOTAL_MB:-0}" -lt "$GPU_PREFLIGHT_MIN_TOTAL_MB" ]; then
	fail "$EXIT_PREFLIGHT" preflight "GPU VRAM too small: ${GPU_TOTAL_MB:-0} MiB"
fi

ensure_pkg curl || fail "$EXIT_PREFLIGHT" preflight "curl unavailable"

if ! command -v docker >/dev/null 2>&1; then
	install_docker || fail "$EXIT_PREFLIGHT" preflight "docker install failed"
fi
ensure_docker_daemon || fail "$EXIT_PREFLIGHT" preflight "docker daemon unreachable"
configure_docker_data_root || fail "$EXIT_PREFLIGHT" preflight "docker data-root configuration failed"
if ! docker_cmd info 2>/dev/null | grep -qi nvidia; then
	if ! command -v nvidia-ctk >/dev/null 2>&1; then
		install_nvidia_toolkit || fail "$EXIT_PREFLIGHT" preflight "nvidia container toolkit install failed"
	fi
	configure_nvidia_runtime || fail "$EXIT_PREFLIGHT" preflight "nvidia runtime configuration failed"
fi

check_disk "$EXIT_PREFLIGHT" preflight

reachable "$CONTROL_URL" || fail "$EXIT_PREFLIGHT" preflight "control plane unreachable: ${CONTROL_URL:-<unset>}"
IMAGE_REGISTRY="${TELA_IMAGE%%/*}"
reachable "https://$IMAGE_REGISTRY" || fail "$EXIT_PREFLIGHT" preflight "$IMAGE_REGISTRY unreachable"
reachable "https://huggingface.co" || fail "$EXIT_PREFLIGHT" preflight "huggingface.co unreachable"

step harden-ssh
harden_ssh || printf 'bootstrap: SSH password-auth hardening did not apply\n' >&2

step fetch-secrets

check_disk "$EXIT_SECRETS" fetch-secrets
if ! load_launch_secrets; then
	fail "$EXIT_SECRETS" fetch-secrets "launch secrets fetch failed: ${SECRETS_FAILURE}"
fi
if [ -z "$TELA_API_KEY" ]; then
	fail "$EXIT_SECRETS" fetch-secrets "launch secrets did not include TELA_API_KEY"
fi
write_host_state "$STATE_FILE" || true

step pull-image

check_disk "$EXIT_IMAGE" pull-image

if ! pull_tela_image; then
	fail "$EXIT_IMAGE" pull-image "image $TELA_IMAGE pull failed: ${PULL_FAILURE}"
fi
docker_cmd image inspect "$TELA_IMAGE" >/dev/null 2>&1 || fail "$EXIT_IMAGE" pull-image "image $TELA_IMAGE not present after pull"

check_disk "$EXIT_IMAGE" pull-image

step fetch-models

check_disk "$EXIT_MODELS" fetch-models
fetch_tela_models || fail "$EXIT_MODELS" fetch-models "${MODELS_FAILURE}"
fetch_tela_lora || fail "$EXIT_MODELS" fetch-models "model fetch failed: ${MODELS_FAILURE}"
check_disk "$EXIT_MODELS" fetch-models

step start-containers

if ! start_tela_container; then
	bash "$HOST_ROOT/down.sh" >/dev/null 2>&1 || true
	fail "$EXIT_CONTAINERS" start-containers "tela failed to start: ${CONTAINERS_FAILURE}"
fi

step wait-healthy

wait_healthy || fail "$EXIT_CONTAINERS" wait-healthy "tela not healthy within ${HEALTH_TIMEOUT_SEC}s"

step ready

HOST_PHASE=ready
HOST_READY=true
HOST_ERROR=""
write_host_state "$STATE_FILE" || true
signal_status

if [ ! -s "$STATUS_FILE" ] \
	|| ! grep -Fq "\"session_id\": \"$HOST_SESSION_ID\"" "$STATUS_FILE" \
	|| ! grep -Fq "\"updated_at\": \"$HOST_UPDATED_AT\"" "$STATUS_FILE" \
	|| ! grep -Eq '"phase"[[:space:]]*:[[:space:]]*"ready"' "$STATUS_FILE" \
	|| ! grep -Eq '"ready"[[:space:]]*:[[:space:]]*true' "$STATUS_FILE"; then
	fail "$EXIT_READINESS" ready "readiness status does not belong to this run and report phase ready"
fi

exit 0
