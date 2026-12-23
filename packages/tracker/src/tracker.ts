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

function track(name: string, opts?: TrackEventOpts): void {
    noomers.trackEvent(name, opts).catch(warn);
}

function exposeGlobal() {
    const queued = Array.isArray(window.noomers?.q) ? window.noomers.q : [];
    window.noomers = { track };
    // autoTrackPageviews fires from a setTimeout(0) in the Client constructor;
    // draining in a later timeout keeps the pageview ahead of queued events.
    setTimeout(() => {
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

    noomers.init({
        siteId,
        reportOnLocalhost,
        reporterUrl,
        debug,
        autoTrackPageviews: true,
        autoTrackOutboundLinks: outboundLinks,
    });
    exposeGlobal();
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
