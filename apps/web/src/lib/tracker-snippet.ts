export function trackerSnippet(siteId: string): string {
  return `<script defer src="${location.origin}/tracker.js" data-site-id="${siteId}"></script>`;
}
