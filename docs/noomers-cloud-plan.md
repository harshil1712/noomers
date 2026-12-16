# noomers Cloud: one application, two ways to run it

**Status:** Steps 1–4 are implemented and tested locally. No remote migration, Cloud deployment or public signup has been enabled.

## Decision: a person owns each site

Use the existing Better Auth user ID. If Alice owns three sites, one subscription covers their combined usage. Bob has his own sites and bill. Signing in with the same email after deleting an account does not restore ownership: the ID, not the email, is the identity.

No workspaces, memberships, new roles, invitations, ownership transfers, or account switcher for launch. If sharing becomes useful, add access to individual sites after the beta. A shared site would still count against its owner's plan, not a guest's. Revisit organizations only if customers actually need shared billing or independent ownership of groups of sites.

## Delivery order

1. **Reusable Worker (done locally).** `createApp()` serves self-hosters. A temporary second build added routes and a nested account page without copying the dashboard. Both builds served dashboard links and tracker assets under local test settings. This did not verify a live Cloud deployment.
2. **Record who owns what (done locally).** One new column, two query indexes, and explicit ownership on new site writes. That step kept single-owner access. Do not confuse recording ownership with enforcing it.
3. **Enforce ownership (done locally).** Use the same owner ID for dashboard, API and realtime operations. Test two unrelated owners before admitting any additional users.
4. **Enable multiple users in isolation (done locally).** Verified users own their own sites and keys without admin promotion. Preserve deployer-controlled signup. No public signup yet.
5. **Private Cloud and paid pilot.** Verify domain control, pricing, recovery and deletion before onboarding paying customers. Revisit sharing only after real demand.

## 1. Keep one application

- **Public `noomers`:** the complete self-hosted deployment, tracker, dashboard, collector, analytics, APIs, ownership checks, export/import and deletion tools. No plan limits, private dependencies, license checks or calls home.
- **Private `noomers-cloud`:** managed signup, domain proof, payments, usage, support, retention jobs and operating the service. One subscription per user, not per site. Hosted restrictions can narrow access but never confer ownership.
- **Distribution:** pin a tested public revision, not a moving branch or fork. Build the public SPA and tracker unchanged. Register extra routes before the API and asset fallbacks, preserve the `SiteEvents` export and stage `/cloud/` assets separately in the same output. Do not extract packages or add a second Worker without a demonstrated need. Test nested routes, assets, auth callbacks, realtime and readiness on the beta origin before launch.
- **Storage:** keep the OSS `DB` and its migration directory independent. In the future private Alchemy stack, use its own instance of the public schema plus a private `CLOUD_DB` for billing, domain proof and usage. Link by `user.id`; do not assume cross-database transactions. Make provisioning retryable, reconcile interrupted changes and test concurrent last-slot claims. Do not query the payment provider in the collection path.

## 2. Direct ownership in OSS

### Step 2: the smallest schema change

| Existing data                                       | Proposed change                                                                                                                                                                           |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Better Auth `user`                                  | Reuse `id` unchanged. Do not create another account table.                                                                                                                                |
| `sites`                                             | Add nullable `owner_id` referencing `user(id)` with `ON DELETE SET NULL`. Index `(owner_id, domain)` for owner-filtered pagination. Require a real owner for every new application write. |
| `api_keys`                                          | Reuse non-null `created_by` as the immutable owner. Index `(created_by, created_at)` for listing. No duplicate `owner_id`, key rotation or table rebuild.                                 |
| Goals, properties, tombstones, realtime and history | No schema changes. Goals and properties inherit site access. Preserve permanent tombstones, domain uniqueness, tracker IDs and `site_key`. Do not rewrite Iceberg or visitor identifiers. |

**Why these indexes:** `SitesRepository.list` uses a domain cursor and `ORDER BY domain`, not creation time. The composite index supports that order within an owner. Key lists sort by creation time instead. Keep ownership nullable for recovery; no `NOT NULL` rebuild or blanket admin access to orphaned sites.

**Upgrade:** migration `0009` assigns existing sites only if there is exactly one legacy admin in total and that user is verified and not banned. Never select the oldest user, a key creator, or the next person who signs in. Leave ambiguous ownership unset and require an explicit operator mapping to verified user IDs before enabling owner-scoped access. A fresh install has nothing to backfill.

**Write paths:** dashboard creation uses the authenticated session's `user.id`. Sites API creation uses the validated key's `created_by`. Both call the same site creation method with a required `ownerId`. Never accept an owner ID from the request.

