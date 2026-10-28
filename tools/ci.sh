#!/bin/sh
set -eu
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")/.."

postgres_image=$(docker compose config --images | grep '^postgres:')
run="szechuan-ci-$(date +%s)-$$"
cleanup() {
  docker rm -f "$run-checks" "$run-postgres" > /dev/null 2>&1 || true
  docker network rm "$run" > /dev/null 2>&1 || true
  docker image rm szechuan-api:"$run" szechuan-migrate:"$run" > /dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
docker network create "$run" > /dev/null
docker run -d --rm --name "$run-postgres" --network "$run" --tmpfs /var/lib/postgresql/data \
  -e POSTGRES_USER=szechuan -e POSTGRES_PASSWORD=szechuan "$postgres_image" > /dev/null
tries=0
until docker exec "$run-postgres" pg_isready -h 127.0.0.1 -U szechuan > /dev/null 2>&1; do
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || { echo 'postgres did not start'; exit 1; }
  sleep 1
done

git -c core.autocrlf=false archive --format=tar HEAD | docker run -i --rm --init --name "$run-checks" --memory 3g --network "$run" \
  -e TEST_DATABASE_ADMIN_URL="postgresql://szechuan:szechuan@$run-postgres:5432/postgres" \
  node:24.21.0-slim sh -c '
  set -e
  mkdir /work
  tar -x -C /work
  cd /work
  node tools/check-comments.ts
  corepack enable > /dev/null
  timeout 600 pnpm install --frozen-lockfile > /tmp/install.log 2>&1 || { tail -40 /tmp/install.log; echo "pnpm install failed or took over 10 minutes"; exit 1; }
  pnpm format:check
  pnpm typecheck
  pnpm lint
  pnpm test
  pnpm test:db
  pnpm build
  echo "checks passed on $(node -v), $(uname -sr)"
'

git -c core.autocrlf=false archive --format=tar HEAD | docker build --quiet --tag szechuan-api:"$run" --file apps/api/Dockerfile - > /dev/null
git -c core.autocrlf=false archive --format=tar HEAD | docker build --quiet --target migrate --tag szechuan-migrate:"$run" --file apps/api/Dockerfile - > /dev/null
echo "the images build"
