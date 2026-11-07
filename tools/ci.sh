#!/bin/sh
set -eu
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")/.."

postgres_image=$(docker compose config --images | grep '^postgres:')
redis_image=$(docker compose config --images | grep '^redis:')
run="szechuan-ci-$(date +%s)-$$"
cleanup() {
  trap '' INT TERM HUP
  docker rm -f "$run-checks" "$run-api" "$run-worker" "$run-postgres" "$run-redis" > /dev/null 2>&1 || true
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

images_url="postgresql://szechuan:szechuan@$run-postgres:5432/images"
ci_only_session_key='ci:Y2ktb25seS1zZXNzaW9uLWtleS1ub3QtYS1zZWNyZXQh'

start() {
  name=$1
  memory=$2
  shift 2
  docker run -d --init --label szechuan-ci --name "$name" --network "$run" --memory "$memory" \
    -e DATABASE_URL="$images_url" -e REDIS_URL="redis://$run-redis:6379" -e NO_COLOR=1 "$@" > /dev/null
}

running() {
  [ "$(docker inspect -f '{{.State.Running}}' "$1")" = true ]
}

healthy() {
  name=$1
  port=$2
  deadline=$(($(date +%s) + 60))
  until docker exec "$name" node -e "fetch('http://127.0.0.1:$port/health', { signal: AbortSignal.timeout(2000) }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))" > /dev/null 2>&1; do
    if [ "$(date +%s)" -ge "$deadline" ] || ! running "$name"; then
      echo "$name did not answer /health within 60 s"
      docker logs --tail 40 "$name" 2>&1
      exit 1
    fi
    sleep 1
  done
}

settled() {
  name=$1
  if ! running "$name" || docker logs "$name" 2>&1 | grep -qF ' ERROR ['; then
    echo "$name stopped or logged an error once it was healthy"
    docker logs --tail 40 "$name" 2>&1
    exit 1
  fi
}

docker exec "$run-postgres" createdb -U szechuan images
migrated=$(timeout 300 docker run --rm --init --label szechuan-ci --network "$run" -e DATABASE_URL="$images_url" szechuan-migrate:"$run" 2>&1) || {
  echo "the migrate image failed:"
  echo "$migrated" | tail -20
  exit 1
}
committed=$(git ls-tree -d --name-only HEAD packages/db/prisma/migrations/ | wc -l)
applied=$(docker exec "$run-postgres" psql -U szechuan -d images -tAc 'SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL')
if [ "$committed" -eq 0 ] || [ "$applied" -ne "$committed" ]; then
  echo "the migrate image applied $applied of the commit's $committed migrations"
  exit 1
fi
start "$run-api" 256m -e SESSION_KEYS="$ci_only_session_key" szechuan-api:"$run"
start "$run-worker" 192m szechuan-api:"$run" node dist/worker.js
healthy "$run-api" 3150
healthy "$run-worker" 3151
sleep 5
settled "$run-api"
settled "$run-worker"
for script in drop capacity rate; do
  said=$(timeout 60 docker run --rm --init --label szechuan-ci szechuan-loadgen:"$run" node "src/$script.ts" 2>&1 || true)
  case $said in
    *"Error: usage: $script.ts"*) ;;
    *)
      echo "loadgen's $script.ts stopped before its usage line:"
      echo "$said" | tail -20
      exit 1
      ;;
  esac
done
echo "the images start"
