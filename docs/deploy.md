# Deploy setup

CI runs `alchemy deploy`. The root `deploy`/`deploy:dev` scripts exist for CI
parity — `deploy` sets `ALCHEMY_STAGE=prod`, which `alchemy.run.ts` needs to
provision prod resources (custom domains, the real Turnstile widget, the email
sending subdomain). They are **not** a manual deploy path: production still
ships only through a merged PR (see `deploy` skill / AGENTS.md rule 1).

Production-only secrets go in the GitHub `production` environment (restricted to `main`).
`CLOUDFLARE_API_TOKEN` is a single repository secret shared by the Preview and production
workflows; the production job reads it because an environment without a secret of that name
falls back to the repository secret.

One account-owned Cloudflare API token (Manage Account → Account API Tokens). Put the
Account permissions in a policy whose resource is the account and the Zone permissions in a
separate policy on your zone; account permissions inside a zone policy grant nothing.
`scripts/cf-token-preflight.sh` (first deploy step) names any missing permission.

- Account · Workers Scripts · Write
- Account · D1 · Write
- Account · Workers R2 Storage · Write
- Account · Secrets Store · Write
- Account · Account API Tokens · Edit
- Account · Cloudflare Turnstile · Write
- Account · Email Sending · Write
- Zone `<domain>` · Workers Routes · Write
- Zone `<domain>` · Zone · Read
- Zone `<domain>` · Dynamic URL Redirects · Edit

Use **Workers Scripts · Write** even though the dashboard labels it Legacy (no deprecation
date; Cloudflare promises advance notice), not the new Workers Admin/Editor roles: per
Cloudflare's API spec, custom domains, static-asset upload sessions and Worker Previews
accept only Workers Scripts Write. Secrets Store is for Alchemy's state store
(`alchemy-state-store`). No DNS permission is needed (custom domains create their own records).

| Secret                                      | Scope                                                                         | Notes                                         |
| ------------------------------------------- | ----------------------------------------------------------------------------- | --------------------------------------------- |
| `CLOUDFLARE_API_TOKEN`                      | see the token table above                                                     | Repository secret, shared by preview and prod |
| `CLOUDFLARE_ACCOUNT_ID`                     | Account ID (dashboard → overview)                                             |                                               |
| `CLOUDFLARE_ZONE_ID`                        | Zone ID for the apex domain                                                   | Prod only — Turnstile + Email                 |
| `WORKERS_DEV_SUBDOMAIN`                     | your `*.workers.dev` subdomain                                                | Used to build preview URLs                    |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Google OAuth client; redirect `https://app.<domain>/api/auth/callback/google` | Optional — empty disables Google              |
| `OWNER_ADMIN_EMAIL`                         | verified owner email for admin bootstrap                                      | Set before first signup on a fresh install    |
| `SIGNUP_DISABLED`                           | `production` **variable** (not secret) — `true` closed, `false` always open   | Unset closes on any admin, site or API key    |

**First deploy:** a new project's first PR can't get a Worker Preview —
previews are versions of the production Workers, which don't exist until the
first merge to main deploys them. Merge the first PR on green CI; every later
PR gets a preview.

Alchemy state lives in the account (`Cloudflare.state()`: the `alchemy-state-store` Worker
plus its Secrets Store secrets), so no extra state secrets are needed.

PR previews need `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` + `WORKERS_DEV_SUBDOMAIN`
as required repository secrets — the Preview job fails without them.

## noomers resources

On top of the table above the token also needs, because
`alchemy.run.ts` provisions the analytics pipeline:

| Permission                                     | Why                                   |
| ---------------------------------------------- | ------------------------------------- |
| Account · Pipelines · Write                    | `EVENT_STREAM` stream, sink, pipeline |
| Account · Workers R2 Data Catalog · Write      | `noomers.events` Iceberg table (sink) |
| Account · Workers R2 SQL · Read                | minting the read-only Basin SQL token |
| Account · Cloudflare Workers KV Storage · Read | DO state inspection (optional)        |

### Additional secrets (noomers analytics)

`alchemy.run.ts` mints `BETTER_AUTH_SECRET`, the Basin SQL
token (`R2_SQL_TOKEN`) and the Data Catalog sink token, and derives
`CF_ACCOUNT_ID` and `R2_SQL_BUCKET` from the provisioned account and bucket —
none of these are secrets you set.

| Name                     | Kind                                        | Purpose                                                                   |
| ------------------------ | ------------------------------------------- | ------------------------------------------------------------------------- |
| `SERVER_EVENTS_TOKEN`    | `production` environment secret             | Optional first-party server tracker token                                 |
| `R2_SQL_IMPORT_TABLE`    | `production` environment variable, optional | Imported-history table UNIONed into queries (`scripts/plausible-import/`) |
| `CF_TRACKER_SCRIPT_NAME` | `production` environment variable, optional | Custom tracker script path                                                |

