#!/usr/bin/env bash
set -euo pipefail

if [ "${EUID}" -eq 0 ] && [ -n "${SUDO_USER:-}" ]; then
	echo "ERROR: do not run bootstrap.sh through sudo; run it as the normal user '$SUDO_USER'." >&2
	echo "bootstrap.sh calls sudo itself for the steps that need root." >&2
	exit 1
fi

H3BENCH_ROOT="${H3BENCH_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
export H3BENCH_ROOT
source "$H3BENCH_ROOT/env.sh"

TARGET_USER="${SUDO_USER:-$(id -un)}"
TARGET_HOME="$(getent passwd "$TARGET_USER" | cut -d: -f6)"
if [ -z "$TARGET_HOME" ]; then
	TARGET_HOME="$HOME"
fi
TARGET_GROUP="$(id -gn "$TARGET_USER" 2>/dev/null || printf '%s' "$TARGET_USER")"
BUN="$TARGET_HOME/.bun/bin/bun"

mkdir -p "$H3BENCH_LOGS" "$H3BENCH_SECRETS" "$H3BENCH_DATA" "$H3BENCH_MODELS" "$H3BENCH_OUTPUTS"
if [ -n "${SUDO_USER:-}" ]; then
	sudo chown -R "$TARGET_USER:$TARGET_GROUP" "$H3BENCH_LOGS" "$H3BENCH_SECRETS" "$H3BENCH_DATA" "$H3BENCH_MODELS" "$H3BENCH_OUTPUTS"
fi

hr() { printf '%s\n' "------------------------------------------------------------"; }

primary_ip() {
	local ip
	ip="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i <= NF; i++) if ($i == "src") { print $(i + 1); exit }}')"
	if [ -z "$ip" ]; then
		ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
	fi
	printf '%s' "${ip:-127.0.0.1}"
}

print_password_banner() {
	local pw="$1"
	printf '\n'
	printf '%s\n' "############################################################"
	printf '%s\n' "#                                                          #"
	printf '%s\n' "#   h3bench web password -- SAVE THIS NOW, shown only once  #"
	printf '%s\n' "#                                                          #"
	printf '#   %-54s #\n' "$pw"
	printf '%s\n' "#                                                          #"
	printf '%s\n' "############################################################"
	printf '\n'
}

PRIMARY_IP="$(primary_ip)"

hr
echo "=== h3bench bootstrap ==="
echo "root : $H3BENCH_ROOT"
echo "user : $TARGET_USER"
echo "ip   : $PRIMARY_IP"

hr
echo "=== preflight ==="
bash "$H3BENCH_ROOT/scripts/00-preflight.sh"

hr
echo "=== minimal prerequisites ==="
PREREQ_PKGS=(curl ca-certificates openssl unzip jq ffmpeg)
missing_pkgs=()
for pkg in "${PREREQ_PKGS[@]}"; do
	if ! dpkg -s "$pkg" >/dev/null 2>&1; then
		missing_pkgs+=("$pkg")
	fi
done
if [ "${#missing_pkgs[@]}" -gt 0 ]; then
	sudo apt-get update
	sudo apt-get install -y "${missing_pkgs[@]}"
else
	echo "all prerequisites present"
fi

hr
echo "=== Bun ==="
if [ ! -x "$BUN" ] && ! command -v bun >/dev/null 2>&1; then
	curl -fsSL https://bun.sh/install | bash
fi
if [ -x "$BUN" ]; then
	export PATH="$TARGET_HOME/.bun/bin:$PATH"
else
	BUN="$(command -v bun || true)"
fi
if [ -z "$BUN" ] || [ ! -x "$BUN" ]; then
	echo "ERROR: Bun is not available after install." >&2
	exit 1
fi
echo "bun: $BUN ($("$BUN" --version))"

