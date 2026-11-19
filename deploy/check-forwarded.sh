#!/bin/sh
set -eu

site=${1:?usage: deploy/check-forwarded.sh https://szechuan.najafov.dev, run on the server after a deploy}
echo "This signs up through $site four times, each with a different forged X-Forwarded-For."
echo "It costs 3 anonymous demo accounts and this address's sign-up hour (3 accounts an hour per address)."

action=$(docker exec szechuan-web node -e "
const manifest = require('/app/apps/web/.next/server/server-reference-manifest.json')
const id = Object.keys(manifest.node).find((key) => manifest.node[key].exportedName === 'joinAsBuyer')
if (id === undefined) process.exit(1)
console.log(id)") || {
  echo "FAIL: szechuan-web's build has no joinAsBuyer action" >&2
  exit 1
}

outcomes=
for n in 1 2 3 4; do
  answer=$(curl --silent --show-error --max-time 15 "$site/" --data '[]' \
    --header "Next-Action: $action" --header 'Content-Type: text/plain;charset=UTF-8' --header "Origin: $site" \
    --header 'Accept: text/x-component' --header "X-Forwarded-For: 203.0.113.$((10 + n))")
  case $answer in
    *'"outcome":"joined"'*) outcomes="$outcomes joined" ;;
    *'"outcome":"rate_limited"'*) outcomes="$outcomes rate_limited" ;;
    *)
      echo "FAIL: sign-up $n answered something else: $(printf '%s' "$answer" | head -c 400)" >&2
      exit 1
      ;;
  esac
done

echo "The four sign-ups answered:$outcomes"
case $outcomes in
  *rate_limited) echo "The forged addresses were ignored, since the API counted every sign-up against one address." ;;
  *)
    echo "FAIL: four sign-ups with forged addresses all got accounts, so a forged X-Forwarded-For reaches the API." >&2
    exit 1
    ;;
esac
