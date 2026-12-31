import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { defaultDashboard, type DashboardOptions } from "../src/config";

const owner = {
  session: { id: "session" },
  user: {
    id: "owner",
    name: "Site user",
    email: "user@example.org",
    emailVerified: true,
  },
};
const domain = "example.org";
const sites = { sites: [domain], details: [{ domain, timezone: "UTC" }] };

async function serveApp(page: Page, signedIn: boolean, dashboard = defaultDashboard) {
  await page.route("**/api/public-config", (route) =>
    route.fulfill({
      json: { signupEnabled: true, googleEnabled: false, turnstileSiteKey: "", dashboard },
    }),
  );
  await page.route("**/api/auth/get-session", (route) =>
    route.fulfill({ json: signedIn ? owner : null }),
  );
  await page.route("**/api/auth/list-accounts", (route) =>
    route.fulfill({ json: [{ providerId: "credential" }] }),
  );
  await page.route("**/api/dashboard/**", (route) => {
    const path = new URL(route.request().url()).pathname.split("/").pop();
    switch (path) {
      case "sites":
        return route.fulfill({ json: sites });
      case "stats":
        return route.fulfill({ json: { views: 40, visitors: 21, visits: 23 } });
      case "timeseries":
        return route.fulfill({
          json: {
            chartData: [
              { date: "2026-01-01", views: 18, visitors: 9, bounceRate: 0 },
              { date: "2026-01-02", views: 22, visitors: 12, bounceRate: 0 },
            ],
          },
        });
      case "paths":
        return route.fulfill({
          json: {
            page: 1,
            hasNextPage: false,
            countsByProperty: [
              ["/guides/self-hosted-analytics", 17, 29],
              ["/pricing", 8, 11],
            ],
          },
        });
      case "country":
        return route.fulfill({
          json: {
            page: 1,
            hasNextPage: false,
            countsByProperty: [
              [["US", "United States"], 12, 15],
              [["IN", "India"], 9, 11],
            ],
          },
        });
      case "referrer":
        return route.fulfill({
          json: {
            page: 1,
            hasNextPage: false,
            countsByProperty: [
              ["", 12, 13],
              ["news.ycombinator.com", 9, 10],
            ],
          },
        });
      case "ai-assistants":
        return route.fulfill({
          json: {
            page: 1,
            hasNextPage: false,
            countsByProperty: [
              ["ChatGPT", 6, 7],
              ["Claude", 2, 3],
            ],
          },
        });
      case "goals":
        return route.fulfill({ json: { goals: [] } });
      case "funnels":
        return route.fulfill({ json: { funnels: [] } });
      case "api-keys":
        return route.fulfill({ json: { api_keys: [] } });
      case "connected-apps":
        return route.fulfill({ json: { connected_apps: [] } });
      default:
        return route.fulfill({ json: { countsByProperty: [], page: 1 } });
    }
  });
  await page.routeWebSocket("**/realtime/*", (socket) => {
    socket.send(
      JSON.stringify({
        currentVisitors: 3,
        visitors30m: 8,
        pageviews30m: 12,
        pageviewsPerMinute: [],
        topPages: [],
        topReferrers: [],
        topCountries: [],
        recentEvents: [],
      }),
    );
  });
}

test("switching dashboard metrics and themes reuses the current period", async ({ page }) => {
  await serveApp(page, true);
  const requests: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/dashboard/timeseries?")) requests.push(request.url());
  });
  await page.goto("/dashboard?site=example.org");
  await expect(page.locator("canvas").first()).toBeVisible();
  await page.getByRole("button", { name: /^Pageviews 40/ }).click();
  await expect(page.getByRole("button", { name: /^Pageviews 40/ })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.getByRole("button", { name: /Switch to .* mode/ }).click();
  await page.getByRole("combobox", { name: "Reporting period" }).click();
  await page.getByRole("option", { name: "Today", exact: true }).click();
  await expect.poll(() => requests.length).toBe(2);
  expect(requests.map((url) => new URL(url).searchParams.get("interval"))).toEqual(["7d", "day"]);
});

for (const status of [401, 503]) {
  test(`settings can recover a failed site list in place (${status})`, async ({ page }) => {
    await serveApp(page, true);
    let unavailable = true;
    await page.route(
      (url) => url.pathname === "/api/dashboard/sites",
      (route) =>
        unavailable
          ? route.fulfill({ status, json: { error: "Unavailable" } })
          : route.fulfill({ json: sites }),
    );
    await page.goto("/settings?section=sites");
    await expect(page.getByText("Couldn’t load your sites")).toBeVisible();
    unavailable = false;
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(page.getByText("Couldn’t load your sites")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "example.org", exact: true })).toBeVisible();
  });
}

const bob = {
  session: { id: "session-bob" },
  user: { id: "bob", name: "Bob", email: "bob@example.org", emailVerified: true },
};

function pokeSessionRefetch(page: Page) {
  return page.evaluate(() => {
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
  });
}

