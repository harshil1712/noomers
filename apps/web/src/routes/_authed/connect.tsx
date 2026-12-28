import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { Banner, Button, LinkButton, Loader, Radio, Surface, Text } from "@cloudflare/kumo";
import { Warning } from "@phosphor-icons/react";
import { dashboardApi } from "../../lib/dashboard-api";
import { usePublicConfig } from "../../lib/public-config";
import type { OAuthConsentRequest } from "../../lib/dashboard-api";
import { useSession } from "../../lib/auth-client";
import { useDocumentTitle } from "../../lib/use-document-title";
import { FormError } from "../../components/form-error";

export const Route = createFileRoute("/_authed/connect")({
  validateSearch: (search: { request?: string }) => ({ request: search.request }),
  component: ConnectPage,
});

function truncateName(name: string): string {
  return name.length > 64 ? `${name.slice(0, 64)}…` : name;
}

function ConnectPage() {
  useDocumentTitle("Connect an app");
  const { request: rawRequest } = Route.useSearch();
  const { data: session } = useSession();
  const { dashboard } = usePublicConfig();
  const [details, setDetails] = useState<OAuthConsentRequest | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [access, setAccess] = useState<"read" | "write">("read");
  const [submitting, setSubmitting] = useState<"approve" | "deny" | null>(null);
  const [decisionError, setDecisionError] = useState<string | null>(null);

  useEffect(() => {
    if (!rawRequest) {
      setLoadError("Missing authorization request.");
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const res = await dashboardApi.oauthRequest(rawRequest);
        if (cancelled) return;
        if (res.redirect_to) {
          // A validated client with an authorization error still round-trips.
          window.location.assign(res.redirect_to);
          return;
        }
        setDetails(res);
      } catch (error) {
        if (!cancelled) {
          setLoadError(
            error instanceof Error ? error.message : "This authorization request isn't valid.",
          );
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [rawRequest]);

  const decide = async (decision: "approve" | "deny") => {
    if (!details) return;
    setSubmitting(decision);
    setDecisionError(null);
    try {
      const res = await dashboardApi.oauthDecision({
        handle: details.handle,
        decision,
        write: dashboard.connectedApps === "write" && access === "write",
      });
      window.location.assign(res.redirect_to);
    } catch (error) {
      setSubmitting(null);
      setDecisionError(error instanceof Error ? error.message : "Something went wrong. Try again.");
    }
  };

  return (
    <div className="px-4">
      <Surface className="mx-auto my-8 flex w-full max-w-md flex-col gap-5 rounded-xl p-6 sm:my-12 sm:p-8">
        {loadError !== null ? (
          <>
            <Text variant="heading" size="lg" as="h1">
              Connect an app
            </Text>
            <FormError message={loadError} />
            <Text variant="secondary" size="sm">
              Go back to the app and start connecting again.
            </Text>
            <LinkButton href="/dashboard" variant="secondary">
              Back to dashboard
            </LinkButton>
          </>
        ) : details === null ? (
          <div className="flex justify-center">
            <Loader size="base" aria-label="Loading authorization request" />
          </div>
        ) : (
          <>
            <div className="flex flex-col gap-2">
              <Text variant="heading" size="lg" as="h1" DANGEROUS_className="break-words">
                Connect {truncateName(details.client_name)} to noomers?
              </Text>
              {details.client_domain && (
                <Text variant="secondary" size="sm" DANGEROUS_className="break-words">
                  Published by{" "}
                  <span className="font-medium text-kumo-default">{details.client_domain}</span>
                </Text>
              )}
              <Text variant="secondary" size="sm" DANGEROUS_className="break-words">
                Access will be sent to{" "}
                <span className="font-medium text-kumo-default">{details.redirect_host}</span>
              </Text>
              {session?.user?.email && (
                <Text variant="secondary" size="sm" DANGEROUS_className="break-words">
                  Signed in as{" "}
                  <span className="font-medium text-kumo-default">{session.user.email}</span>
                </Text>
              )}
            </div>
            {details.redirect_is_loopback && (
              <Banner
                variant="alert"
                size="sm"
                icon={<Warning weight="fill" size={16} aria-hidden />}
                description="This sends access to an app on your computer. Continue only if you just started connecting it."
              />
            )}
            {dashboard.connectedApps === "write" ? (
              <Radio.Group
                legend="Access"
                appearance="card"
                value={access}
                onValueChange={(value) => setAccess(value === "write" ? "write" : "read")}
                disabled={submitting !== null}
              >
                <Radio.Item
                  value="read"
                  label="Read-only"
                  description="See your analytics, sites and goals."
                />
                <Radio.Item
                  value="write"
                  label="Read and create"
                  description="Also create new sites and goals."
                />
              </Radio.Group>
            ) : (
              <Text variant="secondary" size="sm">
                It can see your analytics, sites and goals. It can't change anything.
              </Text>
            )}
            <FormError message={decisionError} />
            <div className="flex justify-end gap-2">
              <Button
                variant="secondary"
                loading={submitting === "deny"}
                disabled={submitting !== null}
                onClick={() => void decide("deny")}
              >
                Cancel
              </Button>
              <Button
                variant="primary"
                loading={submitting === "approve"}
                disabled={submitting !== null}
                onClick={() => void decide("approve")}
              >
                Allow
              </Button>
            </div>
          </>
        )}
      </Surface>
    </div>
  );
}
