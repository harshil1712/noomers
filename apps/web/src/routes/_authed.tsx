import { createFileRoute, Outlet, redirect, useRouter } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { Button, Loader } from "@cloudflare/kumo";
import { authClient, useSession } from "../lib/auth-client";
import { loadPublicConfig } from "../lib/public-config";
import { safeConnectNext } from "../lib/safe-next";
import { syncSitesUser } from "../lib/use-sites";
import AppShell from "../components/app-shell";

export const Route = createFileRoute("/_authed")({
  beforeLoad: async ({ location }) => {
    const { data: session, error } = await authClient.getSession();
    if (!session?.user) {
      // A transient transport/5xx failure must not be read as signed out —
      // surface it through the route error UI instead of redirecting.
      if (error && error.status !== 401) {
        throw new Error("Couldn't verify your session", { cause: error });
      }
      syncSitesUser(null);
      // A hosted deployment can send signed-out visitors somewhere else
      // entirely (full document, possibly off this app).
      const { dashboard } = await loadPublicConfig();
      const next = safeConnectNext(location.href);
      if (dashboard.signInPath !== "/sign-in") {
        throw redirect({
          href: next
            ? `${dashboard.signInPath}?next=${encodeURIComponent(next)}`
            : dashboard.signInPath,
          reloadDocument: true,
        });
      }
      throw redirect({ to: "/sign-in", search: { notice: undefined, next } });
    }
    // Seed the session atom from the verified route session so a failed mount
    // refetch cannot blank out an already-authenticated render.
    authClient.hydrateSession(session);
    syncSitesUser(session.user.id);
    return { userId: session.user.id };
  },
  component: AuthedLayout,
});

function AuthedLayout() {
  const { userId } = Route.useRouteContext();
  const router = useRouter();
  const { data, error, isPending, isRefetching, refetch } = useSession();
  const sessionUserId = data?.user.id ?? null;
  const mismatch = sessionUserId !== userId;
  const refreshFailed = Boolean(error && error.status !== 401);
  const lastRouteUser = useRef<string | null>(null);
  useEffect(() => {
    if (isPending || isRefetching || refreshFailed) return;
    const routeChanged = lastRouteUser.current !== userId;
    lastRouteUser.current = userId;
    if (!mismatch) return;
    // Navigation can observe a new account before Better Auth does, or vice versa.
    if (routeChanged) void refetch();
    else void router.invalidate();
  }, [isPending, isRefetching, refreshFailed, userId, mismatch, sessionUserId, refetch, router]);
  if (mismatch)
    return (
      <main className="grid min-h-svh place-items-center">
        {refreshFailed ? (
          <Button onClick={() => void refetch()}>Retry session check</Button>
        ) : (
          <Loader size="base" aria-label="Checking session" />
        )}
      </main>
    );
  return (
    <AppShell key={userId}>
      <Outlet />
    </AppShell>
  );
}
