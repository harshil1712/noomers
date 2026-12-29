import { describe, test, expect, vi, beforeEach, afterEach } from "vite-plus/test";
import { trackEvent, trackPageview } from "../track";
import * as requestModule from "../request";
import * as engagementModule from "../engagement";
import { Client } from "../client";

describe("trackPageview", () => {
    // Mock the makeRequest function
    const makeRequestMock = vi.fn();

    beforeEach(() => {
        // Mock the makeRequest function
        vi.spyOn(requestModule, "makeRequest").mockImplementation(
            makeRequestMock,
        );

        // Reset mocks between tests
        makeRequestMock.mockReset();

        // Mock window.location
        Object.defineProperty(window, "location", {
            writable: true,
            value: {
                pathname: "/test-path",
                search: "?test=true",
                host: "example.com",
            },
        });

        // Mock navigator.userAgent
        Object.defineProperty(navigator, "userAgent", {
            writable: true,
            value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
        });

        // Mock document.referrer
        Object.defineProperty(document, "referrer", {
            writable: true,
            value: "",
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    beforeEach(() => {
        vi.spyOn(performance, "now").mockReturnValue(0);
        Object.defineProperty(document, "visibilityState", {
            writable: true,
            configurable: true,
            value: "visible",
        });
    });

    test("should make a request when host is not empty", async () => {
        const client = new Client({
            siteId: "test-site",
            reporterUrl: "https://example.com/collect",
            autoTrackPageviews: false,
        });

        await trackPageview(client);

        expect(makeRequestMock).toHaveBeenCalledTimes(1);
        expect(makeRequestMock).toHaveBeenCalledWith(
            "https://example.com/collect",
            expect.objectContaining({
                p: "/test-path",
                h: "http://localhost",
                r: "",
                sid: "test-site",
            }),
        );
    });

    test("should track a custom event with typed properties", async () => {
        const client = new Client({
            siteId: "test-site",
            reporterUrl: "https://example.com/collect",
            autoTrackPageviews: false,
        });

        await trackEvent(client, " Signup ", {
            props: { plan: "pro", seats: 3, trial: true },
        });

        expect(makeRequestMock).toHaveBeenCalledWith(
            "https://example.com/collect",
            expect.objectContaining({
                sid: "test-site",
                en: "Signup",
                ep: JSON.stringify({ plan: "pro", seats: 3, trial: true }),
            }),
        );
    });

    test("should track a custom event with revenue", async () => {
        const client = new Client({
            siteId: "test-site",
            reporterUrl: "https://example.com/collect",
            autoTrackPageviews: false,
        });

        await trackEvent(client, "Purchase", {
            revenue: { amount: "19.99", currency: "eur" },
        });

        expect(makeRequestMock).toHaveBeenCalledWith(
            "https://example.com/collect",
            expect.objectContaining({
                sid: "test-site",
                en: "Purchase",
                ra: "19.99",
                rc: "EUR",
            }),
        );
    });

    test("should exit early when host is empty and not in Electron", async () => {
        // Mock empty host (file:/// URI)
        Object.defineProperty(window, "location", {
            writable: true,
            value: {
                pathname: "/test-path",
                search: "?test=true",
                host: "",
            },
        });

        // Mock non-Electron user agent
        Object.defineProperty(navigator, "userAgent", {
            writable: true,
            value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
        });

        const client = new Client({
            siteId: "test-site",
            reporterUrl: "https://example.com/collect",
            autoTrackPageviews: false,
        });

        await trackPageview(client);

        // Verify that makeRequest was not called
        expect(makeRequestMock).not.toHaveBeenCalled();
    });

    test("should make a request when host is empty but in Electron", async () => {
        // Mock empty host (file:/// URI)
        Object.defineProperty(window, "location", {
            writable: true,
            value: {
                pathname: "/test-path",
                search: "?test=true",
                host: "",
            },
        });

        // Mock Electron user agent
        Object.defineProperty(navigator, "userAgent", {
            writable: true,
            value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Electron/15.0.0",
        });

        const client = new Client({
            siteId: "test-site",
            reporterUrl: "https://example.com/collect",
            autoTrackPageviews: false,
        });

        await trackPageview(client);

        // Verify that makeRequest was called
        expect(makeRequestMock).toHaveBeenCalledTimes(1);
    });

    test("should not make a request on localhost when reportOnLocalhost is false", async () => {
        // Mock localhost hostname
        Object.defineProperty(window, "location", {
            writable: true,
            value: {
                pathname: "/test-path",
                search: "?test=true",
                host: "localhost:3000",
                hostname: "localhost",
            },
        });

        const client = new Client({
            siteId: "test-site",
            reporterUrl: "https://example.com/collect",
            autoTrackPageviews: false,
            reportOnLocalhost: false,
        });

        await trackPageview(client);

        // Verify that makeRequest was not called
        expect(makeRequestMock).not.toHaveBeenCalled();
    });

    test("should make a request on localhost when reportOnLocalhost is true", async () => {
        // Mock localhost hostname
        Object.defineProperty(window, "location", {
            writable: true,
            value: {
                pathname: "/test-path",
                search: "?test=true",
                host: "localhost:3000",
                hostname: "localhost",
            },
        });

        const client = new Client({
            siteId: "test-site",
            reporterUrl: "https://example.com/collect",
            autoTrackPageviews: false,
            reportOnLocalhost: true,
        });

        await trackPageview(client);

        // Verify that makeRequest was called
        expect(makeRequestMock).toHaveBeenCalledTimes(1);
    });

    describe("skip rules", () => {
        afterEach(() => {
            Reflect.deleteProperty(navigator, "webdriver");
            localStorage.removeItem("noomers_ignore");
        });

        function setWebdriver() {
            Object.defineProperty(navigator, "webdriver", {
                configurable: true,
                value: true,
            });
        }

        test("skips pageviews and events in automated browsers", async () => {
            setWebdriver();
            const client = new Client({
                siteId: "test-site",
                reporterUrl: "https://example.com/collect",
                autoTrackPageviews: false,
            });

            await trackPageview(client);
            await trackEvent(client, "Signup");

            expect(makeRequestMock).not.toHaveBeenCalled();
        });

        test("tracks automated browsers when reportOnLocalhost is true", async () => {
            setWebdriver();
            const client = new Client({
                siteId: "test-site",
                reporterUrl: "https://example.com/collect",
                autoTrackPageviews: false,
                reportOnLocalhost: true,
            });

            await trackPageview(client);
            await trackEvent(client, "Signup");

            expect(makeRequestMock).toHaveBeenCalledTimes(2);
        });

        test("skips when localStorage noomers_ignore is true", async () => {
            localStorage.setItem("noomers_ignore", "true");
            const client = new Client({
                siteId: "test-site",
                reporterUrl: "https://example.com/collect",
                autoTrackPageviews: false,
                reportOnLocalhost: true,
            });

            await trackPageview(client);
            await trackEvent(client, "Signup");

            expect(makeRequestMock).not.toHaveBeenCalled();
        });

        test("tracks when localStorage throws", async () => {
            vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
                throw new Error("SecurityError");
            });
            const client = new Client({
                siteId: "test-site",
                reporterUrl: "https://example.com/collect",
                autoTrackPageviews: false,
            });

            await trackPageview(client);
            await trackEvent(client, "Signup");

            expect(makeRequestMock).toHaveBeenCalledTimes(2);
        });
    });

    describe("localhost detection", () => {
        test.each([
            "localhost",
            "127.0.0.1",
            "127.1",
            "127.0.1",
            "::1",
            "0:0:0:0:0:0:0:1",
        ])(
            "should not track on %s when reportOnLocalhost is false",
            async (hostname) => {
                // Mock localhost-like hostname
                Object.defineProperty(window, "location", {
                    writable: true,
                    value: {
                        pathname: "/test-path",
                        search: "?test=true",
                        host: hostname,
                        hostname: hostname,
                    },
                });

                const client = new Client({
                    siteId: "test-site",
                    reporterUrl: "https://example.com/collect",
                    autoTrackPageviews: false,
                    reportOnLocalhost: false,
                });

                await trackPageview(client);

                expect(makeRequestMock).not.toHaveBeenCalled();
            },
        );

        test.each([
            "localhost",
            "127.0.0.1",
            "127.1",
            "127.0.1",
            "::1",
            "0:0:0:0:0:0:0:1",
        ])(
            "should track on %s when reportOnLocalhost is true",
            async (hostname) => {
                // Mock localhost-like hostname
                Object.defineProperty(window, "location", {
                    writable: true,
                    value: {
                        pathname: "/test-path",
                        search: "?test=true",
                        host: hostname,
                        hostname: hostname,
                    },
                });

                const client = new Client({
                    siteId: "test-site",
                    reporterUrl: "https://example.com/collect",
                    autoTrackPageviews: false,
                    reportOnLocalhost: true,
                });

                await trackPageview(client);

                expect(makeRequestMock).toHaveBeenCalledTimes(1);
            },
        );
    });

    describe("UTM parameter tracking", () => {
        test("should include UTM parameters when present in URL", async () => {
            // Mock location with UTM parameters
            Object.defineProperty(window, "location", {
                writable: true,
                value: {
                    pathname: "/test-path",
                    search: "?utm_source=google&utm_medium=cpc&utm_campaign=summer_sale&utm_term=analytics&utm_content=banner",
                    host: "example.com",
                },
            });

            const client = new Client({
                siteId: "test-site",
                reporterUrl: "https://example.com/collect",
                autoTrackPageviews: false,
            });

            await trackPageview(client);

            expect(makeRequestMock).toHaveBeenCalledTimes(1);
            expect(makeRequestMock).toHaveBeenCalledWith(
                "https://example.com/collect",
                expect.objectContaining({
                    p: "/test-path",
                    h: "http://localhost",
                    r: "google",
                    sid: "test-site",
                    us: "google",
                    um: "cpc",
                    uc: "summer_sale",
                    ut: "analytics",
                    uco: "banner",
                }),
            );
        });

        test("should include only non-empty UTM parameters", async () => {
            // Mock location with partial UTM parameters
            Object.defineProperty(window, "location", {
                writable: true,
                value: {
                    pathname: "/test-path",
                    search: "?utm_source=google&utm_medium=&utm_campaign=summer_sale",
                    host: "example.com",
                },
            });

            const client = new Client({
                siteId: "test-site",
                reporterUrl: "https://example.com/collect",
                autoTrackPageviews: false,
            });

            await trackPageview(client);

            expect(makeRequestMock).toHaveBeenCalledTimes(1);
            const callArgs = makeRequestMock.mock.calls[0][1];
            expect(callArgs).toHaveProperty("us", "google");
            expect(callArgs).toHaveProperty("uc", "summer_sale");
            expect(callArgs).not.toHaveProperty("um");
            expect(callArgs).not.toHaveProperty("ut");
            expect(callArgs).not.toHaveProperty("uco");
        });

        test("should work without UTM parameters (backwards compatibility)", async () => {
            // Mock location without UTM parameters
            Object.defineProperty(window, "location", {
                writable: true,
                value: {
                    pathname: "/test-path",
                    search: "?regular=param",
                    host: "example.com",
                },
            });

            const client = new Client({
                siteId: "test-site",
                reporterUrl: "https://example.com/collect",
                autoTrackPageviews: false,
            });

            await trackPageview(client);

            expect(makeRequestMock).toHaveBeenCalledTimes(1);
            const callArgs = makeRequestMock.mock.calls[0][1];
            expect(callArgs).toHaveProperty("p", "/test-path");
            expect(callArgs).toHaveProperty("h", "http://localhost");
            expect(callArgs).toHaveProperty("r", "");
            expect(callArgs).toHaveProperty("sid", "test-site");
            expect(callArgs).not.toHaveProperty("us");
            expect(callArgs).not.toHaveProperty("um");
            expect(callArgs).not.toHaveProperty("uc");
            expect(callArgs).not.toHaveProperty("ut");
            expect(callArgs).not.toHaveProperty("uco");
        });

        test("should handle custom URL with UTM parameters", async () => {
            const client = new Client({
                siteId: "test-site",
                reporterUrl: "https://example.com/collect",
                autoTrackPageviews: false,
            });

            await trackPageview(client, {
                url: "/custom-path?utm_source=newsletter&utm_medium=email",
            });

            expect(makeRequestMock).toHaveBeenCalledTimes(1);
            const callArgs = makeRequestMock.mock.calls[0][1];
            expect(callArgs).toHaveProperty("us", "newsletter");
            expect(callArgs).toHaveProperty("um", "email");
            expect(callArgs).not.toHaveProperty("uc");
            expect(callArgs).not.toHaveProperty("ut");
            expect(callArgs).not.toHaveProperty("uco");
        });

        test("should handle URL-encoded UTM parameters", async () => {
            // Mock location with URL-encoded UTM parameters
            Object.defineProperty(window, "location", {
                writable: true,
                value: {
                    pathname: "/test-path",
                    search: "?utm_campaign=summer%20sale&utm_content=blue%20button",
                    host: "example.com",
                },
            });

            const client = new Client({
                siteId: "test-site",
                reporterUrl: "https://example.com/collect",
                autoTrackPageviews: false,
            });

            await trackPageview(client);

            expect(makeRequestMock).toHaveBeenCalledTimes(1);
            const callArgs = makeRequestMock.mock.calls[0][1];
            expect(callArgs).toHaveProperty("uc", "summer sale");
            expect(callArgs).toHaveProperty("uco", "blue button");
        });

        test("should handle mixed UTM and non-UTM parameters", async () => {
            // Mock location with mixed parameters
            Object.defineProperty(window, "location", {
                writable: true,
                value: {
                    pathname: "/test-path",
                    search: "?page=1&utm_source=twitter&sort=date&utm_campaign=launch",
                    host: "example.com",
                },
            });

            const client = new Client({
                siteId: "test-site",
                reporterUrl: "https://example.com/collect",
                autoTrackPageviews: false,
            });

            await trackPageview(client);

            expect(makeRequestMock).toHaveBeenCalledTimes(1);
            const callArgs = makeRequestMock.mock.calls[0][1];
            expect(callArgs).toHaveProperty("us", "twitter");
            expect(callArgs).toHaveProperty("uc", "launch");
            expect(callArgs).not.toHaveProperty("um");
            expect(callArgs).not.toHaveProperty("ut");
            expect(callArgs).not.toHaveProperty("uco");
        });

        test("should report the real page path and read UTM params from the page URL when a canonical link is present (pageview)", async () => {
            const link = document.createElement("link");
            link.rel = "canonical";
            link.href = "https://harshil.dev/blog/post";
            document.head.appendChild(link);

            Object.defineProperty(window, "location", {
                writable: true,
                value: {
                    pathname: "/real-path",
                    search: "?utm_source=a&utm_medium=b&utm_campaign=c&utm_term=d&utm_content=e",
                    host: "example.com",
                },
            });

            const client = new Client({
                siteId: "test-site",
                reporterUrl: "https://example.com/collect",
                autoTrackPageviews: false,
            });

            await trackPageview(client);

            expect(makeRequestMock).toHaveBeenCalledTimes(1);
            const callArgs = makeRequestMock.mock.calls[0][1];
            expect(callArgs).toHaveProperty("p", "/real-path");
            expect(callArgs).toHaveProperty("us", "a");
            expect(callArgs).toHaveProperty("um", "b");
            expect(callArgs).toHaveProperty("uc", "c");
            expect(callArgs).toHaveProperty("ut", "d");
            expect(callArgs).toHaveProperty("uco", "e");
            link.remove();
        });

        test("should report the real page path and read UTM params from the page URL when a canonical link is present (event)", async () => {
            const link = document.createElement("link");
            link.rel = "canonical";
            link.href = "https://harshil.dev/blog/post";
            document.head.appendChild(link);

            Object.defineProperty(window, "location", {
                writable: true,
                value: {
                    pathname: "/real-path",
                    search: "?utm_source=a&utm_medium=b&utm_campaign=c&utm_term=d&utm_content=e",
                    host: "example.com",
                },
            });

            const client = new Client({
                siteId: "test-site",
                reporterUrl: "https://example.com/collect",
                autoTrackPageviews: false,
            });

            await trackEvent(client, "Signup");

            expect(makeRequestMock).toHaveBeenCalledTimes(1);
            const callArgs = makeRequestMock.mock.calls[0][1];
            expect(callArgs).toHaveProperty("en", "Signup");
            expect(callArgs).toHaveProperty("p", "/real-path");
            expect(callArgs).toHaveProperty("us", "a");
            expect(callArgs).toHaveProperty("um", "b");
            expect(callArgs).toHaveProperty("uc", "c");
            expect(callArgs).toHaveProperty("ut", "d");
            expect(callArgs).toHaveProperty("uco", "e");
            link.remove();
        });

        test("should prefer opts.url UTM params over the page URL", async () => {
            Object.defineProperty(window, "location", {
                writable: true,
                value: {
                    pathname: "/real-path",
                    search: "?utm_source=a",
                    host: "example.com",
                },
            });

            const client = new Client({
                siteId: "test-site",
                reporterUrl: "https://example.com/collect",
                autoTrackPageviews: false,
            });

            await trackPageview(client, {
                url: "/custom?utm_source=newsletter&utm_medium=email",
            });

            expect(makeRequestMock).toHaveBeenCalledTimes(1);
            let callArgs = makeRequestMock.mock.calls[0][1];
            expect(callArgs).toHaveProperty("us", "newsletter");
            expect(callArgs).toHaveProperty("um", "email");
            expect(callArgs).not.toHaveProperty("uc");
            expect(callArgs).not.toHaveProperty("ut");
            expect(callArgs).not.toHaveProperty("uco");

            makeRequestMock.mockReset();

            await trackEvent(client, "Signup", {
                url: "/custom?utm_source=newsletter&utm_medium=email",
            });

            expect(makeRequestMock).toHaveBeenCalledTimes(1);
            callArgs = makeRequestMock.mock.calls[0][1];
            expect(callArgs).toHaveProperty("us", "newsletter");
            expect(callArgs).toHaveProperty("um", "email");
            expect(callArgs).not.toHaveProperty("uc");
            expect(callArgs).not.toHaveProperty("ut");
            expect(callArgs).not.toHaveProperty("uco");
        });
    });

    describe("engagement lifecycle integration", () => {
        test("starts an engagement context after tracking a pageview", async () => {
            const client = new Client({
                siteId: "test-site",
                reporterUrl: "https://example.com/collect",
                autoTrackPageviews: false,
            });

            const startEngagementSpy = vi.spyOn(
                engagementModule,
                "startEngagement",
            );

            await trackPageview(client);

            expect(startEngagementSpy).toHaveBeenCalledWith(
                client,
                "http://localhost",
                "/test-path",
                "",
            );

            client.cleanup();
        });

        test("flushes previous engagement before SPA navigation", async () => {
            const client = new Client({
                siteId: "test-site",
                reporterUrl: "https://example.com/collect",
                autoTrackPageviews: false,
            });

            vi.spyOn(performance, "now").mockImplementation(() => 5000);
            Object.defineProperty(document, "visibilityState", {
                writable: true,
                configurable: true,
                value: "visible",
            });

            await trackPageview(client, { url: "/first" });

            vi.spyOn(performance, "now").mockImplementation(() => 8000);

            await trackPageview(client, { url: "/second" });

            // First call should be the first pageview; second call is engagement
            // for /first; third call is the second pageview.
            const engagementCalls = makeRequestMock.mock.calls.filter(
                ([, params]) => params.et === "engagement",
            );
            expect(engagementCalls).toHaveLength(1);
            expect(engagementCalls[0][1]).toMatchObject({
                et: "engagement",
                e: "3000",
                p: "/first",
            });

            client.cleanup();
        });
    });

    describe("referrer query parameter tracking", () => {
        test.each(["ref", "referer", "referrer", "source", "utm_source"])(
            "should use %s parameter when document.referrer is missing",
            async (param) => {
                // Mock location with the referrer query parameter
                Object.defineProperty(window, "location", {
                    writable: true,
                    value: {
                        pathname: "/test-path",
                        search: `?${param}=external-site.com`,
                        host: "example.com",
                    },
                });

                const client = new Client({
                    siteId: "test-site",
                    reporterUrl: "https://example.com/collect",
                    autoTrackPageviews: false,
                });

                await trackPageview(client);

                expect(makeRequestMock).toHaveBeenCalledTimes(1);
                expect(makeRequestMock).toHaveBeenCalledWith(
                    "https://example.com/collect",
                    expect.objectContaining({
                        r: "external-site.com",
                    }),
                );
            },
        );

        test("should prioritize first matching referrer parameter in order", async () => {
            // Mock location with multiple referrer parameters
            Object.defineProperty(window, "location", {
                writable: true,
                value: {
                    pathname: "/test-path",
                    search: "?utm_source=second.com&ref=first.com",
                    host: "example.com",
                },
            });

            const client = new Client({
                siteId: "test-site",
                reporterUrl: "https://example.com/collect",
                autoTrackPageviews: false,
            });

            await trackPageview(client);

            expect(makeRequestMock).toHaveBeenCalledTimes(1);
            expect(makeRequestMock).toHaveBeenCalledWith(
                "https://example.com/collect",
                expect.objectContaining({
                    r: "first.com", // Should use 'ref' since it comes first in the priority list
                }),
            );
        });

        test("should prefer document.referrer over query parameters", async () => {
            // Mock document.referrer and location with ref parameter
            Object.defineProperty(document, "referrer", {
                writable: true,
                value: "https://document-referrer.com",
            });

            Object.defineProperty(window, "location", {
                writable: true,
                value: {
                    pathname: "/test-path",
                    search: "?ref=query-referrer.com",
                    host: "example.com",
                },
            });

            const client = new Client({
                siteId: "test-site",
                reporterUrl: "https://example.com/collect",
                autoTrackPageviews: false,
            });

            await trackPageview(client);

            expect(makeRequestMock).toHaveBeenCalledTimes(1);
            expect(makeRequestMock).toHaveBeenCalledWith(
                "https://example.com/collect",
                expect.objectContaining({
                    r: "https://document-referrer.com", // Should use document.referrer
                }),
            );
        });

        test("should handle empty referrer query parameters", async () => {
            // Mock location with empty referrer parameters
            Object.defineProperty(window, "location", {
                writable: true,
                value: {
                    pathname: "/test-path",
                    search: "?ref=&referer=&referrer=&source=&utm_source=",
                    host: "example.com",
                },
            });

            const client = new Client({
                siteId: "test-site",
                reporterUrl: "https://example.com/collect",
                autoTrackPageviews: false,
            });

            await trackPageview(client);

            expect(makeRequestMock).toHaveBeenCalledTimes(1);
            expect(makeRequestMock).toHaveBeenCalledWith(
                "https://example.com/collect",
                expect.objectContaining({
                    r: "", // Should be empty when all parameters are empty
                }),
            );
        });
    });
});

describe("debug skip logging", () => {
    const makeRequestMock = vi.fn();

    beforeEach(() => {
        vi.spyOn(requestModule, "makeRequest").mockImplementation(
            makeRequestMock,
        );
        makeRequestMock.mockReset();
        Object.defineProperty(document, "visibilityState", {
            writable: true,
            configurable: true,
            value: "visible",
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        localStorage.removeItem("noomers_ignore");
    });

    function debugClient(debug: boolean) {
        return new Client({
            siteId: "test-site",
            reporterUrl: "https://example.com/collect",
            autoTrackPageviews: false,
            debug,
        });
    }

    test("logs skipped pageview with the localhost reason when debug is on", async () => {
        Object.defineProperty(window, "location", {
            writable: true,
            value: {
                pathname: "/test-path",
                search: "",
                host: "localhost:3000",
                hostname: "localhost",
            },
        });
        const info = vi.spyOn(console, "info").mockImplementation(() => {});

        await trackPageview(debugClient(true));

        expect(info).toHaveBeenCalledWith("[noomers] pageview skipped: localhost");
        expect(makeRequestMock).not.toHaveBeenCalled();
    });

    test("logs skipped event with the noomers_ignore reason when debug is on", async () => {
        Object.defineProperty(window, "location", {
            writable: true,
            value: {
                pathname: "/test-path",
                search: "",
                host: "example.com",
                hostname: "example.com",
            },
        });
        localStorage.setItem("noomers_ignore", "true");
        const info = vi.spyOn(console, "info").mockImplementation(() => {});

        await trackEvent(debugClient(true), "signup");

        expect(info).toHaveBeenCalledWith("[noomers] signup skipped: noomers_ignore");
    });

    test("stays silent on skip when debug is off", async () => {
        Object.defineProperty(window, "location", {
            writable: true,
            value: {
                pathname: "/test-path",
                search: "",
                host: "localhost:3000",
                hostname: "localhost",
            },
        });
        const info = vi.spyOn(console, "info").mockImplementation(() => {});

        await trackPageview(debugClient(false));

        expect(info).not.toHaveBeenCalled();
    });
});

describe("pageview ordering", () => {
    const makeRequestMock = vi.fn();

    beforeEach(() => {
        vi.spyOn(requestModule, "makeRequest").mockImplementation(
            makeRequestMock,
        );
        makeRequestMock.mockReset();
        Object.defineProperty(window, "location", {
            writable: true,
            value: {
                pathname: "/test-path",
                search: "",
                host: "example.com",
                hostname: "example.com",
            },
        });
        Object.defineProperty(document, "visibilityState", {
            writable: true,
            configurable: true,
            value: "visible",
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    test("sends the pageview immediately, before an event tracked right after it", () => {
        const client = new Client({
            siteId: "test-site",
            reporterUrl: "https://example.com/collect",
            autoTrackPageviews: false,
        });

        void trackPageview(client);
        expect(makeRequestMock).toHaveBeenCalledTimes(1);
        expect(makeRequestMock.mock.calls[0][1]).not.toHaveProperty("en");

        void trackEvent(client, "signup");
        expect(makeRequestMock).toHaveBeenCalledTimes(2);
        expect(makeRequestMock.mock.calls[1][1]).toHaveProperty("en", "signup");
    });
});
