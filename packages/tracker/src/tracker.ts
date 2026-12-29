"use strict";

import * as noomers from "./index";
import { resolveTrackerConfig } from "./tracker-config";
import type { TrackEventOpts } from "./lib/track";

// Only set while a classic/defer script executes synchronously — capture at
// module top level, before the DOMContentLoaded wait.
const currentScript = document.currentScript as HTMLScriptElement | null;

function findReporterScript() {
    const el =
        currentScript ?? document.querySelector("script[data-site-id]");
    return el as HTMLScriptElement | null;
}

function warn(error: unknown) {
    console.warn(
        "[noomers]",
        error instanceof Error ? error.message : String(error),
    );
}

// While set, track() queues instead of sending, so live calls stay behind the
// initial pageview and the stub's queued calls. Cleared when the queue drains.
let pending: ArrayLike<unknown>[] | undefined;

function track(name: string, opts?: TrackEventOpts): void {
    if (pending) {
        pending.push([name, opts]);
        return;
    }
    noomers.trackEvent(name, opts).catch(warn);
}

function exposeGlobal(siteId: string) {
    pending = Array.isArray(window.noomers?.q) ? [...window.noomers.q] : [];
    window.noomers = { track, siteId };
    // autoTrackPageviews fires from a setTimeout(0) in the Client constructor;
    // draining in a later timeout keeps the pageview ahead of queued events.
    setTimeout(() => {
        const queued = pending ?? [];
        pending = undefined;
        for (const args of queued) {
            track(args[0] as string, args[1] as TrackEventOpts | undefined);
        }
    }, 0);
}

function init() {
    const config = resolveTrackerConfig(findReporterScript());
    if (!config) {
        return;
    }
    const { siteId, reportOnLocalhost, reporterUrl, outboundLinks, debug } =
        config;

    // A second copy of this script has its own module state, so the global is
    // the only place to see that this site is already tracked.
    if (window.noomers?.siteId === siteId) return;

    noomers.init({
        siteId,
        reportOnLocalhost,
        reporterUrl,
        debug,
        autoTrackPageviews: true,
        autoTrackOutboundLinks: outboundLinks,
    });
    exposeGlobal(siteId);
}

(function () {
    // body (and thus, script elem) might not be accessible until
    // DOMContentLoaded, so wait for that first
    if (document.body === null) {
        document.addEventListener("DOMContentLoaded", () => {
            init();
        });
        return;
    }

    init();
})();
