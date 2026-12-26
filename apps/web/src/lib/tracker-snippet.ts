export function trackerSnippet(siteId: string, origin: string): string {
  return `<script defer src="${origin}/tracker.js" data-site-id="${siteId}"></script>`;
}
