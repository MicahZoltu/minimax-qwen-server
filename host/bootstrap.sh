#!/usr/bin/env bash
set -euo pipefail

EXIT_USAGE=2
EXIT_PREFLIGHT=10
EXIT_VOLUME=20
EXIT_ARTIFACTS=30
EXIT_IMAGE=40
EXIT_CONTAINERS=50
EXIT_WARMUP=60
EXIT_READINESS=70

MODELS_ARCHIVE=models.tar

HOST_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if ! source "$HOST_ROOT/env.sh" 2>/dev/null; then
	printf 'usage: cannot load %s/env.sh\n' "$HOST_ROOT" >&2
	exit "$EXIT_USAGE"
fi

if [ -z "$WORK_DIR" ] || [ "${WORK_DIR#/}" = "$WORK_DIR" ]; then
	printf 'usage: WORK_DIR must be an absolute path (got: %s)\n' "$WORK_DIR" >&2
	exit "$EXIT_USAGE"
fi
if [ -z "$PERSISTENT_MOUNT" ] || [ "${PERSISTENT_MOUNT#/}" = "$PERSISTENT_MOUNT" ]; then
	printf 'usage: PERSISTENT_MOUNT must be an absolute path (got: %s)\n' "$PERSISTENT_MOUNT" >&2
	exit "$EXIT_USAGE"
fi

