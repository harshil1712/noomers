import { describe, expect, test } from "vite-plus/test";
import { isDatacenterAsn, lacksChromeClientHints, shouldDropBot } from "../bot";

const browserUserAgent =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) " +
  "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

function requestWithUserAgent(userAgent?: string): Request {
  const headers: Record<string, string> =
    userAgent !== undefined ? { "user-agent": userAgent } : {};
  return new Request("https://example.com/collect?sid=test", { headers });
}

describe("shouldDropBot", () => {
  test("allows a real browser user agent", () => {
    expect(shouldDropBot(requestWithUserAgent(browserUserAgent))).toBe(false);
  });

  test("drops a known crawler user agent", () => {
    expect(
      shouldDropBot(requestWithUserAgent("Googlebot/2.1 (+http://www.google.com/bot.html)")),
    ).toBe(true);
  });

  test("drops an agent-browser user agent", () => {
    expect(shouldDropBot(requestWithUserAgent("agent-browser"))).toBe(true);
  });

  test("drops requests with no user-agent", () => {
    expect(shouldDropBot(requestWithUserAgent(undefined))).toBe(true);
  });

  test.each([["noomers-tracker-server/3.4.1"], ["noomers-tracker-server/1.0.0"]])(
    "exempts the first-party server tracker UA prefix (%s)",
    (userAgent) => {
      expect(shouldDropBot(requestWithUserAgent(userAgent))).toBe(false);
    },
  );

  test("classifies a custom generic server user agent as a bot", () => {
    expect(shouldDropBot(requestWithUserAgent("MyServer/1.0"))).toBe(true);
  });

  test("is case-sensitive about the server tracker prefix", () => {
    expect(shouldDropBot(requestWithUserAgent("Noomers-Tracker-Server/1.0"))).toBe(true);
  });
});

describe("isDatacenterAsn", () => {
  test.each([
    [16509],
    ["16509"],
    [14061],
    ["14061"],
    [396982],
    [214238],
    [9009],
    [202015],
    [51765],
  ])("flags a datacenter ASN (%s)", (asn) => {
    expect(isDatacenterAsn(asn)).toBe(true);
  });

  test.each([[7922], ["7922"], [undefined], ["not-an-asn"]])(
    "does not flag a residential or missing ASN (%s)",
    (asn) => {
      expect(isDatacenterAsn(asn)).toBe(false);
    },
  );
});

describe("lacksChromeClientHints", () => {
  const requestWith = (userAgent: string, hints = false) =>
    new Request("https://example.com/collect?sid=test", {
      headers: {
        "user-agent": userAgent,
        ...(hints ? { "sec-ch-ua": '"Chromium";v="120"' } : {}),
      },
    });

  test("flags desktop Chrome without sec-ch-ua", () => {
    expect(lacksChromeClientHints(requestWith(browserUserAgent))).toBe(true);
  });

  test("does not flag desktop Chrome with sec-ch-ua", () => {
    expect(lacksChromeClientHints(requestWith(browserUserAgent, true))).toBe(false);
  });

  test("does not flag Android Chrome without sec-ch-ua", () => {
    expect(
      lacksChromeClientHints(
        requestWith(
          "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36",
        ),
      ),
    ).toBe(false);
  });

  test.each([
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Firefox/121.0",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Safari/605.1.15",
  ])("does not flag a non-Chrome browser without sec-ch-ua", (userAgent) => {
    expect(lacksChromeClientHints(requestWith(userAgent))).toBe(false);
  });
});
