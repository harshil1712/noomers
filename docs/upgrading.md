# Upgrading

Each section below applies to installs older than its date. Before merging an
upgrade, read every section between your last deploy and the version you are
upgrading to, and do its preparation.

Where a step names `app.<your-domain>`, use your `APP_DOMAIN` instead if you
set it as a repository variable.

## Before every upgrade

1. Pick the latest release on
   [github.com/harshil1712/noomers/releases](https://github.com/harshil1712/noomers/releases)
   and read every "Action required" note between your version and it. Each
   dated section below lists the preparation that goes with it — a token
   permission to add, accounts to review — so do that before opening the pull
   request.
2. Merge that release tag into your fork through a pull request:

   ```bash
   git remote add upstream https://github.com/harshil1712/noomers.git
   git fetch upstream --tags
   git checkout -b upgrade-<tag>
   git merge <tag>
   ```

   Keep your own `project.config.ts` — resolve any conflict by keeping yours.
   Open the pull request and merge it to `main` when CI and the preview pass.
   Merging to `main` deploys.

3. If a version needs preparation you skipped, the deploy stops before
   changing anything and the workflow log says what to do.

## Last deployed before 10 December 2026

The deploy stops on its own and there is no override. Upgrading would
provision a new, empty database and warehouse bucket — installs from before
that date used a generated database name, and the old data is not carried
over. There is no tested upgrade path yet; stay on your current version.

The same stop appears if you ran `vp run deploy:dev` before your first
production deploy. In that case only, remove the test deploy and its data with
`npx alchemy destroy --stage dev`, then run the deploy again. Don't run it if
you have ever deployed production: both use the same Worker name, so it could
delete your live Worker. If it stops because the `<name>-warehouse-dev` bucket
is not empty, empty that bucket in the Cloudflare dashboard and run it again.

## From before 17 December 2026 (migration 0010)

Migration `0010` rebuilds the site tables. Check whether your install already
has it:

```bash
curl -sI https://app.<your-domain>/api/health/ready | grep -i x-noomers-registry
```

If the command prints `0010`, skip this section.

1. Review your existing accounts and API keys — `OWNER_ADMIN_EMAIL` no longer
   grants access (see
   [deploy.md](deploy.md#upgrade-to-role-free-access)).
2. Merge the upgrade pull request as above. The deploy stops by itself before
   the migration; the old version keeps running.
3. Block traffic to the app with a
   [WAF custom rule](https://developers.cloudflare.com/waf/custom-rules/create-dashboard/)
   on your domain. Leave the readiness check open, because the deploy needs
   it:

   ```txt
   http.host eq "app.<your-domain>" and http.request.uri.path ne "/api/health/ready"
   ```

4. Save a restore point. Replace `<name>` with the `name` from
   `project.config.ts`, and keep the bookmark the command prints:

   ```bash
   npx wrangler d1 time-travel info <name>-db
   ```

5. In **Actions → Deploy prod → Run workflow**, tick the confirm box and run
   it. The preflight check now passes and the deploy applies the migration.
6. After the deploy passes, revoke legacy impersonation sessions:

   ```bash
   npx wrangler d1 execute <name>-db --remote --command "DELETE FROM session WHERE impersonated_by IS NOT NULL;"
   ```

7. Remove the WAF rule. Sign in, check your sites, and look for a new visit in
   the Realtime tab.

noomers does not record visits during the window.

If a site is missing from your dashboard after the upgrade, noomers could not
tell who owns it. It still collects visits. See
[deploy.md](deploy.md#ownership-realtime-access-and-cleanup-timing) to assign
it to your account.

If the deploy fails, or the preflight reports a migration that stopped
partway, keep the WAF rule in place. Restore the database to your bookmark
(check the flag with `npx wrangler d1 time-travel restore --help`):

```bash
npx wrangler d1 time-travel restore <name>-db --bookmark=<bookmark>
```

Then either fix the cause and re-run the workflow with the confirm box
ticked, or roll back the Worker.

## From before 26 December 2026

The token needs `Account · Workers KV Storage · Write`. Add it to your
`CLOUDFLARE_API_TOKEN` before you upgrade — the deploy preflight names it if
it is missing.

## For maintainers

Releases are named `vYYYY.M.N`. Tag a `main` commit with green CI that is
already running on noomers Cloud, publish the release with GitHub's generated
notes, and put "Action required" at the top when an upgrade needs a manual
step — then add that step to this file. A future migration that needs
preparation also needs a check in `scripts/upgrade-preflight.sh`.