hr
echo "=== web password ==="
PASSWORD_PRINTED=false
if [ ! -f "$H3BENCH_SECRETS/password.hash" ]; then
	if [ ! -f "$H3BENCH_ROOT/server/src/auth.ts" ]; then
		echo "ERROR: server/src/auth.ts not found; cannot generate a password." >&2
		exit 1
	fi
	pw_result="$(cd "$H3BENCH_ROOT/server" && H3BENCH_SECRETS="$H3BENCH_SECRETS" "$BUN" -e 'import { Auth } from "./src/auth.ts"; console.log(JSON.stringify(Auth.ensurePassword(process.env.H3BENCH_SECRETS ?? "")));')"
	pw="$(printf '%s' "$pw_result" | jq -r '.password // empty')"
	if [ -n "$pw" ]; then
		print_password_banner "$pw"
		PASSWORD_PRINTED=true
	fi
else
	echo "password already set at $H3BENCH_SECRETS/password.hash"
fi

hr
echo "=== TLS certificate ==="
if [ ! -f "$H3BENCH_SECRETS/tls.crt" ] || [ ! -f "$H3BENCH_SECRETS/tls.key" ]; then
	openssl req -x509 -newkey rsa:2048 -nodes -days 825 \
		-keyout "$H3BENCH_SECRETS/tls.key" \
		-out "$H3BENCH_SECRETS/tls.crt" \
		-subj "/CN=h3bench" \
		-addext "subjectAltName=DNS:localhost,IP:127.0.0.1,IP:$PRIMARY_IP"
	chmod 600 "$H3BENCH_SECRETS/tls.key"
	chmod 644 "$H3BENCH_SECRETS/tls.crt"
else
	echo "TLS certificate already present"
fi

hr
echo "=== Hugging Face auth ==="
HF_AUTH_STATUS="none; create $H3BENCH_SECRETS/hf.env or run 'hf auth login' as $TARGET_USER"
if [ -n "${HF_TOKEN:-}" ]; then
	printf 'HF_TOKEN=%s\n' "$HF_TOKEN" >"$H3BENCH_SECRETS/hf.env"
	chmod 600 "$H3BENCH_SECRETS/hf.env"
	HF_AUTH_STATUS="HF_TOKEN from $H3BENCH_SECRETS/hf.env"
	echo "wrote $H3BENCH_SECRETS/hf.env"
elif [ -f "$H3BENCH_SECRETS/hf.env" ]; then
	chmod 600 "$H3BENCH_SECRETS/hf.env"
	HF_AUTH_STATUS="existing $H3BENCH_SECRETS/hf.env"
	echo "using existing $H3BENCH_SECRETS/hf.env"
else
	echo "HF_TOKEN not set; the model download job will use 'hf auth login' as $TARGET_USER."
fi

hr
echo "=== server dependencies ==="
(
	cd "$H3BENCH_ROOT/server"
	if [ -f bun.lock ] || [ -f bun.lockb ]; then
		"$BUN" install --frozen-lockfile
	else
		"$BUN" install
	fi
)

hr
echo "=== web app ==="
if [ ! -f "$H3BENCH_SECRETS/password.hash" ]; then
	echo "ERROR: $H3BENCH_SECRETS/password.hash is missing; refusing to start the web app" >&2
	echo "because it would generate and persist a plaintext password to $H3BENCH_LOGS/web.log." >&2
	exit 1
fi
WEB_LOG="$H3BENCH_LOGS/web.log"
WEB_PID="$H3BENCH_LOGS/web.pid"
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
	UNIT=/etc/systemd/system/h3bench-web.service
	sudo tee "$UNIT" >/dev/null <<EOF
[Unit]
Description=h3bench web control plane
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$TARGET_USER
Group=$TARGET_GROUP
WorkingDirectory=$H3BENCH_ROOT/server
Environment=H3BENCH_ROOT=$H3BENCH_ROOT
Environment=H3BENCH_PORT=$H3BENCH_PORT
Environment=HOME=$TARGET_HOME
Environment=PATH=$TARGET_HOME/.bun/bin:$TARGET_HOME/.local/bin:/usr/local/bin:/usr/bin:/bin
EnvironmentFile=-$H3BENCH_SECRETS/hf.env
ExecStart=$BUN run src/index.ts
Restart=on-failure
RestartSec=3
StandardOutput=append:$WEB_LOG
StandardError=append:$WEB_LOG

