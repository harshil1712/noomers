import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import {
  Badge,
  Banner,
  Button,
  Checkbox,
  LinkButton,
  Loader,
  Surface,
  Text,
} from "@cloudflare/kumo";
import { CheckCircle } from "@phosphor-icons/react";
import { dashboardApi } from "../../lib/dashboard-api";
import type { OAuthConsentRequest } from "../../lib/dashboard-api";
import { useDocumentTitle } from "../../lib/use-document-title";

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
  const [details, setDetails] = useState<OAuthConsentRequest | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [allowWrite, setAllowWrite] = useState(false);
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
        write: allowWrite,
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
            <Banner variant="error" description={loadError} />
            <LinkButton href="/dashboard" variant="secondary">
              Back to dashboard
            </LinkButton>
          </>
        ) : details === null ? (
          <Loader size="base" aria-label="Loading authorization request" />
        ) : (
          <>
            <div className="flex flex-col gap-2">
              <Text variant="heading" size="lg" as="h1" DANGEROUS_className="break-words">
                Connect {truncateName(details.client_name)} to noomers?
              </Text>
              {details.client_domain && (
                <Text variant="secondary" size="sm">
                  Published by <Badge variant="secondary">{details.client_domain}</Badge>
                </Text>
              )}
              <Text variant="secondary" size="sm" DANGEROUS_className="break-words">
                Access will be sent to{" "}
                <span className="font-medium text-kumo-default">{details.redirect_host}</span>
              </Text>
            </div>
            {details.redirect_is_loopback && (
              <Banner
                variant="alert"
                description="This sends access to an app on your computer. Continue only if you just started connecting it."
              />
            )}
            <div className="flex flex-col gap-3">
              <div className="flex items-center gap-2">
                <CheckCircle size={16} aria-hidden className="shrink-0" />
                <Text size="sm">Read your analytics, sites and goals</Text>
              </div>
              <Checkbox
                label="Also let it create sites and goals"
                checked={allowWrite}
                onCheckedChange={(checked) => setAllowWrite(checked === true)}
              />
            </div>
            {decisionError && <Banner variant="error" description={decisionError} />}
            <div className="flex gap-3">
              <Button
                variant="primary"
                loading={submitting === "approve"}
                disabled={submitting !== null}
                onClick={() => void decide("approve")}
              >
                Allow
              </Button>
              <Button
                variant="secondary"
                loading={submitting === "deny"}
                disabled={submitting !== null}
                onClick={() => void decide("deny")}
              >
                Cancel
              </Button>
            </div>
          </>
        )}
      </Surface>
    </div>
  );
}
