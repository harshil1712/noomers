import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import { readJsonBody } from "../lib/json-body";
import { requireAPIKey } from "../api/auth";
import * as operations from "../api/operations";
import { OperationError, type OperationContext } from "../api/operations";
import { SitesRepository, siteResponse, type SiteIdentityMode } from "../sites/repository";
import { SINGLE_ORGANIZATION } from "../sites/team";
import { deleteSite } from "../sites/service";
import { GoalsRepository } from "../goals/repository";
import { CustomPropertiesRepository } from "../custom-properties/repository";

type C = Context<{
  Bindings: Env;
  Variables: { siteIdentityMode?: SiteIdentityMode };
}>;

const sites = new Hono<{
  Bindings: Env;
  Variables: { siteIdentityMode?: SiteIdentityMode };
}>();

const siteBody = z.strictObject({
  domain: z.string().optional(),
  timezone: z.string().optional(),
  tracker_script_configuration: z.record(z.string(), z.unknown()).optional(),
});
const createSiteBody = siteBody.extend({ team_id: z.string().optional() });

const createGoalBody = z.strictObject({
  site_id: z.string().nullish(),
  goal_type: z.string().nullish(),
  event_name: z.string().nullish(),
  page_path: z.string().nullish(),
  display_name: z.string().nullish(),
  currency: z.string().nullish(),
  custom_props: z.record(z.string(), z.string()).nullish(),
});

function notImplemented() {
  return Response.json({ error: "Not Implemented" }, { status: 501 });
}

function methodNotAllowed() {
  return Response.json({ error: "Method Not Allowed" }, { status: 405 });
}

function notFound() {
  return Response.json({ error: "Site not found" }, { status: 404 });
}

function badRequest(message: string) {
  return Response.json({ error: message }, { status: 400 });
}

async function requireSite(database: D1Database, siteId: string, ownerId: string) {
  return siteId ? new SitesRepository(database).get(siteId, ownerId) : null;
}

function operationContext(c: C, ownerId: string): OperationContext {
  return {
    env: c.env,
    ownerId,
    siteIdentityMode: c.get("siteIdentityMode") ?? "domain",
    origin: new URL(c.req.url).origin,
  };
}

function operationErrorResponse(error: Error) {
  if (error instanceof OperationError) {
    return Response.json({ error: error.message }, { status: error.status });
  }
  throw error;
}

// ---------------------------------------------------------------------------
// /api/v1/sites
// ---------------------------------------------------------------------------

export async function listSites(c: C) {
  const auth = await requireAPIKey(c.req.raw, c.env, "stats");
  if (auth instanceof Response) return auth;
  try {
    const url = new URL(c.req.url);
    return Response.json(
      await operations.listSites(operationContext(c, auth.ownerId), {
        team_id: url.searchParams.get("team_id"),
        after: url.searchParams.get("after"),
        before: url.searchParams.get("before"),
        limit: url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : undefined,
      }),
    );
  } catch (error) {
    return operationErrorResponse(error as Error);
  }
}

export async function createSite(c: C) {
  const auth = await requireAPIKey(c.req.raw, c.env, "sites");
  if (auth instanceof Response) return auth;
  try {
    const input = await readJsonBody(c.req.raw, createSiteBody);
    if (input instanceof Response) return input;
    return Response.json(await operations.createSite(operationContext(c, auth.ownerId), input));
  } catch (error) {
    return operationErrorResponse(error as Error);
  }
}

export async function getSite(c: C) {
  const auth = await requireAPIKey(c.req.raw, c.env, "stats");
  if (auth instanceof Response) return auth;
  try {
    return Response.json(
      await operations.getSite(operationContext(c, auth.ownerId), c.req.param("site_id") || ""),
    );
  } catch (error) {
    return operationErrorResponse(error as Error);
  }
}

