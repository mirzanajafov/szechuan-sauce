#!/bin/sh
set -eu
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")/.."

docker compose up -d --wait postgres > /dev/null

git -c core.autocrlf=false archive --format=tar HEAD | docker run -i --rm --memory 3g --network szechuan_default \
  -e TEST_DATABASE_ADMIN_URL=postgresql://szechuan:szechuan@postgres:5432/postgres \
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
echo "the image builds"