test("an account switch clears the previous owner without a reload", async ({ page }) => {
  await serveApp(page, true);
  let initialReads = 0;
  page.on("response", (response) => {
    if (response.url().includes("/api/auth/get-session")) initialReads++;
  });
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Account menu for Site user" })).toBeVisible();
  await expect(page.getByRole("link", { name: domain, exact: true }).first()).toBeVisible();
  // The hook's own mount read must settle before the server identity changes.
  await expect.poll(() => initialReads).toBeGreaterThanOrEqual(2);

  await page.route("**/api/auth/get-session", (route) => route.fulfill({ json: bob }));
  await page.route(
    (url) => url.pathname === "/api/dashboard/sites",
    (route) =>
      route.fulfill({
        json: { sites: ["bob.test"], details: [{ domain: "bob.test", timezone: "UTC" }] },
      }),
  );
  // Navigation hits beforeLoad while the session atom still holds Alice's data.
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page).toHaveURL(/\/settings/);
  await expect(page.getByRole("button", { name: "Account menu for Bob" })).toBeVisible();
  await expect(page.getByRole("button", { name: "bob.test", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: domain, exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Account menu for Site user" })).toHaveCount(0);
});

test("a transient session refresh failure keeps the app usable", async ({ page }) => {
  await serveApp(page, true);
  let getSessionCalls = 0;
  await page.unroute("**/api/auth/get-session");
  await page.route("**/api/auth/get-session", (route) => {
    getSessionCalls++;
    if (getSessionCalls === 2) {
      return route.fulfill({ status: 503, json: { error: "temporarily unavailable" } });
    }
    return route.fulfill({ json: owner });
  });
  const failed = page.waitForResponse(
    (response) => response.url().includes("/api/auth/get-session") && response.status() === 503,
  );
  await page.goto("/");
  await failed;
  await expect(page.getByRole("button", { name: "Account menu for Site user" })).toBeVisible();
  await expect(page.getByRole("link", { name: domain, exact: true }).first()).toBeVisible();
});

for (const status of [200, 401]) {
  test(`a settled signed-out session redirects to sign-in (${status})`, async ({ page }) => {
    await serveApp(page, true);
    await page.goto("/");
    await expect(page.getByRole("button", { name: "Account menu for Site user" })).toBeVisible();
    await page.route("**/api/auth/get-session", (route) => route.fulfill({ status, json: null }));
    await pokeSessionRefetch(page);
    await expect(page).toHaveURL(/\/sign-in/);
  });
}

test("sign-in masks typed passwords and announces rejected credentials", async ({ page }) => {
  await serveApp(page, false);
  await page.route("**/api/auth/sign-in/email", (route) =>
    route.fulfill({ status: 401, json: { code: "INVALID_EMAIL_OR_PASSWORD" } }),
  );
  await page.goto("/sign-in");
  const password = page.locator('input[autocomplete="current-password"]');
  await page.getByLabel("Email", { exact: false }).fill(owner.user.email);
  await password.fill("fixture-password");
  await expect(password).toHaveAttribute("type", "password");
  await page.getByRole("button", { name: "Show password" }).click();
  await expect(password).toHaveAttribute("type", "text");
  await page.getByRole("button", { name: "Hide password" }).click();
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("alert")).toBeFocused();
  await expect(password).toHaveAttribute("aria-invalid", "true");
});

test("signup, verification and password recovery show their next step", async ({ page }) => {
  await serveApp(page, false);
  for (const path of [
    "sign-up/email",
    "request-password-reset",
    "reset-password",
    "send-verification-email",
  ])
    await page.route("**/api/auth/" + path, (route) => route.fulfill({ json: { status: true } }));
  await page.goto("/sign-up");
  await page.getByLabel("Name", { exact: false }).fill("Site user");
  await page.getByLabel("Email", { exact: false }).fill(owner.user.email);
  await page.locator('input[autocomplete="new-password"]').fill("fixture-password");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("heading", { name: "Check your email" })).toBeVisible();
  await expect(page.getByRole("button", { name: /Resend in/ })).toBeDisabled();
  await page.goto("/forgot-password");
  await page.getByLabel("Email", { exact: false }).fill(owner.user.email);
  await page.getByRole("button", { name: "Send reset link" }).click();
  await expect(page.getByRole("heading", { name: "Check your email" })).toBeVisible();
  await page.goto("/reset-password");
  await expect(page.getByRole("link", { name: "Request a new link" })).toBeVisible();
  await page.goto("/reset-password?token=fixture");
  await page.locator('input[autocomplete="new-password"]').fill("new-fixture-password");
  await page.getByRole("button", { name: "Reset password" }).click();
  await expect(page.getByText("Password updated. Sign in with your new password.")).toBeVisible();
});

