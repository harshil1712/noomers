import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useId, useMemo, useState, type FormEvent, type ReactNode, useRef } from "react";
import {
  Badge,
  Banner,
  Button,
  ClipboardText,
  Dialog,
  Input,
  InputArea,
  Link,
  Loader,
  Select,
  Tabs,
  Text,
} from "@cloudflare/kumo";
import { Plus, X } from "@phosphor-icons/react";
import { authClient, useSession } from "../../lib/auth-client";

import { SettingsSection } from "../../components/settings-section";
import { authErrorMessage, type AuthErrorLike } from "../../lib/auth-errors";
import { toast } from "../../lib/toast";
import { useDocumentTitle } from "../../lib/use-document-title";
import { PageHeader } from "../../components/page-header";
import { PasswordInput } from "../../components/password-input";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { FormError } from "../../components/form-error";
import {
  dashboardApi,
  DashboardApiError,
  type ApiKey,
  type ConnectedApp,
} from "../../lib/dashboard-api";
import { usePublicConfig } from "../../lib/public-config";
import { refreshSites, useSites as useSharedSites, type SiteInfo } from "../../lib/use-sites";
import { normalizeCollectionFilters } from "../../lib/collection-filters";
import {
  AddSiteDialog,
  displayZone,
  TimezonePicker,
} from "../../components/dashboard/add-site-dialog";

interface SettingsSearch {
  section?: "sites" | "keys";
}

export const Route = createFileRoute("/_authed/settings")({
  validateSearch: (search: { section?: string }): SettingsSearch => ({
    section: search.section === "sites" || search.section === "keys" ? search.section : undefined,
  }),
  component: Settings,
});

