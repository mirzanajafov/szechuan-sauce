#!/bin/sh
set -eu
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")/.."

postgres_image=$(docker compose config --images | grep '^postgres:')
cleanup() {
  docker rm -f szechuan-ci-postgres > /dev/null 2>&1 || true
  docker network rm szechuan-ci > /dev/null 2>&1 || true
}
cleanup
trap cleanup EXIT
docker network create szechuan-ci > /dev/null
docker run -d --rm --name szechuan-ci-postgres --network szechuan-ci --tmpfs /var/lib/postgresql/data \
  -e POSTGRES_USER=szechuan -e POSTGRES_PASSWORD=szechuan "$postgres_image" postgres -c wal_level=logical -c max_slot_wal_keep_size=4GB > /dev/null
tries=0
until docker exec szechuan-ci-postgres pg_isready -h 127.0.0.1 -U szechuan > /dev/null 2>&1; do
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || { echo 'postgres did not start'; exit 1; }
  sleep 1
done

git -c core.autocrlf=false archive --format=tar HEAD | docker run -i --rm --memory 3g --network szechuan-ci \
  -e TEST_DATABASE_ADMIN_URL=postgresql://szechuan:szechuan@szechuan-ci-postgres:5432/postgres \
  node:24.21.0-slim sh -c '
  set -e
  mkdir /work
  tar -x -C /work
  cd /work
  node tools/check-comments.ts
  corepack enable > /dev/null
  pnpm install --frozen-lockfile > /tmp/install.log 2>&1 || { tail -40 /tmp/install.log; exit 1; }
  pnpm format:check
  pnpm typecheck
  pnpm lint
  pnpm test
  pnpm test:db
  pnpm build
  echo "checks passed on $(node -v), $(uname -sr)"
'

git -c core.autocrlf=false archive --format=tar HEAD | docker build --quiet --tag szechuan-api:ci --file apps/api/Dockerfile - > /dev/null
docker image rm szechuan-api:ci > /dev/null
git -c core.autocrlf=false archive --format=tar HEAD | docker build --quiet --target migrate --tag szechuan-migrate:ci --file apps/api/Dockerfile - > /dev/null
docker image rm szechuan-migrate:ci > /dev/null
echo "the images build"