is_plain_filename() {
	local name="$1"
	[ -n "$name" ] || return 1
	case "$name" in
	.|..|*/*|*\\*|*..*) return 1 ;;
	esac
	return 0
}

require_plain_filename() {
	local name="$1" description="$2"
	if ! is_plain_filename "$name"; then
		printf 'usage: %s must be a plain filename (got: %s)\n' "$description" "$name" >&2
		return 1
	fi
	return 0
}

if ! require_plain_filename "$IMAGE_TARBALL" IMAGE_TARBALL \
	|| ! require_plain_filename "$COMFY_IMAGE_TARBALL" COMFY_IMAGE_TARBALL \
	|| ! require_plain_filename "$MODELS_ARCHIVE" MODELS_ARCHIVE; then
	exit "$EXIT_USAGE"
fi

STATE_FILE="$HOST_STATE_DIR/host.env"
STATUS_FILE="$HOST_STATE_DIR/status.json"

HOST_PHASE=bootstrapping
HOST_READY=false
HOST_STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
HOST_UPDATED_AT="$HOST_STARTED_AT"
HOST_BOOTSTRAP_STEP=start
HOST_ERROR=""
HOST_VOLUME_NAME="$VOLUME_NAME"
HOST_VOLUME_MOUNTED=false
HOST_VOLUME_POPULATED=false
HOST_VOLUME_SYNCED_AT=""
HOST_VOLUME_STATE=""
HOST_VOLUME_POPULATED_AT=""
HOST_VOLUME_POPULATE_STEP=""
HOST_VOLUME_POPULATE_INDEX=""
HOST_VOLUME_POPULATE_TOTAL=""
HOST_DEGRADED=false
HOST_BUSY=false

write_state() {
	HOST_UPDATED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
	local tmp="$STATE_FILE.tmp.$$"
	{
		printf 'HOST_PHASE=%q\n' "$HOST_PHASE"
		printf 'HOST_READY=%q\n' "$HOST_READY"
		printf 'HOST_SESSION_ID=%q\n' "$HOST_SESSION_ID"
		printf 'MODELS_SOURCE=%q\n' "$MODELS_SOURCE"
		printf 'IMAGE_SOURCE=%q\n' "$IMAGE_SOURCE"
		printf 'HOST_STARTED_AT=%q\n' "$HOST_STARTED_AT"
		printf 'HOST_UPDATED_AT=%q\n' "$HOST_UPDATED_AT"
		printf 'HOST_BOOTSTRAP_STEP=%q\n' "$HOST_BOOTSTRAP_STEP"
		printf 'HOST_ERROR=%q\n' "$HOST_ERROR"
		printf 'HOST_VOLUME_NAME=%q\n' "$HOST_VOLUME_NAME"
		printf 'HOST_VOLUME_MOUNTED=%q\n' "$HOST_VOLUME_MOUNTED"
		printf 'HOST_VOLUME_POPULATED=%q\n' "$HOST_VOLUME_POPULATED"
		printf 'HOST_VOLUME_SYNCED_AT=%q\n' "$HOST_VOLUME_SYNCED_AT"
		printf 'HOST_VOLUME_STATE=%q\n' "$HOST_VOLUME_STATE"
		printf 'HOST_VOLUME_POPULATED_AT=%q\n' "$HOST_VOLUME_POPULATED_AT"
		printf 'HOST_VOLUME_POPULATE_STEP=%q\n' "$HOST_VOLUME_POPULATE_STEP"
		printf 'HOST_VOLUME_POPULATE_INDEX=%q\n' "$HOST_VOLUME_POPULATE_INDEX"
		printf 'HOST_VOLUME_POPULATE_TOTAL=%q\n' "$HOST_VOLUME_POPULATE_TOTAL"
		printf 'HOST_DEGRADED=%q\n' "$HOST_DEGRADED"
		printf 'HOST_BUSY=%q\n' "$HOST_BUSY"
	} >"$tmp" 2>/dev/null || {
		rm -f "$tmp"
		return 1
	}
	mv -f "$tmp" "$STATE_FILE" 2>/dev/null || {
		rm -f "$tmp"
		return 1
	}
	return 0
}

signal_status() {
	local tmp="$STATUS_FILE.tmp.$$"
	rm -f "$STATUS_FILE" 2>/dev/null || true
	if bash "$HOST_ROOT/status.sh" --json >"$tmp" 2>/dev/null; then
		if [ -s "$tmp" ]; then
			mv -f "$tmp" "$STATUS_FILE" 2>/dev/null || rm -f "$tmp"
		else
			rm -f "$tmp"
		fi
	else
		rm -f "$tmp"
	fi
}

step() {
	HOST_BOOTSTRAP_STEP="$1"
	write_state || true
	signal_status
}

fail() {
	local code="$1" step_name="$2" message="$3"
	HOST_PHASE=failed
	HOST_READY=false
	HOST_BOOTSTRAP_STEP="$step_name"
	HOST_ERROR="$message"
	write_state || true
	signal_status
	printf 'bootstrap failed at %s: %s\n' "$step_name" "$message" >&2
	exit "$code"
}

if ! mkdir -p "$HOST_STATE_DIR" "$WORK_DIR" "$MODEL_DIR" "$IMAGE_DIR" \
	"$OUTPUT_DIR" "$LOG_DIR" "$SCRATCH_DIR" "$HF_HOME_DIR" "$TORCH_CACHE_DIR"; then
	printf 'preflight: cannot create work directories under %s\n' "$WORK_DIR" >&2
	exit "$EXIT_PREFLIGHT"
fi

# Base-distro helper packages (ca-certificates, curl, gnupg, jq, python3-venv, rsync) are installed unpinned: Ubuntu removes superseded versions from the archive, so an exact pin would break the next time a security update lands (docs/reproducibility.md "Host bootstrap pins").
ensure_pkg() {
	local pkg="$1" cmd="${2:-$1}"
	if command -v "$cmd" >/dev/null 2>&1; then
		return 0
	fi
	command -v sudo >/dev/null 2>&1 || return 1
	sudo apt-get update || return 1
	sudo apt-get install -y "$pkg" || return 1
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
	command -v sudo >/dev/null 2>&1 || return 1
	sudo apt-get update || return 1
	# ca-certificates/curl/gnupg are base-distro helper packages, deliberately unpinned (docs/reproducibility.md "Host bootstrap pins").
	sudo apt-get install -y ca-certificates curl gnupg || return 1
	sudo install -m 0755 -d /etc/apt/keyrings || return 1
	if [ ! -f /etc/apt/keyrings/docker.gpg ]; then
		curl -fsSL https://download.docker.com/linux/ubuntu/gpg | sudo gpg --dearmor -o /etc/apt/keyrings/docker.gpg || return 1
	fi
	local arch codename suffix values version_id
	arch="$(dpkg --print-architecture)" || return 1
	values="$(os_release_values)" || return 1
	version_id="${values%% *}"
	codename="${values#* }"
	printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu %s stable\n' "$arch" "$codename" | sudo tee /etc/apt/sources.list.d/docker.list >/dev/null || return 1
	sudo apt-get update || return 1
	suffix="$(ubuntu_apt_suffix "$version_id" "$codename")"
	sudo apt-get install -y \
		"docker-ce=${DOCKER_CE_VERSION}${suffix}" \
		"docker-ce-cli=${DOCKER_CE_CLI_VERSION}${suffix}" \
		"containerd.io=${CONTAINERD_VERSION}${suffix}" \
		"docker-buildx-plugin=${DOCKER_BUILDX_VERSION}${suffix}" \
		"docker-compose-plugin=${DOCKER_COMPOSE_VERSION}${suffix}" || return 1
	if ! id -nG "$(id -un)" | grep -qw docker; then
		sudo usermod -aG docker "$(id -un)" || true
	fi
	return 0
}

ensure_docker_daemon() {
	if docker info >/dev/null 2>&1; then
		return 0
	fi
	sudo systemctl start docker >/dev/null 2>&1 || true
	if docker info >/dev/null 2>&1; then
		return 0
	fi
	if [ "${HOST_DOCKER_GROUP_REEXEC:-0}" != 1 ] \
		&& command -v sg >/dev/null 2>&1 \
		&& id -nG "$(id -un)" 2>/dev/null | grep -qw docker; then
		export HOST_DOCKER_GROUP_REEXEC=1
		exec sg docker -c "exec bash $(printf '%q' "$HOST_ROOT/bootstrap.sh")"
	fi
	if sudo docker info >/dev/null 2>&1; then
		docker() { sudo docker "$@"; }
		export -f docker
		return 0
	fi
	return 1
}

configure_docker_data_root() {
	local current daemon merged
	current="$(docker info -f '{{.DockerRootDir}}' 2>/dev/null || true)"
	if [ "$current" = "$WORK_DIR/docker" ]; then
		return 0
	fi
	mkdir -p "$WORK_DIR/docker" || return 1
	ensure_pkg jq || return 1
	command -v sudo >/dev/null 2>&1 || return 1
	daemon=/etc/docker/daemon.json
	merged="$(mktemp)" || return 1
	if sudo test -f "$daemon"; then
		sudo cat "$daemon" >"$merged" 2>/dev/null || printf '{}' >"$merged"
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
	if ! sudo install -m 0644 "$merged.new" "$daemon"; then
		rm -f "$merged" "$merged.new"
		return 1
	fi
	rm -f "$merged" "$merged.new"
	sudo systemctl restart docker || return 1
	return 0
}

install_nvidia_toolkit() {
	command -v sudo >/dev/null 2>&1 || return 1
	curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey | sudo gpg --dearmor -o /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg || return 1
	curl -fsSL https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list | sed 's#deb https://#deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg] https://#g' | sudo tee /etc/apt/sources.list.d/nvidia-container-toolkit.list >/dev/null || return 1
	sudo apt-get update || return 1
	sudo apt-get install -y "nvidia-container-toolkit=${NVIDIA_CONTAINER_TOOLKIT_VERSION}" || return 1
	return 0
}

configure_nvidia_runtime() {
	command -v nvidia-ctk >/dev/null 2>&1 || return 1
	sudo nvidia-ctk runtime configure --runtime=docker || return 1
	sudo systemctl restart docker || return 1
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
	sudo mkdir -p /etc/ssh/sshd_config.d || return 1
	printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\n' | sudo tee "$conf" >/dev/null || return 1
	if ! sudo sshd -t 2>/dev/null; then
		sudo rm -f "$conf"
		return 1
	fi
	sudo systemctl reload ssh 2>/dev/null || sudo systemctl reload sshd 2>/dev/null || true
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

retry() {
	local n=0
	until "$@"; do
		n=$((n + 1))
		if [ "$n" -ge "$FETCH_RETRIES" ]; then
			return 1
		fi
		sleep "$FETCH_RETRY_SLEEP_SEC"
	done
}

free_gb() {
	df -Pk "$WORK_DIR" 2>/dev/null | awk 'NR==2 { printf "%d", $4 / 1024 / 1024 }'
}

check_disk() {
	local code="$1" step_name="$2" free
	free="$(free_gb)"
	if [ "${free:-0}" -lt "$MIN_FREE_GB" ]; then
		fail "$code" "$step_name" "insufficient local disk: ${free:-0} GB < ${MIN_FREE_GB} GB"
	fi
}

extract_archives() {
	local dir="$1" f
	shopt -s nullglob
	for f in "$dir"/*.tar; do
		tar -C "$dir" -xf "$f" || return 1
	done
	for f in "$dir"/*.tar.gz "$dir"/*.tgz; do
		tar -C "$dir" -xzf "$f" || return 1
	done
	shopt -u nullglob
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
	# python3-venv is a base-distro helper package, deliberately unpinned (docs/reproducibility.md "Host bootstrap pins"); its absence is detected by importing ensurepip, since there is no python3-venv executable to test for.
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

load_launch_secrets() {
	[ -n "${HOST_LAUNCH_TOKEN:-}" ] || return 0
	[ -n "${MASSED_CP_URL:-}" ] || return 0
	local resp
	resp="$(curl -fsSL --max-time 30 -H "Authorization: Bearer ${HOST_LAUNCH_TOKEN}" "$MASSED_CP_URL/host/secrets" 2>/dev/null || true)"
	[ -n "$resp" ] || return 0
	local token
	token="$(printf '%s' "$resp" | sed -n 's/.*"HF_TOKEN"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
	if [ -n "$token" ]; then
		HF_TOKEN="$token"
		export HF_TOKEN
	fi
	return 0
}

fetch_models_hf() {
	ensure_hf_cli || return 1
	[ -n "${HF_TOKEN:-}" ] || return 1
	HF_TOKEN="$HF_TOKEN" hf_cli download "$H3_MODEL_ID" --include "model_index.json" --include "Ref2VA/*" --local-dir "$MODEL_DIR/MiniMax-H3" || return 1
	HF_TOKEN="$HF_TOKEN" hf_cli download "$QWEN_MODEL_ID" --local-dir "$MODEL_DIR/Qwen-Image-2.1" || return 1
	if [ "$H3_TEXT_ENCODER_FP8" = "1" ]; then
		HF_TOKEN="$HF_TOKEN" hf_cli download Qwen/Qwen3-VL-32B-Instruct-FP8 --local-dir "$MODEL_DIR/Qwen3-VL-32B-FP8" || return 1
	fi
	return 0
}

fetch_models() {
	case "$MODELS_SOURCE" in
	massed-persistent)
		[ -d "$PERSISTENT_MOUNT/models" ] || return 1
		retry rsync -a --whole-file "$PERSISTENT_MOUNT/models"/ "$MODEL_DIR"/ || return 1
		extract_archives "$MODEL_DIR" || return 1
		;;
	control-server)
		[ -n "$ARTIFACT_BASE_URL" ] || return 1
		local archive_tmp="$SCRATCH_DIR/$MODELS_ARCHIVE.tmp.$$"
		if ! curl -fsSL --retry 3 -H "Authorization: Bearer ${HOST_LAUNCH_TOKEN}" -o "$archive_tmp" "$ARTIFACT_BASE_URL/$MODELS_ARCHIVE"; then
			rm -f "$archive_tmp"
			return 1
		fi
		if ! mv -f "$archive_tmp" "$SCRATCH_DIR/$MODELS_ARCHIVE"; then
			rm -f "$archive_tmp"
			return 1
		fi
		tar -C "$MODEL_DIR" -xf "$SCRATCH_DIR/$MODELS_ARCHIVE" || return 1
		;;
	hf-download)
		fetch_models_hf || return 1
		;;
	registry)
		# A registry is image-only; silently reading the volume here would bypass the massed-persistent policy.
		printf 'bootstrap: models are not available from a registry source\n' >&2
		return 1
		;;
	*)
		return 1
		;;
	esac
	return 0
}

fetch_image() {
	case "$IMAGE_SOURCE" in
	massed-persistent)
		if [ ! -f "$PERSISTENT_MOUNT/images/$IMAGE_TARBALL" ]; then
			printf 'bootstrap: image tarball %s is missing from the persistent volume\n' "$IMAGE_TARBALL" >&2
			return 1
		fi
		retry rsync -a --whole-file "$PERSISTENT_MOUNT/images/$IMAGE_TARBALL" "$IMAGE_DIR/$IMAGE_TARBALL" || return 1
		;;
	control-server)
		[ -n "$ARTIFACT_BASE_URL" ] || return 1
		local archive_tmp="$IMAGE_DIR/$IMAGE_TARBALL.tmp.$$"
		if ! curl -fsSL --retry 3 -H "Authorization: Bearer ${HOST_LAUNCH_TOKEN}" -o "$archive_tmp" "$ARTIFACT_BASE_URL/$IMAGE_TARBALL"; then
			rm -f "$archive_tmp"
			return 1
		fi
		if ! mv -f "$archive_tmp" "$IMAGE_DIR/$IMAGE_TARBALL"; then
			rm -f "$archive_tmp"
			return 1
		fi
		;;
	registry)
		: ;;
	hf-download)
		# hf-download supplies model weights only, so the image is built from its Dockerfile.
		: ;;
	*)
		return 1
		;;
	esac
	return 0
}

fetch_comfy_image() {
	case "$IMAGE_SOURCE" in
	massed-persistent)
		if [ ! -f "$PERSISTENT_MOUNT/images/$COMFY_IMAGE_TARBALL" ]; then
			printf 'bootstrap: ComfyUI image tarball %s is missing from the persistent volume\n' "$COMFY_IMAGE_TARBALL" >&2
			return 1
		fi
		retry rsync -a --whole-file "$PERSISTENT_MOUNT/images/$COMFY_IMAGE_TARBALL" "$IMAGE_DIR/$COMFY_IMAGE_TARBALL" || return 1
		;;
	control-server)
		[ -n "$ARTIFACT_BASE_URL" ] || return 1
		local archive_tmp="$IMAGE_DIR/$COMFY_IMAGE_TARBALL.tmp.$$"
		if ! curl -fsSL --retry 3 -H "Authorization: Bearer ${HOST_LAUNCH_TOKEN}" -o "$archive_tmp" "$ARTIFACT_BASE_URL/$COMFY_IMAGE_TARBALL"; then
			rm -f "$archive_tmp"
			return 1
		fi
		if ! mv -f "$archive_tmp" "$IMAGE_DIR/$COMFY_IMAGE_TARBALL"; then
			rm -f "$archive_tmp"
			return 1
		fi
		;;
	registry)
		: ;;
	hf-download)
		# hf-download supplies model weights only, so the ComfyUI image is built from its Dockerfile.
		: ;;
	*)
		return 1
		;;
	esac
	return 0
}

volume_progress() {
	HOST_BOOTSTRAP_STEP=populate-volume
	HOST_VOLUME_STATE=populating
	HOST_VOLUME_POPULATE_STEP="$1"
	HOST_VOLUME_POPULATE_INDEX="$2"
	HOST_VOLUME_POPULATE_TOTAL="$3"
	write_state || true
	signal_status
}

populate_volume() {
	HOST_VOLUME_STATE=populating
	local total=1
	if [ "$MODELS_SOURCE" = massed-persistent ]; then
		total=$((total + 1))
	fi
	if [ "$IMAGE_SOURCE" = massed-persistent ]; then
		total=$((total + 1))
	fi
	local index=1
	if [ "$MODELS_SOURCE" = massed-persistent ]; then
		volume_progress models "$index" "$total"
		populate_models || return 1
		index=$((index + 1))
	fi
	if [ "$IMAGE_SOURCE" = massed-persistent ]; then
		volume_progress images "$index" "$total"
		populate_images || return 1
		index=$((index + 1))
	fi
	volume_progress manifest "$index" "$total"
	write_volume_manifest || return 1
	HOST_VOLUME_POPULATED=true
	HOST_VOLUME_STATE=populated
	HOST_VOLUME_POPULATED_AT="$(read_manifest_populated_at)"
	HOST_VOLUME_POPULATE_STEP=""
	HOST_VOLUME_POPULATE_INDEX=""
	HOST_VOLUME_POPULATE_TOTAL=""
	write_state || true
	signal_status
	return 0
}

write_completion_marker() {
	local marker="$1" artifact="$2" tmp="$marker.tmp.$$"
	if ! printf '{"artifact":"%s","completed_at":"%s"}\n' "$artifact" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$tmp" 2>/dev/null; then
		rm -f "$tmp"
		return 1
	fi
	if ! mv -f "$tmp" "$marker" 2>/dev/null; then
		rm -f "$tmp"
		return 1
	fi
	return 0
}

legacy_artifact_complete() {
	local path="$1" kind="$2"
	volume_manifest_valid || return 1
	case "$kind" in
	model)
		[ -d "$path" ] || return 1
		[ -n "$(find "$path" -type f -size +0c -print -quit 2>/dev/null)" ] || return 1
		;;
	image)
		[ -s "$path" ] || return 1
		;;
	*)
		return 1
		;;
	esac
	return 0
}

backfill_legacy_completion_markers() {
	if ! volume_manifest_valid; then
		return 0
	fi
	local models_dir="$PERSISTENT_MOUNT/models"
	local images_dir="$PERSISTENT_MOUNT/images"
	local model tarball marker
	if [ "$MODELS_SOURCE" = massed-persistent ]; then
		for model in MiniMax-H3 Qwen-Image-2.1; do
			marker="$models_dir/$model/.populate-complete"
			if [ ! -f "$marker" ] && legacy_artifact_complete "$models_dir/$model" model; then
				write_completion_marker "$marker" "$model" || return 1
			fi
		done
		if [ "$H3_TEXT_ENCODER_FP8" = "1" ]; then
			model=Qwen3-VL-32B-FP8
			marker="$models_dir/$model/.populate-complete"
			if [ ! -f "$marker" ] && legacy_artifact_complete "$models_dir/$model" model; then
				write_completion_marker "$marker" "$model" || return 1
			fi
		fi
	fi
	if [ "$IMAGE_SOURCE" = massed-persistent ]; then
		for tarball in "$IMAGE_TARBALL" "$COMFY_IMAGE_TARBALL"; do
			marker="$images_dir/$tarball.populate-complete"
			if [ ! -f "$marker" ] && legacy_artifact_complete "$images_dir/$tarball" image; then
				write_completion_marker "$marker" "$tarball" || return 1
			fi
		done
	fi
	return 0
}

populate_hf_model() {
	local repo="$1" dest="$2"
	shift 2
	local marker="$dest/.populate-complete"
	local new="$dest.populate-new"
	local old="$dest.populate-old"
	if [ ! -e "$dest" ] && [ -d "$old" ]; then
		mv "$old" "$dest" || return 1
	fi
	if [ -f "$marker" ]; then
		rm -rf "$new" "$old"
		return 0
	fi
	if legacy_artifact_complete "$dest" model; then
		write_completion_marker "$marker" "$(basename "$dest")" || return 1
		rm -rf "$new" "$old"
		return 0
	fi
	reachable "https://huggingface.co" || return 1
	ensure_hf_cli || return 1
	load_launch_secrets
	[ -n "${HF_TOKEN:-}" ] || return 1
	local stage="$SCRATCH_DIR/populate/$(basename "$dest")"
	rm -rf "$stage" "$new"
	mkdir -p "$stage" || return 1
	if ! HF_TOKEN="$HF_TOKEN" hf_cli download "$repo" "$@" --local-dir "$stage"; then
		rm -rf "$stage"
		return 1
	fi
	mkdir -p "$(dirname "$dest")" || {
		rm -rf "$stage"
		return 1
	}
	mkdir -p "$new" || {
		rm -rf "$stage"
		return 1
	}
	if ! retry rsync -a --whole-file "$stage"/ "$new"/; then
		rm -rf "$stage" "$new"
		return 1
	fi
	rm -rf "$stage"
	rm -rf "$old"
	if [ -e "$dest" ]; then
		if ! mv "$dest" "$old"; then
			rm -rf "$new"
			return 1
		fi
	fi
	if ! mv "$new" "$dest"; then
		rm -rf "$dest"
		if [ -e "$old" ]; then
			mv "$old" "$dest" 2>/dev/null || true
		fi
		return 1
	fi
	if ! write_completion_marker "$marker" "$(basename "$dest")"; then
		rm -rf "$dest"
		if [ -e "$old" ]; then
			mv "$old" "$dest" 2>/dev/null || true
		fi
		return 1
	fi
	rm -rf "$old"
	return 0
}

populate_models() {
	mkdir -p "$PERSISTENT_MOUNT/models" || return 1
	populate_hf_model "$H3_MODEL_ID" "$PERSISTENT_MOUNT/models/MiniMax-H3" --include "model_index.json" --include "Ref2VA/*" || return 1
	populate_hf_model "$QWEN_MODEL_ID" "$PERSISTENT_MOUNT/models/Qwen-Image-2.1" || return 1
	if [ "$H3_TEXT_ENCODER_FP8" = "1" ]; then
		populate_hf_model Qwen/Qwen3-VL-32B-Instruct-FP8 "$PERSISTENT_MOUNT/models/Qwen3-VL-32B-FP8" || return 1
	fi
	return 0
}

save_image() {
	local tag="$1" dest="$2" tmp="$2.tmp.$$" marker="$2.populate-complete"
	rm -f "$marker"
	docker save -o "$tmp" "$tag" || {
		rm -f "$tmp"
		return 1
	}
	mv -f "$tmp" "$dest" || {
		rm -f "$tmp"
		return 1
	}
	write_completion_marker "$marker" "$(basename "$dest")" || return 1
	return 0
}

build_sglang_image() {
	prepare_sglang_source || return 1
	docker build --target runtime --build-arg CUDA_BASE_IMAGE="$SGLANG_CUDA_BASE_IMAGE" --build-arg CUDA_VERSION=13.0.3 --build-arg BRANCH_TYPE=local --build-arg SETUPTOOLS_SCM_PRETEND_VERSION="${SGLANG_SOURCE_TAG#v}" --build-arg FLASHINFER_JIT_CACHE_ARCH="$FLASHINFER_JIT_CACHE_ARCH" --build-arg INSTALL_FLASHINFER_JIT_CACHE=1 --build-arg SGL_VERSION="${SGLANG_SOURCE_TAG#v}" -f "$HOST_ROOT/docker/Dockerfile.sglang-diffusion" -t "$IMAGE_TAG" "$SGLANG_BUILD_DIR/src"
}

populate_sglang_image() {
	local dest="$PERSISTENT_MOUNT/images/$IMAGE_TARBALL"
	if [ -f "$dest" ] && [ -f "$dest.populate-complete" ]; then
		return 0
	fi
	if legacy_artifact_complete "$dest" image; then
		write_completion_marker "$dest.populate-complete" "$IMAGE_TARBALL" || return 1
		return 0
	fi
	if [ -f "$IMAGE_DIR/$IMAGE_TARBALL" ]; then
		docker load -i "$IMAGE_DIR/$IMAGE_TARBALL" || return 1
	elif [ "$IMAGE_SOURCE" = registry ]; then
		docker pull "$IMAGE_REF" || return 1
		if [ "$IMAGE_REF" != "$IMAGE_TAG" ]; then
			docker tag "$IMAGE_REF" "$IMAGE_TAG" || return 1
		fi
	else
		build_sglang_image || return 1
	fi
	docker image inspect "$IMAGE_TAG" >/dev/null 2>&1 || return 1
	save_image "$IMAGE_TAG" "$dest" || return 1
	return 0
}

populate_comfy_image() {
	local dest="$PERSISTENT_MOUNT/images/$COMFY_IMAGE_TARBALL"
	if [ -f "$dest" ] && [ -f "$dest.populate-complete" ]; then
		return 0
	fi
	if legacy_artifact_complete "$dest" image; then
		write_completion_marker "$dest.populate-complete" "$COMFY_IMAGE_TARBALL" || return 1
		return 0
	fi
	if [ -f "$IMAGE_DIR/$COMFY_IMAGE_TARBALL" ]; then
		docker load -i "$IMAGE_DIR/$COMFY_IMAGE_TARBALL" || return 1
	elif [ "$IMAGE_SOURCE" = registry ]; then
		docker pull "$COMFY_IMAGE" || return 1
	else
		docker build --build-arg COMFYUI_REF="$COMFYUI_REF" --build-arg COMFYUI_COMMIT="$COMFYUI_COMMIT" -f "$COMFY_CONFIG_DIR/Dockerfile.debian" -t "$COMFY_IMAGE" "$COMFY_CONFIG_DIR" || return 1
	fi
	docker image inspect "$COMFY_IMAGE" >/dev/null 2>&1 || return 1
	save_image "$COMFY_IMAGE" "$dest" || return 1
	return 0
}

populate_images() {
	mkdir -p "$PERSISTENT_MOUNT/images" || return 1
	populate_sglang_image || return 1
	populate_comfy_image || return 1
	return 0
}

write_volume_manifest() {
	local manifest="$PERSISTENT_MOUNT/manifest.json"
	local tmp="$manifest.tmp.$$"
	local populated_at models="" images=""
	if [ "$MODELS_SOURCE" = massed-persistent ]; then
		volume_model_dirs_present || return 1
		models="\"MiniMax-H3\", \"Qwen-Image-2.1\""
		if [ "$H3_TEXT_ENCODER_FP8" = "1" ]; then
			models="$models, \"Qwen3-VL-32B-FP8\""
		fi
	fi
	if [ "$IMAGE_SOURCE" = massed-persistent ]; then
		volume_image_tarballs_present || return 1
		images="\"$IMAGE_TARBALL\", \"$COMFY_IMAGE_TARBALL\""
	fi
	populated_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
	{
		printf '{\n'
		printf '\t"version": 1,\n'
		printf '\t"populated_at": "%s",\n' "$populated_at"
		printf '\t"models": [%s],\n' "$models"
		printf '\t"images": [%s]\n' "$images"
		printf '}\n'
	} >"$tmp" || {
		rm -f "$tmp"
		return 1
	}
	mv -f "$tmp" "$manifest" || {
		rm -f "$tmp"
		return 1
	}
	return 0
}

wait_healthy() {
	local port="$1" path="$2" waited=0
	while [ "$waited" -lt "$HEALTH_TIMEOUT_SEC" ]; do
		if curl -sf -m 3 "http://127.0.0.1:${port}${path}" >/dev/null 2>&1; then
			return 0
		fi
		sleep 5
		waited=$((waited + 5))
	done
	return 1
}

step preflight

if ! command -v nvidia-smi >/dev/null 2>&1; then
	fail "$EXIT_PREFLIGHT" preflight "nvidia-smi not found"
fi

GPU_COUNT="$(nvidia-smi --query-gpu=index --format=csv,noheader 2>/dev/null | grep -c . || true)"
if [ "${GPU_COUNT:-0}" -ne 1 ]; then
	fail "$EXIT_PREFLIGHT" preflight "expected exactly 1 GPU, found ${GPU_COUNT:-0}"
fi

GPU_NAME="$(nvidia-smi --id="$H3_GPU" --query-gpu=name --format=csv,noheader 2>/dev/null | sed 's/^ *//; s/ *$//')"
case "$GPU_NAME" in
*H200*) ;;
*) fail "$EXIT_PREFLIGHT" preflight "unexpected GPU: ${GPU_NAME:-none}" ;;
esac