/** Whether this user signs in with a password (vs. Google only). null = loading. */
function useHasPassword(): boolean | null {
  const [hasPassword, setHasPassword] = useState<boolean | null>(null);
  useEffect(() => {
    let cancelled = false;
    void authClient.listAccounts().then((r) => {
      // On failure assume a password exists — the server still verifies it.
      if (!cancelled)
        setHasPassword(r.data ? r.data.some((a) => a.providerId === "credential") : true);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return hasPassword;
}

function Settings() {
  const { dashboard } = usePublicConfig();
  const requested = Route.useSearch().section;
  const tabs = [
    { value: "account", label: "Account" },
    { value: "sites", label: "Sites" },
  ];
  if (dashboard.apiKeys !== "off" || dashboard.connectedApps !== "off")
    tabs.push({ value: "keys", label: "Integrations" });
  // A section this deployment doesn't offer lands on Account.
  const { value: section, label } = tabs.find((tab) => tab.value === requested) ?? tabs[0];
  useDocumentTitle(`${label} · Settings`);
  const navigate = Route.useNavigate();
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 p-4 sm:p-6">
      <PageHeader title="Settings" />
      <Tabs
        variant="underline"
        tabs={tabs}
        value={section}
        onValueChange={(value) =>
          void navigate({
            search: { section: value === "sites" || value === "keys" ? value : undefined },
          })
        }
      />
      {section === "sites" ? (
        <SitesSettings />
      ) : section === "keys" ? (
        <>
          {dashboard.apiKeys !== "off" && (
            <ApiKeysSection canWrite={dashboard.apiKeys === "write"} />
          )}
          {dashboard.connectedApps !== "off" && <ConnectedAppsSection />}
        </>
      ) : (
        <AccountSettings />
      )}
    </div>
  );
}

function AccountSettings() {
  const { data } = useSession();
  const { dashboard } = usePublicConfig();
  const hasPassword = useHasPassword();
  const user = data?.user;
  if (!user || hasPassword === null)
    return <Loader size="base" aria-label="Loading account settings" />;
  return (
    <>
      <ProfileSection key={user.id} name={user.name} email={user.email} />
      <PasswordSection hasPassword={hasPassword} />
      <SessionsSection />
      {dashboard.accountDeletionEnabled && <DeleteAccountSection hasPassword={hasPassword} />}
    </>
  );
}

function ProfileSection({ name: savedName, email }: { name: string; email: string }) {
  const formId = useId();
  const [name, setName] = useState(savedName);
  const [saving, setSaving] = useState(false);
  const unchanged = name.trim() === savedName.trim();

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setSaving(true);
    const r = await authClient.updateUser({ name: name.trim() });
    setSaving(false);
    if (r.error) toast.error("Couldn't save your name", authErrorMessage(r.error));
    else toast.success("Name saved");
  };

  return (
    <SettingsSection
      title="Profile"
      footer={
        <Button
          variant="primary"
          type="submit"
          form={formId}
          loading={saving}
          disabled={unchanged || !name.trim()}
        >
          Save name
        </Button>
      }
    >
      <form id={formId} onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
        <Input
          label="Name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
          autoComplete="name"
        />
        <Input
          label="Email"
          description="Used to sign in. It can't be changed here."
          value={email}
          readOnly
          type="email"
        />
      </form>
    </SettingsSection>
  );
}

function PasswordSection({ hasPassword }: { hasPassword: boolean }) {
  const formId = useId();
  const [current, setCurrent] = useState("");
  const currentRef = useRef<HTMLDivElement>(null);
  const [next, setNext] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<AuthErrorLike | null>(null);
  const [attempt, setAttempt] = useState(0);

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    const r = await authClient
      .changePassword({ currentPassword: current, newPassword: next, revokeOtherSessions: true })
      .catch(() => ({ error: { message: "Network error. Check your connection and try again." } }));
    setSaving(false);
    if (r.error) {
      setError(r.error);
      setAttempt((n) => n + 1);
      return;
    }
    setCurrent("");
    setNext("");
    toast.success("Password changed", "Your other sessions have been signed out.");
  };

  const wrongCurrent = error?.code === "INVALID_PASSWORD";
  useEffect(() => {
    if (wrongCurrent) currentRef.current?.querySelector("input")?.focus();
  }, [wrongCurrent, attempt]);
  const badNew = error?.code === "PASSWORD_TOO_SHORT" || error?.code === "PASSWORD_TOO_LONG";

  if (!hasPassword) {
    return (
      <SettingsSection
        title="Password"
        description="You sign in with Google, so there's no password to change."
      />
    );
  }

  return (
    <SettingsSection
      title="Password"
      description="Changing your password signs you out on every other device."
      footer={
        <Button variant="primary" type="submit" form={formId} loading={saving}>
          Change password
        </Button>
      }
    >
      <form id={formId} onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
        <div ref={currentRef}>
          <PasswordInput
            label="Current password"
            value={current}
            onValueChange={setCurrent}
            autoComplete="current-password"
            error={wrongCurrent ? "That password isn't right." : undefined}
          />
        </div>
        <PasswordInput
          label="New password"
          description="At least 8 characters"
          value={next}
          onValueChange={setNext}
          autoComplete="new-password"
          minLength={8}
          error={badNew ? authErrorMessage(error) : undefined}
        />
        {!wrongCurrent && !badNew && (
          <FormError
            message={error ? authErrorMessage(error, "Couldn't change your password.") : null}
            attempt={attempt}
          />
        )}
      </form>
    </SettingsSection>
  );
}

function SessionsSection() {
  const revoke = async () => {
    const r = await authClient.revokeOtherSessions();
    if (r.error) {
      toast.error("Couldn't sign out other sessions", authErrorMessage(r.error));
      return false;
    }
    toast.success("Other sessions signed out");
  };

  return (
    <SettingsSection
      title="Sessions"
      description="Sign out of all your other sessions. This session stays active."
      footer={
        <ConfirmDialog
          title="Sign out other sessions?"
          description="Every other browser and device signed in to your account is signed out now. You stay signed in here."
          confirmLabel="Sign out others"
          onConfirm={revoke}
          trigger={<Button variant="secondary">Sign out other sessions</Button>}
        />
      }
    />
  );
}

function DeleteAccountSection({ hasPassword }: { hasPassword: boolean }) {
  const { dashboard } = usePublicConfig();
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  const remove = async () => {
    setError(null);
    const r = await authClient.deleteUser({
      password: hasPassword ? password : undefined,
      callbackURL: dashboard.signInPath,
    });
    if (r.error) {
      setError(authErrorMessage(r.error, "Couldn't delete your account."));
      setAttempt((n) => n + 1);
      return false;
    }
    // Full reload: the session cookie is gone and every cached read with it.
    location.assign(`${dashboard.signInPath}?notice=account-deleted`);
  };

  return (
    <SettingsSection
      title="Delete account"
      description="Permanently delete your account and sign-in data. This can't be undone."
      footer={
        <ConfirmDialog
          title="Delete your account?"
          description="This permanently removes your login and sessions. Registered sites and their analytics stay in this installation."
          confirmLabel="Delete account"
          variant="destructive"
          onConfirm={remove}
          confirmDisabled={hasPassword && !password}
          onOpenChange={(open) => {
            if (!open) {
              setPassword("");
              setError(null);
            }
          }}
          trigger={<Button variant="secondary-destructive">Delete account</Button>}
        >
          {hasPassword ? (
            <PasswordInput
              label="Enter your password to confirm"
              value={password}
              onValueChange={setPassword}
              autoComplete="current-password"
              invalid={Boolean(error)}
            />
          ) : (
            <Text variant="secondary" size="sm">
              If you signed in more than a day ago, sign out and back in first.
            </Text>
          )}
          <FormError message={error} attempt={attempt} />
        </ConfirmDialog>
      }
    />
  );
}

function hostnameLines(value: string): string[] {
  return value
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function linesForHostnames(hostnames: string[] | undefined): string {
  return (hostnames ?? []).join("\n");
}

/** Owner-facing editor for the two collection policies. The server remains
 * authoritative; the shared normalizer gives the same validation inline. */
function TrafficFiltersDialog({ site }: { site: SiteInfo }) {
  const [open, setOpen] = useState(false);
  const [allowed, setAllowed] = useState("");
  const [blocked, setBlocked] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  const pages = useMemo(
    () =>
      normalizeCollectionFilters(
        { allowedHostnames: hostnameLines(allowed), blockedReferrerHosts: [] },
        site.domain,
      ),
    [allowed, site.domain],
  );
  const referrals = useMemo(
    () =>
      normalizeCollectionFilters({
        allowedHostnames: [],
        blockedReferrerHosts: hostnameLines(blocked),
      }),
    [blocked],
  );
  const allowedError = pages.ok ? undefined : pages.error;
  const blockedError = referrals.ok ? undefined : referrals.error;

  const changeOpen = (next: boolean) => {
    if (saving && !next) return;
    setOpen(next);
    if (next) {
      setAllowed(linesForHostnames(site.collectionFilters?.allowedHostnames));
      setBlocked(linesForHostnames(site.collectionFilters?.blockedReferrerHosts));
      setSaveError(null);
    }
  };

  const save = async () => {
    if (saving || !pages.ok || !referrals.ok) return;
    setSaving(true);
    setSaveError(null);
    try {
      await dashboardApi.updateSiteFilters(site.domain, {
        allowedHostnames: pages.filters.allowedHostnames,
        blockedReferrerHosts: referrals.filters.blockedReferrerHosts,
      });
      await refreshSites();
      setOpen(false);
      toast.success("Traffic filters saved", site.domain);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "Couldn't save traffic filters.");
      setAttempt((n) => n + 1);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={changeOpen}>
      <Dialog.Trigger
        render={
          <Button variant="secondary" size="sm">
            Traffic filters
          </Button>
        }
      />
      <Dialog size="lg" className="p-6">
        <div className="mb-4 flex items-start justify-between gap-4">
          <Dialog.Title className="min-w-0 break-words">
            Traffic filters for {site.domain}
          </Dialog.Title>
          <Dialog.Close
            disabled={saving}
            aria-label="Close"
            render={(props) => (
              <Button
                {...props}
                variant="ghost"
                size="sm"
                icon={<X size={16} />}
                aria-label="Close"
              />
            )}
          />
        </div>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <Dialog.Description className="text-pretty">
            Leave both fields empty to use the default domain and subdomain collection rules.
            Changes apply only to future traffic.
          </Dialog.Description>
          <InputArea
            label="Allowed page hostnames"
            description="One exact hostname per line. www.example.com is different from example.com. Leave empty to allow the site domain and its subdomains."
            value={allowed}
            onValueChange={(value) => {
              setAllowed(value);
              setSaveError(null);
            }}
            error={allowedError}
            disabled={saving}
            rows={5}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder={"example.com\nwww.example.com"}
          />
          <InputArea
            label="Blocked referrer hostnames"
            description="One hostname per line. Each entry also blocks its subdomains. Referrals from the same host are ignored, with or without www."
            value={blocked}
            onValueChange={(value) => {
              setBlocked(value);
              setSaveError(null);
            }}
            error={blockedError}
            disabled={saving}
            rows={5}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder={"spam.example\nbad-referrer.example"}
          />
          <FormError message={saveError} attempt={attempt} />
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Dialog.Close disabled={saving} render={<Button variant="secondary">Cancel</Button>} />
            <Button
              variant="primary"
              type="submit"
              loading={saving}
              disabled={saving || !pages.ok || !referrals.ok}
            >
              Save filters
            </Button>
          </div>
        </form>
      </Dialog>
    </Dialog.Root>
  );
}

function SitesSettings() {
  const { sites, error: loadError, forbidden } = useSharedSites();
  const { dashboard } = usePublicConfig();
  const [timezones, setTimezones] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmText, setConfirmText] = useState("");

  const saveTimezone = async (domain: string) => {
    const timezone = timezones[domain];
    setBusy(domain);
    try {
      await dashboardApi.updateSite(domain, timezone);
      await refreshSites();
      setTimezones((drafts) => {
        if (drafts[domain] !== timezone) return drafts;
        const next = { ...drafts };
        delete next[domain];
        return next;
      });
      toast.success("Timezone saved", domain);
    } catch (e) {
      toast.error("Couldn't save timezone", e instanceof Error ? e.message : domain);
    } finally {
      setBusy(null);
    }
  };

  const deleteSite = async (domain: string) => {
    try {
      await dashboardApi.deleteSite(domain);
      toast.success(`${domain} deleted`, "Collection has stopped.");
      void refreshSites();
    } catch (e) {
      toast.error("Couldn't delete the site", e instanceof Error ? e.message : domain);
      return false;
    }
  };

  return (
    <SettingsSection
      title="Sites"
      description="The reporting timezone determines when each day starts in a site’s analytics."
      footer={sites && !forbidden ? <AddSiteDialog /> : undefined}
    >
      {forbidden ? (
        <Text variant="secondary" size="sm">
          This account can't manage sites.
        </Text>
      ) : loadError ? (
        <Banner
          variant="error"
          title="Couldn’t load your sites"
          action={
            <Button variant="secondary" onClick={() => void refreshSites()}>
              Retry
            </Button>
          }
        />
      ) : sites === null ? (
        <Loader size="sm" aria-label="Loading sites" />
      ) : sites.length === 0 ? (
        <Text variant="secondary" size="sm">
          No sites yet.
        </Text>
      ) : (
        <ul className="flex flex-col gap-4">
          {sites.map((site) => (
            <li
              key={site.domain}
              className="flex min-w-0 flex-wrap items-end gap-3 border-b border-kumo-line pb-4 last:border-0 last:pb-0"
            >
              <h3 className="w-full break-all text-sm font-semibold text-kumo-default">
                {site.domain}
              </h3>
              <div className="w-full sm:w-56">
                <TimezonePicker
                  label="Reporting timezone"
                  value={timezones[site.domain] ?? site.timezone}
                  onChange={(tz) => setTimezones((t) => ({ ...t, [site.domain]: tz }))}
                />
              </div>
              <Button
                variant="secondary"
                size="sm"
                loading={busy === site.domain}
                disabled={
                  busy !== null ||
                  displayZone(timezones[site.domain] ?? site.timezone) ===
                    displayZone(site.timezone)
                }
                onClick={() => void saveTimezone(site.domain)}
              >
                Save timezone
              </Button>
              <TrafficFiltersDialog site={site} />
              {dashboard.siteDeletionEnabled && (
                <ConfirmDialog
                  title={`Delete ${site.domain}?`}
                  description="Collection stops immediately and this domain can never be added again. Its stored history stays in your Basin storage until you erase it with the erasure command in docs/deploy.md."
                  confirmLabel="Delete site"
                  variant="destructive"
                  confirmDisabled={confirmText !== site.domain}
                  onOpenChange={(open) => {
                    if (!open) setConfirmText("");
                  }}
                  onConfirm={() => deleteSite(site.domain)}
                  trigger={
                    <Button variant="secondary-destructive" size="sm">
                      Delete site
                    </Button>
                  }
                >
                  <Input
                    label={`Type ${site.domain} to confirm`}
                    value={confirmText}
                    onChange={(e) => setConfirmText(e.target.value)}
                    placeholder={site.domain}
                  />
                </ConfirmDialog>
              )}
            </li>
          ))}
        </ul>
      )}
    </SettingsSection>
  );
}

/** Long unbroken key names would overflow labels, dialog titles and toasts. */
const shortName = (name: string) => (name.length > 24 ? `${name.slice(0, 23)}…` : name);

function AccessRow({
  name,
  badge,
  details,
  action,
}: {
  name: string;
  badge?: ReactNode;
  details: ReactNode;
  action: ReactNode;
}) {
  return (
    <li className="flex min-w-0 items-center justify-between gap-3 border-b border-kumo-line pb-4 last:border-0 last:pb-0">
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex min-w-0 items-center gap-2">
          <Text truncate>{name}</Text>
          {badge && <div className="shrink-0">{badge}</div>}
        </div>
        <div className="flex flex-wrap gap-x-3 gap-y-1">{details}</div>
      </div>
      <div className="shrink-0">{action}</div>
    </li>
  );
}

function ApiKeysSection({ canWrite }: { canWrite: boolean }) {
  const [keys, setKeys] = useState<ApiKey[] | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const r = await dashboardApi.apiKeys();
        if (!cancelled) setKeys(r.api_keys.filter((key) => !key.revoked_at));
      } catch (e) {
        if (cancelled) return;
        if (e instanceof DashboardApiError && e.status === 403) setForbidden(true);
        else setError("Couldn't load API keys.");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [nonce]);

  const revoke = async (key: ApiKey) => {
    try {
      await dashboardApi.revokeApiKey(key.id);
      setNonce((n) => n + 1);
      toast.success("API key revoked", shortName(key.name));
    } catch (err) {
      toast.error("Couldn't revoke the API key", err instanceof Error ? err.message : undefined);
      return false;
    }
  };

  return (
    <SettingsSection
      title="API keys"
      description={
        canWrite
          ? "Read-only keys can read your analytics, sites and goals. Full-access keys can also change them."
          : "Keys can read your analytics, sites and goals, but can't change them."
      }
      footer={
        keys && !forbidden ? (
          <CreateApiKeyDialog canWrite={canWrite} onCreated={() => setNonce((n) => n + 1)} />
        ) : undefined
      }
    >
      {forbidden ? (
        <Text variant="secondary" size="sm">
          This account can't manage API keys.
        </Text>
      ) : error ? (
        <Banner
          variant="error"
          title={error}
          action={
            <Button
              variant="secondary"
              onClick={() => {
                setError(null);
                setNonce((n) => n + 1);
              }}
            >
              Retry
            </Button>
          }
        />
      ) : keys === null ? (
        <Loader size="sm" aria-label="Loading API keys" />
      ) : keys.length === 0 ? (
        <Text variant="secondary" size="sm">
          No API keys yet. Create one to use your analytics in scripts or coding agents.
        </Text>
      ) : (
        <ul className="flex flex-col gap-4">
          {keys.map((key) => (
            <AccessRow
              key={key.id}
              name={key.name}
              badge={
                canWrite ? (
                  <Badge variant={key.scope === "sites" ? "primary" : "secondary"}>
                    {key.scope === "sites" ? "Full access" : "Read-only"}
                  </Badge>
                ) : undefined
              }
              details={
                <>
                  <code className="text-sm text-kumo-subtle">{key.prefix}…</code>
                  <Text variant="secondary" size="sm">
                    Created {new Date(key.created_at).toLocaleDateString()}
                  </Text>
                  <Text variant="secondary" size="sm">
                    {key.last_used_at
                      ? `Last used ${new Date(key.last_used_at).toLocaleDateString()}`
                      : "Never used"}
                  </Text>
                </>
              }
              action={
                <ConfirmDialog
                  title={`Revoke ${shortName(key.name)}?`}
                  description="Integrations using this key stop working immediately. This can't be undone."
                  confirmLabel="Revoke key"
                  variant="destructive"
                  onConfirm={() => revoke(key)}
                  trigger={
                    <Button variant="secondary-destructive" size="sm">
                      Revoke
                    </Button>
                  }
                />
              }
            />
          ))}
        </ul>
      )}
    </SettingsSection>
  );
}

