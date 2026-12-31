# noomers

noomers is a privacy-first, self-hosted web analytics platform for Cloudflare: a lightweight tracker script, a realtime dashboard, and Plausible-compatible APIs — all running on your own Cloudflare account at near-zero cost.

_noomers is sponsored by [Modem, your dev-team's auto-triage PM](https://modem.dev)._

## What it does

- **Lightweight tracker** — a single `tracker.js` (ESM or UMD) script tag collects pageviews, custom events (with optional revenue), scroll/engagement signals, and campaign parameters.
- **Privacy by construction** — no cookies, no raw IPs or full user-agents persisted; visitor IDs are site-scoped, hostname-scoped (a leading `www.` is ignored in the hash), salted, and rotate daily in UTC.
- **Host-checked collection** — events are only counted when the Origin and page host match the site's registered domain or a subdomain. A non-browser client can still fake those headers; use the server tracker with `SERVER_EVENTS_TOKEN` for events that must be trustworthy. Collection is rate-limited per IP+site.
- **Realtime** — a per-site `SiteEvents` Durable Object buffers canonical events and serves live realtime aggregates over WebSocket.
- **Full history** — events go straight to [Cloudflare Basin](https://developers.cloudflare.com/basin/) (Pipelines → R2 → Iceberg → Basin SQL), so there is no fixed retention limit.
- **Dashboard** — a Better Auth–gated SPA at `app.<domain>` for verified, unsuspended users, with owner-scoped stats, timeseries, realtime, goals you can add and remove, breakdown cards, and per-event property drill-downs. Page values ending in `*` match by prefix, like `/blog/*`.
- **Funnels** — order-sensitive page/event funnels (2–8 steps) in the dashboard that can be named and saved, with the same `/blog/*` page matching; a visitor counts toward a step only on the same UTC day and hostname as their earlier steps, and visitors who finish on a later day are not counted.
- **Plausible-compatible APIs** — a subset of Plausible's Sites and Stats APIs, plus a data-shape-compatible event model and importer — **not** full parity.

## Architecture

```
site visitor ──GET/POST /collect──▶ apps/web worker (Hono)
                                               │  - D1 site registry check (fail closed)
                                               │  - normalize + salt visitor id
                                               ▼
                                     ├── EVENT_STREAM Pipeline → R2 → Iceberg (Data Catalog)
                                     └── SiteEvents Durable Object (per site, realtime only)
                                               │
                                               ▼
                          Basin SQL  ←── /api/v1/query + /api/dashboard/*
```

`apps/web` serves the SPA and every worker route (`/api/*`, `/collect`, `/:script`, `/realtime/:siteId`, `/mcp`, `/favicon`, `/cache`). `packages/tracker` builds the loader/module/server tracker bundles. `packages/brand` holds shared logo/tokens/fonts. `alchemy.run.ts` owns all infrastructure.

## Getting started (self-host)

### Requirements

- Node 20+, pnpm (via [Vite+](https://viteplus.dev) `vp`)
- A Cloudflare account with a Workers subdomain and a zone for the app domain

### Configure

1. Fork/clone this repo, run `vp install`.
2. Edit `project.config.ts` for your domain/product names.
3. In `alchemy.run.ts`, set the vars/secrets you need (see the table below and `docs/deploy.md` for the token permissions).
4. Deploy via a merged PR — the `deploy` GitHub workflow runs `alchemy deploy` from `main`; PRs get Worker Previews. **No local `alchemy deploy`.**

### Secrets (GitHub environment `production`)

| Secret                                           | Purpose                                                           |
| ------------------------------------------------ | ----------------------------------------------------------------- |
| `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` | Deploy (needs Account API Tokens: Edit)                           |
| `R2_SQL_TABLE`                                   | Query table (`noomers.events`)                                    |
| `R2_SQL_IMPORT_TABLE`                            | Optional imported-history table (see `scripts/plausible-import/`) |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`      | Optional Google OAuth                                             |
| `SIGNUP_DISABLED`                                | `true` closed, `false` open; see default and recovery below       |
| `CF_TRACKER_SCRIPT_NAME`                         | Optional custom tracker script path                               |
| `SERVER_EVENTS_TOKEN`                            | Optional first-party server tracker token                         |

Registration is controlled by the deployer. By default (`SIGNUP_DISABLED` unset), signup closes once any verified user, site or API key exists. This is best-effort first verification, not strict single-user enrollment: concurrent or pending registrants can finish verification, so limit access during setup. Existing sites or API keys prevent reopening. See [self-hosted recovery](docs/deploy.md#recover-a-self-hosted-login).

`BETTER_AUTH_SECRET`, the Basin SQL/Catalog tokens, `CF_ACCOUNT_ID`, and `R2_SQL_BUCKET` are minted or derived by `alchemy.run.ts` — they are not hand-managed secrets.

The Plausible APIs authenticate with `Authorization: Bearer <key>`. Manage keys in the dashboard at **Settings → Integrations**: a Read-only key authorizes analytics queries (`POST /api/v1/query`, `POST /api/v1/funnel`, `GET /api/v1/event-props`, `GET /api/v1/realtime`) and read-only Sites API endpoints (sites, teams, goals, custom properties, saved funnels at `GET /api/v1/sites/funnels`), while a Full-access key also authorizes creating, updating and deleting sites, goals and custom properties. API calls are rate-limited per owner to 60 requests per minute — over the limit returns `429` with `Retry-After`.

## Upgrading

Merge a release tag into your fork through a pull request. See
[docs/upgrading.md](docs/upgrading.md).

## Connect an AI agent

Web assistants (ChatGPT, Claude) can sign in with your noomers account: paste
`https://app.<your-domain>/mcp` into the assistant's connector settings — the
address is also shown in Settings → Integrations → Connected apps. Sign in and
approve access on the consent page — read-only by default, or choose
“Read and create” to let it create sites and goals too. Revoke anytime in
Settings → Integrations → Connected apps; it can take a minute or two to apply
everywhere.

CLI agents and other API-key clients point at the same URL with a bearer key —
a Read-only key is recommended:

```bash
claude mcp add --transport http noomers https://app.<your-domain>/mcp --header "Authorization: Bearer <key>"
```

A Read-only key or a read-only OAuth grant gets tools to list sites, check tracker installation, query stats, run funnels, and list goals, saved funnels and event properties. A Full-access key (or a grant where you allowed write access) additionally gets tools to create sites and goals. No tool updates or deletes anything.

## Using the tracker

After deploy, `tracker.js` is served from `https://app.<your-domain>/tracker.js`. Add to your site:

```html
<script defer src="https://app.<your-domain>/tracker.js" data-site-id="example.com"></script>
```

By default `data-site-id` is the site's registered domain (mode `domain`). A
hosted deployment can instead onboard by the per-site public tracker ID:
`createApp({ siteIdentityMode: "tracker_id" })` resolves `data-site-id` against
`sites.tracker_id`, allows different owners to register the same domain, and
scopes the dashboard snippet field (`snippetSiteId`) accordingly. The two
modes are exclusive — never both.

An optional `collectionGate` runs after validation and before visitor-salt
lookup. Only an explicit `true` permits collection; a denial returns the same
dropped pixel as a filtered visit, and an exception returns 503. Wrappers can
call `handleCollectRequest` with a request-scoped gate; it registers ingest
with `waitUntil` immediately. The `dashboard` option controls visible actions
and local navigation destinations, not API authorization.

Server-side tracking is available through `@noomers/tracker`'s server entry. Leave `SERVER_EVENTS_TOKEN` unset on shared installations: it grants trusted ingestion for every site.

Custom events are one call away: `window.noomers?.track("signup", { props: { plan: "pro" } })` (optional `revenue`, too). `tracker.js` records clicks on links to other hosts as `Outbound Link: Click` events with a `url` property (query string and fragment stripped); add `data-outbound="false"` to turn this off. Elements tagged with `data-noomers-event="name"` send `name` when clicked. See the [tracker README](packages/tracker/README.md) for the queueing stub and `data-debug`. Visits from localhost are not counted; test on your registered domain or a subdomain of it. Automated browsers (`navigator.webdriver`) are not tracked. To exclude your own visits, run `localStorage.noomers_ignore = "true"` in your browser console on your site.

Owners can narrow future collection per site at **Settings → Sites → Traffic filters**. Allowed page hostnames are exact matches (`www.example.com` is distinct from `example.com`) and must be the registered site domain or one of its subdomains; leave the list empty for the default domain-plus-subdomains rule. Blocked referrer hostnames also block their dot-delimited subdomains, and referrals from the same host are ignored, with or without www. Both lists accept up to 15 canonical hostnames and affect only newly collected events. Server-tracker calls authenticated with `SERVER_EVENTS_TOKEN` bypass these filters.

The dashboard's **Sources → AI assistants** tab breaks out visits that arrive from AI assistants — ChatGPT, Claude, Perplexity, Gemini, Copilot and more — matched on referrer host, Android app id, or `utm_source` tag. Clicking a row filters the whole dashboard by that assistant, and the same `visit:source` dimension can be queried or filtered through the Stats API (`["is", "visit:source", ["ChatGPT"]]`) and the MCP `query_stats` tool. Only visits carrying a referrer or campaign tag can be attributed this way; AI visits without one still count as Direct.

## Local development

```bash
vp install
cd apps/web && vp dev   # vite dev (SPA only; worker calls need alchemy dev)
# or, with your own CF account creds in env:
vp run dev              # alchemy dev — worker + D1 + DO locally
                        # (no Pipeline/Basin: realtime only, no history)
```

Verification before every change: `vp check`, `vp run -r test`, `vp run -r build`.

## Documentation

- [AGENTS.md](AGENTS.md) — repo rules and invariants
- [docs/deploy.md](docs/deploy.md) — CI deploy, token permissions, secrets

## License

noomers is free, open source software made available under the MIT license. See: [LICENSE](LICENSE).
