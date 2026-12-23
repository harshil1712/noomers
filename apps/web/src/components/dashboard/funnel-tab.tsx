import { useEffect, useState } from "react";
import { Button, Empty, Input, Surface, Table, Text } from "@cloudflare/kumo";
import { X } from "@phosphor-icons/react";
import { ConfirmDialog } from "../confirm-dialog";
import { DashboardApiError, dashboardApi, type DashboardQuery } from "../../lib/dashboard-api";
import { toast } from "../../lib/toast";
import { PageOrEventInput, usePageEventSuggestions } from "./page-or-event-input";

const MAX_STEPS = 8;

const number = new Intl.NumberFormat("en");
const percent = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 1 });
const share = (part: number, whole: number) => percent.format(whole > 0 ? part / whole : 0);

function validSteps(rows: string[]): string[] | null {
  const steps = rows.flatMap((row) => {
    const trimmed = row.trim();
    return trimmed ? [trimmed] : [];
  });
  if (steps.length < 2 || steps.length > MAX_STEPS || new Set(steps).size !== steps.length) {
    return null;
  }
  return steps;
}

export function FunnelTab({
  query,
  steps,
  onSubmit,
}: {
  query: DashboardQuery;
  steps: string[];
  onSubmit: (steps: string[]) => void;
}) {
  const [saved, setSaved] = useState<{ name: string; steps: string[] }[] | null>(null);
  const [listError, setListError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    dashboardApi
      .savedFunnels(query.site, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setSaved(data.funnels);
        setListError(false);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setSaved(null);
        setListError(true);
      });
    return () => {
      controller.abort();
    };
  }, [query.site, attempt]);

  return (
    <FunnelInner
      key={steps.join("\n")}
      query={query}
      steps={steps}
      onSubmit={onSubmit}
      saved={saved}
      listError={listError}
      reload={() => setAttempt((n) => n + 1)}
    />
  );
}

function FunnelInner({
  query,
  steps,
  onSubmit,
  saved,
  listError,
  reload,
}: {
  query: DashboardQuery;
  steps: string[];
  onSubmit: (steps: string[]) => void;
  saved: { name: string; steps: string[] }[] | null;
  listError: boolean;
  reload: () => void;
}) {
  const submitted = validSteps(steps);
  const [editing, setEditing] = useState(!submitted);
  const currentKey = submitted ? submitted.join("\n") : undefined;
  const savedMatch = saved?.find((funnel) => funnel.steps.join("\n") === currentKey);
  const viewing = submitted && !editing;

  return (
    <Surface className="rounded-xl p-4">
      <div className="flex items-center justify-between">
        <Text variant="heading3" as="h2">
          Funnel
        </Text>
        <div className="flex items-center gap-2">
          {viewing && savedMatch && (
            <ConfirmDialog
              title="Delete this funnel?"
              description="Your events are kept, and you can save it again at any time."
              confirmLabel="Delete funnel"
              variant="destructive"
              trigger={
                <Button variant="secondary" size="sm">
                  Delete
                </Button>
              }
              onConfirm={async () => {
                try {
                  await dashboardApi.deleteFunnel(query.site, savedMatch.name);
                  reload();
                } catch {
                  toast.error("Couldn't delete the funnel", "Try again.");
                  return false;
                }
              }}
            />
          )}
          {submitted && (
            <Button variant="secondary" size="sm" onClick={() => setEditing((value) => !value)}>
              {editing ? "Cancel" : "Edit steps"}
            </Button>
          )}
        </div>
      </div>
      {saved && saved.length > 0 && (
        <div role="group" aria-label="Saved funnels" className="mt-3 flex flex-wrap gap-2">
          {saved.map((funnel) => {
            const active = funnel.steps.join("\n") === currentKey;
            return (
              <Button
                key={funnel.name}
                variant={active ? "primary" : "secondary"}
                size="sm"
                aria-pressed={active}
                title={funnel.name}
                className="max-w-48 overflow-hidden"
                onClick={() => {
                  onSubmit(funnel.steps);
                  setEditing(false);
                }}
              >
                <span className="block min-w-0 truncate">{funnel.name}</span>
              </Button>
            );
          })}
        </div>
      )}
      {listError && (
        <div className="mt-3 flex items-center gap-2">
          <Text variant="secondary" size="sm">
            Couldn&apos;t load saved funnels.
          </Text>
          <Button variant="ghost" size="sm" onClick={reload}>
            Retry
          </Button>
        </div>
      )}
      {editing || !submitted ? (
        <FunnelBuilder
          query={query}
          initial={submitted ?? ["", ""]}
          onSubmit={(draft) => {
            onSubmit(draft);
            setEditing(false);
          }}
        />
      ) : (
        <>
          <FunnelResults query={query} steps={submitted} />
          {saved && !savedMatch && (
            <SaveFunnelForm site={query.site} steps={submitted} onSaved={reload} />
          )}
        </>
      )}
    </Surface>
  );
}

