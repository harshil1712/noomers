import { readJsonBody } from "../lib/json-body";
import { z } from "zod";
import {
  collectionFiltersSchema,
  InvalidTimezoneError,
  normalizeDomain,
  SitesRepository,
} from "../sites/repository";
import { normalizeCollectionFilters } from "../../src/lib/collection-filters";
import { deleteSite } from "../sites/service";
import type { Ctx } from "./dashboard";

const createBody = z
  .object({
    domain: z.string().min(1),
    timezone: z.string().min(1).optional(),
  })
  .strict();

const patchBody = z.union([
  z
    .object({
      timezone: z.string().min(1),
    })
    .strict(),
  z
    .object({
      collectionFilters: collectionFiltersSchema,
    })
    .strict(),
]);

function badRequest(message: string) {
  return Response.json({ error: message }, { status: 400 });
}

/** POST /api/dashboard/sites — { domain, timezone? } → 201. */
export async function createDashboardSite(c: Ctx, request: Request) {
  const body = await readJsonBody(request, createBody);
  if (body instanceof Response) return body;
  try {
    const site = await new SitesRepository(c.env.DB, c.siteIdentityMode).create({
      ...body,
      ownerId: c.user.id,
    });
    const result = { domain: site.domain, timezone: site.timezone, trackerId: site.trackerId };
    return Response.json(
      c.siteIdentityMode === "tracker_id" ? { ...result, snippetSiteId: site.trackerId } : result,
      { status: 201 },
    );
  } catch (error) {
    return badRequest(error instanceof Error ? error.message : "Invalid request");
  }
}

/** PATCH /api/dashboard/sites/:domain — either { timezone } or { collectionFilters } → 200. */
export async function updateDashboardSite(c: Ctx, request: Request, domain: string) {
  const body = await readJsonBody(request, patchBody);
  if (body instanceof Response) return body;
  try {
    if ("timezone" in body) {
      const site = await new SitesRepository(c.env.DB).update(domain, c.user.id, {
        timezone: body.timezone,
      });
      return site
        ? Response.json({ domain: site.domain, timezone: site.timezone })
        : Response.json({ error: "Site not found" }, { status: 404 });
    }

    const normalized = normalizeCollectionFilters(body.collectionFilters, domain);
    if (!normalized.ok) return badRequest(normalized.error);
    const updated = await new SitesRepository(c.env.DB).updateCollectionFilters(
      domain,
      c.user.id,
      normalized.filters,
    );
    return updated
      ? Response.json({
          domain: normalizeDomain(domain),
          collectionFilters: normalized.filters,
        })
      : Response.json({ error: "Site not found" }, { status: 404 });
  } catch (error) {
    if (error instanceof InvalidTimezoneError) return badRequest(error.message);
    return Response.json({ error: "Site settings are temporarily unavailable." }, { status: 503 });
  }
}

/** DELETE /api/dashboard/sites/:domain → 200 / 404 / 502 on purge failure. */
export async function deleteDashboardSite(c: Ctx, domain: string) {
  const result = await deleteSite(c.env, domain, c.user.id);
  if (!result.deleted) {
    return Response.json({ error: "Site not found" }, { status: 404 });
  }
  if (result.purgeFailed) {
    return Response.json(
      {
        deleted: true,
        site_key: result.siteKey,
        warning: "Site deleted, but its realtime buffer could not be purged.",
      },
      { status: 502 },
    );
  }
  return Response.json({ deleted: true, site_key: result.siteKey });
}
