# Migrations

Hand-maintained SQL, applied by Alchemy on deploy (see `alchemy.run.ts`).

- `0001_init.sql` — the baseline schema: goals, sites, site tombstones,
  custom properties, and site deletion jobs.
- `0002_auth.sql` — Better Auth schema (user/session/account/verification),
  matching `src/auth-schema.ts` (regenerate that file with
  `vp run auth:generate`).
- `0003_goal_currency.sql` — goal currency column.
- `0004_drop_site_deletion_jobs.sql` — drops the deletion-jobs table; Iceberg
  erasure is now a manual command, not a worker-tracked job.
- `0005_drop_plausible_script_id.sql` — drops the Plausible-compat script id
  column and its index; noomers serves only `tracker.js`.
- `0006_api_keys.sql` — dashboard-managed API keys (`api_keys`) for
  `/api/v1/*` and `/api/v1/query`.
- `0007_site_key.sql` — opaque `site_key` storage identity on `sites` and
  `site_tombstones` (backfilled from `domain`, with rollback-safe
  `AFTER INSERT` triggers).
- `0008_visitor_salts.sql` — daily rotating visitor salts
  (`visitor_salts`).
- `0009_site_ownership.sql` — nullable site ownership and owner/key-listing
  indexes; existing sites backfill only for one eligible admin.
- `0010_site_key_isolation.sql` — rebuilds `sites`, `custom_properties` and
  `site_tombstones` so dependent rows key on the opaque `site_key` (FK cascade
  on properties; goals rewritten in place) and so domain uniqueness is
  per-owner (`owner_id, domain`), with per-owner tombstones carrying
  `site_key`/`tracker_id`/`owner_id`. Enables tracker-ID onboarding
  (`siteIdentityMode: "tracker_id"` on `createApp`).

  **Upgrade caution:** do not run pre-0010 workers concurrently against a
  migrated database — old goal/property/delete paths still write by domain —
  and do not roll back to a pre-0010 worker without restoring the database;
  the tombstone table has no owner/tracker columns before this migration.

- `0011_collection_filters.sql` — per-site JSON collection filters on `sites`
  only (`collection_filters`): exact allowed page hostnames and blocked
  referrer hosts. Owner dashboard patches rewrite the whole policy; corrupt
  stored policies fail collection closed. The readiness schema marker remains
  `0010` because rollback to a 0010 worker is data-compatible — the older
  worker ignores this additive column.
- `0012_saved_funnels.sql` — named funnel step lists (`saved_funnels`) keyed on
  `site_key`, cascading with site deletion.

Migrations are append-only: add the next numbered file and never edit or
rename one that any deployment has applied.

`drizzle-kit generate` is broken under the pinned drizzle-orm 0.45.4, so
auth schema changes are hand-kept in sync.
