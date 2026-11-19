#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

if [ -e .env ]; then
  echo ".env already exists, so nothing was written" >&2
  exit 1
fi
umask 077
{
  printf 'POSTGRES_PASSWORD=%s\n' "$(openssl rand -hex 32 | tr -d '\r\n')"
  printf 'SESSION_KEYS=k%s:%s\n' "$(date -u +%Y%m%d)" "$(openssl rand -base64 48 | tr -d '\r\n')"
  printf 'BACKUP_UID=%s\nBACKUP_GID=%s\n' "$(id -u)" "$(id -g)"
} > .env
chmod 600 .env
echo "Wrote .env (mode 600) with POSTGRES_PASSWORD, SESSION_KEYS, and BACKUP_UID and BACKUP_GID for the backups folder's owner."
