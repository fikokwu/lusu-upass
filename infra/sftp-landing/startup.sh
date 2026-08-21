#!/usr/bin/env bash
#
# Provision the inbound SFTP landing VM. Runs on every boot, so everything here
# is idempotent and re-running it must not interrupt an upload in flight.
#
# The VM's only job is to accept files and put them in the landing bucket. It
# holds no credential for the master spreadsheet and cannot reach Thunder Bay
# Transit, so a compromise here exposes uploads and stops there.

set -euo pipefail

log() { echo "[upass-sftp] $*"; }

md() {
  curl -fsS -H 'Metadata-Flavor: Google' \
    "http://metadata.google.internal/computeMetadata/v1/instance/attributes/$1"
}

USERS_JSON="$(md sftp-users)"
BUCKET="$(md landing-bucket)"
log "landing bucket: $BUCKET"

# --- Packages --------------------------------------------------------------

export DEBIAN_FRONTEND=noninteractive

if ! command -v gcsfuse >/dev/null 2>&1; then
  log "installing gcsfuse"
  curl -fsS https://packages.cloud.google.com/apt/doc/apt-key.gpg \
    | gpg --dearmor -o /usr/share/keyrings/cloud.google.gpg
  echo "deb [signed-by=/usr/share/keyrings/cloud.google.gpg] https://packages.cloud.google.com/apt gcsfuse-$(lsb_release -c -s) main" \
    > /etc/apt/sources.list.d/gcsfuse.list
  apt-get update -qq
  apt-get install -y -qq gcsfuse
fi

apt-get install -y -qq jq fuse3 unattended-upgrades

# Internet-facing SSH that nobody will remember to patch by hand.
systemctl enable --now unattended-upgrades

# gcsfuse runs as root but exposes the mount to the chrooted user.
grep -q '^user_allow_other' /etc/fuse.conf || echo 'user_allow_other' >> /etc/fuse.conf

if [ ! -f /etc/google-cloud-ops-agent/config.yaml ]; then
  log "installing ops agent (sshd auth logs -> Cloud Logging)"
  curl -fsSO https://dl.google.com/cloudagents/add-google-cloud-ops-agent-repo.sh
  bash add-google-cloud-ops-agent-repo.sh --also-install || log "ops agent install failed; continuing"
  rm -f add-google-cloud-ops-agent-repo.sh
fi

# --- Chroot skeleton -------------------------------------------------------
#
# sshd refuses to chroot into a directory that is not owned by root or that is
# writable by anyone else, and it checks every parent too. So /srv, /srv/sftp
# and each /srv/sftp/<user> are root-owned and unwritable by the user; the ONLY
# writable thing inside the jail is the bucket mount.

getent group sftponly >/dev/null || groupadd sftponly

install -d -o root -g root -m 0755 /srv /srv/sftp

WANTED_USERS="$(echo "$USERS_JSON" | jq -r 'keys[]')"

for u in $WANTED_USERS; do
  if ! id -u "$u" >/dev/null 2>&1; then
    log "creating user $u"
    useradd --no-create-home --home-dir "/srv/sftp/$u" \
            --shell /usr/sbin/nologin --gid sftponly "$u"
  fi
  usermod --lock "$u"   # no password can ever be used; keys only

  install -d -o root -g root -m 0755 "/srv/sftp/$u"
  install -d -o root -g root -m 0755 "/srv/sftp/$u/.ssh"
  install -d -o "$u"  -g sftponly -m 0755 "/srv/sftp/$u/upload"

  # authorized_keys is root-owned inside a directory the user cannot write, so
  # an uploader cannot add a key for themselves or for anyone else. sshd reads
  # it as root before entering the chroot, so this placement is fine.
  keys_tmp="$(mktemp)"
  echo "$USERS_JSON" | jq -r --arg u "$u" '.[$u][]' > "$keys_tmp"
  install -o root -g root -m 0644 "$keys_tmp" "/srv/sftp/$u/.ssh/authorized_keys"
  rm -f "$keys_tmp"

  # --- Per-user bucket mount ---
  # --only-dir confines the account to its own prefix, so the registrar and the
  # card office cannot read each other's uploads even though both land in one
  # bucket.
  uid="$(id -u "$u")"
  gid="$(id -g "$u")"
  unit="/etc/systemd/system/gcsfuse-$u.service"
  unit_tmp="$(mktemp)"
  cat > "$unit_tmp" <<UNIT
