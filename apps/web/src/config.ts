/** Product identity — keep in sync with ../../project.config.ts (the worker
 * bundle can't import from the repo root). */
export const PRODUCT = {
  name: "noomers",
  domain: "noomers.com",
  appDomain: "app.noomers.com",
  emailFrom: "noreply@noomers.com",
} as const;

/** Dashboard capability flags reported through /api/public-config so a
 * deployment can hide site/account management affordances that live outside
 * this app. UI capability only — the outer deployment enforces route access. */
export type DashboardOptions = {
  signInPath: string;
  addSitePath: string | null;
  siteCreationEnabled: boolean;
  siteDeletionEnabled: boolean;
  accountDeletionEnabled: boolean;
  /** Which keys Settings can create; "off" hides the section. */
  apiKeys: "off" | "read" | "write";
  /** Which access the consent page offers; "off" hides the settings section. */
  connectedApps: "off" | "read" | "write";
  siteIconsEnabled: boolean;
  /** Optional external account link shown in the user menu (hosted shells). */
  accountLink?: { label: string; path: string } | null;
};

export const defaultDashboard: DashboardOptions = {
  signInPath: "/sign-in",
  addSitePath: null,
  siteCreationEnabled: true,
  siteDeletionEnabled: true,
  accountDeletionEnabled: true,
  apiKeys: "write",
  connectedApps: "write",
  siteIconsEnabled: true,
};
