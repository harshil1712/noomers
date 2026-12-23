import { useSyncExternalStore } from "react";
import { dashboardApi, DashboardApiError } from "./dashboard-api";
import type { CollectionFilters } from "./collection-filters";

export interface SiteInfo {
  domain: string;
  timezone: string;
  /** Public tracker id used in the snippet when the deployment onboards by
   * tracker ID; absent under the default domain identity mode. */
  snippetSiteId?: string;
  /** Present only when at least one traffic-filter list is nonempty. */
  collectionFilters?: CollectionFilters;
}

interface SitesState {
  sites: SiteInfo[] | null;
  error: boolean;
  forbidden: boolean;
}

const emptyState: SitesState = { sites: null, error: false, forbidden: false };

let state: SitesState = emptyState;
const listeners = new Set<() => void>();
let loading = false;
let userId: string | null = null;
let generation = 0;

function set(next: SitesState) {
  state = next;
  for (const l of listeners) l();
}

/** Reset the shared site cache when the authenticated identity changes. */
export function syncSitesUser(nextUserId: string | null) {
  if (userId === nextUserId) return;
  userId = nextUserId;
  generation++;
  loading = false;
  set(emptyState);
}

export async function refreshSites(): Promise<void> {
  const requestGeneration = generation;
  loading = true;
  try {
    const r = await dashboardApi.sites();
    if (generation !== requestGeneration) return;
    set({ sites: r.details, error: false, forbidden: false });
  } catch (e) {
    if (generation !== requestGeneration) return;
    if (e instanceof DashboardApiError && e.status === 401) {
      set({ ...emptyState, error: true });
    } else if (e instanceof DashboardApiError && e.status === 403) {
      set({ sites: null, error: false, forbidden: true });
    } else {
      set({ ...state, error: true });
    }
  } finally {
    if (generation === requestGeneration) loading = false;
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (state.sites === null && !loading) void refreshSites();
  return () => listeners.delete(listener);
}

export function useSites(): SitesState {
  return useSyncExternalStore(subscribe, () => state);
}

export function sitesSnapshot(): SitesState {
  return state;
}
