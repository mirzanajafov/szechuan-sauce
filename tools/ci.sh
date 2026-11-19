#!/bin/sh
set -eu
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")/.."

postgres_image=$(docker compose config --images | grep '^postgres:')
redis_image=$(docker compose config --images | grep '^redis:')
run="szechuan-ci-$(date +%s)-$$"
commit=$(git rev-parse HEAD)
cleanup() {
  trap '' INT TERM HUP
  docker rm -f "$run-checks" "$run-migrate" "$run-api" "$run-api-mutants" "$run-worker" "$run-crowd" "$run-web" "$run-loadgen-drop" "$run-loadgen-capacity" \
    "$run-loadgen-rate" "$run-loadgen-pow-bench" "$run-api-solves" "$run-postgres" "$run-redis" > /dev/null 2>&1 || true
  docker network rm "$run" > /dev/null 2>&1 || true
  docker image rm szechuan-api:"$run" szechuan-migrate:"$run" szechuan-api-mutants:"$run" szechuan-loadgen:"$run" szechuan-crowd:"$run" \
    szechuan-web:"$run" > /dev/null 2>&1 || true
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

git -c core.autocrlf=false archive --format=tar "$commit" | docker run -i --rm --init --label szechuan-ci --name "$run-checks" --memory 3g --network "$run" \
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
  NODE_OPTIONS=--max-old-space-size=2560 pnpm lint
  pnpm test
  pnpm test:db
  pnpm build
  echo "checks passed on $(node -v), $(uname -sr)"
'

build() {
  dockerfile=$1
  shift
  git -c core.autocrlf=false archive --format=tar "$commit" | timeout 900 docker build --quiet --label szechuan-ci "$@" --file "$dockerfile" - > /dev/null
}
build apps/api/Dockerfile --tag szechuan-api:"$run"
build apps/api/Dockerfile --target migrate --tag szechuan-migrate:"$run"
build apps/api/Dockerfile --target mutants --tag szechuan-api-mutants:"$run"
build tools/loadgen/Dockerfile --tag szechuan-loadgen:"$run"
build tools/crowd/Dockerfile --tag szechuan-crowd:"$run"
build apps/web/Dockerfile --tag szechuan-web:"$run"
megabytes() {
  echo $(($(docker image inspect -f '{{.Size}}' "$1") / 1000000))
}
echo "the images build, the API at $(megabytes szechuan-api:"$run") MB, its mutants at $(megabytes szechuan-api-mutants:"$run") MB, the crowd at $(megabytes szechuan-crowd:"$run") MB and web at $(megabytes szechuan-web:"$run") MB"
production=$(docker image inspect -f '{{json .Config.Cmd}}' szechuan-api:"$run")
if [ "$production" != '["node","dist/main.js"]' ] || ! docker run --rm --label szechuan-ci szechuan-api:"$run" sh -c 'test -f dist/main.js && test ! -e dist-mutants'; then
  echo "the production image runs $production, or carries the mutants, or has no dist/main.js"
  exit 1
fi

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

answers() {
  name=$1
  port=$2
  path=$3
  status=$4
  timeout 5 docker exec "$name" node -e "fetch('http://127.0.0.1:$port$path', { signal: AbortSignal.timeout(2000) }).then((r) => process.exit(r.status === $status ? 0 : 1), () => process.exit(1))" > /dev/null 2>&1
}

failed() {
  echo "$1"
  docker logs --tail 40 "$2" 2>&1
  exit 1
}

healthy() {
  name=$1
  port=$2
  deadline=$(($(date +%s) + 60))
  until answers "$name" "$port" /health 200; do
    if [ "$(date +%s)" -ge "$deadline" ] || ! running "$name"; then
      failed "$name did not answer /health within 60 s" "$name"
    fi
    sleep 1
  done
}

settled() {
  name=$1
  logs=$(docker logs "$name" 2>&1) || failed "could not read $name's log" "$name"
  if ! running "$name" || printf '%s\n' "$logs" | grep -qF ' ERROR ['; then
    failed "$name stopped or logged an error once it was healthy" "$name"
  fi
}

docker exec "$run-postgres" createdb -U szechuan images
migrated=$(timeout --foreground -k 10 300 docker run --rm --init --label szechuan-ci --name "$run-migrate" --network "$run" -e DATABASE_URL="$images_url" \
  szechuan-migrate:"$run" 2>&1) || {
  echo "the migrate image failed:"
  echo "$migrated" | tail -20
  exit 1
}
committed=$(git ls-tree -d --name-only "$commit" packages/db/prisma/migrations/ | sed 's|.*/||' | LC_ALL=C sort)
applied=$(docker exec "$run-postgres" psql -U szechuan -d images -tAc \
  'SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name COLLATE "C"')
if [ -z "$committed" ] || [ "$applied" != "$committed" ]; then
  printf 'the migrate image applied:\n%s\nbut the commit has:\n%s\n' "$applied" "$committed"
  exit 1
fi
start "$run-api" 256m -e SESSION_KEYS="$ci_only_session_key" -e TRUSTED_PROXIES=none szechuan-api:"$run"
start "$run-api-mutants" 256m -e SESSION_KEYS="$ci_only_session_key" -e TRUSTED_PROXIES=none -e MUTANTS=M12,M13,M14,M15 szechuan-api-mutants:"$run"
start "$run-worker" 192m szechuan-api:"$run" node dist/worker.js
healthy "$run-api" 3150
healthy "$run-api-mutants" 3150
healthy "$run-worker" 3151
start "$run-crowd" 160m -e API_URLS="http://$run-api:3150" -e SESSION_KEYS="$ci_only_session_key" szechuan-crowd:"$run"
deadline=$(($(date +%s) + 60))
until docker logs "$run-crowd" 2>&1 | grep -qF 'the crowd is ready'; do
  if [ "$(date +%s)" -ge "$deadline" ] || ! running "$run-crowd"; then
    failed "$run-crowd did not seed its buyers and get ready within 60 s" "$run-crowd"
  fi
  sleep 1
done
sleep 5
settled "$run-api"
settled "$run-api-mutants"
settled "$run-worker"
running "$run-crowd" || failed "$run-crowd stopped while it waited for a demo drop" "$run-crowd"
start "$run-web" 192m -e API_URL="http://$run-api:3150" -e PORT=3160 -e EDGE_PROXY_HOST=edge-caddy szechuan-web:"$run"
deadline=$(($(date +%s) + 60))
until answers "$run-web" 3160 /results 200; do
  if [ "$(date +%s)" -ge "$deadline" ] || ! running "$run-web"; then
    failed "$run-web did not serve /results within 60 s" "$run-web"
  fi
  sleep 1
done
answers "$run-web" 3160 / 200 || failed "$run-web did not serve the demo page from the API" "$run-web"
answers "$run-web" 3160 /api/health 200 || failed "$run-web did not reach the API for its health" "$run-web"
timeout 5 docker exec "$run-api" node -e "fetch('http://$run-web:3160/results').then((r) => process.exit(r.status === 403 ? 0 : 1), () => process.exit(1))" > /dev/null 2>&1 ||
  failed "$run-web served a container that is not the edge proxy" "$run-web"
timeout 10 docker exec "$run-web" node --input-type=module -e "
const sent = Date.now()
const answer = await fetch('http://127.0.0.1:3160/api/live', { signal: AbortSignal.timeout(5000) })
const { value } = await answer.body.getReader().read()
const first = new TextDecoder().decode(value)
process.exit(first.startsWith('data:') && Date.now() - sent < 1500 ? 0 : 1)" > /dev/null 2>&1 ||
  failed "$run-web did not stream the live page's first event through its gate within 1.5 s" "$run-web"
timeout 15 docker exec "$run-web" node --input-type=module -e "
const manifest = (await import('/app/apps/web/.next/server/server-reference-manifest.json', { with: { type: 'json' } })).default
const action = Object.keys(manifest.node).find((key) => manifest.node[key].exportedName === 'joinAsBuyer')
const answer = await fetch('http://127.0.0.1:3160/', {
  method: 'POST',
  headers: { 'next-action': action, 'content-type': 'text/plain;charset=UTF-8', origin: 'http://127.0.0.1:3160', accept: 'text/x-component' },
  body: '[]',
})
process.exit((await answer.text()).includes('\"outcome\":\"joined\"') ? 0 : 1)" > /dev/null 2>&1 ||
  failed "$run-web did not carry a server action through its gate" "$run-web"
answers "$run-api" 3150 /drops/1 404 || failed "$run-api did not answer 404 for a drop the empty database doesn't have" "$run-api"
for script in drop capacity rate pow-bench; do
  said=$(timeout --foreground -k 10 60 docker run --rm --init --label szechuan-ci --name "$run-loadgen-$script" szechuan-loadgen:"$run" \
    node "src/$script.ts" 2>&1 || true)
  case $said in
    *"Error: usage: $script.ts"*) ;;
    *)
      echo "loadgen's $script.ts stopped before its usage line:"
      echo "$said" | tail -20
      exit 1
      ;;
  esac
done
timeout --foreground -k 10 60 docker run --rm --init --label szechuan-ci --name "$run-api-solves" szechuan-api:"$run" node --input-type=module \
  -e "const { solves } = await import('/app/dist/room/proof-of-work.js'); process.exit(typeof solves === 'function' ? 0 : 1)" > /dev/null 2>&1 ||
  { echo "the API image has no solves in dist/room/proof-of-work.js, which E5 times"; exit 1; }
echo "the images start"

POSTGRES_PASSWORD=ci SESSION_KEYS="$ci_only_session_key" docker compose -f docker-compose.yml -f docker-compose.prod.yml config --quiet ||
  { echo "the production compose file does not resolve"; exit 1; }
bash deploy/test.sh
MIGRATE_IMAGE=szechuan-migrate:"$run" CROWD_IMAGE=szechuan-crowd:"$run" sh deploy/backup/test.sh