GPU_TOTAL_MB="$(nvidia-smi --id="$H3_GPU" --query-gpu=memory.total --format=csv,noheader,nounits 2>/dev/null | tr -d ' ')"
if [ "${GPU_TOTAL_MB:-0}" -lt 130000 ]; then
	fail "$EXIT_PREFLIGHT" preflight "GPU VRAM too small: ${GPU_TOTAL_MB:-0} MiB"
fi

ensure_pkg curl || fail "$EXIT_PREFLIGHT" preflight "curl unavailable"
ensure_pkg rsync || fail "$EXIT_PREFLIGHT" preflight "rsync unavailable"

if ! command -v docker >/dev/null 2>&1; then
	install_docker || fail "$EXIT_PREFLIGHT" preflight "docker install failed"
fi
ensure_docker_daemon || fail "$EXIT_PREFLIGHT" preflight "docker daemon unreachable"
configure_docker_data_root || fail "$EXIT_PREFLIGHT" preflight "docker data-root configuration failed"
if ! docker info 2>/dev/null | grep -qi nvidia; then
	if ! command -v nvidia-ctk >/dev/null 2>&1; then
		install_nvidia_toolkit || fail "$EXIT_PREFLIGHT" preflight "nvidia container toolkit install failed"
	fi
	configure_nvidia_runtime || fail "$EXIT_PREFLIGHT" preflight "nvidia runtime configuration failed"
