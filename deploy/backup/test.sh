#!/bin/sh
set -eu
export MSYS_NO_PATHCONV=1

usage='usage: MIGRATE_IMAGE=<the API image migrate target> CROWD_IMAGE=<the crowd image> deploy/backup/test.sh'
migrate_image=${MIGRATE_IMAGE:?$usage}
crowd_image=${CROWD_IMAGE:?$usage}
name=szechuan-backup-test-$$
postgres_image=postgres:17.10-alpine
cleanup() {
  docker rm --force "$name-postgres" "$name-restored" "$name-scheduler" > /dev/null 2>&1 || true
  docker network rm "$name" > /dev/null 2>&1 || true
  docker volume rm "$name" > /dev/null 2>&1 || true
  docker image rm "$name" > /dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 1' INT TERM

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

docker build --quiet --label szechuan-ci --tag "$name" "$(dirname "$0")" > /dev/null
docker network create --label szechuan-ci "$name" > /dev/null
docker volume create --label szechuan-ci "$name" > /dev/null
docker run --rm --volume "$name:/backups" --entrypoint chown "$name" 1000:1000 /backups
for server in postgres restored; do
  docker run --detach --label szechuan-ci --name "$name-$server" --network "$name" \
    --env POSTGRES_USER=szechuan --env POSTGRES_PASSWORD=test --env POSTGRES_DB=szechuan "$postgres_image" -c max_prepared_transactions=1 > /dev/null
  timeout 60 sh -c "until docker exec $name-$server pg_isready --host localhost --username szechuan --quiet; do sleep 1; done" ||
    fail "postgres ($server) did not start within 60 seconds"
done

backup() {
  docker run --rm --user 1000:1000 --network "$name" --volume "$name:/backups" --env PGUSER=szechuan --env PGDATABASE=szechuan --env PGPASSWORD=test "$@" "$name" once
}

backup_fails() {
  if output=$(backup "$@" 2>&1); then
    fail "backup with $* exited successfully"
  fi
  case $output in
    *'"message":"FAILED"'*) ;;
    *) fail "backup with $* did not run to its own failure: $output" ;;
  esac
}

expect() {
  docker run --rm --volume "$name:/backups" --entrypoint sh "$name" -c "$2" || fail "$1"
}

psql() {
  server=$1
  shift
  docker exec "$server" psql --username szechuan --dbname szechuan --quiet --no-align --tuples-only --set ON_ERROR_STOP=1 "$@"
}

migrate() {
  docker run --rm --label szechuan-ci --network "$name" --env DATABASE_URL="postgresql://szechuan:test@$1:5432/szechuan" "$migrate_image" > /dev/null 2>&1
}

checked() {
  docker run --rm --label szechuan-ci --network "$name" --env DATABASE_URL="postgresql://szechuan:test@$1:5432/szechuan" --env DROP_ID="$2" \
    --entrypoint node "$crowd_image" --input-type=module -e "
const { checkSettled } = await import('@szechuan/invariants')
const violations = await checkSettled({ databaseUrl: process.env.DATABASE_URL, dropId: Number(process.env.DROP_ID), timeoutMs: 10000 })
console.log(JSON.stringify(violations))"
}

nothing_kept='[ -z "$(find /backups/db -name "szechuan-*")" ] && [ ! -e /backups/last-success ]'

backup_fails --env PGHOST=missing.invalid
expect "a failed dump leaves no dump, no partial file and no success mark" "$nothing_kept"
expect "the health check fails before any backup has succeeded" '! backup check'

psql "$name-postgres" --command 'CREATE TABLE held (id int)' --command 'BEGIN' --command 'LOCK TABLE held' \
  --command "PREPARE TRANSACTION 'held'"
status=0
backup --env PGHOST="$name-postgres" --env DUMP_TIMEOUT=3s > /dev/null 2>&1 || status=$?
psql "$name-postgres" --command "ROLLBACK PREPARED 'held'" --command 'DROP TABLE held'
[ "$status" -eq 124 ] || fail "a dump stuck behind a lock ended with $status, not the timeout's 124"
expect "a dump stuck behind a lock is given up and leaves nothing behind" "$nothing_kept"

