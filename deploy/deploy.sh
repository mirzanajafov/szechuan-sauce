#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

compose=(docker compose -f docker-compose.yml -f docker-compose.prod.yml)
branch="${DEPLOY_BRANCH:-main}"
force=false
[ "${1:-}" = "--force" ] && force=true

say() { printf '\n== %s\n' "$1"; }

health() {
  docker inspect -f '{{.State.Health.Status}}' "$1" 2> /dev/null || true
}

healthy() {
  say "Waiting for the API, the worker, the web app and the crowd"
  for _ in $(seq 1 60); do
    if [ "$(health szechuan-api)" = healthy ] && [ "$(health szechuan-worker)" = healthy ] && [ "$(health szechuan-web)" = healthy ] &&
      docker logs --since "$released_at" szechuan-crowd 2>&1 | grep -q 'the crowd is ready'; then
      return 0
    fi
    sleep 3
  done
  return 1
}

release() {
  released_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  "${compose[@]}" build && "${compose[@]}" run --rm migrate && "${compose[@]}" up -d --remove-orphans
}

previous=$(git rev-parse HEAD)
git fetch --quiet origin "$branch"
target=$(git rev-parse "origin/$branch")

if [ "$previous" = "$target" ] && [ "$force" = false ]; then
  echo "Already at $(git log --oneline -1). Use --force to rebuild anyway."
  exit 0
fi

say "Backing up before the deploy"
"${compose[@]}" run --rm backup once

say "Deploying $(git log --oneline -1 "$target")"
git merge --ff-only --quiet "$target"
if release && healthy; then
  docker image prune -f --filter "label=com.docker.compose.project=szechuan" > /dev/null
  say "Live: $(git log --oneline -1)"
  exit 0
fi

say "Failed or not healthy, rolling back to $(git log --oneline -1 "$previous")"
git reset --hard --quiet "$previous"
release || echo "The previous release failed too." >&2
if healthy; then
  echo "Rolled back. Migrations from the failed release stay applied, and one that failed partway"
  echo "blocks every deploy until it is resolved. The dump taken above is in backups/db."
else
  echo "Not healthy after the rollback. Check: ${compose[*]} logs migrate api worker web crowd" >&2
fi
exit 1
