#!/usr/bin/env bash
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/../env.sh"

TARGET_USER="${H3BENCH_SSH_USER:-ubuntu}"
PASSWD_FILE="${H3BENCH_PASSWD_FILE:-/etc/passwd}"
DROPIN="/etc/ssh/sshd_config.d/00-h3bench-hardening.conf"
CLOUD_INIT_DROPIN="/etc/ssh/sshd_config.d/50-cloud-init.conf"
CLOUD_CFG="/etc/cloud/cloud.cfg.d/99-h3bench-ssh.cfg"

DRY_RUN=false
PURGE=false
ASSUME_YES=false
LIST_ONLY=false

hr() { printf '%s\n' "------------------------------------------------------------"; }
warn() { printf 'WARNING: %s\n' "$1" >&2; }
abort() { printf 'ERROR: %s\n' "$1" >&2; exit 1; }

usage() {
	printf 'usage: %s [--dry-run] [--purge] [--yes] [--list]\n' "$0"
}

human_accounts() {
	awk -F: -v target="$TARGET_USER" '
		$1 == target { next }
		$1 == "root" { next }
		$1 == "nobody" { next }
		$3 >= 1000 && $3 < 60000 { print $1 }
	' "$PASSWD_FILE"
}

while [ "$#" -gt 0 ]; do
	case "$1" in
		--dry-run) DRY_RUN=true ;;
		--purge) PURGE=true ;;
		--yes) ASSUME_YES=true ;;
		--list) LIST_ONLY=true ;;
		-h | --help)
			usage
			exit 0
			;;
		*)
			usage >&2
			abort "unknown argument: $1"
			;;
	esac
	shift
done

if [ "$LIST_ONLY" = true ]; then
	accounts="$(human_accounts)"
	if [ -n "$accounts" ]; then
		printf '%s\n' "$accounts"
		warn "disabling an account does not stop an already-running systemd service (e.g. h3bench-web): the process keeps running even though its user can no longer log in."
	fi
	exit 0
fi

if [ "${EUID:-$(id -u)}" -ne 0 ]; then
	abort "must run as root; re-run with: sudo bash $0"
fi

target_entry="$(getent passwd "$TARGET_USER" || true)"
[ -n "$target_entry" ] || abort "target user '$TARGET_USER' does not exist"
target_home="$(printf '%s\n' "$target_entry" | cut -d: -f6)"
[ -n "$target_home" ] || abort "could not resolve the home directory of '$TARGET_USER'"
authorized_keys="$target_home/.ssh/authorized_keys"
[ -s "$authorized_keys" ] || abort "refusing to disable password auth: '$authorized_keys' is missing or empty; install a public key for '$TARGET_USER' first"

current_user="$(id -un)"
if [ "$current_user" != "$TARGET_USER" ]; then
	warn "current user '$current_user' is not the target '$TARGET_USER'; new SSH sessions must use '$TARGET_USER'."
fi

if [ "$ASSUME_YES" != true ] && [ "$DRY_RUN" != true ]; then
	hr >&2
	warn "this disables SSH password authentication and locks every human account except '$TARGET_USER'."
	printf 'Type the target username (%s) to continue: ' "$TARGET_USER" >&2
	read -r reply || true
	if [ "$reply" != "$TARGET_USER" ]; then
		abort "confirmation failed; no changes were made"
	fi
fi

backup_base="$H3BENCH_SECRETS"
if [ ! -d "$backup_base" ]; then
	backup_base="/root"
fi
backup_dir="$backup_base/ssh-hardening-backup-$(date -u +%Y%m%dT%H%M%SZ)"