fi

check_disk "$EXIT_PREFLIGHT" preflight

reachable "$MASSED_CP_URL" || fail "$EXIT_PREFLIGHT" preflight "control plane unreachable: ${MASSED_CP_URL:-<unset>}"
if [ "$MODELS_SOURCE" = control-server ] || [ "$IMAGE_SOURCE" = control-server ]; then
	reachable "$ARTIFACT_BASE_URL" || fail "$EXIT_PREFLIGHT" preflight "artifact server unreachable: ${ARTIFACT_BASE_URL:-<unset>}"
fi
if [ "$MODELS_SOURCE" = hf-download ]; then
	reachable "https://huggingface.co" || fail "$EXIT_PREFLIGHT" preflight "huggingface.co unreachable"
fi

step harden-ssh
harden_ssh || printf 'bootstrap: SSH password-auth hardening did not apply\n' >&2

step verify-volume

ANY_PERSISTENT=false
for source in "$MODELS_SOURCE" "$IMAGE_SOURCE"; do
	if [ "$source" = massed-persistent ]; then
		ANY_PERSISTENT=true
	fi
done

if [ "$PERSISTENT_MOUNT" != "/persistent/$VOLUME_NAME" ]; then
	fail "$EXIT_VOLUME" verify-volume "PERSISTENT_MOUNT ($PERSISTENT_MOUNT) must equal /persistent/$VOLUME_NAME"
