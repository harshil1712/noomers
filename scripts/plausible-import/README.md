# Plausible → noomers importer

One-shot importer that exports `plausible.events_v2` from a self-hosted
Plausible (ClickHouse) over SSH and appends the events to the Basin
`noomers.events_import` Iceberg table, so historical data shows up in
noomers queries via `R2_SQL_IMPORT_TABLE`.

## Usage

```bash
NOOMERS_CF_TOKEN_FILE=/path/to/token uv run scripts/plausible-import/import.py \
  --env dev [--sites example.com,other.example] \
  --site-keys example.com=<site_key>,other.example=<site_key> \
  [--dry-run] [--replace]
```

- `--env dev|prod` reads `apps/web/.dev.vars[.<env>]` (KEY=VALUE) for the
  bucket/warehouse wiring; the account id comes from
  `CLOUDFLARE_ACCOUNT_ID` (or `CF_ACCOUNT_ID` in the file).
- `--dry-run` prints the row counts per site/event_type without writing.
- `--replace` allows appending to a non-empty import table (imports are
  append-only; the guard exists to stop accidental mixed-data runs).
- `--site-keys domain=site_key,...` maps each imported domain to the
  site's noomers `site_key`, which is what events are stored under — a
  domain without a mapping aborts the run.
- `--allow-domain-as-site-key` lets unmapped domains fall back to the
  domain as `site_id`, only for sites backfilled before `site_key`
  existed.
- Export files are cached under `~/.noomers-import/<domain>.parquet`
  (outside the repo; never commit them).

Prereqs: SSH access to the Plausible host (`NOOMERS_PLAUSIBLE_HOST`,
optional `NOOMERS_SSH_KEY`), and the target sites must already be
registered in noomers.

See `import.py` for the field mapping.
