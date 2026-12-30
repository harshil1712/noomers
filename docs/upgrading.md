# Upgrading

> **Last deployed before 24 December 2026? Don't upgrade yet.** It can lose
> visits or connect noomers to an empty database.
> [Open an issue](https://github.com/harshil1712/noomers/issues) first.

1. Pick a [release](https://github.com/harshil1712/noomers/releases) and read
   every "Action required" note between your version and it.
2. If you last deployed before 26 December 2026, add
   `Account · Workers KV Storage · Write` to your `CLOUDFLARE_API_TOKEN`.
3. Merge the release tag into your fork through a pull request. Keep your own
   `project.config.ts`.

   ```bash
   git remote add upstream https://github.com/harshil1712/noomers.git
   git fetch upstream --tags
   git checkout -b upgrade-<tag>
   git merge <tag>
   ```

4. Merge the pull request when CI and the preview pass. Merging to `main`
   deploys.

## For maintainers

Releases are named `vMAJOR.MINOR.PATCH`, starting at `v1.0.0`:

- **Major:** the upgrade needs a manual step. Put "Action required" at the top
  of the notes.
- **Minor:** new features.
- **Patch:** fixes.

Tag a `main` commit that is already running on noomers Cloud and publish it
with GitHub's generated notes.