fi

HOST_VOLUME_MOUNTED=false
HOST_VOLUME_POPULATED=false
HOST_VOLUME_STATE=empty
HOST_VOLUME_POPULATED_AT=""
if command -v mountpoint >/dev/null 2>&1 && mountpoint -q "$PERSISTENT_MOUNT" 2>/dev/null; then
	HOST_VOLUME_MOUNTED=true
	if [ "$ANY_PERSISTENT" = true ] && ! backfill_legacy_completion_markers; then
		fail "$EXIT_VOLUME" verify-volume "could not write legacy volume completion markers"
	fi
	if volume_is_populated; then
		HOST_VOLUME_POPULATED=true
		HOST_VOLUME_STATE=populated
		HOST_VOLUME_POPULATED_AT="$(read_manifest_populated_at)"
	fi
fi
write_state || true

if [ "$HOST_VOLUME_MOUNTED" != true ]; then
	if [ "$ANY_PERSISTENT" = true ]; then
		fail "$EXIT_VOLUME" verify-volume "persistent volume not mounted at $PERSISTENT_MOUNT"
	fi
	HOST_DEGRADED=true
	HOST_PHASE=degraded
	write_state || true
	signal_status
else
	if [ "$ANY_PERSISTENT" = true ] && [ "$HOST_VOLUME_POPULATED" != true ]; then
		step populate-volume
		if ! populate_volume; then
			HOST_VOLUME_STATE=error
			write_state || true
			signal_status
			fail "$EXIT_VOLUME" populate-volume "persistent volume population failed"
		fi
	fi
