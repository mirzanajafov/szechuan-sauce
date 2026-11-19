#!/bin/sh
set -eu
unset MSYS_NO_PATHCONV

work=$(mktemp -d)
trap 'rm -rf -- "${work:?}"' EXIT
trap 'exit 1' INT TERM

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

script="$(cd "$(dirname "$0")" && pwd)/deploy.sh"

git init --quiet --bare "$work/origin.git"
git clone --quiet "$work/origin.git" "$work/app" 2> /dev/null
cd "$work/app"
git config user.email deploy-test@example.com
git config user.name "Deploy test"
git config core.autocrlf false
mkdir deploy
cp "$script" deploy/deploy.sh
echo old > release
git add .
git commit --quiet --message old
git branch --move main
git push --quiet origin main
old=$(git rev-parse HEAD)
echo new > release
git commit --quiet --all --message new
git push --quiet origin main
new=$(git rev-parse HEAD)

mkdir "$work/bin"
shebang='\043!/bin/sh\n'
printf "$shebang" > "$work/bin/sleep"
printf "$shebang" > "$work/bin/docker"
cat >> "$work/bin/docker" << 'EOF'
echo "$*" >> "$WORK/calls"
release=$(cat release)
broken() {
  [ "$release" = new ] && [ "$BREAK" = "$1" ]
}
case "$*" in
  *" run --rm backup once") [ "$BREAK" != backup ] ;;
  *" run --rm migrate") ! broken migrate ;;
  *" up -d "*) ! broken up ;;
  *szechuan-crowd) if broken health || broken crowd; then echo starting; else echo healthy; fi ;;
  inspect*) if broken health; then echo starting; else echo healthy; fi ;;
esac
EOF
chmod +x "$work/bin/sleep" "$work/bin/docker"

deploy() {
  git reset --quiet --hard "$old"
  : > "$work/calls"
  status=0
  output=$(WORK=$work BREAK=$1 PATH="$work/bin:$PATH" bash deploy/deploy.sh 2>&1) || status=$?
  ups=$(grep -c " up -d " "$work/calls" || true)
}

expect() {
  case $output in
    *"$2"*) ;;
    *) fail "$1: no \"$2\" in: $output" ;;
  esac
}

rolled_back() {
  [ "$status" = 1 ] || fail "$1 exited $status"
  [ "$(git rev-parse HEAD)" = "$old" ] || fail "$1 did not go back to the old commit"
  expect "$1" "Rolled back."
}

deploy nothing
[ "$status" = 0 ] || fail "a clean deploy exited $status"
[ -d backups ] || fail "a deploy did not make the backups folder"
[ "$(git rev-parse HEAD)" = "$new" ] || fail "a clean deploy is not on the new commit"
expect "a clean deploy" "Live:"
head -1 "$work/calls" | grep -q " run --rm backup once" || fail "a deploy did not back up first"

deploy backup
[ "$status" != 0 ] || fail "a deploy went on after its backup failed"
[ "$(git rev-parse HEAD)" = "$old" ] || fail "a failed backup still moved the checkout"
[ "$ups" = 0 ] || fail "a failed backup still replaced containers"

deploy up
rolled_back "a failed up"
[ "$ups" = 2 ] || fail "a failed up ran up $ups times instead of twice"

deploy health
rolled_back "a release that never turns healthy"
[ "$ups" = 2 ] || fail "a release that never turns healthy ran up $ups times instead of twice"

deploy crowd
rolled_back "a release whose crowd never gets ready"

deploy migrate
rolled_back "a failed migration"
[ "$ups" = 1 ] || fail "a failed migration replaced containers $ups times instead of only in the rollback"

echo "deploy tests passed"
