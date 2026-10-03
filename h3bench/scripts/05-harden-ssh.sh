#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/../env.sh"

TARGET_USER="Ubuntu"
DROPIN="/etc/ssh/sshd_config.d/00-h3bench-hardening.conf"
CLOUD_INIT_DROPIN="/etc/ssh/sshd_config.d/50-cloud-init.conf"
CLOUD_CFG="/etc/cloud/cloud.cfg.d/99-h3bench-ssh.cfg"

hr() { printf '%s\n' "------------------------------------------------------------"; }
abort() { printf 'ERROR: %s\n' "$1" >&2; exit 1; }

[ "${EUID}" -eq 0 ] || abort "must run as root; re-run with: sudo bash $0"

target_entry="$(getent passwd "$TARGET_USER")"
[ -n "$target_entry" ] || abort "target user '$TARGET_USER' does not exist"
target_home="$(printf '%s\n' "$target_entry" | cut -d: -f6)"
authorized_keys="$target_home/.ssh/authorized_keys"
[ -s "$authorized_keys" ] || abort "refusing to disable password auth: '$authorized_keys' is missing or empty"

human_accounts() {
	awk -F: -v target="$TARGET_USER" '
		$1 == target { next }
		$1 == "root" { next }
		$1 == "nobody" { next }
		$3 >= 1000 && $3 < 60000 { print $1 }
	' /etc/passwd
}

backup_dir="$H3BENCH_SECRETS/ssh-hardening-backup-$(date -u +%Y%m%dT%H%M%SZ)"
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
echo "backup: $backup_dir"

dropin_content="PubkeyAuthentication yes
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitEmptyPasswords no
PermitRootLogin no
AllowUsers $TARGET_USER
AuthenticationMethods publickey"
cloud_content="ssh_pwauth: false"

hr
echo "=== writing sshd configuration ==="
mkdir -p /etc/ssh/sshd_config.d
printf '%s\n' "$dropin_content" >"$DROPIN"
chmod 0644 "$DROPIN"
rm -f "$CLOUD_INIT_DROPIN"
mkdir -p /etc/cloud/cloud.cfg.d
printf '%s\n' "$cloud_content" >"$CLOUD_CFG"
chmod 0644 "$CLOUD_CFG"
echo "wrote: $DROPIN"
echo "wrote: $CLOUD_CFG"

hr
echo "=== validating sshd configuration ==="
validate_config() {
	sshd -t || return 1
	rendered="$(sshd -T)" || return 1
	printf '%s\n' "$rendered" | grep -qiE '^passwordauthentication no$' || return 1
	printf '%s\n' "$rendered" | grep -qiE '^permitrootlogin no$' || return 1
	printf '%s\n' "$rendered" | grep -qiE "^allowusers ${TARGET_USER}$" || return 1
}
if ! validate_config; then
	rm -f "$DROPIN"
	abort "sshd validation failed; removed $DROPIN and did not reload"
fi
echo "validation: ok"

hr
echo "=== restricting accounts ==="
accounts="$(human_accounts)"
if [ -z "$accounts" ]; then
	echo "no other human accounts to change"
else
	while IFS= read -r account; do
		[ -n "$account" ] || continue
		echo "disabling account: $account"
		usermod -L -s /usr/sbin/nologin "$account"
	done <<<"$accounts"
fi

hr
echo "=== reloading sshd ==="
systemctl reload ssh
echo "reloaded: ssh"

hr
printf '%s\n' "############################################################"
printf '%s\n' "#  KEEP THIS SESSION OPEN. Do not disconnect yet.           #"
printf '%s\n' "#  From a SECOND terminal verify a brand-new key login:     #"
printf '#    ssh -o PreferredAuthentications=publickey -o PasswordAuthentication=no %s@<host>\n' "$TARGET_USER"
printf '%s\n' "#  Only close this session once that login succeeds.        #"
printf '%s\n' "############################################################"
