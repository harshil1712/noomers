import { describe, it, expect } from "vite-plus/test";
import { buildCollectRequestParams } from "../request";
import type { UtmParams } from "../types";

describe("Shared Request Utils", () => {
    describe("buildCollectRequestParams", () => {
        it("should build basic request parameters", () => {
            const result = buildCollectRequestParams(
                "test-site",
                "https://example.com",
                "/path",
                "https://referrer.com",
            );

            expect(result).toEqual({
                p: "/path",
                h: "https://example.com",
                r: "https://referrer.com",
                sid: "test-site",
            });
        });

        it("should include hit type when provided", () => {
            const result = buildCollectRequestParams(
                "test-site",
                "https://example.com",
                "/path",
                "https://referrer.com",
                {},
                "1",
            );

            expect(result).toEqual({
                p: "/path",
                h: "https://example.com",
                r: "https://referrer.com",
                sid: "test-site",
                ht: "1",
            });
        });

        it("should include a custom event and its properties", () => {
            const result = buildCollectRequestParams(
                "test-site",
                "example.com",
                "/signup",
                "",
                {},
                undefined,
                {
                    name: "Signup",
                    props: { plan: "pro", seats: 3, trial: true },
                },
            );

            expect(result).toEqual({
                p: "/signup",
                h: "example.com",
                r: "",
                sid: "test-site",
                en: "Signup",
                ep: JSON.stringify({ plan: "pro", seats: 3, trial: true }),
            });
        });

        it("should omit null and undefined event properties", () => {
            const result = buildCollectRequestParams(
                "test-site",
                "example.com",
                "/signup",
                "",
                {},
                undefined,
                {
                    name: "Signup",
                    props: { a: "1", b: null, c: undefined },
                },
            );

            expect(result.ep).toBe(JSON.stringify({ a: "1" }));
        });

        it("should not set ep when every property is null or undefined", () => {
            const result = buildCollectRequestParams(
                "test-site",
                "example.com",
                "/signup",
                "",
                {},
                undefined,
                {
                    name: "Signup",
                    props: { b: null, c: undefined },
                },
            );

            expect(result.en).toBe("Signup");
            expect(result).not.toHaveProperty("ep");
        });

        it("should include revenue on custom events", () => {
            const result = buildCollectRequestParams(
                "test-site",
                "example.com",
                "/checkout",
                "",
                {},
                undefined,
                {
                    name: "Purchase",
                    revenue: { amount: 9.99, currency: "usd" },
                },
            );

            expect(result).toEqual({
                p: "/checkout",
                h: "example.com",
                r: "",
                sid: "test-site",
                en: "Purchase",
                ra: "9.99",
                rc: "USD",
            });
        });

        it("should reject invalid or oversized event properties", () => {
            expect(() =>
                buildCollectRequestParams(
                    "test-site",
                    "example.com",
                    "/signup",
                    "",
                    {},
                    undefined,
                    {
                        name: "Signup",
                        props: { nested: {} } as never,
                    },
                ),
            ).toThrow("Event properties must be strings");

            expect(() =>
                buildCollectRequestParams(
                    "test-site",
                    "example.com",
                    "/signup",
                    "",
                    {},
                    undefined,
                    {
                        name: "Signup",
                        props: { value: NaN },
                    },
                ),
            ).toThrow("Event properties must be strings");

            expect(() =>
                buildCollectRequestParams(
                    "test-site",
                    "example.com",
                    "/signup",
                    "",
                    {},
                    undefined,
                    {
                        name: "Signup",
                        props: { value: "x".repeat(2049) },
                    },
                ),
            ).toThrow("must not exceed 2048 characters");
        });

        it("should merge UTM parameters", () => {
            const utmParams: UtmParams = {
                us: "google",
                um: "cpc",
                uc: "summer",
            };

            const result = buildCollectRequestParams(
                "test-site",
                "https://example.com",
                "/path",
                "",
                utmParams,
            );

            expect(result).toEqual({
                p: "/path",
                h: "https://example.com",
                r: "",
                sid: "test-site",
                us: "google",
                um: "cpc",
                uc: "summer",
            });
        });

        it("should handle empty UTM parameters", () => {
            const result = buildCollectRequestParams(
                "test-site",
                "https://example.com",
                "/path",
                "",
                {},
            );

            expect(result).toEqual({
                p: "/path",
                h: "https://example.com",
                r: "",
                sid: "test-site",
            });
        });

        it("should handle undefined UTM parameters", () => {
            const result = buildCollectRequestParams(
                "test-site",
                "https://example.com",
                "/path",
                "",
            );

            expect(result).toEqual({
                p: "/path",
                h: "https://example.com",
                r: "",
                sid: "test-site",
            });
        });

        it("should include all parameters when all are provided", () => {
            const utmParams: UtmParams = {
                us: "facebook",
                um: "social",
                uc: "winter",
                ut: "boots",
                uco: "ad2",
            };

            const result = buildCollectRequestParams(
                "full-site",
                "https://full-example.com",
                "/full-path",
                "https://full-referrer.com",
                utmParams,
                "2",
            );

            expect(result).toEqual({
                p: "/full-path",
                h: "https://full-example.com",
                r: "https://full-referrer.com",
                sid: "full-site",
                ht: "2",
                us: "facebook",
                um: "social",
                uc: "winter",
                ut: "boots",
                uco: "ad2",
            });
        });
    });
});
