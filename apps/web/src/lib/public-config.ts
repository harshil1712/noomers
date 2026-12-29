import { useEffect, useState } from "react";
import { z } from "zod/mini";
import type { DashboardOptions } from "../config";

export interface PublicConfig {
  googleEnabled: boolean;
  turnstileSiteKey: string;
  signupEnabled: boolean;
  dashboard: DashboardOptions;
}

// Same-origin app paths only — a hosted config must never redirect the SPA
// cross-origin or into a malformed route.
const localPath = z.string().check(z.regex(/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\/?$/));
const dashboardSchema = z.object({
  signInPath: localPath,
  addSitePath: z.nullable(localPath),
  siteCreationEnabled: z.boolean(),
  siteDeletionEnabled: z.boolean(),
  accountDeletionEnabled: z.boolean(),
  apiKeys: z.enum(["off", "read", "write"]),
  connectedApps: z.enum(["off", "read", "write"]),
  siteIconsEnabled: z.boolean(),
  // One bad link must not disable the rest of the dashboard flags.
  accountLink: z.catch(
    z.optional(
      z.nullable(
        z.object({
          label: z.string().check(z.trim(), z.minLength(1), z.maxLength(32)),
          path: localPath,
        }),
      ),
    ),
    null,
  ),
});

/** "Feature off" safe path until the response arrives. */
const DEFAULTS: PublicConfig = {
  googleEnabled: false,
  turnstileSiteKey: "",
  signupEnabled: false,
  dashboard: {
    signInPath: "/sign-in",
    addSitePath: null,
    siteCreationEnabled: false,
    siteDeletionEnabled: false,
    accountDeletionEnabled: false,
    apiKeys: "off",
    connectedApps: "off",
    siteIconsEnabled: false,
  },
};

let resolved: PublicConfig | null = null;
let pending: Promise<PublicConfig> | null = null;

function load(): Promise<PublicConfig> {
  pending ??= fetch("/api/public-config")
    .then((r) => {
      // A failed read is transient — never cache DEFAULTS as the answer.
      if (!r.ok) throw new Error("Configuration unavailable");
      return r.json() as Promise<{
        googleEnabled?: boolean;
        turnstileSiteKey?: string;
        signupEnabled?: boolean;
        dashboard?: unknown;
      }>;
    })
    .then((data) => {
      resolved = {
        googleEnabled: Boolean(data?.googleEnabled),
        turnstileSiteKey: data?.turnstileSiteKey ?? "",
        signupEnabled: data?.signupEnabled === undefined ? true : Boolean(data?.signupEnabled),
        // Malformed or missing capability config disables every control.
        dashboard: z.catch(dashboardSchema, DEFAULTS.dashboard).parse(data?.dashboard),
      };
      return resolved;
    })
    .catch(() => {
      // Offline or blocked: let the next mount retry.
      pending = null;
      return DEFAULTS;
    });
  return pending;
}

/** Awaitable copy for route guards (beforeLoad) that can't use the hook. */
export const loadPublicConfig = load;

/**
 * Unauthenticated feature flags from GET /api/public-config. Fetched once per
 * page load and shared by every caller.
 */
export function usePublicConfig(): PublicConfig {
  const [config, setConfig] = useState<PublicConfig>(resolved ?? DEFAULTS);

  useEffect(() => {
    let cancelled = false;
    void load().then((c) => {
      if (!cancelled) setConfig(c);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return config;
}