function SaveFunnelForm({
  site,
  steps,
  onSaved,
}: {
  site: string;
  steps: string[];
  onSaved: () => void;
}) {
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || saving) return;
    setSaving(true);
    try {
      await dashboardApi.saveFunnel(site, trimmed, steps);
      onSaved();
    } catch (error) {
      setSaving(false);
      toast.error(
        "Couldn't save the funnel",
        error instanceof DashboardApiError ? error.message : "Try again.",
      );
    }
  };

  return (
    <form onSubmit={(event) => void submit(event)} className="mt-4 flex items-end gap-2">
      <div className="w-56">
        <Input
          label="Funnel name"
          maxLength={80}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </div>
      <Button variant="secondary" type="submit" loading={saving} disabled={!name.trim()}>
        Save funnel
      </Button>
    </form>
  );
}

function FunnelBuilder({
  query,
  initial,
  onSubmit,
}: {
  query: DashboardQuery;
  initial: string[];
  onSubmit: (steps: string[]) => void;
}) {
  const [rows, setRows] = useState(initial);
  const suggestions = usePageEventSuggestions(query);

  const draft = validSteps(rows);
  const updateRow = (index: number, value: string) =>
    setRows((prev) => prev.map((row, i) => (i === index ? value : row)));

  return (
    <div className="mt-3 max-w-xl">
      <div className="flex flex-col gap-2">
        {rows.map((row, index) => (
          <div key={index} className="flex items-end gap-2">
            <div className="min-w-0 flex-1">
              <PageOrEventInput
                label={`Step ${index + 1}`}
                value={row}
                onChange={(value) => updateRow(index, value)}
                suggestions={suggestions}
              />
            </div>
            <Button
              variant="ghost"
              size="sm"
              icon={<X size={16} />}
              aria-label={`Remove step ${index + 1}`}
              disabled={rows.length <= 2}
              onClick={() => setRows((prev) => prev.filter((_, i) => i !== index))}
            />
          </div>
        ))}
      </div>
      <Text variant="secondary" size="sm" DANGEROUS_className="mt-2 block">
        Pick a suggestion or type your own. Pages start with /, anything else is an event name. End
        a page with * to match everything under it, like /blog/*.
      </Text>
      <div className="mt-3 flex items-center gap-2">
        {rows.length < MAX_STEPS && (
          <Button variant="secondary" size="sm" onClick={() => setRows((prev) => [...prev, ""])}>
            Add step
          </Button>
        )}
        <Button
          variant="primary"
          size="sm"
          disabled={!draft}
          onClick={() => draft && onSubmit(draft)}
        >
          Show funnel
        </Button>
      </div>
    </div>
  );
}

function FunnelResults({ query, steps }: { query: DashboardQuery; steps: string[] }) {
  type FunnelData = Awaited<ReturnType<typeof dashboardApi.funnel>>;
  const [result, setResult] = useState<FunnelData | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError(false);
    setResult(null);
    dashboardApi
      .funnel(query, steps, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setResult(data);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => {
      controller.abort();
    };
  }, [query.site, query.interval, query.nonce, query.filters, attempt]);

  if (error) {
    return (
      <div className="mt-3 flex items-center justify-between gap-3">
        <Text variant="secondary" size="sm">
          Couldn&apos;t load the funnel.
        </Text>
        <Button variant="ghost" size="sm" onClick={() => setAttempt((n) => n + 1)}>
          Retry
        </Button>
      </div>
    );
  }
  if (!result) {
    return (
      <div className="mt-3 space-y-2 py-1" aria-hidden="true">
        {[0.9, 0.7, 0.55, 0.4].map((w) => (
          <div key={w} className="skeleton h-5 rounded" style={{ width: `${w * 100}%` }} />
        ))}
      </div>
    );
  }

  const first = result.steps[0].visitors;
  if (first === 0) {
    return (
      <div className="mt-3">
        <Empty
          title="No visitors entered this funnel"
          description="Try a longer period or check the first step."
        />
      </div>
    );
  }
  const finished = result.steps[result.steps.length - 1].visitors;

  return (
    <>
      <p className="mt-3 tabular-nums">
        {number.format(finished)} of {number.format(first)} visitors finished (
        {share(finished, first)})
      </p>
      <div className="mt-3">
        <Table layout="fixed">
          <Table.Header>
            <Table.Row>
              <Table.Head>
                <span className="mono-label">Step</span>
              </Table.Head>
              <Table.Head className="w-24 text-right">
                <span className="mono-label">Visitors</span>
              </Table.Head>
              <Table.Head className="w-24 text-right">
                <span className="mono-label">Continued</span>
              </Table.Head>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {result.steps.map((step, index) => (
              <Table.Row key={step.step} className="relative [&>*]:bg-transparent">
                <Table.Cell className="relative">
                  <span
                    aria-hidden="true"
                    className="absolute inset-y-0 left-0 rounded bg-kumo-tint"
                    style={{ width: `${(step.visitors / first) * 100}%` }}
                  />
                  <span className="relative block truncate" title={step.step}>
                    {index + 1}. {step.step}
                  </span>
                </Table.Cell>
                <Table.Cell className="relative tabular-nums text-right">
                  {number.format(step.visitors)}
                </Table.Cell>
                <Table.Cell className="relative tabular-nums text-right">
                  {index === 0 ? "—" : share(step.visitors, result.steps[index - 1].visitors)}
                </Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
      </div>
      <Text variant="secondary" size="sm" DANGEROUS_className="mt-3 block">
        Counts visitors who complete the steps in order on the same UTC day and hostname. Visitors
        who finish on a later day aren&apos;t counted.
      </Text>
    </>
  );
}
