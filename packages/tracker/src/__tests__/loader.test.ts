import { describe, test, expect, beforeEach, afterEach, vi } from "vite-plus/test";

// The loader (src/tracker.ts) is a side-effect module: it reads the script
// tag, initialises the client and exposes window.noomers on import. Each test
// re-imports it fresh after wiring up the document and fetch seam.

const fetchCalls: [string | URL | Request, RequestInit | undefined][] = [];

function installScript(attrs: Record<string, string>) {
    const el = document.createElement("script");
    el.setAttribute("src", "https://app.noomers.com/tracker.js");
    el.setAttribute("data-site-id", "example.com");
    for (const [key, value] of Object.entries(attrs)) {
        el.setAttribute(key, value);
    }
    document.head.appendChild(el);
    return el;
}

async function loadTracker() {
    vi.resetModules();
    const requestModule = await import("../lib/request");
    vi.spyOn(requestModule, "checkCacheStatus").mockResolvedValue({ ht: 1 });
    await import("../tracker");
    return import("../index");
}

function eventCalls() {
    return fetchCalls.filter(
        ([, init]) => init?.method === "POST" && String(init.body).includes("en="),
    );
}

describe("tracker.js loader", () => {
    let script: HTMLScriptElement | undefined;
    let noomersModule: typeof import("../index") | undefined;

    beforeEach(() => {
        fetchCalls.length = 0;
        vi.stubGlobal(
            "fetch",
            vi.fn((url: string | URL | Request, init?: RequestInit) => {
                fetchCalls.push([url, init]);
                return Promise.resolve(new Response());
            }),
        );
    });

    afterEach(async () => {
        script?.remove();
        script = undefined;
        noomersModule?.cleanup();
        noomersModule = undefined;
        document.body.innerHTML = "";
        delete window.noomers;
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    test("exposes window.noomers.track, which sends a custom event", async () => {
        script = installScript({ "data-report-localhost": "" });
        noomersModule = await loadTracker();

        expect(typeof window.noomers?.track).toBe("function");
        window.noomers!.track("signup", { props: { plan: "pro" } });
        // track is queued behind the initial pageview until the drain timer runs
        await new Promise((resolve) => setTimeout(resolve, 20));

        const calls = eventCalls();
        expect(calls).toHaveLength(1);
        expect(String(calls[0][0])).toBe("https://app.noomers.com/collect");
        expect(String(calls[0][1]?.body)).toContain("en=signup");
        expect(String(calls[0][1]?.body)).toContain("ep=%7B%22plan%22%3A%22pro%22%7D");
    });

    function installStub() {
        const q: ArrayLike<unknown>[] = [];
        const stub = {
            q,
            track() {
                q.push(arguments);
            },
        };
        window.noomers = stub;
        return stub;
    }

    test("drains queued stub calls in order after loading", async () => {
        const stub = installStub();
        window.noomers?.track("first");
        window.noomers?.track("second", { props: { n: 2 } });
        script = installScript({ "data-report-localhost": "" });
        noomersModule = await loadTracker();

        await new Promise((resolve) => setTimeout(resolve, 20));

        // exactly the automatic pageview plus the two drained events
        expect(fetchCalls).toHaveLength(3);
        expect(fetchCalls[0][1]?.method).not.toBe("POST");
        const names = eventCalls().map(([, init]) =>
            new URLSearchParams(String(init?.body)).get("en"),
        );
        expect(names).toEqual(["first", "second"]);
        expect(window.noomers?.track).not.toBe(stub.track);
    });

    test("a live track call right after load stays behind the pageview and the queue", async () => {
        installStub();
        window.noomers?.track("queued");
        script = installScript({ "data-report-localhost": "" });
        noomersModule = await loadTracker();

        // synchronous, before any timer has run
        window.noomers?.track("sync");

        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(fetchCalls).toHaveLength(3);
        const ordered = fetchCalls.map(([url, init]) => {
            if (init?.method === "POST") {
                return new URLSearchParams(String(init.body)).get("en");
            }
            return new URL(String(url)).searchParams.get("en") ?? "pageview";
        });
        expect(ordered).toEqual(["pageview", "queued", "sync"]);
    });

    test("invalid event names warn instead of throwing", async () => {
        script = installScript({ "data-report-localhost": "" });
        noomersModule = await loadTracker();
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

        expect(() => window.noomers!.track("")).not.toThrow();
        await vi.waitFor(() => expect(warn).toHaveBeenCalled());
        expect(warn).toHaveBeenCalledWith(
            "[noomers]",
            "Event name must be between 1 and 64 characters.",
        );
        expect(eventCalls()).toHaveLength(0);
    });

    test("a second script copy with the same site id does not double-track", async () => {
        script = installScript({ "data-report-localhost": "" });
        noomersModule = await loadTracker();
        await new Promise((resolve) => setTimeout(resolve, 20));

        const pageviews = () =>
            fetchCalls.filter(([, init]) => init?.method !== "POST");
        expect(pageviews()).toHaveLength(1);

        // A fresh copy of the loader sees window.noomers.siteId and backs off
        const secondModule = await loadTracker();
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(pageviews()).toHaveLength(1);

        document.body.innerHTML = `<button data-noomers-event="cta">go</button>`;
        document.querySelector("button")!.click();
        await new Promise((resolve) => setTimeout(resolve, 20));

        const events = eventCalls();
        expect(events).toHaveLength(1);
        expect(String(events[0][1]?.body)).toContain("en=cta");

        window.noomers!.track("still-works");
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(eventCalls()).toHaveLength(2);

        secondModule.cleanup();
    });

    test("a second script copy with a different site id tracks its own pageview", async () => {
        script = installScript({ "data-report-localhost": "" });
        noomersModule = await loadTracker();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(fetchCalls).toHaveLength(1);

        script.remove();
        script = installScript({ "data-report-localhost": "" });
        script.setAttribute("data-site-id", "other.com");
        const secondModule = await loadTracker();
        await new Promise((resolve) => setTimeout(resolve, 20));

        const pageviews = fetchCalls.filter(
            ([, init]) => init?.method !== "POST",
        );
        expect(pageviews).toHaveLength(2);
        expect(new URL(String(pageviews[1][0])).searchParams.get("sid")).toBe(
            "other.com",
        );

        secondModule.cleanup();
    });

    test("does not expose window.noomers without a site id", async () => {
        script = document.createElement("script");
        script.setAttribute("src", "https://app.noomers.com/tracker.js");
        document.head.appendChild(script);
        await loadTracker();

        expect(window.noomers).toBeUndefined();
    });
});