### Iceberg erasure

Basin SQL is read-only, so deleting a site's history is a manual command
run by the owner after deleting the site in the dashboard:

```sh
CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... R2_SQL_BUCKET=...   uv run scripts/iceberg-erasure/erase.py <site_key>
```

Pass the site's storage identity (`site_key`), not its domain — event rows
are stored under `site_key`. The dashboard delete response returns it as
`site_key`, and the site's tombstone row records it too.
If imported Plausible history is enabled (`R2_SQL_IMPORT_TABLE`), pass
`ICEBERG_TABLES=noomers.events,noomers.events_import` so imported rows are
erased alongside `noomers.events`.

The API token needs Basin Catalog Write + R2 Storage Write.
`R2_SQL_BUCKET` is the stage's warehouse bucket — find it in the R2
dashboard (the prod bucket is `noomers-warehouse`).
The command counts the site's rows, asks for confirmation (`--yes` skips),
row-deletes them through Basin Catalog, and verifies nothing is left.
Managed snapshot expiration on the Data Catalog (enabled in
`alchemy.run.ts`) then removes the data files.

### Migrations of note

- `0007_site_key.sql` adds `sites.site_key` / `site_tombstones.site_key` and
  backfills them from `domain`. Its `AFTER INSERT` triggers default
  `site_key` to `domain` on new rows, so a rollback to the pre-site_key
  worker keeps writing valid rows — a rolled-back deploy never produces
  `NULL` site keys that the new code would fail closed on.
- `0008_visitor_salts.sql` introduces the `visitor_salts` table. On deploy
  day the salt is minted fresh, so visitor counts for the first UTC day
  step once at cutover (continuing visitors count as new until the next
  daily rotation).

## Recover a self-hosted login

If the last admin deletes their login, sites and history remain. Existing sites or API keys block both default signup and automatic first-admin promotion. Set `OWNER_ADMIN_EMAIL` to the intended owner and temporarily set `SIGNUP_DISABLED=false` if they need to register. Have them verify their email and sign in, then restore the signup setting.

The new login gets a new user ID, even for the same email. Verify ownership and explicitly assign only the intended unowned sites to that ID in D1. Create new API keys; old keys do not transfer. A temporary ban also disables keys until Better Auth clears the ban on sign-in or an admin lifts it.

### Ownership, realtime access, and cleanup timing

Upgraded installs can intentionally contain sites with `owner_id NULL` when the migration could not prove one eligible owner. Public browser collection for those active sites continues, but no dashboard, Sites API, Stats API, or realtime session can manage them until an operator explicitly maps them to a verified user ID. Do not rerun the automatic backfill after resolving accounts by hand.

Realtime WebSockets carry a five-minute access lease. Loss of access is enforced when the Durable Object closes an expired socket with code `4001`; because enforcement is lease-based and checked on the realtime tick, revocation takes about five minutes rather than being instantaneous. Deleting a site closes its realtime sockets and attempts to purge that site's realtime object immediately; if the purge fails, the worker retries it once inline with a fresh object stub; if both attempts fail, the deletion response remains a warning. With normal alarm delivery, the realtime buffer self-expires within 45 minutes after a failed purge (30-minute retention plus a 15-minute idle tick). Later manual Iceberg erasure is still the operator-run process documented above — no guaranteed physical cleanup deadline is implied.

`SERVER_EVENTS_TOKEN` is a deployment-wide self-hosting escape hatch. Keep it self-host only and do not distribute it to customers; it must be disabled by the future hosted-mode step before multi-customer server ingestion is offered.

## Before going live

- Events are accepted only after `EVENT_STREAM.send` confirms ingest — if
  Pipelines is down collection returns 500 and the tracker does not retry,
  so those events are lost.
- After the first deploy, check `https://app.<domain>/api/health/ready`
  returns `ready` before pointing real sites at it. It's public and
  per-IP rate-limited; it reports only overall status and per-component
  ok flags — failures are logged to Workers Observability, not the body.
- Set `OWNER_ADMIN_EMAIL` before the public URL is live, or the first
  stranger to sign up becomes admin.
- Optional: if a site sees collection abuse, add a Cloudflare WAF
  rate-limiting rule on `/collect` (not provisioned).
- The `Uptime` workflow probes `/api/health/ready` every 30 minutes; a
  failed scheduled run emails the repo owner (GitHub's default). GitHub
  disables scheduled workflows after 60 days without repo activity —
  re-enable it from the Actions tab if that happens.
