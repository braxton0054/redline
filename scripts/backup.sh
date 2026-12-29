#!/usr/bin/env bash
set -euo pipefail

# Redline backup script — archives all persistent Docker Compose volumes with SHA-256 checksums.
# Usage:
#   ./scripts/backup.sh [backup_parent_dir] [--no-stop] [--keep N]
#
# Notes:
# - By default, stops redline-app and redline-sandbox briefly for consistent snapshots, then restarts them.
# - Store backups off-box (encrypted) because they contain app data, encrypted keys, agent logins, and workspace files.
# - Does NOT include .env — back up .env (especially SETTINGS_ENCRYPTION_KEY and SANDBOX_SECRET) separately.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

BACKUP_ROOT="${APP_DIR}/backups"
STOP_SERVICES=1
KEEP_COUNT=7

while [ "$#" -gt 0 ]; do
  case "$1" in
    --no-stop)
      STOP_SERVICES=0
      shift
      ;;
    --keep)
      KEEP_COUNT="${2:-7}"
      shift 2
      ;;
    -h|--help)
      sed -n '3,12p' "$0"
      exit 0
      ;;
    *)
      BACKUP_ROOT="$1"
      shift
      ;;
  esac
done

PROJECT_NAME="${COMPOSE_PROJECT_NAME:-redline}"
TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
DEST_DIR="${BACKUP_ROOT}/redline-backup-${TIMESTAMP}"

VOLUMES=(
  "caddy_data"
  "caddy_config"
  "redline_app_data"
  "redline_workspace"
  "redline_opencode_config"
  "redline_opencode_data"
  "redline_opencode_state"
  "redline_agy_config"
  "redline_gh_config"
)

mkdir -p "$DEST_DIR"
chmod 700 "$BACKUP_ROOT" "$DEST_DIR"

STOPPED=0
cleanup() {
  if [ "$STOPPED" -eq 1 ]; then
    echo "Restarting Redline services..."
    (cd "$APP_DIR" && docker compose start redline-sandbox redline-app redline-proxy) || true
  fi
}
trap cleanup EXIT

if [ "$STOP_SERVICES" -eq 1 ]; then
  echo "Stopping redline-app and redline-sandbox for consistent backup..."
  (cd "$APP_DIR" && docker compose stop redline-app redline-sandbox)
  STOPPED=1
fi

echo "Backing up volumes to ${DEST_DIR}..."
for vol in "${VOLUMES[@]}"; do
  full_vol="${PROJECT_NAME}_${vol}"
  if ! docker volume inspect "$full_vol" >/dev/null 2>&1; then
    echo "  SKIP: volume ${full_vol} does not exist."
    continue
  fi
  archive_name="${vol}.tar.gz"
  echo "  ARCHIVING: ${full_vol} -> ${archive_name}"
  docker run --rm \
    -v "${full_vol}:/from:ro" \
    -v "${DEST_DIR}:/to" \
    alpine:3.20 \
    sh -c "cd /from && tar -czpf /to/${archive_name} ."
  chmod 600 "${DEST_DIR}/${archive_name}"
done

(
  cd "$DEST_DIR"
  sha256sum ./*.tar.gz > SHA256SUMS
  chmod 600 SHA256SUMS
)

cat > "${DEST_DIR}/manifest.txt" <<EOF
created_at=${TIMESTAMP}
compose_project=${PROJECT_NAME}
note=Restore with ./scripts/restore.sh "${DEST_DIR}" --yes
EOF
chmod 600 "${DEST_DIR}/manifest.txt"

if [ "$STOPPED" -eq 1 ]; then
  cleanup
  STOPPED=0
  trap - EXIT
fi

if [ "$KEEP_COUNT" -gt 0 ] 2>/dev/null; then
  echo "Pruning old backups (keeping newest ${KEEP_COUNT})..."
  find "$BACKUP_ROOT" -maxdepth 1 -mindepth 1 -type d -name 'redline-backup-*' | sort -r | tail -n "+$((KEEP_COUNT + 1))" | xargs -r rm -rf
fi

echo "Backup complete: ${DEST_DIR}"
ls -lh "$DEST_DIR"