migrate "$name-postgres" || fail "the migrations did not apply to the source database"
drop=$(psql "$name-postgres" --command "
  INSERT INTO accounts (id) SELECT gen_random_uuid() FROM generate_series(1, 9);
  WITH created AS (
    INSERT INTO drops (name, stock, approach, room, opens_at, starts_at, ends_at, hold_seconds, status, ended_at, settled_at, demo)
    VALUES ('restore', 10, 'update', false, now() - interval '5 minutes', now() - interval '5 minutes', now() - interval '3 minutes', 10,
      'settled', now() - interval '3 minutes', now() - interval '2 minutes', true)
    RETURNING id
  ), counter AS (
    INSERT INTO drop_stock (drop_id, available) SELECT id, 3 FROM created
  ), held AS (
    INSERT INTO reservations (id, drop_id, account_id, idempotency_key, status, expires_at, created_at, confirmed_at, released_at)
    SELECT gen_random_uuid(), created.id, account.id, 'key-' || account.n, CASE WHEN account.n <= 7 THEN 'confirmed' ELSE 'expired' END::reservation_status,
      now() - interval '4 minutes' + interval '10 seconds', now() - interval '4 minutes',
      CASE WHEN account.n <= 7 THEN now() - interval '4 minutes' + interval '2 seconds' END,
      CASE WHEN account.n > 7 THEN now() - interval '4 minutes' + interval '11 seconds' END
    FROM created, (SELECT id, row_number() OVER (ORDER BY id) AS n FROM accounts) account
    RETURNING id, status, idempotency_key, created_at, confirmed_at
  ), paid AS (
    INSERT INTO payments (id, reservation_id, idempotency_key, status, created_at, decided_at)
    SELECT gen_random_uuid(), id, 'pay-' || idempotency_key, 'succeeded', created_at + interval '1 second', confirmed_at FROM held WHERE status = 'confirmed'
  )
  SELECT id FROM created") || fail "the settled drop could not be seeded"

backup --env PGHOST="$name-postgres"
expect "a good backup is marked successful and every dump is readable" \
  '[ -s /backups/last-success ] && ls /backups/db/*.dump | xargs -n 1 pg_restore --list > /dev/null'
expect "the health check passes after a good backup" 'backup check'

dump=$(docker run --rm --volume "$name:/backups" --entrypoint sh "$name" -c 'ls /backups/db/*.dump | tail -1')
docker run --rm --network "$name" --volume "$name:/backups" --env PGPASSWORD=test --entrypoint pg_restore "$name" \
  --host "$name-restored" --username szechuan --dbname szechuan --no-owner --exit-on-error "$dump" ||
  fail "the dump did not restore into an empty database as the szechuan role"
tables=$(psql "$name-postgres" --command "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1")
[ "$tables" = "$(psql "$name-restored" --command "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1")" ] ||
  fail "the restore has other tables than the source"
for table in $tables; do
  rows="SELECT count(*) || ' ' || md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) FROM $table t"
  [ "$(psql "$name-postgres" --command "$rows")" = "$(psql "$name-restored" --command "$rows")" ] || fail "$table's rows differ after the restore"
done
sequences="SELECT sequencename || ' ' || coalesce(last_value::text, 'unused') FROM pg_sequences WHERE schemaname = 'public' ORDER BY 1"
[ "$(psql "$name-postgres" --command "$sequences")" = "$(psql "$name-restored" --command "$sequences")" ] ||
  fail "a restored sequence stands somewhere else than the source's"
migrate "$name-restored" || fail "migrate deploy did not accept the restored database"
source_verdict=$(checked "$name-postgres" "$drop")
[ "$source_verdict" = "$(checked "$name-restored" "$drop")" ] || fail "checkSettled reads the restored drop differently from the source"
[ "$source_verdict" = '[]' ] || fail "the seeded drop is not clean to begin with: $source_verdict"

expect "the health check fails once the last good backup is over 26 hours old" \
  'touch -d "27 hours ago" /backups/last-success && ! backup check'

docker run --detach --label szechuan-ci --name "$name-scheduler" --user 1000:1000 --volume "$name:/backups" "$name" > /dev/null
timeout 30 sh -c "until docker logs $name-scheduler 2>&1 | grep -q scheduled; do sleep 1; done" ||
  fail "the scheduler did not start within 30 seconds"
docker stop "$name-scheduler" > /dev/null
[ "$(docker inspect --format '{{.State.ExitCode}}' "$name-scheduler")" = 0 ] ||
  fail "the scheduler was killed instead of stopping on SIGTERM"

echo "backup tests passed: the real migrations restored as szechuan, migrate deploy accepted them, and checkSettled reads the drop the same"