fi

step fetch-artifacts

check_disk "$EXIT_ARTIFACTS" fetch-artifacts
load_launch_secrets
fetch_models || fail "$EXIT_ARTIFACTS" fetch-artifacts "model artifact fetch failed"
fetch_comfy_image || fail "$EXIT_ARTIFACTS" fetch-artifacts "comfy image artifact fetch failed"
fetch_image || fail "$EXIT_ARTIFACTS" fetch-artifacts "image artifact fetch failed"
check_disk "$EXIT_ARTIFACTS" fetch-artifacts

step load-image

check_disk "$EXIT_IMAGE" load-image

if [ -f "$IMAGE_DIR/$IMAGE_TARBALL" ]; then
	docker load -i "$IMAGE_DIR/$IMAGE_TARBALL" || fail "$EXIT_IMAGE" load-image "docker load failed"
elif [ "$IMAGE_SOURCE" = registry ]; then
	docker pull "$IMAGE_REF" || fail "$EXIT_IMAGE" load-image "docker pull failed"
	if [ "$IMAGE_REF" != "$IMAGE_TAG" ]; then
		docker tag "$IMAGE_REF" "$IMAGE_TAG" || fail "$EXIT_IMAGE" load-image "docker tag failed"
	fi
else
	build_sglang_image || fail "$EXIT_IMAGE" load-image "docker build failed"