/** Create-key dialog — name and optional access, then the one-time key reveal. */
function CreateApiKeyDialog({ canWrite, onCreated }: { canWrite: boolean; onCreated: () => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [scope, setScope] = useState<ApiKey["scope"]>("stats");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [created, setCreated] = useState<string | null>(null);

  const reset = (next: boolean) => {
    if (pending && !next) return;
    setOpen(next);
    if (!next) {
      setName("");
      setScope("stats");
      setError("");
      setPending(false);
      setCreated(null);
    }
  };

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError("");
    setPending(true);
    try {
      const { key } = await dashboardApi.createApiKey(name.trim(), scope);
      setCreated(key);
      onCreated();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't create the API key.");
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={reset} disablePointerDismissal={Boolean(created)}>
      <Dialog.Trigger
        render={
          <Button variant="primary">
            <Plus size={16} /> Create key
          </Button>
        }
      />
      <Dialog size="lg" className="p-6">
        <div className="mb-4 flex items-start justify-between gap-4">
          <Dialog.Title className="min-w-0 break-words">
            {created ? "API key created" : "Create an API key"}
          </Dialog.Title>
          <Dialog.Close
            disabled={pending}
            aria-label="Close"
            render={(props) => (
              <Button
                {...props}
                variant="ghost"
                size="sm"
                icon={<X size={16} />}
                aria-label="Close"
              />
            )}
          />
        </div>
        {created ? (
          <>
            <Dialog.Description>
              Copy this key now. You won&apos;t be able to see it again.
            </Dialog.Description>
            <div className="mt-3">
              <ClipboardText size="base" text={created} labels={{ copyAction: "Copy API key" }} />
            </div>
            <div className="mt-3">
              <Text variant="secondary" size="sm">
                Use it with the{" "}
                <Link href="https://noomers.com/docs/api/" target="_blank" rel="noreferrer">
                  API
                </Link>{" "}
                or{" "}
                <Link
                  href="https://noomers.com/docs/connect-agent/#coding-agents"
                  target="_blank"
                  rel="noreferrer"
                >
                  a coding agent
                </Link>
                .
              </Text>
            </div>
            <div className="mt-4 flex justify-end">
              <Button variant="primary" onClick={() => reset(false)}>
                Done
              </Button>
            </div>
          </>
        ) : (
          <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
            <Dialog.Description>Name it after the tool that will use it.</Dialog.Description>
            <Input
              label="Name"
              error={error || undefined}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setError("");
              }}
              maxLength={64}
              required
              autoFocus
              placeholder="e.g. Grafana"
            />
            {canWrite && (
              <Select
                label="Access"
                value={scope}
                onValueChange={(v) => setScope(v ?? "stats")}
                items={{ stats: "Read-only", sites: "Full access" }}
              />
            )}
            <div className="flex justify-end">
              <Button variant="primary" type="submit" loading={pending} disabled={!name.trim()}>
                Create key
              </Button>
            </div>
          </form>
        )}
      </Dialog>
    </Dialog.Root>
  );
}

