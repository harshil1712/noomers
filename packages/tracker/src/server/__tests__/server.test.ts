import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import * as serverTracker from "../index";
import { makeRequest } from "../request";

const COLLECT_URL = "https://analytics.example.com/collect";

describe("server tracker", () => {
    let fetchMock: ReturnType<typeof vi.fn>;

    function fetchCall(index: number): {
        url: string;
        init: RequestInit | undefined;
    } {
        const call = fetchMock.mock.calls[index];
        return { url: String(call[0]), init: call[1] as RequestInit | undefined };
    }

    beforeEach(() => {
        fetchMock = vi.fn(async () => new Response("", { status: 200 }));
        vi.stubGlobal("fetch", fetchMock);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        serverTracker.cleanup();
    });

    describe("lifecycle", () => {
        it("initializes and reports state", () => {
            expect(serverTracker.isInitialized()).toBe(false);
            expect(serverTracker.getInitializedClient()).toBeUndefined();

            serverTracker.init({
                siteId: "site-1",
                reporterUrl: COLLECT_URL,
            });

            expect(serverTracker.isInitialized()).toBe(true);
            const client = serverTracker.getInitializedClient();
            expect(client?.siteId).toBe("site-1");
            expect(client?.reporterUrl).toBe(COLLECT_URL);
        });

        it("init is idempotent and keeps the first client", () => {
            serverTracker.init({
                siteId: "first",
                reporterUrl: COLLECT_URL,
            });
            serverTracker.init({
                siteId: "second",
                reporterUrl: "https://other.example.com/collect",
            });

            expect(serverTracker.getInitializedClient()?.siteId).toBe("first");
        });

        it("cleanup resets the client and is a no-op when uninitialized", () => {
            serverTracker.cleanup(); // no-op

            serverTracker.init({ siteId: "s", reporterUrl: COLLECT_URL });
            serverTracker.cleanup();

            expect(serverTracker.isInitialized()).toBe(false);
            expect(serverTracker.getInitializedClient()).toBeUndefined();
        });

        it("throws when tracking before init()", () => {
            expect(() =>
                serverTracker.trackPageview({ url: "https://example.com/" }),
            ).toThrow("You must call init() before calling trackPageview().");
            expect(() =>
                serverTracker.trackEvent("e", { url: "https://example.com/" }),
            ).toThrow("You must call init() before calling trackEvent().");
        });
    });

    describe("url validation", () => {
        beforeEach(() => {
            serverTracker.init({ siteId: "s", reporterUrl: COLLECT_URL });
        });

        it("throws when url is missing", async () => {
            await expect(
                // @ts-expect-error - deliberately omit required url
                serverTracker.trackPageview({}),
            ).rejects.toThrow("url is required for server-side tracking");
        });

        it("throws for an invalid url", async () => {
            await expect(
                serverTracker.trackPageview({ url: "not a url" }),
            ).rejects.toThrow("Invalid URL: not a url");
        });

        it("throws for a relative url without hostname", async () => {
            await expect(
                serverTracker.trackPageview({ url: "/page" }),
            ).rejects.toThrow(
                "hostname is required when tracking relative URLs",
            );
        });

        it("resolves a relative url against hostname over https", async () => {
            await serverTracker.trackPageview({
                url: "/page",
                hostname: "example.com",
            });

            const { url } = fetchCall(0);
            expect(url).toContain("h=" + encodeURIComponent("https://example.com"));
            expect(url).toContain("p=" + encodeURIComponent("/page"));
        });

        it("uses http for localhost hostnames", async () => {
            serverTracker.cleanup();
            serverTracker.init({
                siteId: "s",
                reporterUrl: COLLECT_URL,
                reportOnLocalhost: true,
            });

            await serverTracker.trackPageview({
                url: "/dev",
                hostname: "localhost:3000",
            });

            expect(fetchCall(0).url).toContain(
                "h=" + encodeURIComponent("http://localhost"),
            );
        });

        it("skips localhost urls unless reportOnLocalhost is set", async () => {
            await serverTracker.trackPageview({
                url: "http://localhost:3000/page",
            });
            await serverTracker.trackEvent("signup", {
                url: "http://127.0.0.1/page",
            });
            expect(fetchMock).not.toHaveBeenCalled();

            serverTracker.cleanup();
            serverTracker.init({
                siteId: "s",
                reporterUrl: COLLECT_URL,
                reportOnLocalhost: true,
            });
            await serverTracker.trackPageview({
                url: "http://localhost:3000/page",
            });
            expect(fetchMock).toHaveBeenCalledTimes(1);
        });
    });

    describe("trackPageview", () => {
        beforeEach(() => {
            serverTracker.init({ siteId: "s", reporterUrl: COLLECT_URL });
        });

        it("sends a GET request with query params", async () => {
            await serverTracker.trackPageview({
                url: "https://example.com/path?q=1",
                referrer: "https://google.com/search",
            });

            const { url, init } = fetchCall(0);
            const parsed = new URL(url);
            expect(parsed.origin + parsed.pathname).toBe(COLLECT_URL);
            expect(parsed.searchParams.get("sid")).toBe("s");
            expect(parsed.searchParams.get("h")).toBe("https://example.com");
            expect(parsed.searchParams.get("p")).toBe("/path");
            expect(parsed.searchParams.get("r")).toBe("https://google.com/search");
            expect(parsed.searchParams.get("ht")).toBe("1");
            expect(init?.method).toBe("GET");
            expect(
                (init?.headers as Record<string, string>)["Content-Type"],
            ).toBe("text/plain");
        });

        it("filters same-host referrers", async () => {
            await serverTracker.trackPageview({
                url: "https://example.com/a",
                referrer: "https://example.com/b",
            });

            expect(new URL(fetchCall(0).url).searchParams.get("r")).toBeNull();
        });

        it("parses UTM params from the url and merges explicit opts", async () => {
            await serverTracker.trackPageview({
                url: "https://example.com/?utm_source=news&utm_campaign=launch",
                utmMedium: "email",
            });

            const params = new URL(fetchCall(0).url).searchParams;
            expect(params.get("us")).toBe("news");
            expect(params.get("uc")).toBe("launch");
            expect(params.get("um")).toBe("email");
        });

        it("sends the default server user agent", async () => {
            await serverTracker.trackPageview({ url: "https://example.com/" });

            const headers = fetchCall(0).init?.headers as Record<string, string>;
            expect(headers["User-Agent"]).toBe("noomers-tracker-server/0.0.0");
        });

        it("forwards the visitor user agent", async () => {
            await serverTracker.trackPageview({
                url: "https://example.com/",
                userAgent: "Mozilla/5.0 custom-visitor",
            });

            const headers = fetchCall(0).init?.headers as Record<string, string>;
            expect(headers["User-Agent"]).toBe("Mozilla/5.0 custom-visitor");
        });
    });

    describe("trackEvent", () => {
        beforeEach(() => {
            serverTracker.init({ siteId: "s", reporterUrl: COLLECT_URL });
        });

        it("sends a POST with form-urlencoded body", async () => {
            await serverTracker.trackEvent("signup", {
                url: "https://example.com/signup",
                props: { plan: "pro", seats: 3 },
                revenue: { amount: 49.5, currency: "usd" },
            });

            const { url, init } = fetchCall(0);
            expect(url).toBe(COLLECT_URL);
            expect(init?.method).toBe("POST");
            const headers = init?.headers as Record<string, string>;
            expect(headers["Content-Type"]).toBe(
                "application/x-www-form-urlencoded",
            );
            const body = new URLSearchParams(init?.body as string);
            expect(body.get("en")).toBe("signup");
            expect(body.get("sid")).toBe("s");
            expect(body.get("ep")).toBe('{"plan":"pro","seats":3}');
            expect(body.get("ra")).toBe("49.5");
            expect(body.get("rc")).toBe("USD");
        });

        it("rejects empty and overlong event names", async () => {
            await expect(
                serverTracker.trackEvent("  ", { url: "https://example.com/" }),
            ).rejects.toThrow("Event name must be between 1 and 64 characters");
            await expect(
                serverTracker.trackEvent("x".repeat(65), {
                    url: "https://example.com/",
                }),
            ).rejects.toThrow("Event name must be between 1 and 64 characters");
        });

        it("uses POST when ip is set on an event", async () => {
            await serverTracker.trackEvent("signup", {
                url: "https://example.com/",
                ip: "203.0.113.10",
            });

            const { init } = fetchCall(0);
            expect(init?.method).toBe("POST");
            expect(
                new URLSearchParams(init?.body as string).get("ip"),
            ).toBe("203.0.113.10");
        });
    });

    describe("makeRequest", () => {
        it("consumes the response body", async () => {
            const response = new Response("ok", { status: 200 });
            const textSpy = vi.spyOn(response, "text");
            fetchMock.mockResolvedValue(response);

            await makeRequest(COLLECT_URL, { p: "/x" });

            expect(textSpy).toHaveBeenCalled();
        });

        it("aborts a slow request after the timeout", async () => {
            fetchMock.mockImplementation(
                (_input: unknown, init?: RequestInit) =>
                    new Promise<Response>((_resolve, reject) => {
                        init?.signal?.addEventListener("abort", () =>
                            reject(new DOMException("Aborted", "AbortError")),
                        );
                    }),
            );

            // Must resolve (not hang, not throw) once the timeout abort fires.
            await makeRequest(COLLECT_URL, { p: "/x" }, 20);

            expect(fetchMock).toHaveBeenCalledTimes(1);
        });

        it("swallows fetch errors without throwing", async () => {
            fetchMock.mockRejectedValue(new Error("network down"));

            await expect(
                makeRequest(COLLECT_URL, { p: "/x" }),
            ).resolves.toBeUndefined();
        });
    });

    describe("usage scenarios", () => {
        it("tracks typical Express.js middleware request data", async () => {
            serverTracker.init({
                siteId: "express-test",
                reporterUrl: COLLECT_URL,
            });

            const requests = [
                {
                    url: "/",
                    hostname: "myapp.com",
                    referrer: "https://google.com/search?q=my+app",
                },
                {
                    url: "/about?tab=team",
                    hostname: "myapp.com",
                    referrer: "https://myapp.com/",
                },
                {
                    url: "/products/shoes",
                    hostname: "myapp.com",
                    referrer: "https://facebook.com/ads",
                },
                { url: "/contact", hostname: "myapp.com" },
            ];

            for (const req of requests) {
                await serverTracker.trackPageview(req);
            }

            expect(fetchMock).toHaveBeenCalledTimes(4);
            const params = (i: number) =>
                new URL(fetchCall(i).url).searchParams;
            expect(params(0).get("p")).toBe("/");
            expect(params(0).get("r")).toBe("https://google.com/search");
            expect(params(1).get("p")).toBe("/about");
            expect(params(1).get("r")).toBeNull();
            expect(params(2).get("p")).toBe("/products/shoes");
            expect(params(2).get("r")).toBe("https://facebook.com/ads");
            expect(params(3).get("p")).toBe("/contact");
        });

        it("handles concurrent tracking calls", async () => {
            serverTracker.init({
                siteId: "concurrent",
                reporterUrl: COLLECT_URL,
            });

            await Promise.all(
                Array.from({ length: 10 }, (_, i) =>
                    serverTracker.trackPageview({
                        url: `/page-${i}`,
                        hostname: "concurrent-test.com",
                    }),
                ),
            );

            expect(fetchMock).toHaveBeenCalledTimes(10);
            const paths = fetchMock.mock.calls
                .map((call) => new URL(String(call[0])).searchParams.get("p"))
                .sort();
            expect(paths).toEqual(
                Array.from({ length: 10 }, (_, i) => `/page-${i}`).sort(),
            );
        });

        it("supports re-initializing for a different site", async () => {
            serverTracker.init({
                siteId: "main-site",
                reporterUrl: COLLECT_URL,
            });
            await serverTracker.trackPageview({
                url: "https://main.example.com/home",
            });

            serverTracker.cleanup();
            serverTracker.init({
                siteId: "blog-site",
                reporterUrl: COLLECT_URL,
            });
            await serverTracker.trackPageview({
                url: "https://blog.example.com/post/hello",
            });

            expect(fetchMock).toHaveBeenCalledTimes(2);
            expect(new URL(fetchCall(0).url).searchParams.get("sid")).toBe(
                "main-site",
            );
            expect(new URL(fetchCall(1).url).searchParams.get("sid")).toBe(
                "blog-site",
            );
        });

        it("keeps tracking after a failed request", async () => {
            serverTracker.init({ siteId: "s", reporterUrl: COLLECT_URL });

            fetchMock.mockRejectedValueOnce(new Error("network down"));
            await expect(
                serverTracker.trackPageview({ url: "https://example.com/fail" }),
            ).resolves.toBeUndefined();

            await serverTracker.trackPageview({
                url: "https://example.com/success",
            });

            expect(fetchMock).toHaveBeenCalledTimes(2);
            expect(
                new URL(fetchCall(1).url).searchParams.get("p"),
            ).toBe("/success");
        });
    });
});