fi
docker image inspect "$IMAGE_TAG" >/dev/null 2>&1 || fail "$EXIT_IMAGE" load-image "image $IMAGE_TAG not present after load/build"

if [ -f "$IMAGE_DIR/$COMFY_IMAGE_TARBALL" ]; then
	docker load -i "$IMAGE_DIR/$COMFY_IMAGE_TARBALL" || fail "$EXIT_IMAGE" load-image "comfy docker load failed"
elif [ "$IMAGE_SOURCE" = registry ]; then
	docker pull "$COMFY_IMAGE" || fail "$EXIT_IMAGE" load-image "comfy docker pull failed"
else
	docker build --build-arg COMFYUI_REF="$COMFYUI_REF" --build-arg COMFYUI_COMMIT="$COMFYUI_COMMIT" -f "$COMFY_CONFIG_DIR/Dockerfile.debian" -t "$COMFY_IMAGE" "$COMFY_CONFIG_DIR" || fail "$EXIT_IMAGE" load-image "comfy docker build failed"
fi
docker image inspect "$COMFY_IMAGE" >/dev/null 2>&1 || fail "$EXIT_IMAGE" load-image "image $COMFY_IMAGE not present after load/build"

check_disk "$EXIT_IMAGE" load-image

step start-containers

if ! H3_NGPUS="$H3_NGPUS" bash "$HOST_ROOT/up.sh" h3; then
	bash "$HOST_ROOT/down.sh" >/dev/null 2>&1 || true
	fail "$EXIT_CONTAINERS" start-containers "h3 failed to start"