export async function mutateSite(c: C) {
  const auth = await requireAPIKey(c.req.raw, c.env, "sites");
  if (auth instanceof Response) return auth;
  const request = c.req.raw;
  if (request.method === "DELETE") {
    const siteId = c.req.param("site_id") || "";
    const result = await deleteSite(c.env, siteId, auth.ownerId);
    if (!result.deleted) return notFound();
    if (result.purgeFailed) {
      return Response.json(
        {
          deleted: "true",
          site_key: result.siteKey,
          warning: "site tombstoned, but realtime-buffered data purge failed",
        },
        { status: 502 },
      );
    }
    return Response.json({ deleted: "true", site_key: result.siteKey });
  }
  if (request.method !== "PUT") {
    return methodNotAllowed();
  }
  try {
    const input = await readJsonBody(request, siteBody);
    if (input instanceof Response) return input;
    const site = await new SitesRepository(c.env.DB).update(
      c.req.param("site_id") || "",
      auth.ownerId,
      {
        domain: input.domain,
        timezone: input.timezone,
        trackerScriptConfiguration: input.tracker_script_configuration,
      },
    );
    return site ? Response.json(siteResponse(site)) : notFound();
  } catch (error) {
    return badRequest(error instanceof Error ? error.message : "Invalid request");
  }
}

// ---------------------------------------------------------------------------
// /api/v1/sites/goals
// ---------------------------------------------------------------------------

export async function listGoals(c: C) {
  const auth = await requireAPIKey(c.req.raw, c.env, "stats");
  if (auth instanceof Response) return auth;
  try {
    const url = new URL(c.req.url);
    return Response.json(
      await operations.listGoals(operationContext(c, auth.ownerId), {
        site_id: url.searchParams.get("site_id") || "",
        after: url.searchParams.get("after"),
        before: url.searchParams.get("before"),
        limit: url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : undefined,
      }),
    );
  } catch (error) {
    return operationErrorResponse(error as Error);
  }
}

export async function createGoal(c: C) {
  const auth = await requireAPIKey(c.req.raw, c.env, "sites");
  if (auth instanceof Response) return auth;
  try {
    const input = await readJsonBody(c.req.raw, createGoalBody);
    if (input instanceof Response) return input;
    return Response.json(await operations.createGoal(operationContext(c, auth.ownerId), input));
  } catch (error) {
    return operationErrorResponse(error as Error);
  }
}

export async function deleteGoal(c: C) {
  const auth = await requireAPIKey(c.req.raw, c.env, "sites");
  if (auth instanceof Response) return auth;
  try {
    const input = (await c.req.raw.json()) as { site_id?: string };
    const siteId = input.site_id || "";
    const site = await requireSite(c.env.DB, siteId, auth.ownerId);
    if (!site) {
      return notFound();
    }
    const deleted = await new GoalsRepository(c.env.DB, auth.ownerId).delete(
      site.domain,
      c.req.param("goal_id") || "",
    );
    return deleted
      ? Response.json({ deleted: "true" })
      : Response.json({ error: "Goal not found" }, { status: 404 });
  } catch (error) {
    return badRequest(error instanceof Error ? error.message : "Invalid request");
  }
}

// ---------------------------------------------------------------------------
// /api/v1/sites/custom-props
// ---------------------------------------------------------------------------

async function siteFromInput(database: D1Database, siteId: string | File | null, ownerId: string) {
  if (siteId === null || siteId instanceof File || !siteId) return null;
  return new SitesRepository(database).get(siteId, ownerId);
}

export async function listCustomProps(c: C) {
  const auth = await requireAPIKey(c.req.raw, c.env, "stats");
  if (auth instanceof Response) return auth;

  const site = await siteFromInput(
    c.env.DB,
    new URL(c.req.url).searchParams.get("site_id"),
    auth.ownerId,
  );
  if (!site) return notFound();

  const properties = await new CustomPropertiesRepository(c.env.DB, auth.ownerId).list(site.domain);
  return Response.json({
    custom_properties: properties.map((property) => ({ property })),
  });
}

export async function createCustomProp(c: C) {
  const auth = await requireAPIKey(c.req.raw, c.env, "sites");
  if (auth instanceof Response) return auth;

  try {
    const input = await c.req.raw.formData();
    const site = await siteFromInput(c.env.DB, input.get("site_id"), auth.ownerId);
    if (!site) return notFound();
    const property = input.get("property");
    if (property === null || property instanceof File) throw new Error("property is required.");
    const created = await new CustomPropertiesRepository(c.env.DB, auth.ownerId).create(
      site.domain,
      property,
    );
    if (created === null) return notFound();
    return Response.json({ created });
  } catch (error) {
    return badRequest(error instanceof Error ? error.message : "Invalid request");
  }
}

