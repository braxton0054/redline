#!/usr/bin/env bash
set -euo pipefail

# Redline restore script — verifies checksums and restores all Docker Compose volumes.
# Works on both an existing setup and a fresh VPS (creates missing volumes automatically).
#
# Usage:
#   ./scripts/restore.sh /path/to/redline-backup-YYYYMMDDTHHMMSSZ --yes
#
# Make sure .env (especially SETTINGS_ENCRYPTION_KEY and SANDBOX_SECRET) is already in place
# before restoring so encrypted provider API keys inside redline_app_data remain decryptable.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

BACKUP_DIR="${1:-}"
CONFIRMED=0

if [ -z "$BACKUP_DIR" ] || [ "$BACKUP_DIR" = "-h" ] || [ "$BACKUP_DIR" = "--help" ]; then
  sed -n '3,12p' "$0"
  exit 0
fi
shift || true

while [ "$#" -gt 0 ]; do
  case "$1" in
    --yes)
      CONFIRMED=1
      shift
      ;;
    *)
      echo "Unknown option: $1"
      exit 1
      ;;
  esac
done

if [ ! -d "$BACKUP_DIR" ]; then
  echo "ERROR: Backup directory not found: $BACKUP_DIR"
  exit 1
fi

BACKUP_DIR="$(cd "$BACKUP_DIR" && pwd)"

if [ ! -f "${BACKUP_DIR}/SHA256SUMS" ]; then
  echo "ERROR: Missing SHA256SUMS in ${BACKUP_DIR}. Refusing to restore unverified backup."
  exit 1
fi

if [ "$CONFIRMED" -ne 1 ]; then
  echo "ERROR: Restore overwrites live Docker volumes."
  echo "Re-run with --yes when you are ready: $0 \"$BACKUP_DIR\" --yes"
  exit 1
fi

if [ ! -f "${APP_DIR}/.env" ]; then
  echo "ERROR: ${APP_DIR}/.env not found. Restore your .env file first (keeping SETTINGS_ENCRYPTION_KEY and SANDBOX_SECRET)."
  exit 1
fi

echo "Verifying SHA-256 checksums..."
(cd "$BACKUP_DIR" && sha256sum -c SHA256SUMS)

PROJECT_NAME="${COMPOSE_PROJECT_NAME:-redline}"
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

echo "Stopping Redline stack (if running)..."
(cd "$APP_DIR" && docker compose down --remove-orphans) || true

for vol in "${VOLUMES[@]}"; do
  archive_path="${BACKUP_DIR}/${vol}.tar.gz"
  if [ ! -f "$archive_path" ]; then
    echo "  SKIP: ${vol}.tar.gz not present in backup."
    continue
  fi
  full_vol="${PROJECT_NAME}_${vol}"
  echo "  RESTORING: ${vol}.tar.gz -> ${full_vol}"
  docker volume create "$full_vol" >/dev/null
  docker run --rm \
    -v "${full_vol}:/to" \
    -v "${BACKUP_DIR}:/from:ro" \
    alpine:3.20 \
    sh -c "find /to -mindepth 1 -maxdepth 1 -exec rm -rf {} + && cd /to && tar -xzpf /from/${vol}.tar.gz"
done

echo "Starting Redline stack..."
(cd "$APP_DIR" && docker compose up -d --build)

echo "Waiting for services to report healthy..."
deadline=$((SECONDS + 120))
while true; do
  all_healthy=1
  for svc in redline-sandbox redline-app redline-proxy; do
    state=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$svc" 2>/dev/null || echo "missing")
    if [ "$state" != "healthy" ]; then
      all_healthy=0
    fi
  done
  if [ "$all_healthy" -eq 1 ]; then
    echo "All services are healthy."
    break
  fi
  if [ "$SECONDS" -ge "$deadline" ]; then
    echo "ERROR: Timed out waiting for services to become healthy."
    (cd "$APP_DIR" && docker compose ps && docker compose logs --tail=60)
    exit 1
  fi
  sleep 5
done

echo "Restore complete."
(cd "$APP_DIR" && docker compose ps)
