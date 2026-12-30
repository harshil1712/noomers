#!/usr/bin/env bash
# Read-only. Stops a deploy over an existing install whose database has not had
# migration 0010, which rebuilds the site tables (docs/upgrading.md).
# Usage: upgrade-preflight.sh <project-name>   (the `name` in project.config.ts)
set -euo pipefail
: "${CLOUDFLARE_API_TOKEN:?}" "${CLOUDFLARE_ACCOUNT_ID:?}"
name=${1:?usage: upgrade-preflight.sh <project-name>}
API=${CLOUDFLARE_API_BASE:-https://api.cloudflare.com/client/v4}/accounts/$CLOUDFLARE_ACCOUNT_ID

api() { # <path> [curl args] — prints .result, fails unless the call succeeded
  local path=$1 body
  shift
  body=$(curl -sS -m 20 -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "$@" "$API$path") &&
    jq -ce 'select(.success == true and (.result | type) == "array").result' <<<"$body" ||
    { echo "::error::Upgrade check failed: unexpected Cloudflare API response for $path" >&2; return 1; }
}

workers=$(api /workers/scripts)
if ! jq -e --arg n "$name-web" 'any(.[]; .id == $n)' <<<"$workers" >/dev/null; then
  echo "No $name-web Worker: new install."
  exit 0
fi

databases=$(api "/d1/database?name=$name-db")
db=$(jq -r --arg n "$name-db" '.[] | select(.name == $n).uuid' <<<"$databases")
if [ -n "$db" ]; then
  applied=$(api "/d1/database/$db/query" -H "Content-Type: application/json" \
    --data '{"sql":"SELECT name FROM __alchemy_migrations WHERE name = '"'0010_site_key_isolation.sql'"'"}')
  if jq -e '.[0].results | length == 1' <<<"$applied" >/dev/null; then
    echo "$name-db has migration 0010: safe to upgrade."
    exit 0
  fi
fi

echo "::error::This install is too old to upgrade automatically. Nothing was changed. See docs/upgrading.md."
exit 1
