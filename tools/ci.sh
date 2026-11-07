#!/bin/sh
set -eu
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")/.."

postgres_image=$(docker compose config --images | grep '^postgres:')
redis_image=$(docker compose config --images | grep '^redis:')
run="szechuan-ci-$(date +%s)-$$"
cleanup() {
  trap '' INT TERM HUP
  docker rm -f "$run-checks" "$run-postgres" "$run-redis" > /dev/null 2>&1 || true
  docker network rm "$run" > /dev/null 2>&1 || true
  docker image rm szechuan-api:"$run" szechuan-migrate:"$run" szechuan-loadgen:"$run" > /dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
docker network create --label szechuan-ci "$run" > /dev/null
docker run -d --rm --label szechuan-ci --name "$run-postgres" --network "$run" --tmpfs /var/lib/postgresql/data \
  -e POSTGRES_USER=szechuan -e POSTGRES_PASSWORD=szechuan "$postgres_image" postgres -c wal_level=logical -c max_slot_wal_keep_size=4GB -c max_connections=200 > /dev/null
docker run -d --rm --label szechuan-ci --name "$run-redis" --network "$run" "$redis_image" > /dev/null
tries=0
until docker exec "$run-postgres" pg_isready -h 127.0.0.1 -U szechuan > /dev/null 2>&1 && docker exec "$run-redis" redis-cli ping > /dev/null 2>&1; do
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || { echo 'postgres or redis did not start'; exit 1; }
  sleep 1
done

git -c core.autocrlf=false archive --format=tar HEAD | docker run -i --rm --init --label szechuan-ci --name "$run-checks" --memory 3g --network "$run" \
  -e TEST_DATABASE_ADMIN_URL="postgresql://szechuan:szechuan@$run-postgres:5432/postgres" \
  -e TEST_REDIS_URL="redis://$run-redis:6379" \
  node:24.21.0-slim sh -c '
  set -e
  mkdir /work
  tar -x -C /work
  cd /work
  node tools/check-comments.ts
  corepack enable > /dev/null
  timeout 600 pnpm install --frozen-lockfile > /tmp/install.log 2>&1 || {
    status=$?
    tail -40 /tmp/install.log
    [ "$status" -ne 124 ] || echo "pnpm install took over 10 minutes"
    exit 1
  }
  pnpm sql:check
  pnpm format:check
  pnpm typecheck
  pnpm lint
  pnpm test
  pnpm test:db
  pnpm build
  echo "checks passed on $(node -v), $(uname -sr)"
'

build() {
  dockerfile=$1
  shift
  git -c core.autocrlf=false archive --format=tar HEAD | timeout 900 docker build --quiet --label szechuan-ci "$@" --file "$dockerfile" - > /dev/null
}
build apps/api/Dockerfile --tag szechuan-api:"$run"
build apps/api/Dockerfile --target migrate --tag szechuan-migrate:"$run"
build tools/loadgen/Dockerfile --tag szechuan-loadgen:"$run"
echo "the images build"