[Unit]
Description=gcsfuse landing mount for $u
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStartPre=/bin/mkdir -p /srv/sftp/$u/upload
ExecStart=/usr/bin/gcsfuse --foreground --implicit-dirs \\
  --only-dir $u --uid $uid --gid $gid \\
  --file-mode 644 --dir-mode 755 -o allow_other \\
  $BUCKET /srv/sftp/$u/upload
ExecStop=/bin/fusermount3 -u /srv/sftp/$u/upload
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT

  # Only touch the unit when it actually changed: a plain restart on every boot
  # script re-run would tear the mount out from under an upload in progress.
  if ! cmp -s "$unit_tmp" "$unit"; then
    log "updating mount unit for $u"
    mv "$unit_tmp" "$unit"
    systemctl daemon-reload
    systemctl enable "gcsfuse-$u.service"
    systemctl restart "gcsfuse-$u.service"
  else
    rm -f "$unit_tmp"
    systemctl enable --now "gcsfuse-$u.service"
  fi
done

# --- Revoke accounts that have been removed from Terraform -----------------
#
# Deleting a user from the tfvars must actually end their access. The account
# is locked and its keys removed rather than deleted outright, so the uploads
# it left behind stay attributable and the change is reversible.

for existing in $(getent group sftponly | cut -d: -f4 | tr ',' ' '); do
  if ! echo "$WANTED_USERS" | grep -qx "$existing"; then
    log "revoking $existing — no longer in sftp_users"
    usermod --lock "$existing" || true
    rm -f "/srv/sftp/$existing/.ssh/authorized_keys"
    systemctl disable --now "gcsfuse-$existing.service" 2>/dev/null || true
  fi
done

# --- sshd ------------------------------------------------------------------
#
# Written as a drop-in because Debian 12 puts `Include /etc/ssh/sshd_config.d/*.conf`
# at the TOP of sshd_config, and sshd takes the first value it sees for most
# keywords — so these win over anything the distro or the guest agent sets
# later. The trailing `Match all` is not decoration: a Match block at the end of
# an included file stays in effect for the rest of the parent file, which would
# silently apply the SFTP jail to administrative logins too.

conf=/etc/ssh/sshd_config.d/10-upass-sftp.conf
conf_tmp="$(mktemp)"
cat > "$conf_tmp" <<'SSHD'
# Managed by infra/sftp-landing/startup.sh — edits here are lost on reboot.

PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
PermitEmptyPasswords no

Subsystem sftp internal-sftp

Match Group sftponly
    ChrootDirectory /srv/sftp/%u
    # internal-sftp runs in-process, so the jail needs no shared libraries,
    # no /dev and no shell — there is nothing in there to execute.
    ForceCommand internal-sftp -u 0002
    AllowTcpForwarding no
    AllowAgentForwarding no
    AllowStreamLocalForwarding no
    X11Forwarding no
    PermitTunnel no
    PermitTTY no

Match all
SSHD

if ! cmp -s "$conf_tmp" "$conf"; then
  cp -f "$conf_tmp" "$conf"
  chmod 0644 "$conf"
  # Validate BEFORE restarting. A rejected config that gets applied anyway
  # locks out the administrators as well as the uploaders.
  if sshd -t; then
    log "sshd config valid; reloading"
    systemctl reload ssh || systemctl restart ssh
  else
    log "ERROR: sshd config invalid — reverting, leaving the running sshd alone"
    rm -f "$conf"
    rm -f "$conf_tmp"
    exit 1
  fi
fi
rm -f "$conf_tmp"

log "provisioning complete"