[Install]
WantedBy=multi-user.target
EOF
	sudo systemctl daemon-reload
	sudo systemctl enable h3bench-web.service >/dev/null 2>&1 || true
	sudo systemctl restart h3bench-web.service
	echo "systemd unit: h3bench-web.service"
else
	if [ -f "$WEB_PID" ] && kill -0 "$(cat "$WEB_PID")" 2>/dev/null; then
		kill "$(cat "$WEB_PID")" 2>/dev/null || true
		sleep 1
	fi
	(
		cd "$H3BENCH_ROOT/server"
		export H3BENCH_ROOT
		nohup "$BUN" run src/index.ts >"$WEB_LOG" 2>&1 &
		printf '%s' "$!" >"$WEB_PID"
	)
	echo "nohup pid: $(cat "$WEB_PID")"
fi

for _ in $(seq 1 15); do
	if curl -sk "https://127.0.0.1:$H3BENCH_WEB_PORT/healthz" >/dev/null 2>&1; then
		break
	fi
	sleep 1
done
if ! curl -sk "https://127.0.0.1:$H3BENCH_WEB_PORT/healthz" >/dev/null 2>&1; then
	echo "WARNING: the web app is not responding yet; check $WEB_LOG" >&2
fi

hr
echo "=== Docker + NVIDIA Container Toolkit (streaming) ==="
if ! bash "$H3BENCH_ROOT/scripts/01-install-deps.sh" 2>&1 | tee "$H3BENCH_LOGS/install-deps.log"; then
	echo "WARNING: dependency install reported an error; see $H3BENCH_LOGS/install-deps.log" >&2
fi
chmod 0644 "$H3BENCH_LOGS/install-deps.log" 2>/dev/null || true

hr
echo "=== restarting the web app to pick up the docker group ==="
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
	sudo systemctl restart h3bench-web.service
else
	if [ -f "$WEB_PID" ] && kill -0 "$(cat "$WEB_PID")" 2>/dev/null; then
		kill "$(cat "$WEB_PID")" 2>/dev/null || true
		sleep 1
	fi
	(
		cd "$H3BENCH_ROOT/server"
		export H3BENCH_ROOT
		nohup "$BUN" run src/index.ts >"$WEB_LOG" 2>&1 &
		printf '%s' "$!" >"$WEB_PID"
	)
fi
for _ in $(seq 1 15); do
	curl -sk "https://127.0.0.1:$H3BENCH_WEB_PORT/healthz" >/dev/null 2>&1 && break
	sleep 1
done

hr
echo "h3bench is up."
echo "  URL      : https://$PRIMARY_IP:$H3BENCH_WEB_PORT"
if [ "$PASSWORD_PRINTED" = true ]; then
	echo "  password : the 5-word passphrase printed above (hash in $H3BENCH_SECRETS/password.hash)"
else
	echo "  password : unchanged; it was printed when first generated (hash in $H3BENCH_SECRETS/password.hash)"
fi
echo "  logs     : $WEB_LOG"
echo "  HF auth  : $HF_AUTH_STATUS"
echo "  harden   : recommended next step: sudo bash $H3BENCH_ROOT/scripts/05-harden-ssh.sh"
echo "             manual and destructive; run it from the account you will keep."
echo "  next     : open the URL, accept the self-signed certificate warning, log in."
echo "             Docker/NVIDIA setup already ran during bootstrap; watch it under"
echo "             'Setup log' in the UI (logs/install-deps.log). Then run 'download"
echo "             models' and 'build image' from the UI. If Docker was just installed,"
echo "             log out and back in for the docker group."