**Key validation:** `created_by` is not a foreign key. In `findActiveByHash`, join the unrevoked key to an existing verified, non-banned user. During Steps 2–3 the user also had to be an admin; Step 4 removes that role condition. Have `requireAPIKey` return the owner ID and scope on success. Preserve token hashes, prefixes, existing revocation timestamps, last-used handling and response shapes. A missing creator makes a key unusable without a cleanup job. Never reassign it. Replace synthetic `createdBy: "test"` fixtures with real eligible users.

**Self-hosted deletion and recovery:** Settings promises that deleting a self-hosted login leaves sites and history intact. Use `ON DELETE SET NULL`, not cascade or a late restriction that could fail after sessions and credentials were removed. Legacy admin removal also bypassed Better Auth's self-service `beforeDelete` hook before Step 4 removed those endpoints. The live user join disables orphaned keys in either path. Keep browser collection working for active sites, but never grant dashboard or API access based on a null owner. Cloud must route self-service deletion through the hosted erasure flow below before removing the identity. Never let a direct auth deletion orphan hosted sites.

**Bootstrap:** Step 2 guarded both default signup availability (`signup.ts`) and automatic first-admin promotion (`auth.ts`) when sites or API keys already existed. Allowing registration did not imply promotion. Step 4 removes promotion entirely; keep verified-user recovery separate from assigning data. An operator must explicitly map unresolved sites to verified IDs; do not build a recovery UI for the pilot.

**Readiness:** replace the unscoped `SitesRepository.list()` in `readiness.ts` with a minimal schema probe such as `SELECT 1 FROM sites WHERE owner_id IS NOT NULL LIMIT 1`. An empty result is healthy; a missing table or missing column is not. Keep the existing Basin check and public response unchanged.

**Step 2 checks:** exercise fresh install, populated upgrade, zero or multiple admins, unverified or disabled admin, orphaned and revoked keys, deletion and re-registration with the same email, and new sites created both ways. Test writes by an older Worker during rollout. Drain old writers and audit remaining null owners before Step 3; do not rerun an automatic backfill against intentionally orphaned sites. Confirm the original owner's tracker, reports and valid keys still work. No additional user access ships in this step. Cover both account deletion paths and readiness on empty and unmigrated databases. Treat Steps 2 and 3 as one release gate: the intermediate global-admin code is not safe to serve unresolved or multi-owner data.

### Step 3: enforce one rule everywhere

An authenticated caller can manage only sites and keys they own. Require an explicit owner ID for site management, key listing and revocation, and the shared deletion service. Never allow an optional filter where omission means all rows. Keep the public collector's active-domain lookup separate. No new permissions framework.

- **Dashboard:** filter sites before pagination or totals. Resolve the owned site before goals, properties, cache lookups or historical queries, including `mutateGoal`. Clear stale client state on account change. Preserve timezone semantics and the `site_key` predicate on every live and import scan.
- **API:** scope key listing and revocation by `created_by`. Keep `stats` read-only and `sites` full access only within that owner's sites. Keep `team_id=default` as a compatibility value, not a selector. Unowned sites behave like missing sites.
- **Mutations:** scope updates, the tombstone insert and every dependent delete in the same batch, not just the final site delete. Purge only the correct realtime object. Preserve immediate deletion behavior and retry failed cleanup.
- **Realtime and ingestion:** use the owner-filtered site lookup rather than global collection status before a socket opens and close existing connections on loss of access. Preserve browser collection, domain checks, rate limits and privacy guarantees. Leave the deployment-wide `SERVER_EVENTS_TOKEN` unset on shared installations; add revocable per-site credentials before offering hosted server ingestion.

**Gate:** test Alice and Bob with distinct sessions, both key scopes, warm caches, pagination, site creation, updates, goals, deletes, realtime and revoked access through the real Worker. Check both responses and unchanged data on denied operations. Explicitly verify that a denied delete leaves the other site's goals, properties, tombstones and realtime data untouched. Verify that public tracking still works. Once multiple owners are live, roll back only to an owner-aware release.

### Step 4: role-free independent accounts (done locally)

The public application has no Better Auth admin plugin, owner bootstrap, first-user promotion or admin endpoints. Dashboard, realtime and API-key authorization require a verified, unsuspended user and direct ownership of the site or key. Legacy role, ban and impersonation columns remain only for schema compatibility and ban enforcement; clients cannot write them, expired bans lapse without rewriting fields, and legacy impersonated sessions do not pass the dashboard gate.

