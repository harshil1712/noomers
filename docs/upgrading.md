# Upgrading

1. Pick a [release](https://github.com/harshil1712/noomers/releases) and read
   every "Action required" note between your version and it.
2. Merge its tag into your fork through a pull request. Keep your own
   `project.config.ts`.

   ```bash
   git remote add upstream https://github.com/harshil1712/noomers.git
   git fetch upstream --tags
   git checkout -b upgrade-<tag>
   git merge <tag>
   ```

3. Merge the pull request when CI and the preview pass. Merging to `main`
   deploys.

## Action required

- **Last deployed before 26 December 2026:** add
  `Account · Workers KV Storage · Write` to your `CLOUDFLARE_API_TOKEN` before
  you open the pull request.
- **Last deployed before 17 December 2026:** there is no automatic upgrade. The
  deploy stops before changing anything, and your current version keeps
  running. [Open an issue](https://github.com/harshil1712/noomers/issues) if
  you need to upgrade.

The deploy also stops if you ran `vp run deploy:dev` before your first
production deploy, because both use the same Worker name. If you have never
deployed production, delete the `<name>-web` Worker in the Cloudflare dashboard
and run the deploy again.

## For maintainers

Releases are named `vYYYY.M.N`. Tag a `main` commit that is already running on
noomers Cloud and publish it with GitHub's generated notes. If an upgrade needs
a manual step, put "Action required" at the top of the notes and add the step
here.
