import type { CollectRequestParams } from "../shared/types";
import { buildCollectUrl } from "../shared/request";
import { queryParamStringify } from "../shared/utils";

/**
 * Makes a request to the collect endpoint
 * @param url The collect endpoint URL
 * @param params The parameters to send
 */
export function makeRequest(
    url: string,
    params: CollectRequestParams,
    debugLabel?: string,
) {
    const isEvent = Boolean(params.en || params.et);
    // keepalive keeps the request alive across navigation/disconnect; no
    // timeout — the server registers ingest with waitUntil either way.
    const sent = fetch(
        isEvent ? url : buildCollectUrl(url, params),
        isEvent
            ? {
                  method: "POST",
                  body: queryParamStringify(params).slice(1),
                  headers: { "Content-Type": "application/x-www-form-urlencoded" },
                  keepalive: true,
                  credentials: "omit",
              }
            : { method: "GET", keepalive: true, credentials: "omit" },
    );
    if (debugLabel === undefined) {
        void sent.catch(() => {});
        return;
    }
    void sent
        .then(async (response) => {
            const dropped = response.headers.get("x-noomers-dropped");
            if (dropped) {
                console.info(`[noomers] ${debugLabel} dropped: ${dropped}`);
            } else if (!response.ok) {
                console.info(
                    `[noomers] ${debugLabel} failed: ${response.status} ${await response.text()}`,
                );
            } else {
                console.info(`[noomers] ${debugLabel} sent`);
            }
        })
        .catch(() => {
            console.info(`[noomers] ${debugLabel} failed: network error`);
        });
}

/**
 * Sends a lifecycle engagement event using the most reliable transport available.
 * Prefers navigator.sendBeacon; falls back to fetch with keepalive.
 * @param url The collect endpoint URL
 * @param params The parameters to send
 */
export function sendLifecycleRequest(url: string, params: CollectRequestParams) {
    const body = queryParamStringify(params).slice(1);

    if (typeof navigator !== "undefined" && navigator.sendBeacon) {
        try {
            const blob = new Blob([body], {
                type: "application/x-www-form-urlencoded",
            });
            if (navigator.sendBeacon(url, blob)) return;
        } catch {
            // sendBeacon or Blob construction can throw; fall through to fetch.
        }
    }

    if (typeof fetch !== "undefined") {
        fetch(url, {
            method: "POST",
            body,
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            keepalive: true,
        }).catch(() => {
            // Engagement is fire-and-forget.
        });
    }
}