fi
if ! bash "$HOST_ROOT/up.sh" qwen-image; then
	bash "$HOST_ROOT/down.sh" >/dev/null 2>&1 || true
	fail "$EXIT_CONTAINERS" start-containers "qwen-image failed to start"
fi
if ! bash "$HOST_ROOT/up.sh" comfy; then
	bash "$HOST_ROOT/down.sh" >/dev/null 2>&1 || true
	fail "$EXIT_CONTAINERS" start-containers "comfy failed to start"
fi

step wait-healthy

wait_healthy "$H3_PORT" /health || fail "$EXIT_CONTAINERS" wait-healthy "h3 not healthy within ${HEALTH_TIMEOUT_SEC}s"
wait_healthy "$QWEN_PORT" /health || fail "$EXIT_CONTAINERS" wait-healthy "qwen-image not healthy within ${HEALTH_TIMEOUT_SEC}s"
wait_healthy "$COMFY_PORT" /system_stats || fail "$EXIT_CONTAINERS" wait-healthy "comfy not healthy within ${HEALTH_TIMEOUT_SEC}s"

step warmup

bash "$HOST_ROOT/warmup.sh" || fail "$EXIT_WARMUP" warmup "warmup failed"

step ready

HOST_PHASE=ready
HOST_READY=true
HOST_ERROR=""
write_state || true
signal_status

if [ ! -s "$STATUS_FILE" ] \
	|| ! grep -Fq "\"session_id\": \"$HOST_SESSION_ID\"" "$STATUS_FILE" \
	|| ! grep -Fq "\"updated_at\": \"$HOST_UPDATED_AT\"" "$STATUS_FILE" \
	|| ! grep -Eq '"phase"[[:space:]]*:[[:space:]]*"ready"' "$STATUS_FILE" \
	|| ! grep -Eq '"ready"[[:space:]]*:[[:space:]]*true' "$STATUS_FILE"; then
	fail "$EXIT_READINESS" ready "readiness status does not belong to this run and report phase ready"
fi

exit 0
