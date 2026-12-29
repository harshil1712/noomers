import { test, expect, type Request } from "@playwright/test";

test("ignores canonical links, same-path navigations and duplicate scripts", async ({
    page,
}) => {
    // Listen for all console events and handle errors
    page.on("console", (msg) => {
        if (msg.type() === "error") console.log(`Error text: "${msg.text()}"`);
    });

    const collectRequests: Request[] = [];
    page.on("request", (request) => {
        if (request.url().includes("/collect")) {
            collectRequests.push(request);
        }
    });

    // Engagement flushes are POSTs with et=engagement; ignore them
    const pageviews = () =>
        collectRequests.filter((request) => request.method() === "GET");
    const events = () =>
        collectRequests.filter(
            (request) =>
                request.method() === "POST" &&
                (request.postData() ?? "").includes("en="),
        );

    // The script tag is included twice with the same site id: one pageview
    await page.goto("http://localhost:3004/07_accuracy/");
    await page.waitForTimeout(500);

    // A static canonical link must not rewrite the reported path
    expect(pageviews()).toHaveLength(1);
    let params = new URLSearchParams(pageviews()[0].url().split("?")[1]);
    expect(params.get("sid")).toBe("your-unique-site-id");
    expect(params.get("p")).toBe("/07_accuracy/");

    // A hash anchor doesn't change the path
    await page.click("a[href='#section']");
    await page.waitForTimeout(500);
    expect(pageviews()).toHaveLength(1);

    // Neither does a query-only pushState
    await page.click("#query");
    expect(page.url()).toBe(
        "http://localhost:3004/07_accuracy/?sort=asc",
    );
    await page.waitForTimeout(500);
    expect(pageviews()).toHaveLength(1);

    // A path change sends a pageview for the new path
    await page.click("#path");
    expect(page.url()).toBe("http://localhost:3004/07_accuracy/part_2");
    await page.waitForTimeout(500);
    expect(pageviews()).toHaveLength(2);
    params = new URLSearchParams(pageviews()[1].url().split("?")[1]);
    expect(params.get("p")).toBe("/07_accuracy/part_2");

    // The tagged button sends exactly one event for the current path
    await page.click("#cta");
    await page.waitForTimeout(500);
    expect(events()).toHaveLength(1);
    const body = new URLSearchParams(events()[0].postData() ?? "");
    expect(body.get("en")).toBe("cta");
    expect(body.get("p")).toBe("/07_accuracy/part_2");
});