backup_all() {
	mkdir -p "$backup_dir"
	chmod 0700 "$backup_dir"
	if [ -f /etc/ssh/sshd_config ]; then
		cp -p /etc/ssh/sshd_config "$backup_dir/sshd_config"
	fi
	if [ -d /etc/ssh/sshd_config.d ]; then
		mkdir -p "$backup_dir/sshd_config.d"
		cp -p /etc/ssh/sshd_config.d/*.conf "$backup_dir/sshd_config.d/" 2>/dev/null || true
	fi
	for name in passwd shadow group; do
		if [ -f "/etc/$name" ]; then
			cp -p "/etc/$name" "$backup_dir/$name"
		fi
	done
}

restore_all() {
	[ -d "$backup_dir" ] || return 0
	if [ -f "$backup_dir/sshd_config" ]; then
		cp -p "$backup_dir/sshd_config" /etc/ssh/sshd_config
	fi
	if [ -d "$backup_dir/sshd_config.d" ]; then
		rm -f /etc/ssh/sshd_config.d/*.conf 2>/dev/null || true
		cp -p "$backup_dir/sshd_config.d/"*.conf /etc/ssh/sshd_config.d/ 2>/dev/null || true
	fi
	for name in passwd shadow group; do
		if [ -f "$backup_dir/$name" ]; then
			cp -p "$backup_dir/$name" "/etc/$name"
		fi
	done
}

dropin_content="PubkeyAuthentication yes
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitEmptyPasswords no
PermitRootLogin no
AllowUsers $TARGET_USER
AuthenticationMethods publickey"
cloud_content="ssh_pwauth: false"

write_configs() {
	mkdir -p /etc/ssh/sshd_config.d
	printf '%s\n' "$dropin_content" >"$DROPIN"
	chmod 0644 "$DROPIN"
	rm -f "$CLOUD_INIT_DROPIN"
	mkdir -p /etc/cloud/cloud.cfg.d
	printf '%s\n' "$cloud_content" >"$CLOUD_CFG"
	chmod 0644 "$CLOUD_CFG"
}

validate_config() {
	sshd -t || return 1
	rendered="$(sshd -T)" || return 1
	printf '%s\n' "$rendered" | grep -qiE '^passwordauthentication no$' || return 1
	printf '%s\n' "$rendered" | grep -qiE '^permitrootlogin no$' || return 1
	printf '%s\n' "$rendered" | grep -qiE "^allowusers ${TARGET_USER}$" || return 1
}

apply_accounts() {
	accounts="$(human_accounts)"
	if [ -z "$accounts" ]; then
		echo "no other human accounts to change"
		return 0
	fi
	warn "an already-running systemd service (e.g. h3bench-web) continues to run even though its user can no longer log in."
	while IFS= read -r account; do
		[ -n "$account" ] || continue
		if [ "$PURGE" = true ]; then
			echo "deleting account: $account"
			userdel -r "$account" || warn "userdel failed for '$account'"
		else
			echo "disabling account: $account"
			usermod -L -s /usr/sbin/nologin "$account" || warn "usermod failed for '$account'"
		fi
	done <<<"$accounts"
}

reload_sshd() {
	if systemctl reload ssh 2>/dev/null; then
		echo "reloaded: ssh"
	elif systemctl reload sshd 2>/dev/null; then
		echo "reloaded: sshd"
	else
		warn "could not reload ssh/sshd via systemctl; reload it manually"
	fi
}

if [ "$DRY_RUN" = true ]; then
	hr
	echo "=== dry run: no changes will be made ==="
	echo "target user : $TARGET_USER"
	echo "current user: $current_user"
	echo "passwd file : $PASSWD_FILE"
	echo "purge       : $PURGE"
	echo
	echo "planned backup directory: $backup_dir (mode 0700)"
	echo "  /etc/ssh/sshd_config"
	echo "  /etc/ssh/sshd_config.d/*.conf"
	echo "  /etc/passwd /etc/shadow /etc/group"
	echo
	echo "planned write: $DROPIN"
	printf '%s\n' "$dropin_content"
	echo
	echo "planned remove: $CLOUD_INIT_DROPIN (if present)"
	echo "planned write: $CLOUD_CFG"
	printf '%s\n' "$cloud_content"
	echo
	echo "planned validation: sshd -t; sshd -T (passwordauthentication no, permitrootlogin no, allowusers $TARGET_USER)"
	echo
	accounts="$(human_accounts)"
	if [ -n "$accounts" ]; then
		while IFS= read -r account; do
			[ -n "$account" ] || continue
			if [ "$PURGE" = true ]; then
				echo "planned delete: userdel -r $account"
			else
				echo "planned disable: usermod -L -s /usr/sbin/nologin $account"
			fi
		done <<<"$accounts"
	else
		echo "planned account changes: none"
	fi
	echo
	echo "planned reload: systemctl reload ssh (fallback sshd)"
	exit 0
fi

hr
echo "=== backing up ==="
backup_all
echo "backup: $backup_dir"

hr
echo "=== writing sshd configuration ==="
write_configs
echo "wrote: $DROPIN"
echo "wrote: $CLOUD_CFG"

hr
echo "=== validating sshd configuration ==="
if ! validate_config; then
	restore_all
	abort "sshd validation failed; restored $backup_dir and did not reload"
fi
echo "validation: ok"

hr
echo "=== restricting accounts ==="
apply_accounts

hr
echo "=== reloading sshd ==="
reload_sshd

hr
printf '%s\n' "############################################################"
printf '%s\n' "#  KEEP THIS SESSION OPEN. Do not disconnect yet.           #"
printf '%s\n' "#  From a SECOND terminal verify a brand-new key login:     #"
printf '#    ssh -o PreferredAuthentications=publickey -o PasswordAuthentication=no %s@<host>\n' "$TARGET_USER"
printf '%s\n' "#  Only close this session once that login succeeds.        #"
printf '%s\n' "############################################################"
