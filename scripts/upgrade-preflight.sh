#!/usr/bin/env bash
# Read-only check that an upgrade deploy will not surprise the install.
# Stops the deploy when the install predates the fixed database name, or when
# the applied schema needs a maintenance window the operator has not confirmed.
# Usage: upgrade-preflight.sh <project-name>   (the `name` in project.config.ts)
# UPGRADE_CONFIRMED=true marks a confirmed maintenance window (workflow input).
set -uo pipefail
: "${CLOUDFLARE_API_TOKEN:?}" "${CLOUDFLARE_ACCOUNT_ID:?}"
API=${CLOUDFLARE_API_BASE:-https://api.cloudflare.com/client/v4}
A=$CLOUDFLARE_ACCOUNT_ID
name=${1:?usage: upgrade-preflight.sh <project-name>}
db_name="$name-db"

fail() { echo "::error::$1"; exit 1; }

# get/query run inside $(...) — their errors go to stderr and their exit
# status propagates; callers must exit on failure.

get() { # <path> — body on stdout; requires success == true and result an array
  local body
  body=$(curl -sS -m 20 -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "$API$1") || {
    echo "::error::Cloudflare API request failed for $1" >&2; return 1; }
  [ "$(jq -r '.success == true and (.result | type) == "array"' <<<"$body" 2>/dev/null)" = "true" ] || {
    echo "::error::Cloudflare API error for $1 ($(jq -r '[.errors[]? | "\(.code) \(.message)"] | join("; ")' <<<"$body" 2>/dev/null))" >&2
    return 1; }
  printf '%s' "$body"
}

query() { # <sql> — result rows JSON on stdout; requires success on both levels
  local body
  body=$(curl -sS -m 20 -X POST -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
    -H "Content-Type: application/json" \
    --data "$(jq -n --arg sql "$1" '{sql: $sql}')" \
    "$API/accounts/$A/d1/database/$db_uuid/query") || {
    echo "::error::Cloudflare API request failed for D1 query on $db_name" >&2; return 1; }
  [ "$(jq -r '.success == true and .result[0].success == true' <<<"$body" 2>/dev/null)" = "true" ] || {
    echo "::error::Cloudflare API error querying $db_name ($(jq -r '[.errors[]? | "\(.code) \(.message)"] | join("; ")' <<<"$body" 2>/dev/null))" >&2
    return 1; }
  jq '.result[0].results' <<<"$body"
}

# The name filter is a prefix match and the list is paginated, so walk pages
# until the exact name appears or a page comes back empty.
db_uuid=
page=1
while :; do
  dbs=$(get "/accounts/$A/d1/database?name=$db_name&per_page=100&page=$page") || exit 1
  match=$(jq -c --arg n "$db_name" 'first(.result[] | select(.name == $n)) // empty' <<<"$dbs")
  if [ -n "$match" ]; then
    db_uuid=$(jq -r 'if (.uuid | type) == "string" and .uuid != "" then .uuid else empty end' <<<"$match")
    [ -n "$db_uuid" ] || fail "Matched database '$db_name' has no usable uuid"
    break
  fi
  [ "$(jq '.result | length' <<<"$dbs")" = 0 ] && break
  page=$((page + 1))
  [ "$page" -gt 50 ] && fail "Database list did not converge after 50 pages"
done

if [ -z "$db_uuid" ]; then
  workers=$(get "/accounts/$A/workers/scripts") || exit 1
  if [ -n "$(jq -r --arg w "$name-web" '[.result[]? | select(.id == $w).id][0] // empty' <<<"$workers")" ]; then
    fail "The Worker '$name-web' exists but database '$db_name' does not. Either this install predates 10 December 2026 — deploying would connect it to a new, empty database, so stay on the current version (docs/upgrading.md) — or production was never deployed and the Worker came from a dev deploy ('npx alchemy destroy --stage dev' removes it and its test data, then re-run this workflow)."
  fi
  echo "No '$db_name' database and no '$name-web' Worker: fresh install, nothing to check."
  exit 0
fi

# Migration state, from Alchemy's own bookkeeping. __alchemy_migrations records
# each applied file last, so objects only 0010 creates (*_next tables, two of its
# indexes) without its history row mean it stopped partway.
rows=$(query "SELECT coalesce(max(type = 'table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' AND name != '__alchemy_migrations'), 0) AS has_tables, coalesce(max(type = 'table' AND name = '__alchemy_migrations'), 0) AS has_history, coalesce(max(type = 'table' AND name = 'sites'), 0) AS has_sites, coalesce(max(name IN ('sites_next', 'custom_properties_next', 'site_tombstones_next', 'sites_domain_idx', 'site_tombstones_domain_owner_idx')), 0) AS has_partial FROM sqlite_master") \
  || exit 1
read -r has_tables has_history has_sites has_partial <<<"$(jq -r '.[0] | "\(.has_tables) \(.has_history) \(.has_sites) \(.has_partial)"' <<<"$rows" 2>/dev/null)"
for f in "$has_tables" "$has_history" "$has_sites" "$has_partial"; do
  { [ "$f" = 0 ] || [ "$f" = 1 ]; } || fail "Could not read the migration state of $db_name"
done

if [ "$has_tables" = 0 ]; then
  echo "$db_name has no tables yet: migrations have never run, nothing to check."
  exit 0
fi
[ "$has_history" = 1 ] || fail "$db_name has tables but no __alchemy_migrations bookkeeping: unrecognised migration state, do not deploy (docs/upgrading.md)."

rows=$(query "SELECT coalesce(max(name = '0010_site_key_isolation.sql'), 0) AS has_0010 FROM __alchemy_migrations") || exit 1
has_0010=$(jq -r '.[0].has_0010' <<<"$rows" 2>/dev/null)
{ [ "$has_0010" = 0 ] || [ "$has_0010" = 1 ]; } || fail "Could not read the migration state of $db_name"

if [ "$has_0010" = 1 ]; then
  echo "$db_name is at migration 0010 or newer: no maintenance window needed."
  exit 0
fi

if [ "$has_partial" = 1 ] || [ "$has_sites" = 0 ]; then
  fail "$db_name shows a migration that stopped partway. Do not retry the deploy: keep traffic blocked and restore the database to the restore point first (docs/upgrading.md)."
fi

if [ "${UPGRADE_CONFIRMED:-}" = "true" ]; then
  echo "::notice::Maintenance window confirmed: upgrading $db_name through the site-table rebuild (migration 0010)."
  exit 0
fi
fail "This upgrade rebuilds the site tables (migration 0010) and needs a maintenance window and a restore point. Follow docs/upgrading.md, then run the 'Deploy prod' workflow manually with the confirm box ticked."
