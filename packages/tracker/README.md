# @noomers/tracker

Client-side page view tracking library for [noomers](https://noomers.com).

_For instructions on downloading and deploying the [noomers server](https://github.com/harshil1712/noomers), consult the [project README](https://github.com/harshil1712/noomers/blob/master/README.md)._

## Usage

`@noomers/tracker` is not published to npm yet — install it from this repository (or use the `tracker.js` script tag, which needs no npm package at all).

Initialize noomers with your site ID and the full `/collect` URL of your deployment:

```typescript
import * as noomers from "@noomers/tracker";

noomers.init({
    siteId: "your-unique-site-id",
    reporterUrl: "https://app.<your-domain>/collect",
});
```

That's it! Your page views will automatically be tracked and reported to noomers. In single-page apps, a new page view is counted when the path changes. Changes to only the query string or `#hash` are not counted.

Page engagement is measured automatically using the Page Visibility API. Active time is paused while the page is hidden and resumed when it becomes visible again. Maximum scroll depth is computed from the deepest visible viewport position and reported alongside engagement events. Engagement deltas and scroll depth are sent on `visibilitychange` to hidden, `pagehide`, and before resetting context during SPA navigation. These engagement events are stored durably for future R2 SQL reporting; average visit duration is currently computed by R2 SQL when Pipeline and R2 SQL are configured.

## Advanced

### Manually Track Pageviews

Alternatively you can track page view events manually.

To do so, during initialization set `autoTrackPageviews` to `false`. Then, you manually call `noomers.trackPageview()` when you want to record a pageview.

```typescript
import * as noomers from "@noomers/tracker";

noomers.init({
    siteId: "your-unique-site-id",
    reporterUrl: "https://app.<your-domain>/collect",
    autoTrackPageviews: false, // <- don't forget this
});

// ... when a pageview happens
noomers.trackPageview();
```

### Track Custom Events

```typescript
noomers.trackEvent("Signup", { props: { plan: "pro" } });

// With revenue (stored for revenue goals; currency is uppercased)
noomers.trackEvent("Purchase", {
    revenue: { amount: "19.99", currency: "EUR" },
});
```

### Custom events with the script tag

The `tracker.js` script tag exposes `window.noomers` once loaded — call `track` from your app code or event handlers:

```js
window.noomers?.track("signup", { props: { plan: "pro" } });
window.noomers?.track("purchase", { revenue: { amount: "19.99", currency: "EUR" } });
```

`track` never throws into your page; invalid input is logged as a console warning. The `?.` also covers the script being blocked by an ad blocker. The stub below is only needed for calls made during page load, before the deferred script has run — it queues them, and the tracker drains the queue in order once loaded:

```html
<script>
    window.noomers = window.noomers || { q: [], track() { this.q.push(arguments); } };
</script>
```

Add `data-debug` to the script tag to log one line per pageview/event to the console: `sent`, `skipped: localhost|automated browser|noomers_ignore`, `dropped: bot|datacenter|client_hints|foreign_host|filtered` (the collector's drop reason), or `failed` with the HTTP status. With `data-debug` off, nothing is logged and requests are unchanged.

### Track Clicks

Add `data-noomers-event` to any element and a click on it sends an event with that name:

```html
<button data-noomers-event="cta_click">Get started</button>
```

This works with both the script tag and the npm package without setup; it is always on. A click only shows someone tried — for signups and purchases, call `track()` after the action succeeds instead. Call `track()` directly if you need properties.

### Track Outbound Links

Set `autoTrackOutboundLinks` to `true` to record an `Outbound Link: Click` event with a `url` property (query string and fragment stripped) when a visitor clicks a link to another host. It is off by default in the npm package; the `tracker.js` script tag enables it unless you add `data-outbound="false"`.

### Excluding Visits

Automated browsers (`navigator.webdriver`) are skipped unless `reportOnLocalhost` is set. Set `localStorage.noomers_ignore = "true"` in a browser to exclude its visits.
