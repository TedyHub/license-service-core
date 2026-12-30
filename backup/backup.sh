#!/bin/sh
# Database backups to Cloudflare R2.
#   backup loop             back up now, then every BACKUP_EVERY_HOURS (the service)
#   backup once             back up now
#   backup list             show the stored backups
#   backup restore <name>   REPLACE the database contents with a stored backup
#   backup healthy          succeeds if the last backup is recent (health check)
set -eu

every_hours=${BACKUP_EVERY_HOURS:-6}
keep_days=${BACKUP_KEEP_DAYS:-30}
last_success=/tmp/last-success

connect() {
  for name in R2_ENDPOINT R2_BUCKET R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY; do
    eval "value=\${$name:-}"
    [ -n "$value" ] || { echo "[backup] FAILED: $name is not set" >&2; exit 1; }
  done
  export RCLONE_CONFIG=/dev/null
  export RCLONE_CONFIG_R2_TYPE=s3 RCLONE_CONFIG_R2_PROVIDER=Cloudflare RCLONE_CONFIG_R2_ACL=private
  export RCLONE_CONFIG_R2_ENDPOINT="$R2_ENDPOINT"
  export RCLONE_CONFIG_R2_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID"
  export RCLONE_CONFIG_R2_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY"
  # A token limited to one bucket may not look at or create buckets.
  export RCLONE_CONFIG_R2_NO_CHECK_BUCKET=true
  remote="r2:$R2_BUCKET/license-service"
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
}

case "${1:-}" in
  loop)
    while true; do
      if "$0" once; then
        touch "$last_success"
        sleep $((every_hours * 3600))
      else
        echo "[backup] trying again in 5 minutes" >&2
        sleep 300
      fi
    done
    ;;
  once)
    connect
    file="licenses-$(date -u +%Y-%m-%dT%H%M%SZ).dump"
    pg_dump --format=custom --no-owner --no-acl --file="$dir/$file"
    pg_restore --list "$dir/$file" >/dev/null # readable, not cut off
    rclone copyto "$dir/$file" "$remote/$file"
    echo "[backup] stored $file ($(wc -c <"$dir/$file") bytes)"
    # Only after a successful upload, so old backups survive when new ones fail.
    rclone delete "$remote" --include 'licenses-*.dump' --min-age "${keep_days}d" ||
      echo "[backup] warning: could not delete old backups" >&2
    ;;
  list)
    connect
    rclone lsl "$remote"
    ;;
  restore)
    [ -n "${2:-}" ] || { echo "usage: backup restore <name>   (see: backup list)" >&2; exit 1; }
    connect
    rclone copyto "$remote/$2" "$dir/restore.dump"
    [ -f "$dir/restore.dump" ] || { echo "[backup] there is no backup named $2 (see: backup list)" >&2; exit 1; }
    # One transaction: if anything fails, the database stays as it was.
    pg_restore --clean --if-exists --no-owner --single-transaction --dbname="$PGDATABASE" "$dir/restore.dump"
    echo "[backup] restored $2"
    ;;
  healthy)
    [ -n "$(find "$last_success" -mmin "-$((every_hours * 60 + 60))" 2>/dev/null)" ]
    ;;
  *)
    sed -n '2,7s/^# //p' "$0" >&2
    exit 1
    ;;
esac
