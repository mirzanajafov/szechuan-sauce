#!/bin/sh
set -eu
export MSYS_NO_PATHCONV=1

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
  docker run --detach --label szechuan-ci --name "$name-$server" --network "$name" --env POSTGRES_PASSWORD=test "$postgres_image" \
    -c max_prepared_transactions=1 > /dev/null
  timeout 60 sh -c "until docker exec $name-$server pg_isready --host localhost --quiet; do sleep 1; done" ||
    fail "postgres ($server) did not start within 60 seconds"
done

backup() {
  docker run --rm --user 1000:1000 --network "$name" --volume "$name:/backups" --env PGUSER=postgres --env PGPASSWORD=test "$@" "$name" once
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
  docker exec "$server" psql --username postgres --quiet --no-align --tuples-only "$@"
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

psql "$name-postgres" \
  --command "CREATE TYPE drop_status AS ENUM ('scheduled', 'selling', 'ended', 'settled')" \
  --command 'CREATE TABLE drops (id bigserial PRIMARY KEY, status drop_status NOT NULL, starts_at timestamptz NOT NULL, demo boolean NOT NULL)' \
  --command 'CREATE TABLE reservations (id uuid PRIMARY KEY, drop_id bigint NOT NULL REFERENCES drops, key text NOT NULL, expires_at timestamptz NOT NULL, UNIQUE (drop_id, key))' \
  --command 'CREATE TABLE requests (id bigserial PRIMARY KEY, drop_id bigint NOT NULL REFERENCES drops, decided_at timestamptz, answer jsonb)' \
  --command "INSERT INTO drops (status, starts_at, demo) SELECT (ARRAY['scheduled','selling','ended','settled']::drop_status[])[1 + n % 4], now() - n * interval '1 minute', n % 2 = 0 FROM generate_series(1, 50) n" \
  --command "INSERT INTO reservations SELECT gen_random_uuid(), 1 + n % 50, 'key-' || n, now() + n * interval '1 second' FROM generate_series(1, 5000) n" \
  --command "INSERT INTO requests (drop_id, decided_at, answer) SELECT 1 + n % 50, CASE WHEN n % 3 = 0 THEN NULL ELSE now() END, jsonb_build_object('outcome', 'held', 'n', n) FROM generate_series(1, 3000) n"

backup --env PGHOST="$name-postgres"
expect "a good backup is marked successful and every dump is readable" \
  '[ -s /backups/last-success ] && ls /backups/db/*.dump | xargs -n 1 pg_restore --list > /dev/null'
expect "the health check passes after a good backup" 'backup check'

dump=$(docker run --rm --volume "$name:/backups" --entrypoint sh "$name" -c 'ls /backups/db/*.dump | tail -1')
docker run --rm --network "$name" --volume "$name:/backups" --env PGPASSWORD=test --entrypoint pg_restore "$name" \
  --host "$name-restored" --username postgres --dbname postgres --no-owner --exit-on-error "$dump" ||
  fail "the dump did not restore into an empty Postgres"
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
[ "$(psql "$name-restored" --command 'SELECT count(*) FROM reservations')" = 5000 ] || fail "the restore lost reservations"

expect "the health check fails once the last good backup is over 26 hours old" \
  'touch -d "27 hours ago" /backups/last-success && ! backup check'

docker run --detach --label szechuan-ci --name "$name-scheduler" --user 1000:1000 --volume "$name:/backups" "$name" > /dev/null
timeout 30 sh -c "until docker logs $name-scheduler 2>&1 | grep -q scheduled; do sleep 1; done" ||
  fail "the scheduler did not start within 30 seconds"
docker stop "$name-scheduler" > /dev/null
[ "$(docker inspect --format '{{.State.ExitCode}}' "$name-scheduler")" = 0 ] ||
  fail "the scheduler was killed instead of stopping on SIGTERM"

echo "backup tests passed, the restore included"