export async function deleteCustomProp(c: C) {
  const auth = await requireAPIKey(c.req.raw, c.env, "sites");
  if (auth instanceof Response) return auth;

  try {
    const input = await c.req.raw.formData();
    const site = await siteFromInput(c.env.DB, input.get("site_id"), auth.ownerId);
    if (!site) return notFound();
    const deleted = await new CustomPropertiesRepository(c.env.DB, auth.ownerId).delete(
      site.domain,
      c.req.param("property") || "",
    );
    return Response.json({ deleted });
  } catch (error) {
    return badRequest(error instanceof Error ? error.message : "Invalid request");
  }
}

// ---------------------------------------------------------------------------
// Deferred / unsupported resources
// ---------------------------------------------------------------------------

/** GET /api/v1/sites/funnels?site_id= — saved funnels for the site. */
export async function listSavedFunnels(c: C) {
  const auth = await requireAPIKey(c.req.raw, c.env, "stats");
  if (auth instanceof Response) return auth;
  try {
    return Response.json(
      await operations.listSavedFunnels(
        operationContext(c, auth.ownerId),
        new URL(c.req.url).searchParams.get("site_id") || "",
      ),
    );
  } catch (error) {
    return operationErrorResponse(error as Error);
  }
}

export async function listTeams(c: C) {
  const auth = await requireAPIKey(c.req.raw, c.env, "stats");
  if (auth instanceof Response) return auth;

  return Response.json({
    teams: [SINGLE_ORGANIZATION],
    meta: { after: null, before: null, limit: 100 },
  });
}

/** guests / shared-links: authenticated 501 (or 405 for other methods). */
export async function deferredResource(c: C) {
  const auth = await requireAPIKey(c.req.raw, c.env, "sites");
  if (auth instanceof Response) return auth;
  const method = c.req.method;
  if (method === "GET" || method === "PUT" || method === "DELETE") {
    return notImplemented();
  }
  return methodNotAllowed();
}

/** guests/:email — action-only resource: 501 on DELETE, 405 otherwise. */
export async function deferredGuest(c: C) {
  const auth = await requireAPIKey(c.req.raw, c.env, "sites");
  if (auth instanceof Response) return auth;
  if (c.req.method === "DELETE") {
    return notImplemented();
  }
  return methodNotAllowed();
}

// ---------------------------------------------------------------------------
// Router — method ordering mirrors the old loader(GET)/action(other) split:
// collection actions reject non-matching methods with 405 before auth, the
// same as the React Router action guards did.
// ---------------------------------------------------------------------------

sites.get("/api/v1/sites", listSites);
sites.post("/api/v1/sites", createSite);
sites.all("/api/v1/sites", () => methodNotAllowed());

sites.get("/api/v1/sites/teams", listTeams);
sites.all("/api/v1/sites/teams", () => methodNotAllowed());

sites.on(["GET", "PUT", "DELETE"], "/api/v1/sites/guests", deferredResource);
sites.all("/api/v1/sites/guests", deferredResource);
sites.on(["GET", "PUT", "DELETE"], "/api/v1/sites/shared-links", deferredResource);
sites.all("/api/v1/sites/shared-links", deferredResource);
sites.all("/api/v1/sites/guests/:email", deferredGuest);

sites.get("/api/v1/sites/goals", listGoals);
sites.put("/api/v1/sites/goals", createGoal);
sites.all("/api/v1/sites/goals", () => methodNotAllowed());
sites.delete("/api/v1/sites/goals/:goal_id", deleteGoal);
sites.all("/api/v1/sites/goals/:goal_id", () => methodNotAllowed());

sites.get("/api/v1/sites/custom-props", listCustomProps);
sites.put("/api/v1/sites/custom-props", createCustomProp);
sites.all("/api/v1/sites/custom-props", () => methodNotAllowed());
sites.delete("/api/v1/sites/custom-props/:property", deleteCustomProp);
sites.all("/api/v1/sites/custom-props/:property", () => methodNotAllowed());

sites.get("/api/v1/sites/funnels", listSavedFunnels);
sites.all("/api/v1/sites/funnels", () => methodNotAllowed());

sites.get("/api/v1/sites/:site_id", getSite);
sites.on(["PUT", "DELETE"], "/api/v1/sites/:site_id", mutateSite);
sites.all("/api/v1/sites/:site_id", mutateSite);

export const sitesApi = sites;
