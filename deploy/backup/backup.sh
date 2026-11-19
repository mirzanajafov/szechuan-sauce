#!/bin/sh
set -eu

BACKUPS=/backups
KEEP_DAYS="${KEEP_DAYS:-14}"
RUN_AT="${RUN_AT:-04:00}"
DUMP_TIMEOUT="${DUMP_TIMEOUT:-30m}"
partial=

log() {
  printf '{"event":"backup","time":"%s","message":"%s"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1"
}

run_once() {
  stamp=$(date -u +%Y-%m-%dT%H-%M-%SZ)
  target="$BACKUPS/db/szechuan-$stamp.dump"
  partial="$target.partial"
  mkdir -p "$BACKUPS/db"
  timeout --foreground "$DUMP_TIMEOUT" pg_dump --format=custom --no-owner --no-privileges --file="$partial"
  pg_restore --list "$partial" > /dev/null
  mv "$partial" "$target"
  log "database $(du -h "$target" | cut -f1) $target"
  find "$BACKUPS/db" -name 'szechuan-*' -mtime +"$KEEP_DAYS" -delete
  date -u +%Y-%m-%dT%H:%M:%SZ > "$BACKUPS/last-success"
}

finish() {
  if [ "$?" -ne 0 ]; then
    rm -f "$partial"
    log "FAILED"
  fi
}

seconds_until_next_run() {
  now=$(date -u +%s)
  today=$(date -u +%Y-%m-%d)
  next=$(date -u -d "$today $RUN_AT" +%s)
  [ "$next" -gt "$now" ] || next=$((next + 86400))
  echo $((next - now))
}

case "${1:-}" in
  once)
    trap finish EXIT
    run_once
    exit
    ;;
  check)
    [ -n "$(find "$BACKUPS/last-success" -mmin -$((26 * 60)) 2> /dev/null)" ]
    exit
    ;;
esac

trap 'exit 0' TERM INT
log "scheduled daily at $RUN_AT UTC, keeping $KEEP_DAYS days"
while true; do
  sleep "$(seconds_until_next_run)" &
  wait $!
  sh "$0" once || true
done