Registration is controlled by the deployer with `SIGNUP_DISABLED`: `true` is closed, `false` is open, and unset is a best-effort first-verification gate rather than strict single-user enrollment. Once any verified user, site or API key exists the default gate closes, but concurrent or pending registrants can finish verification. Limit access during setup. Existing sites or keys prevent reopening; deleting a login does not make re-registration recover ownership.

Before exposing an upgraded install, review accounts and keys and revoke any legacy impersonation sessions. Verified ordinary users and demoted legacy admins regain access only to content and unrevoked keys they already own. Active bans remain respected through their expiry. There are no application admin tools; ownership corrections and recovery are explicit operator work and are never automatic on re-registration.

Open signup carries instance-wide risks: domains are unique across the installation, registration alone proves no domain control, and every accepted customer adds query, storage, realtime and support cost. Keep `SERVER_EVENTS_TOKEN` unset on shared installs. Private Cloud must control enrollment, must not use the OAuth proxy or `SERVER_EVENTS_TOKEN` trust paths, and must gate direct auth deletion behind managed erasure before launch; those hosted controls are not implemented in this step.

## 3. Prove the economics before promising limits

The earlier projections used five days of small-site telemetry and modeled rates, not a verified invoice or a multi-tenant benchmark. The principal unknowns are historical scans as other sites grow, realtime writes and duration, and support time. Keep these plan hypotheses separate from application code:

| Hosted plan | Monthly / annual | Monthly events | Sites |
| ----------- | ---------------- | -------------: | ----: |
| Hobby       | $1 / $10         |         10,000 |     1 |
| Indie       | $5 / $50         |        100,000 |     5 |
| Pro         | $15 / $150       |        500,000 |    20 |

Hobby is permanent, not an introductory price. No free hosted tier or trial. All core analytics remain available. Start with Hobby for the pilot; do not sell a higher quota before testing it.

1. **Define usage.** One pageview or custom event, including revenue once. Exclude engagement, filtered traffic, properties and imports. Count by UTC receipt time in a disclosed monthly window, including annual subscriptions. Preserve the site-to-owner attribution needed for aggregate billing in the private ledger through site deletion. A site removed mid-month must not reset usage for an open account. Account deletion erases the usage ledger and attribution.
2. **Reconcile, don't guess.** Start with delayed daily totals from the live event table only, deduplicated by site and event ID. Replace buckets on repeat runs, revisit late arrivals and expose a freshness timestamp. A successful Pipeline delivery followed by realtime failure can leave history despite an HTTP error. Test it explicitly. Server-generated IDs deduplicate redelivery, not distinct client submissions. Keep the ledger out of the visitor event payload and avoid a D1 write per event. Use one bounded time-window rollup across sites in a private job, not one full-history query per customer. Keep customer queries site-scoped. Persist only aggregate usage; finalize outstanding counts for individual site removals without delaying erasure. Skip reconciliation for deleted accounts. Never infer zero from a failed or incomplete run. Benchmark actual bytes scanned: the sink configuration does not establish partition pruning. If cost or lag misses the target, compare a separate batched counter with periodic history reconciliation. Do not make `SiteEvents` the ledger: it prunes, can fail after ingest and is purged on deletion.
3. **Benchmark with synthetic tenants.** Hold a Hobby site constant as neighboring traffic grows. Compare cold and warm day, month and year views, the sites grid, filters, Stats API, idle sockets, bursts and skewed traffic. Measure scans, query count, cache hits, R2 reads, Worker CPU, D1, DO writes/alarms/duration, Pipeline, Catalog, storage, metering and deletion jobs. Use an approved isolated stage for real Basin measurements; local tests alone do not prove cost.
4. **Decide.** Model typical and heavy usage separately, apply shared allowances once, and include processor fees for the actual seller, email, operations, refunds and support. Target typical Hobby infrastructure at or below $0.15/month and positive contribution after overhead. This is a proposed gate, not a measured result. If it misses, optimize the measured bottleneck and retest before changing plan limits.

## 4. Build the managed customer journey