function ConnectedAppsSection() {
  const [apps, setApps] = useState<ConnectedApp[] | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const r = await dashboardApi.connectedApps();
        if (!cancelled) setApps(r.connected_apps);
      } catch (e) {
        if (cancelled) return;
        if (e instanceof DashboardApiError && e.status === 404) setUnavailable(true);
        else if (e instanceof DashboardApiError && e.status === 403) setForbidden(true);
        else setError("Couldn't load connected apps.");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [nonce]);

  const revoke = async (app: ConnectedApp) => {
    try {
      await dashboardApi.revokeConnectedApp(app.id);
      // Not refetched: KV can still list a grant right after it is revoked.
      setApps((current) => current?.filter((a) => a.id !== app.id) ?? null);
      toast.success("Connected app revoked", shortName(app.client_name));
    } catch (err) {
      toast.error(
        "Couldn't revoke the connected app",
        err instanceof Error ? err.message : undefined,
      );
      return false;
    }
  };

  // No OAuth support bound — hide the section entirely.
  if (unavailable) return null;

  return (
    <SettingsSection
      title="Connected apps"
      description="AI assistants you've allowed to use your account. Revoking access can take a minute or two to apply everywhere."
    >
      {forbidden ? (
        <Text variant="secondary" size="sm">
          This account can't manage connected apps.
        </Text>
      ) : error ? (
        <Banner
          variant="error"
          title={error}
          action={
            <Button
              variant="secondary"
              onClick={() => {
                setError(null);
                setNonce((n) => n + 1);
              }}
            >
              Retry
            </Button>
          }
        />
      ) : apps === null ? (
        <Loader size="sm" aria-label="Loading connected apps" />
      ) : (
        <>
          <Text variant="secondary" size="sm">
            To connect an assistant, paste this address into its connector settings.
          </Text>
          <ClipboardText
            size="base"
            text={`${location.origin}/mcp`}
            labels={{ copyAction: "Copy MCP address" }}
          />
          {apps.length === 0 ? (
            <Text variant="secondary" size="sm">
              No connected apps yet.
            </Text>
          ) : (
            <ul className="flex flex-col gap-4">
              {apps.map((app) => (
                <AccessRow
                  key={app.id}
                  name={app.client_name}
                  badge={
                    <Badge variant={app.access === "write" ? "primary" : "secondary"}>
                      {app.access === "write" ? "Read and create" : "Read-only"}
                    </Badge>
                  }
                  details={
                    <>
                      {app.client_domain && (
                        <Text variant="secondary" size="sm">
                          {app.client_domain}
                        </Text>
                      )}
                      <Text variant="secondary" size="sm">
                        Connected {new Date(app.created_at).toLocaleDateString()}
                      </Text>
                    </>
                  }
                  action={
                    <ConfirmDialog
                      title={`Revoke ${shortName(app.client_name)}?`}
                      description="This app loses access to your account within a minute or two. To use it again, connect it again."
                      confirmLabel="Revoke access"
                      variant="destructive"
                      onConfirm={() => revoke(app)}
                      trigger={
                        <Button variant="secondary-destructive" size="sm">
                          Revoke
                        </Button>
                      }
                    />
                  }
                />
              ))}
            </ul>
          )}
        </>
      )}
    </SettingsSection>
  );
}