test("a forbidden account sees the terminal dashboard notice without owner advice", async ({
  page,
}) => {
  await serveApp(page, true);
  await page.route(
    (url) => url.pathname === "/api/dashboard/sites",
    (route) => route.fulfill({ status: 403, json: { error: "Forbidden" } }),
  );
  await page.goto("/");
  await expect(page.getByText("This account can't access the dashboard")).toBeVisible();
  await expect(
    page.getByText("Verify your email or contact the person running this installation."),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry", exact: true })).toHaveCount(0);
  await expect(page.getByText(/owner|OWNER_ADMIN_EMAIL/i)).toHaveCount(0);
  await page.goto("/dashboard?site=example.org");
  await expect(page.getByText("This account can't access the dashboard")).toBeVisible();
  await expect(page.getByRole("button", { name: "Tracking code" })).toHaveCount(0);
});

test("adding the first site leads to its tracking snippet", async ({ page }) => {
  await serveApp(page, true);
  await page.route(
    (url) => url.pathname === "/api/dashboard/sites",
    (route) =>
      route.fulfill({
        json:
          route.request().method() === "POST"
            ? { domain, timezone: "UTC", trackerId: "example" }
            : { sites: [], details: [] },
      }),
  );
  await page.goto("/");
  await page.getByRole("main").getByRole("button", { name: "Add site" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Domain", { exact: false }).fill(domain);
  await dialog.getByRole("button", { name: "Add site" }).click();
  await expect(dialog.getByRole("button", { name: "Open dashboard" })).toBeVisible();
  await expect(dialog).toContainText(domain);
});

const snippetSiteId = "9f4c8a2e-1b7d-4e6f-9a3c-5d2e8f0b1c47";

async function serveSiteWithSnippet(page: Page) {
  await serveApp(page, true);
  await page.route(
    (url) => url.pathname === "/api/dashboard/sites",
    (route) =>
      route.fulfill({
        json: {
          sites: [domain],
          details: [{ domain, timezone: "UTC", snippetSiteId }],
        },
      }),
  );
  await page.goto(`/dashboard?site=${domain}`);
  await page.getByRole("button", { name: "Tracking code" }).click();
}

test("the tracking dialog renders the tracker-mode snippet id", async ({ page }) => {
  await serveSiteWithSnippet(page);
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(`data-site-id="${snippetSiteId}"`);
  await expect(dialog).toContainText('data-noomers-event="cta_click"');
  await expect(dialog.locator(".shiki")).toHaveCount(3);
});

test("the tracking dialog copies an install prompt with the site id and address", async ({
  page,
}) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await serveSiteWithSnippet(page);
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Copy prompt for coding agent" }).click();
  await expect(page.getByText("Prompt copied")).toBeVisible();
  const origin = await page.evaluate(() => location.origin);
  const prompt = await page.evaluate(() => navigator.clipboard.readText());
  expect(prompt).toContain(
    `<script defer src="${origin}/tracker.js" data-site-id="${snippetSiteId}"></script>`,
  );
  expect(prompt).toContain(`allow ${origin} in script-src and connect-src`);
});

test("a failed sites list shows the error and hides the tracking code", async ({ page }) => {
  await serveApp(page, true);
  await page.route(
    (url) => url.pathname === "/api/dashboard/sites",
    (route) => route.fulfill({ status: 503, json: { error: "unavailable" } }),
  );
  await page.goto(`/dashboard?site=${domain}`);
  await expect(page.getByText("Couldn't load your sites")).toBeVisible();
  await expect(page.getByRole("button", { name: "Tracking code" })).toHaveCount(0);
});

test("settings validates credentials and creates and revokes a key", async ({ page }) => {
  await serveApp(page, true);
  let created = false;
  let revoked = false;
  const apiKey = {
    id: "fixture",
    name: "Reporting",
    prefix: "test",
    scope: "stats",
    created_at: 1,
    last_used_at: null,
  };
  await page.route(
    (url) => url.pathname.startsWith("/api/dashboard/api-keys"),
    (route) => {
      if (route.request().method() === "DELETE") {
        revoked = true;
        return route.fulfill({ json: { revoked: true } });
      }
      if (route.request().method() === "POST") {
        created = true;
        return route.fulfill({ json: { ...apiKey, key: "fixture-only" } });
      }
      return route.fulfill({
        json: { api_keys: created ? [{ ...apiKey, revoked_at: revoked ? 1 : null }] : [] },
      });
    },
  );
  await page.route("**/api/auth/change-password", (route) =>
    route.fulfill({ status: 400, json: { code: "INVALID_PASSWORD" } }),
  );
  await page.goto("/settings");
  const current = page.locator('input[autocomplete="current-password"]');
  await current.fill("incorrect-fixture");
  await page.locator('input[autocomplete="new-password"]').fill("replacement-fixture");
  await page.getByRole("button", { name: "Change password" }).click();
  await expect(current).toBeFocused();
  await expect(page.getByText("That password isn't right.")).toBeVisible();
  await page.getByRole("tab", { name: "Integrations" }).click();
  await page.getByRole("button", { name: "Create key" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByPlaceholder("e.g. Grafana").fill("Reporting");
  await dialog.getByRole("button", { name: "Create key" }).click();
  await expect(dialog.getByRole("button", { name: "Copy API key" })).toBeVisible();
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await page.getByRole("button", { name: "Revoke", exact: true }).click();
  await page.getByRole("button", { name: "Revoke key", exact: true }).click();
  await expect(page.getByText("No API keys yet", { exact: false })).toBeVisible();
});

test("read-only settings create only stats-scoped keys", async ({ page }) => {
  await serveApp(page, true, { ...defaultDashboard, apiKeys: "read" });
  const fullKey = "nmr_a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d";
  const listed = {
    id: "listed",
    name: "Grafana",
    prefix: "nmr_2f8a",
    scope: "stats",
    created_at: 1,
    last_used_at: null,
    revoked_at: null,
  };
  let posted: unknown;
  let created = false;
  await page.route(
    (url) => url.pathname.startsWith("/api/dashboard/api-keys"),
    (route) => {
      if (route.request().method() === "POST") {
        posted = route.request().postDataJSON();
        created = true;
        return route.fulfill({
          json: {
            id: "fixture",
            name: "Reporting",
            prefix: "nmr_test",
            scope: "stats",
            created_at: 1,
            last_used_at: null,
            key: fullKey,
          },
        });
      }
      return route.fulfill({
        json: {
          api_keys: created
            ? [listed, { ...listed, id: "fixture", name: "Reporting", prefix: "nmr_test" }]
            : [listed],
        },
      });
    },
  );
  await page.goto("/settings?section=keys");
  await expect(page.getByText("Grafana")).toBeVisible();
  await expect(page.getByText("Read-only")).toHaveCount(0);
  await page.getByRole("button", { name: "Create key" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("combobox", { name: "Access" })).toHaveCount(0);
  await expect(dialog.getByText("Full access")).toHaveCount(0);
  await dialog.getByPlaceholder("e.g. Grafana").fill("Reporting");
  await dialog.getByRole("button", { name: "Create key" }).click();
  await expect(dialog.getByRole("button", { name: "Copy API key" })).toBeVisible();
  await expect(dialog.getByText(fullKey)).toBeVisible();
  expect(posted).toEqual({ name: "Reporting", scope: "stats" });
  await page.mouse.click(10, 10);
  await expect(dialog.getByText(fullKey)).toBeVisible();
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await expect(page.getByText(fullKey)).toHaveCount(0);
});

test("a user can find a lower-ranked page, filter the dashboard and return", async ({ page }) => {
  await serveApp(page, true);
  const paths = Array.from({ length: 13 }, (_, i) => [`/guides/article-${i + 1}`, 40 - i, 60 - i]);
  await page.route(
    (url) => url.pathname === "/api/dashboard/paths",
    (route) => {
      const query = new URL(route.request().url()).searchParams;
      const pageNumber = Number(query.get("page") || 1);
      const filtered = paths.filter((row) => !query.get("path") || row[0] === query.get("path"));
      return route.fulfill({
        json: {
          countsByProperty: filtered.slice((pageNumber - 1) * 10, pageNumber * 10),
          page: pageNumber,
          hasNextPage: filtered.length > pageNumber * 10,
        },
      });
    },
  );
  await page.goto("/");
  await page.getByRole("main").getByRole("link", { name: domain, exact: true }).click();
  await expect(page.getByRole("combobox", { name: "Reporting period" })).toContainText(
    "Last 24 hours",
  );
  const table = page.getByRole("table").filter({ hasText: "/guides/article-" });
  await expect(table.getByText("/guides/article-10", { exact: true })).toBeVisible();
  await expect(table.getByRole("columnheader", { name: "Pageviews" })).toBeVisible();
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(table.getByText("/guides/article-13")).toBeVisible();
  await page.getByRole("button", { name: "Previous page" }).click();
  await table.getByRole("button", { name: "/guides/article-10", exact: true }).press("Enter");
  await expect(page).toHaveURL(/path=%2Fguides%2Farticle-10/i);
  await expect(page.getByRole("heading", { name: "Pages", exact: true })).toBeFocused();
  await expect(table.getByRole("row")).toHaveCount(2);
  await page.getByRole("button", { name: "Remove path filter" }).click();
  await expect(table.getByRole("row")).toHaveCount(11);
});

test("the AI assistants tab lists assistants and filters the dashboard", async ({ page }) => {
  await serveApp(page, true);
  const requested: string[] = [];
  page.on("request", (request) => {
    const url = request.url();
    if (url.includes("/api/dashboard/") && !url.includes("ai-assistants")) requested.push(url);
  });
  await page.goto("/");
  await page.getByRole("main").getByRole("link", { name: domain, exact: true }).click();
  await page.getByRole("tab", { name: "AI assistants" }).click();
  const table = page.getByRole("table").filter({ hasText: "ChatGPT" });
  await expect(table.getByText("Claude")).toBeVisible();
  await expect(page.getByText("Only counts visits with a referrer or campaign tag")).toBeVisible();
  await table.getByRole("button", { name: "ChatGPT", exact: true }).click();
  await expect(page).toHaveURL(/source=ChatGPT/);
  await expect(page.getByText("Source: ChatGPT")).toBeVisible();
  await expect.poll(() => requested.some((url) => url.includes("source=ChatGPT"))).toBe(true);
});

test("the AI assistants tab shows an empty state without assistant visits", async ({ page }) => {
  await serveApp(page, true);
  await page.route("**/api/dashboard/ai-assistants*", (route) =>
    route.fulfill({ json: { countsByProperty: [], page: 1, hasNextPage: false } }),
  );
  await page.goto("/");
  await page.getByRole("main").getByRole("link", { name: domain, exact: true }).click();
  await page.getByRole("tab", { name: "AI assistants" }).click();
  await expect(page.getByText("No AI referrals in this range")).toBeVisible();
  await expect(page.getByText("Other AI visits show as Direct")).toBeVisible();
});

test("breakdown rows without a value are labelled and cannot be filtered", async ({ page }) => {
  await serveApp(page, true);
  for (const [card, name] of [
    ["browser", "Chrome"],
    ["utm-source", "newsletter"],
  ]) {
    await page.route(`**/api/dashboard/${card}?*`, (route) =>
      route.fulfill({
        json: {
          page: 1,
          hasNextPage: false,
          countsByProperty: [
            [name, 9, 10],
            ["", 4, 5],
          ],
        },
      }),
    );
  }
  await page.goto("/dashboard?site=example.org");
  await page.getByRole("tab", { name: "Campaigns" }).click();
  for (const name of ["Chrome", "newsletter"]) {
    const table = page.getByRole("table").filter({ hasText: name });
    await expect(table.getByRole("button", { name, exact: true })).toBeVisible();
    await expect(table.getByRole("row", { name: "(not set) 4 5" })).toBeVisible();
    await expect(table.getByRole("button", { name: "(not set)" })).toHaveCount(0);
  }
});

test("a user can find Settings, save one site's timezone and keep another edit", async ({
  page,
}) => {
  await serveApp(page, true);
  const details = [
    { domain, timezone: "America/New_York" },
    { domain: "docs.example.org", timezone: "Europe/London" },
  ];
  await page.route(
    (url) => url.pathname === "/api/dashboard/sites",
    (route) => route.fulfill({ json: { sites: details.map((s) => s.domain), details } }),
  );
  await page.route("**/api/dashboard/sites/example.org", (route) => {
    const { timezone } = route.request().postDataJSON();
    details[0].timezone = timezone;
    return route.fulfill({ json: details[0] });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Sites", exact: true }).click();
  const row = (domain: string) =>
    page
      .getByRole("main")
      .getByRole("listitem")
      .filter({ has: page.getByText(domain, { exact: true }) });
  async function change(domain: string, zone: string) {
    await row(domain).getByRole("combobox").click();
    await page.getByPlaceholder("Search timezones").fill(zone);
    await page.getByRole("option", { name: zone, exact: true }).click();
  }
  await change("docs.example.org", "Asia/Tokyo");
  await change(domain, "UTC");
  await row(domain).getByRole("button", { name: "Save timezone" }).click();
  await expect(row(domain).getByRole("button", { name: "Save timezone" })).toBeDisabled();
  await expect(row("docs.example.org").getByRole("combobox")).toContainText("Asia/Tokyo");
  await expect(
    row("docs.example.org").getByRole("button", { name: "Save timezone" }),
  ).toBeEnabled();
  await page.reload();
  await expect(row(domain).getByRole("combobox")).toContainText("UTC");
  await row(domain).getByRole("button", { name: "Delete site" }).click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm.getByRole("button", { name: "Delete site" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(row(domain)).toBeVisible();
});

test("a disconnected realtime feed does not pass its last count off as live", async ({ page }) => {
  await serveApp(page, true);
  let close = () => {};
  await page.routeWebSocket("**/realtime/*", (socket) => {
    socket.send(
      JSON.stringify({
        currentVisitors: 12,
        visitors30m: 19,
        pageviews30m: 28,
        topPages: [],
        topReferrers: [],
        topCountries: [],
        recentEvents: [],
      }),
    );
    close = () => void socket.close();
  });
  await page.goto("/dashboard?site=example.org&tab=realtime");
  await expect(page.getByRole("heading", { name: "12", exact: true })).toBeVisible();
  close();
  await expect(page.getByText("Offline", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "12", exact: true })).toHaveCount(0);
  await page.getByRole("tab", { name: "Overview" }).click();
  await expect(page.getByText("Offline", { exact: true })).toBeVisible();
});

test("a brand-new site announces its first visit instead of a wall of zeros", async ({ page }) => {
  await serveApp(page, true);
  await page.route(
    (url) => url.pathname === "/api/dashboard/stats",
    (route) =>
      route.fulfill({
        json: { views: 0, visitors: 0, visits: 0, awaitingFirstVisit: true },
      }),
  );
  let socket: WebSocketRoute | null = null;
  await page.routeWebSocket("**/realtime/*", (s) => {
    socket = s;
  });
  await page.goto(`/dashboard?site=${domain}`);
  const banner = page.getByRole("status");
  await expect(banner).toContainText("Waiting for your first visit");
  socket!.send(
    JSON.stringify({
      currentVisitors: 1,
      visitors30m: 1,
      pageviews30m: 1,
      pageviewsPerMinute: [],
      topPages: [],
      topReferrers: [],
      topCountries: [],
      recentEvents: [],
    }),
  );
  await expect(banner).toContainText("First visit received");
});

test("a user can use mobile navigation and return to the sites overview", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await serveApp(page, true);
  await page.goto("/");
  await page.getByRole("button", { name: "Open navigation" }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Settings", exact: true })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Sites", exact: true })).toBeVisible();
});

test("quick navigation explains empty results and closes after choosing a page", async ({
  page,
}) => {
  await serveApp(page, true);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Sites", exact: true })).toBeVisible();
  await page.keyboard.press("Control+k");
  const search = page.getByPlaceholder("Switch site or jump to a page…");
  await search.fill("unmatched-site");
  await expect(page.getByText("No matching sites or pages.")).toBeVisible();
  await search.fill("Settings");
  await page.getByRole("option", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { name: "Settings", exact: true })).toBeVisible();
  await expect(search).toBeHidden();
  await page.keyboard.press("Control+k");
  await expect(search).toHaveValue("");
});

// Hosted deployment: management surfaces live outside this app, sign-in/setup
// are full-document destinations, and destructive/keys/icons UI is hidden.
const hostedDashboard: DashboardOptions = {
  ...defaultDashboard,
  signInPath: "/account/login",
  addSitePath: "/account/setup",
  siteCreationEnabled: false,
  siteDeletionEnabled: false,
  accountDeletionEnabled: false,
  apiKeys: "off",
  connectedApps: "read",
  siteIconsEnabled: false,
  accountLink: { label: "Manage account", path: "/account/manage" },
};

async function stubHostedDocument(page: Page) {
  for (const path of ["/account/login", "/account/setup", "/account/manage"]) {
    await page.route(`**${path}**`, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><title>hosted</title><h1>Hosted ${path}</h1>`,
      }),
    );
  }
}

test("hosted: a signed-out visitor lands on the configured sign-in document", async ({ page }) => {
  await serveApp(page, false, hostedDashboard);
  await stubHostedDocument(page);
  await page.goto("/");
  await expect(page).toHaveURL(/\/account\/login$/);
  await expect(page.getByRole("heading", { name: "Hosted /account/login" })).toBeVisible();
});

test("hosted: signing out lands on the same configured sign-in document", async ({ page }) => {
  await serveApp(page, true, hostedDashboard);
  await stubHostedDocument(page);
  await page.route("**/api/auth/sign-out", (route) => route.fulfill({ json: {} }));
  await page.goto("/");
  await page.getByRole("button", { name: "Account menu for Site user" }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/account\/login$/);
  await expect(page.getByRole("heading", { name: "Hosted /account/login" })).toBeVisible();
});

test("hosted: the account link opens the configured document", async ({ page }) => {
  await serveApp(page, true, hostedDashboard);
  await stubHostedDocument(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Account menu for Site user" }).click();
  await page.getByRole("menuitem", { name: "Manage account" }).click();
  await expect(page).toHaveURL(/\/account\/manage$/);
  await expect(page.getByRole("heading", { name: "Hosted /account/manage" })).toBeVisible();
  // Sign-out stays available alongside the hosted link.
  await page.goto("/");
  await page.getByRole("button", { name: "Account menu for Site user" }).click();
  await expect(page.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
});

for (const [name, accountLink] of [
  ["absent", undefined],
  ["a protocol-relative path", { label: "Manage account", path: "//outside.example/x" }],
  ["a query path", { label: "Manage account", path: "/account/manage?x=1" }],
  ["a blank label", { label: "   ", path: "/account/manage" }],
  ["an overlong label", { label: "x".repeat(33), path: "/account/manage" }],
] as const) {
  test(`hosted: the user menu shows only Sign out with ${name} account link`, async ({ page }) => {
    await serveApp(page, true, { ...hostedDashboard, accountLink });
    await page.goto("/");
    await page.getByRole("button", { name: "Account menu for Site user" }).click();
    await expect(page.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
    await expect(page.getByRole("menuitem")).toHaveCount(1);
  });
}

test("hosted: add-site triggers navigate to the configured setup document", async ({ page }) => {
  await serveApp(page, true, hostedDashboard);
  await stubHostedDocument(page);
  await page.route(
    (url) => url.pathname === "/api/dashboard/sites",
    (route) => route.fulfill({ json: { sites: [], details: [] } }),
  );
  const localPosts: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().includes("/api/dashboard/"))
      localPosts.push(request.url());
  });

  await page.goto("/");
  await page.getByRole("main").getByRole("button", { name: "Add site" }).click();
  await expect(page).toHaveURL(/\/account\/setup$/);
  await expect(page.getByRole("heading", { name: "Hosted /account/setup" })).toBeVisible();
  expect(localPosts).toHaveLength(0);

  await page.goto("/");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("button", { name: "Add site", exact: true }).first().click();
  await expect(page).toHaveURL(/\/account\/setup$/);
  expect(localPosts).toHaveLength(0);
});

test("the boot theme script applies the OS preference before paint and follows changes", async ({
  page,
}) => {
  await serveApp(page, true);
  const scriptResponse = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/assets/theme.js",
  );
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/sign-in");
  // Served as JavaScript — never the SPA fallback HTML.
  expect((await scriptResponse).headers()["content-type"]).toContain("javascript");
  await expect(page.locator("html")).toHaveAttribute("data-mode", "dark");
  await page.emulateMedia({ colorScheme: "light" });
  await expect(page.locator("html")).toHaveAttribute("data-mode", "light");
});

test("hosted: settings shows Connected apps instead of keys; destructive controls hidden", async ({
  page,
}) => {
  await serveApp(page, true, hostedDashboard);
  const keyReads: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/dashboard/api-keys")) keyReads.push(request.url());
  });
  await page.goto("/settings");
  await expect(page).toHaveTitle("Account · Settings · noomers");
  await expect(page.getByRole("tab", { name: "Account" })).toHaveAttribute("aria-selected", "true");
  await page.goto("/settings?section=keys");
  await expect(page.getByRole("heading", { name: "Settings", exact: true })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Integrations" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page).toHaveTitle("Integrations · Settings · noomers");
  await expect(page.getByRole("tab", { name: "API keys" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Delete account" })).toHaveCount(0);
  // Profile stays on Account; reporting timezone stays on Sites.
  await page.getByRole("tab", { name: "Account" }).click();
  await expect(page.getByLabel("Name", { exact: false })).toBeVisible();
  expect(keyReads).toHaveLength(0);

  await page.getByRole("tab", { name: "Sites" }).click();
  await expect(page.getByRole("combobox", { name: "Reporting timezone" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Delete site" })).toHaveCount(0);
  await expect(page.getByRole("main").getByRole("button", { name: "Add site" })).toBeVisible();
});

test("hosted: a signed-out visitor to /connect lands on sign-in with the consent next", async ({
  page,
}) => {
  await serveApp(page, false, hostedDashboard);
  await stubHostedDocument(page);
  const requestParam = "client_id%3Dhttps%253A%252F%252Fclient.example%26state%3D123";
  await page.goto(`/connect?request=${requestParam}`);
  await expect(page).toHaveURL(/\/account\/login\?next=/);
  await expect(page.getByRole("heading", { name: "Hosted /account/login" })).toBeVisible();
  const next = new URL(page.url()).searchParams.get("next") ?? "";
  expect(next).toBe(`/connect?request=${requestParam}`);
});

test("hosted: the consent page offers read-only access only", async ({ page }) => {
  await serveApp(page, true, hostedDashboard);
  await page.route("**/api/dashboard/oauth/request**", (route) =>
    route.fulfill({
      json: {
        handle: "h4.sig",
        client_name: "Test Client",
        client_domain: "client.example",
        redirect_host: "client.example",
        redirect_is_loopback: false,
      },
    }),
  );
  let decision: { handle: string; decision: string; write: boolean } | null = null;
  await page.route("**/api/dashboard/oauth/decision", (route) => {
    decision = route.request().postDataJSON();
    return route.fulfill({ json: { redirect_to: "https://client.example/callback?code=x" } });
  });
  await page.goto("/connect?request=client_id%3Dx");
  await expect(
    page.getByRole("heading", { name: "Connect Test Client to noomers?" }),
  ).toBeVisible();
  await expect(page.getByRole("radio")).toHaveCount(0);
  await expect(
    page.getByText("It can see your analytics, sites and goals. It can't change anything."),
  ).toBeVisible();
  await page.getByRole("button", { name: "Allow", exact: true }).click();
  await expect
    .poll(() => decision)
    .toEqual({ handle: "h4.sig", decision: "approve", write: false });
});

test("hosted: settings Connected apps tab lists apps and the /mcp address", async ({ page }) => {
  await serveApp(page, true, hostedDashboard);
  await page.route("**/api/dashboard/connected-apps**", (route) =>
    route.fulfill({
      json: {
        connected_apps: [
          {
            id: "g1",
            client_name: "Test Client",
            client_domain: "client.example",
            access: "read",
            created_at: 1767225600000,
          },
        ],
      },
    }),
  );
  await page.goto("/settings?section=keys");
  await expect(page.getByRole("tab", { name: "Integrations" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.getByRole("tab", { name: "API keys" })).toHaveCount(0);
  await expect(page.getByText("Test Client", { exact: true })).toBeVisible();
  await expect(page.getByText(`${new URL(page.url()).origin}/mcp`)).toBeVisible();
});

test("hosted: site cards never request /favicon", async ({ page }) => {
  await serveApp(page, true, hostedDashboard);
  const faviconReads: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/favicon") faviconReads.push(request.url());
  });
  await page.goto("/");
  await expect(page.getByRole("link", { name: domain, exact: true }).first()).toBeVisible();
  await page.goto(`/dashboard?site=${domain}`);
  await expect(page.getByRole("button", { name: /^Pageviews 40/ })).toBeVisible();
  expect(faviconReads).toHaveLength(0);
});

test("hosted: a malformed dashboard config falls back to safe defaults", async ({ page }) => {
  const malformed = {
    ...hostedDashboard,
    // Protocol-relative paths must never navigate the SPA cross-origin.
    signInPath: "//outside.example/login",
    addSitePath: "//outside.example/setup",
  };
  await serveApp(page, false, malformed);
  await page.goto("/");
  // The whole dashboard object is rejected — standard in-app sign-in renders.
  await expect(page).toHaveURL(/\/sign-in/);
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();

  await serveApp(page, true, malformed);
  await page.goto("/");
  await expect(page.getByRole("link", { name: domain, exact: true }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Add site" })).toHaveCount(0);
});

test("a funnel can be saved, reopened and deleted", async ({ page }) => {
  await serveApp(page, true);

  const saved: { name: string; steps: string[] }[] = [];
  let failNextList = false;
  await page.route(
    (url) => url.pathname === "/api/dashboard/funnels",
    (route) => {
      const request = route.request();
      if (request.method() === "GET") {
        if (failNextList) {
          failNextList = false;
          return route.fulfill({ status: 500, json: { error: "boom" } });
        }
        return route.fulfill({ json: { funnels: saved } });
      }
      const body = request.postDataJSON() as {
        intent: string;
        name: string;
        steps?: string[];
      };
      if (body.intent === "create") {
        saved.push({ name: body.name, steps: body.steps! });
      } else {
        saved.splice(
          saved.findIndex((funnel) => funnel.name === body.name),
          1,
        );
      }
      return route.fulfill({ json: { ok: true } });
    },
  );
  await page.route(
    (url) => url.pathname === "/api/dashboard/funnel",
    (route) => {
      const steps = JSON.parse(
        new URL(route.request().url()).searchParams.get("steps") ?? "[]",
      ) as string[];
      return route.fulfill({
        json: { steps: steps.map((step, index) => ({ step, visitors: 100 - index * 20 })) },
      });
    },
  );

  await page.goto(
    `/dashboard?site=example.org&tab=funnel&steps=${encodeURIComponent(JSON.stringify(["/", "signup"]))}`,
  );
  // Save the open funnel; its button appears in the row.
  await page.getByLabel("Funnel name").fill("Signup funnel");
  await page.getByRole("button", { name: "Save funnel" }).click();
  const savedButton = page.getByRole("button", { name: "Signup funnel" });
  await expect(savedButton).toBeVisible();
  await expect(savedButton).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByLabel("Funnel name")).toHaveCount(0);

  // Open a different funnel, then return through the saved button.
  await page.getByRole("button", { name: "Edit steps" }).click();
  await page.getByRole("combobox", { name: "Step 2" }).fill("purchase");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Show funnel" }).click();
  await expect(page.getByText("2. purchase")).toBeVisible();
  await expect(savedButton).toHaveAttribute("aria-pressed", "false");
  await savedButton.click();
  await expect(page.getByText("2. signup")).toBeVisible();
  await expect(savedButton).toHaveAttribute("aria-pressed", "true");

  // Clicking the already-open funnel while editing still leaves edit mode.
  await page.getByRole("button", { name: "Edit steps" }).click();
  await savedButton.click();
  await expect(page.getByRole("button", { name: "Show funnel" })).toHaveCount(0);
  await expect(page.getByText("2. signup")).toBeVisible();

  // Delete it, with the follow-up list load failing once: the steps stay on
  // screen, no stale saved-funnel UI lingers, and Retry brings the save form.
  failNextList = true;
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByRole("button", { name: "Delete funnel" }).click();
  await expect(page.getByText("Couldn't load saved funnels.")).toBeVisible();
  await expect(savedButton).toHaveCount(0);
  await expect(page.getByText("2. signup")).toBeVisible();
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.getByText("Couldn't load saved funnels.")).toHaveCount(0);
  await expect(page.getByLabel("Funnel name")).toBeVisible();
});

test("the consent page shows the client, its domain and read-only default", async ({ page }) => {
  await serveApp(page, true);
  await page.route("**/api/dashboard/oauth/request**", (route) =>
    route.fulfill({
      json: {
        handle: "h1.sig",
        client_name: "Test Client",
        client_domain: "client.example",
        redirect_host: "client.example",
        redirect_is_loopback: false,
      },
    }),
  );
  let decision: { handle: string; decision: string; write: boolean } | null = null;
  await page.route("**/api/dashboard/oauth/decision", (route) => {
    decision = route.request().postDataJSON();
    return route.fulfill({ json: { redirect_to: "https://client.example/callback?code=x" } });
  });
  await page.goto("/connect?request=client_id%3Dx");
  await expect(
    page.getByRole("heading", { name: "Connect Test Client to noomers?" }),
  ).toBeVisible();
  await expect(page.getByText("Published by", { exact: false })).toBeVisible();
  await expect(page.getByText("Access will be sent to", { exact: false })).toBeVisible();
  await expect(page.getByText("Signed in as", { exact: false })).toBeVisible();
  await expect(page.getByText(owner.user.email, { exact: true })).toBeVisible();
  await expect(page.getByText("See your analytics, sites and goals.")).toBeVisible();
  await expect(page.getByRole("radio", { name: "Read-only" })).toBeChecked();
  await expect(page.getByRole("radio", { name: "Read and create" })).not.toBeChecked();
  await expect(
    page.getByText("sends access to an app on your computer", { exact: false }),
  ).toHaveCount(0);
  await page.getByRole("radio", { name: "Read and create" }).check();
  await page.getByRole("button", { name: "Allow", exact: true }).click();
  await expect.poll(() => decision).toEqual({ handle: "h1.sig", decision: "approve", write: true });
});

test("the consent page warns about loopback clients and renders names as text", async ({
  page,
}) => {
  await serveApp(page, true);
  const weirdName = "<img src=x onerror=alert(1)> ".padEnd(90, "y");
  await page.route("**/api/dashboard/oauth/request**", (route) =>
    route.fulfill({
      json: {
        handle: "h2.sig",
        client_name: weirdName,
        client_domain: "client.example",
        redirect_host: "localhost",
        redirect_is_loopback: true,
      },
    }),
  );
  await page.route("**/api/dashboard/oauth/decision", (route) =>
    route.fulfill({ json: { redirect_to: "http://localhost:9876/cb?error=access_denied" } }),
  );
  await page.goto("/connect?request=client_id%3Dx");
  const heading = page.getByRole("heading");
  // The HTML-looking name is plain text, truncated, never an <img>.
  await expect(heading).toContainText("<img src=x onerror=alert(1)>");
  await expect(page.locator("main img, [role='main'] img, h1 img")).toHaveCount(0);
  await expect(
    page.getByText("sends access to an app on your computer", { exact: false }),
  ).toBeVisible();
  let decision: { decision: string } | null = null;
  await page.route("**/api/dashboard/oauth/decision", (route) => {
    decision = route.request().postDataJSON();
    return route.fulfill({ json: { redirect_to: "http://localhost:9876/cb?error=access_denied" } });
  });
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect.poll(() => decision?.decision).toBe("deny");
});

test("a signed-out visitor detours through sign-in and returns to /connect", async ({ page }) => {
  await serveApp(page, false);
  let signedIn = false;
  await page.route("**/api/auth/sign-in/email", async (route) => {
    signedIn = true;
    await page.unroute("**/api/auth/get-session");
    await page.route("**/api/auth/get-session", (r) => r.fulfill({ json: owner }));
    return route.fulfill({ json: owner });
  });
  const requestParam = "client_id%3Dhttps%253A%252F%252Fclient.example%26state%3D123";
  await page.goto(`/connect?request=${requestParam}`);
  await expect(page).toHaveURL(/\/sign-in\?.*next=/);
  const next = new URL(page.url()).searchParams.get("next") ?? "";
  expect(next).toBe(`/connect?request=${requestParam}`);
  await page.getByLabel("Email", { exact: false }).fill(owner.user.email);
  await page.locator('input[autocomplete="current-password"]').fill("fixture-password");
  await page.route("**/api/dashboard/oauth/request**", (route) =>
    route.fulfill({
      json: {
        handle: "h3.sig",
        client_name: "Test Client",
        client_domain: "client.example",
        redirect_host: "client.example",
        redirect_is_loopback: false,
      },
    }),
  );
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  expect(signedIn).toBe(true);
  await expect(page).toHaveURL(new RegExp(`/connect\\?request=${requestParam}`));
  await expect(
    page.getByRole("heading", { name: "Connect Test Client to noomers?" }),
  ).toBeVisible();
});

for (const next of ["//evil.example", "1"]) {
  test(`an unsafe sign-in next parameter is ignored: ${next}`, async ({ page }) => {
    await serveApp(page, false);
    await page.route("**/api/auth/sign-in/email", async (route) => {
      await page.unroute("**/api/auth/get-session");
      await page.route("**/api/auth/get-session", (r) => r.fulfill({ json: owner }));
      return route.fulfill({ json: owner });
    });
    await page.goto("/sign-in?next=" + encodeURIComponent(next));
    // The search validator drops it — the app never offers the next hop.
    await page.getByLabel("Email", { exact: false }).fill(owner.user.email);
    await page.locator('input[autocomplete="current-password"]').fill("fixture-password");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL(/\/dashboard$/);
  });
}

test("settings shows and revokes connected apps, hiding them when unsupported", async ({
  page,
}) => {
  await serveApp(page, true);
  let revoked = false;
  let supported = true;
  await page.route("**/api/dashboard/connected-apps**", (route) => {
    if (!supported) return route.fulfill({ status: 404, json: { error: "Not found" } });
    if (route.request().method() === "DELETE") {
      revoked = true;
      return route.fulfill({ json: { revoked: true } });
    }
    return route.fulfill({
      json: {
        connected_apps: revoked
          ? []
          : [
              {
                id: "g1",
                client_name: "Test Client",
                client_domain: "client.example",
                access: "read",
                created_at: 1767225600000,
              },
            ],
      },
    });
  });
  await page.goto("/settings");
  await page.getByRole("tab", { name: "Integrations" }).click();
  await expect(page.getByText("Connected apps")).toBeVisible();
  await expect(
    page.getByText("To connect an assistant, paste this address into its connector settings."),
  ).toBeVisible();
  await expect(page.getByText(`${new URL(page.url()).origin}/mcp`)).toBeVisible();
  await expect(page.getByText("Test Client", { exact: true })).toBeVisible();
  await expect(page.getByRole("list").getByText("Read-only", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Revoke", exact: true }).click();
  await page.getByRole("button", { name: "Revoke access" }).click();
  await expect(page.getByText("No connected apps yet.")).toBeVisible();
  expect(revoked).toBe(true);

  supported = false;
  await page.reload();
  await page.getByRole("tab", { name: "Integrations" }).click();
  await expect(page.getByRole("heading", { name: "API keys" })).toBeVisible();
  await expect(page.getByText("Connected apps")).toHaveCount(0);
});

test("a directly opened settings section stays selected after back navigation", async ({
  page,
}) => {
  await serveApp(page, true);
  await page.goto("/settings?section=keys");
  await expect(page.getByRole("tab", { name: "Integrations" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await page.getByRole("tab", { name: "Sites" }).click();
  await expect(page.getByRole("tab", { name: "Sites" })).toHaveAttribute("aria-selected", "true");
  await page.goBack();
  await expect(page.getByRole("tab", { name: "Integrations" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
});