1. **Verify before claim.** Start invite-only. Before checkout, verify the account and a short-lived DNS TXT challenge bound to the user ID and normalized domain. Pending challenges are non-exclusive and cannot create, reserve, delete or tombstone a registry site. Check case, trailing dots, `www` aliases and parent/subdomain overlap across owners, since collection accepts subdomains. Block conflicting ownership during the pilot. Recheck proof, capacity and conflicts at activation through both dashboard and Sites API. Serialize overlapping claims by DNS namespace; test concurrent parent and child registrations.
2. **Payment to access.** Choose one processor after confirming seller eligibility, taxes, minimum charge and net monthly receipts. Use hosted checkout and a customer portal. A verified payment event, not a return URL, activates the subscription. Handle duplicate, late and out-of-order events, interrupted activation and payment without a provisioned site. Reconcile provider state and offer recovery or refund if activation fails.
3. **Local subscription state.** Store plan, billing period, status and entitlement version per user. Missing or inconsistent state cannot grant new paid access. Provider downtime must not interrupt valid existing collection. Alert on stale reconciliation. Keep new hosted tables and changes out of the public migration history.
4. **Limits and lifecycle (proposed pilot rules).** Notify at 80% and 100% of confirmed usage. Keep collecting through a first spike. After two consecutive over-limit months, allow 14 days to upgrade or return under quota. If still over, pause collection with prior email, a visible dashboard status and an explicit non-success response. Resume on upgrade or quota reset. Never charge automatically for excess usage. A paused tracker does not retry; disclose the resulting data gap before signup. Do not suspend on stale counts. Publish any separate emergency traffic controls and rate-limit expensive reports independently.
5. **Failed payment or cancellation.** Retry and notify, show the effective date, keep paid-through access, then provide a bounded export period before deletion. Require explicit site selection when downgrading below the current site count. Never delete customer data as a side effect of a failed renewal or downgrade.

### Delete a Cloud account

Offer an export before confirmation. Explain that deletion is irreversible. Once confirmed, skip the paid-through period and export window. The customer need not delete sites individually.

1. **Stop access and collection immediately.** Mark the account as deleting, block new writes and site claims, revoke sessions and keys, close realtime connections and stop ingestion for every owned site. Cancel recurring billing. A processor outage must not delay erasure; retry cancellation and prevent late webhooks from reactivating the account.
2. **Erase all customer data.** Before removing the user, durably capture the site keys needed for cleanup, including previously removed sites with pending erasure. Use the existing site deletion path for active sites. Purge realtime data, settings, goals, properties, caches, imports, exports and live and imported event history. Remove auth records, API keys, domain proofs, usage, subscription data, support records and customer data held by processors. Retain only records legally required, disclose their scope and retention period, and erase them when that obligation ends.
3. **Verify completion.** Retry interrupted work safely. Report deletion as pending until late arrivals, Iceberg snapshots, backups and processor copies have been accounted for and cleanup verified. Publish retention windows before launch. Reapply pending deletions before serving a restore. Remove temporary cleanup records once no longer needed. Test partial failures, repeat requests and re-registration with the same email; another owner's data must remain untouched.

### Domain return is a separate product decision

Self-hosted tombstones stay permanent. The existing tombstone stores a domain and site key, so Cloud cannot keep it indefinitely after account deletion. Before the paid pilot, require a deliberate hosted migration that removes these records after verified cleanup without letting old trackers write to a new site. Block reuse while deletion is pending. Require fresh domain proof, a new site key and a way to distinguish old snippets before allowing reuse. A new storage UUID alone is insufficient because the current tracker sends a domain. Test domain sale and return, stale credentials, cached reports and in-flight events.

## 5. Readiness and rollout

- **Leave Cloud:** produce a portable export of configuration and event history. Restore it into a clean self-hosted install and compare representative totals, timezones and goals. Do not export secrets or introduce new visitor identifiers.
- **Erase and retain:** test site deletion, account closure and retention independently. Use the writable Iceberg erasure path on live and import tables, check for late arrivals and verify snapshot expiry and cleanup. A tombstone, successful row deletion or elapsed seven days alone does not prove physical erasure. Do not delete Iceberg objects directly. Preserve deletion intent after backup restoration.
- **Operate:** document recovery ownership, support, retention, privacy terms and subprocessors. Exercise backup restoration, provider outages, delayed ingestion, stuck cleanup and payment mismatches. Check readiness, not just liveness. Do not log visitor payloads, raw IPs, full user agents, credentials or identifiers.
- **Pilot:** invite 5-10 paying sites. Observe successful installation, first realtime and historical views, renewal, actual cost per active customer, support minutes, failed payments, refunds and reasons for leaving. Review after the first renewal and again after three months. Keep enrollment capped if reliability, cost or support is unresolved.
- **Public launch:** publish a read-only demo with synthetic data, plan terms and an equally visible self-hosting path. Open higher tiers only after the corresponding workload and lifecycle tests pass.

## Delivery rules

For implementation PRs run `vp check`, `vp run -r test`, then `vp run -r build`; add visual verification for UI work. Use existing real test seams, not module mocks. Keep Alchemy as the only infrastructure owner. Require green CI and a passing Worker Preview smoke test before production through a merged PR. Any live test, resource creation, remote migration or deployment is separate from this proposal.
