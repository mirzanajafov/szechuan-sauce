#!/bin/sh
set -eu

usage='usage: deploy/check-forwarded.sh <site>, on the server after a deploy, then deploy/check-forwarded.sh <site> --one <action id> from another address'
site=${1:?$usage}
mode=${2:-}

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

post() {
  curl --silent --show-error --max-time 15 "$site/" --data '[]' --header "Next-Action: $action" \
    --header 'Content-Type: text/plain;charset=UTF-8' --header "Origin: $site" --header 'Accept: text/x-component' "$@"
}

sign_up() {
  if [ -n "$1" ]; then answer=$(post --header "X-Forwarded-For: $1"); else answer=$(post); fi
  case $answer in
    *'"outcome":"joined"'*) echo joined ;;
    *'"outcome":"rate_limited"'*) echo rate_limited ;;
    *) fail "a sign-up answered something else: $(printf '%s' "$answer" | head -c 400)" ;;
  esac
}

if [ "$mode" = --one ]; then
  action=${3:?$usage}
  echo "This signs up once through $site from this address, to show that another real address still gets an account. It costs 1 anonymous demo account."
  [ "$(sign_up '')" = joined ] || fail "a sign-up from a second real address was refused"
  echo "A second real address still signs up."
  exit 0
fi

echo "This signs up through $site four times, each with a different forged X-Forwarded-For."
echo "It costs 3 anonymous demo accounts and this address's sign-up hour (3 accounts an hour per address)."
action=$(docker exec szechuan-web node -e "
const manifest = require('/app/apps/web/.next/server/server-reference-manifest.json')
const id = Object.keys(manifest.node).find((key) => manifest.node[key].exportedName === 'joinAsBuyer')
if (id === undefined) process.exit(1)
console.log(id)") || fail "szechuan-web's build has no joinAsBuyer action"

first=$(sign_up 203.0.113.11)
[ "$first" = joined ] || fail "the first sign-up was refused, so this address already signed up within the hour and the check would prove nothing. Run it again in an hour."
outcomes=$first
for n in 2 3 4; do
  outcomes="$outcomes $(sign_up "203.0.113.$((10 + n))")"
done

echo "The four sign-ups answered: $outcomes"
[ "$outcomes" = "joined joined joined rate_limited" ] ||
  fail "expected three accounts and then a refusal for this one address, so a forged X-Forwarded-For changed what the API counted"
echo "The forged addresses were ignored: the API counted all four sign-ups against this one address."
echo "To show that a second real address still signs up, run from another machine: deploy/check-forwarded.sh $site --one $action"
