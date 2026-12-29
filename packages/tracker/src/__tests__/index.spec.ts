import { describe, test, expect, beforeAll, afterEach, vi } from "vite-plus/test";

import * as noomers from "../index";
import * as requestModule from "../lib/request";
import { Client } from "~/lib/client";

describe("api", () => {
    let fetchCalls: [string | URL | Request, RequestInit | undefined][] = [];
    beforeAll(() => {
        vi.stubGlobal(
            "fetch",
            vi.fn((url: string | URL | Request, init?: RequestInit) => {
                fetchCalls.push([url, init]);
                return Promise.resolve(new Response());
            }),
        );

        // Mock the checkCacheStatus function to return a default response
        vi.spyOn(requestModule, "checkCacheStatus").mockImplementation(() => {
            return Promise.resolve({
                ht: 1, // First hit (new visit)
            });
        });
    });

    afterEach(() => {
        fetchCalls = [];
        noomers.cleanup();
    });

    describe("init", () => {
        test("does not error when init is called twice", () => {
            expect(() => {
                noomers.init({
                    siteId: "test-id",
                    reporterUrl: "https://example.com/collect",
                    autoTrackPageviews: false,
                });
                noomers.init({
                    siteId: "test-id",
                    reporterUrl: "https://example.com/collect",
                    autoTrackPageviews: false,
                });
            }).not.toThrow();
        });
    });

    describe("isInitialized", () => {
        test("returns true when init has been called", () => {
            noomers.init({
                siteId: "test-id",
                reporterUrl: "https://example.com/collect",
                autoTrackPageviews: false,
            });
            expect(noomers.isInitialized()).toBe(true);
        });
        test("returns false when init has not been called", () => {
            expect(noomers.isInitialized()).toBe(false);
        });
    });

    describe("getInitializedClient", () => {
        test("returns an instance of a client if called after init", () => {
            noomers.init({
                siteId: "test-id",
                reporterUrl: "https://example.com/collect",
                autoTrackPageviews: false,
            });

            expect(noomers.getInitializedClient()).toBeInstanceOf(Client);
        });

        test("returns undefined if called without init", () => {
            expect(noomers.getInitializedClient()).toBeUndefined();
        });
    });

    describe("trackPageview", () => {
        test("records a pageview for the current url", async () => {
            noomers.init({
                siteId: "test-id",
                reportOnLocalhost: true,
                reporterUrl: "https://example.com/collect",
                autoTrackPageviews: false,
            });

            // since auto: false, no requests should be made yet
            expect(fetchCalls).toHaveLength(0);

            await noomers.trackPageview();

            expect(fetchCalls).toHaveLength(1);

            expect(fetchCalls[0][1]?.method).toBe("GET");

            const searchParams = new URL(String(fetchCalls[0][0])).searchParams;
            expect(searchParams.get("sid")).toBe("test-id");
            expect(searchParams.get("h")).toBe("http://localhost");
            expect(searchParams.get("p")).toBe("/"); // default path when running test w/ jsdom
            expect(searchParams.get("r")).toBe("");
            expect(searchParams.get("ht")).toBe("1"); // First hit (new visit)
        });

        test("records a pageview for the given url and referrer", async () => {
            noomers.init({
                siteId: "test-id",
                reportOnLocalhost: true,
                reporterUrl: "https://example.com/collect",
                autoTrackPageviews: false,
            });

            // since auto: false, no requests should be made yet
            expect(fetchCalls).toHaveLength(0);

            await noomers.trackPageview({
                url: "https://example.com/foo",
                referrer: "https://referrer.com/",
            });

            expect(fetchCalls).toHaveLength(1);

            expect(fetchCalls[0][1]?.method).toBe("GET");

            const searchParams = new URL(String(fetchCalls[0][0])).searchParams;
            expect(searchParams.get("sid")).toBe("test-id");
            expect(searchParams.get("h")).toBe("https://example.com");
            expect(searchParams.get("p")).toBe("/foo");
            expect(searchParams.get("r")).toBe("https://referrer.com/");
            expect(searchParams.get("ht")).toBe("1"); // First hit (new visit)
        });
    });

    describe("autoTrackPageviews", () => {
        test("tracks a pageview only when the path changes", async () => {
            noomers.init({
                siteId: "test-id",
                reportOnLocalhost: true,
                reporterUrl: "https://example.com/collect",
                autoTrackPageviews: true,
            });

            // Wait for setTimeout in the Client constructor to execute
            await new Promise((resolve) => setTimeout(resolve, 50));

            // Initial pageview
            expect(fetchCalls).toHaveLength(1);

            // A popstate that doesn't change the path sends nothing
            window.dispatchEvent(new Event("popstate"));
            await new Promise((resolve) => setTimeout(resolve, 50));
            expect(fetchCalls).toHaveLength(1);

            // A query-only navigation doesn't change the path either
            window.history.pushState({}, "", "?sort=asc");
            await new Promise((resolve) => setTimeout(resolve, 50));
            expect(fetchCalls).toHaveLength(1);

            // A path change sends a pageview for the new path
            window.history.pushState({}, "", "/another-page");
            await new Promise((resolve) => setTimeout(resolve, 50));
            expect(fetchCalls).toHaveLength(2);
            let params = new URL(String(fetchCalls[1][0])).searchParams;
            expect(params.get("p")).toBe("/another-page");

            // Navigating back to the original path sends another pageview
            window.history.pushState({}, "", "/");
            window.dispatchEvent(new Event("popstate"));
            await new Promise((resolve) => setTimeout(resolve, 50));
            expect(fetchCalls).toHaveLength(3);
            params = new URL(String(fetchCalls[2][0])).searchParams;
            expect(params.get("p")).toBe("/");
        });
    });

    describe("reportOnLocalhost", () => {
        test("should not report on localhost by default", async () => {
            noomers.init({
                siteId: "test-id",
                reporterUrl: "https://example.com/collect",
                autoTrackPageviews: false,
            });

            // since auto: false, no requests should be made yet
            expect(fetchCalls).toHaveLength(0);

            await noomers.trackPageview({
                url: "https://example.com/foo",
                referrer: "https://referrer.com/",
            });

            expect(fetchCalls).toHaveLength(0);
        });

        test("should report on localhost when reportOnLocalhost is set to true", async () => {
            noomers.init({
                siteId: "test-id",
                reportOnLocalhost: true,
                reporterUrl: "https://example.com/collect",
                autoTrackPageviews: false,
            });

            // since auto: false, no requests should be made yet
            expect(fetchCalls).toHaveLength(0);

            await noomers.trackPageview({
                url: "https://example.com/foo",
                referrer: "https://referrer.com/",
            });

            expect(fetchCalls).toHaveLength(1);
        });
    });

    describe("autoTrackOutboundLinks", () => {
        afterEach(() => {
            document.body.innerHTML = "";
        });

        function initOutbound(autoTrackOutboundLinks?: boolean) {
            noomers.init({
                siteId: "test-id",
                reportOnLocalhost: true,
                reporterUrl: "https://example.com/collect",
                autoTrackPageviews: false,
                autoTrackOutboundLinks,
            });
        }

        function link(href: string) {
            const anchor = document.createElement("a");
            anchor.href = href;
            anchor.innerHTML = "<span>go</span>";
            anchor.addEventListener("click", (event) => event.preventDefault());
            document.body.appendChild(anchor);
            return anchor;
        }

        function sentEvents() {
            return fetchCalls.map(
                ([, init]) => new URLSearchParams(String(init?.body)),
            );
        }

        test("tracks external link clicks without query or fragment", () => {
            initOutbound(true);

            link("https://other.example/path/page?secret=1#top").click();

            const events = sentEvents();
            expect(events).toHaveLength(1);
            expect(events[0].get("en")).toBe("Outbound Link: Click");
            expect(events[0].get("ep")).toBe(
                JSON.stringify({ url: "https://other.example/path/page" }),
            );
        });

        test("ignores same-host and non-http links", () => {
            initOutbound(true);

            link(`${location.origin}/internal`).click();
            link("mailto:hi@example.com").click();

            expect(fetchCalls).toHaveLength(0);
        });

        test("tracks clicks on elements inside the link", () => {
            initOutbound(true);

            link("https://other.example/")
                .querySelector("span")
                ?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

            expect(sentEvents()[0]?.get("en")).toBe("Outbound Link: Click");
        });

        test("tracks middle-button auxclick only", () => {
            initOutbound(true);
            const anchor = link("https://other.example/");

            anchor.dispatchEvent(
                new MouseEvent("auxclick", { bubbles: true, button: 2 }),
            );
            expect(fetchCalls).toHaveLength(0);

            anchor.dispatchEvent(
                new MouseEvent("auxclick", { bubbles: true, button: 1 }),
            );
            expect(sentEvents()[0]?.get("en")).toBe("Outbound Link: Click");
        });

        test("is off unless enabled", () => {
            initOutbound();

            link("https://other.example/").click();

            expect(fetchCalls).toHaveLength(0);
        });

        test("stops tracking after cleanup", () => {
            initOutbound(true);
            noomers.cleanup();
            fetchCalls = [];

            link("https://other.example/").click();

            expect(fetchCalls).toHaveLength(0);
        });
    });

    describe("click tracking via data-noomers-event", () => {
        afterEach(() => {
            document.body.innerHTML = "";
        });

        function initClicks(autoTrackOutboundLinks?: boolean) {
            noomers.init({
                siteId: "test-id",
                reportOnLocalhost: true,
                reporterUrl: "https://example.com/collect",
                autoTrackPageviews: false,
                autoTrackOutboundLinks,
            });
        }

        function sentEvents() {
            return fetchCalls.map(
                ([, init]) => new URLSearchParams(String(init?.body)),
            );
        }

        function tagged(html: string) {
            const wrapper = document.createElement("div");
            wrapper.innerHTML = html;
            document.body.appendChild(wrapper);
            return wrapper;
        }

        test("clicking a nested child sends the event name", () => {
            initClicks();
            tagged(
                `<button data-noomers-event="cta_click"><span>go</span></button>`,
            );

            document.querySelector("span")!.click();

            const events = sentEvents();
            expect(events).toHaveLength(1);
            expect(events[0].get("en")).toBe("cta_click");
        });

        test("nested tagged elements send only the innermost", () => {
            initClicks();
            tagged(
                `<div data-noomers-event="outer"><button data-noomers-event="inner"><span>x</span></button></div>`,
            );

            document.querySelector("span")!.click();

            const events = sentEvents();
            expect(events).toHaveLength(1);
            expect(events[0].get("en")).toBe("inner");
        });

        test("disabled button sends nothing", () => {
            initClicks();
            tagged(
                `<button data-noomers-event="cta_click" disabled><span>go</span></button>`,
            );

            document
                .querySelector("span")!
                .dispatchEvent(new MouseEvent("click", { bubbles: true }));

            expect(fetchCalls).toHaveLength(0);
        });

        test("label wrapping a checkbox sends exactly one event", () => {
            initClicks();
            tagged(
                `<label data-noomers-event="consent"><input type="checkbox" />agree</label>`,
            );
            const label = document.querySelector("label")!;
            if (label.control == null) {
                throw new Error("DOM env does not implement label.control");
            }

            label.click();

            const events = sentEvents();
            expect(events).toHaveLength(1);
            expect(events[0].get("en")).toBe("consent");
        });

        test("clicking inside the control of a tagged label sends exactly one event", () => {
            initClicks();
            tagged(
                `<label data-noomers-event="agree"><button type="button" role="checkbox"><span>box</span></button> Agree</label>`,
            );

            document.querySelector("span")!.click();

            const events = sentEvents();
            expect(events).toHaveLength(1);
            expect(events[0].get("en")).toBe("agree");
        });

        test("capture phase survives stopPropagation and navigation", () => {
            initClicks();
            const before = location.pathname;
            tagged(`<button data-noomers-event="cta_click">go</button>`);
            const button = document.querySelector("button")!;
            button.addEventListener("click", (event) => {
                event.stopPropagation();
                history.pushState({}, "", "/after");
            });

            try {
                button.click();

                const events = sentEvents();
                expect(events).toHaveLength(1);
                expect(events[0].get("en")).toBe("cta_click");
                expect(events[0].get("p")).toBe(before);
            } finally {
                history.pushState({}, "", before);
            }
        });

        test("auxclick middle on a tagged link sends one, on a button none", () => {
            initClicks();
            tagged(
                `<a href="/x" data-noomers-event="link_click">l</a><button data-noomers-event="btn_click">b</button>`,
            );
            const anchor = document.querySelector("a")!;
            anchor.addEventListener("click", (event) => event.preventDefault());
            const button = document.querySelector("button")!;

            button.dispatchEvent(
                new MouseEvent("auxclick", { bubbles: true, button: 1 }),
            );
            expect(fetchCalls).toHaveLength(0);

            anchor.dispatchEvent(
                new MouseEvent("auxclick", { bubbles: true, button: 1 }),
            );
            const events = sentEvents();
            expect(events).toHaveLength(1);
            expect(events[0].get("en")).toBe("link_click");
        });

        test("tagged outbound link sends both events", () => {
            initClicks(true);
            const anchor = document.createElement("a");
            anchor.href = "https://other.example/path";
            anchor.setAttribute("data-noomers-event", "cta_click");
            anchor.textContent = "go";
            anchor.addEventListener("click", (event) => event.preventDefault());
            document.body.appendChild(anchor);

            anchor.click();

            const names = sentEvents().map((params) => params.get("en"));
            expect(names).toContain("cta_click");
            expect(names).toContain("Outbound Link: Click");
        });

        test("empty name warns and sends nothing", async () => {
            initClicks();
            const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
            tagged(`<button data-noomers-event="">go</button>`);

            document.querySelector("button")!.click();
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(fetchCalls).toHaveLength(0);
            expect(warn).toHaveBeenCalledWith(
                "[noomers]",
                "Event name must be between 1 and 64 characters.",
            );
            warn.mockRestore();
        });

        test("nothing after cleanup", () => {
            initClicks();
            noomers.cleanup();
            fetchCalls = [];
            tagged(`<button data-noomers-event="cta_click">go</button>`);

            document.querySelector("button")!.click();

            expect(fetchCalls).toHaveLength(0);
        });
    });
});
