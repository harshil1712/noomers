export function trackerSnippet(siteId: string, origin: string): string {
  return `<script defer src="${origin}/tracker.js" data-site-id="${siteId}"></script>`;
}

export function installPrompt(siteId: string, origin: string): string {
  return `Add noomers analytics to this project.

Read https://noomers.com/docs/tracker.md first.

1. Find the shared layout or HTML head that every public page uses.
2. Add this script once:
   ${trackerSnippet(siteId, origin)}
3. If noomers is already installed, update it instead of adding a second copy.
4. If the project sets a Content Security Policy, allow ${origin} in script-src and connect-src.

Don't add packages, change unrelated code or deploy.

noomers does not count visits from localhost, so don't tell me tracking is verified. When you finish, list the files you changed and explain how to check it on the live site.`;
}
