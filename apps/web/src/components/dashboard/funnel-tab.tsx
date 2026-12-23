import { useEffect, useState } from "react";
import { Autocomplete, Button, Surface, Table, Text } from "@cloudflare/kumo";
import { X } from "@phosphor-icons/react";
import { dashboardApi, type DashboardQuery } from "../../lib/dashboard-api";

const MAX_STEPS = 8;

function normalize(rows: string[]) {
  return rows.flatMap((row) => {
    const trimmed = row.trim();
    return trimmed ? [trimmed] : [];
  });
}

function validSteps(rows: string[]): string[] | null {
  const steps = normalize(rows);
  if (steps.length < 2 || steps.length > MAX_STEPS || new Set(steps).size !== steps.length) {
    return null;
  }
  return steps;
}

/* ---------- small states, mirroring the overview panels ---------- */
function FunnelSkeleton() {
  return (
    <div className="mt-3 space-y-2 py-1" aria-hidden="true">
      {[0.9, 0.7, 0.55, 0.4].map((w) => (
        <div key={w} className="h-5 rounded bg-kumo-recessed" style={{ width: `${w * 100}%` }} />
      ))}
    </div>
  );
}

function FunnelError({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="mt-3 flex items-center justify-between gap-3">
      <Text variant="secondary" size="sm">
        Couldn&apos;t load the funnel.
      </Text>
      <Button variant="ghost" size="sm" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}

export function FunnelTab({
  query,
  steps,
  hasFilters,
  onSubmit,
}: {
  query: DashboardQuery;
  steps: string[];
  hasFilters: boolean;
  onSubmit: (steps: string[]) => void;
}) {
  const [rows, setRows] = useState<string[]>(() => (validSteps(steps) ? steps : ["", ""]));
  useEffect(() => {
    if (validSteps(steps)) setRows(steps);
  }, [steps]);

  /* suggestions: top pages + events for the interval, unfiltered */
  const [suggestions, setSuggestions] = useState<string[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    const unfiltered = { ...query, filters: {} };
    const labels = (rows: Awaited<ReturnType<typeof dashboardApi.breakdown>>["countsByProperty"]) =>
      rows.flatMap((row) => (Array.isArray(row[0]) ? [row[0][1]] : [row[0]]));
    Promise.all([
      dashboardApi.breakdown("paths", unfiltered, controller.signal),
      dashboardApi.breakdown("events", unfiltered, controller.signal),
    ])
      .then(([paths, events]) => {
        if (!controller.signal.aborted) {
          setSuggestions([
            ...new Set([...labels(paths.countsByProperty), ...labels(events.countsByProperty)]),
          ]);
        }
      })
      .catch(() => {});
    return () => {
      controller.abort();
    };
  }, [query.site, query.interval, query.nonce]);

  /* results for the URL's steps */
  const submitted = validSteps(steps);
  const [result, setResult] = useState<Awaited<ReturnType<typeof dashboardApi.funnel>> | null>(
    null,
  );
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!submitted) return;
    const controller = new AbortController();
    setError(false);
    setResult(null);
    dashboardApi
      .funnel(query, submitted, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setResult(data);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => {
      controller.abort();
    };
  }, [query.site, query.interval, query.nonce, query.filters, JSON.stringify(submitted), attempt]);

  const draft = validSteps(rows);
  const updateRow = (index: number, value: string) =>
    setRows((prev) => prev.map((row, i) => (i === index ? value : row)));

  return (
    <div className="flex flex-col gap-5">
      <Surface className="rounded-xl p-4">
        <Text variant="heading3" as="h2">
          Funnel steps
        </Text>
        <div className="mt-3 flex flex-col gap-2">
          {rows.map((row, index) => (
            <div key={index} className="flex items-end gap-2">
              <div className="min-w-0 flex-1">
                <Autocomplete
                  items={suggestions}
                  value={row}
                  onValueChange={(value) => updateRow(index, String(value))}
                  label={`Step ${index + 1}`}
                >
                  <Autocomplete.InputGroup placeholder="/pricing or signup" />
                  <Autocomplete.Content>
                    <Autocomplete.List>
                      {(item: string) => (
                        <Autocomplete.Item key={item} value={item}>
                          {item}
                        </Autocomplete.Item>
                      )}
                    </Autocomplete.List>
                  </Autocomplete.Content>
                </Autocomplete>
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
          Pages start with /. Anything else is an event name.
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
      </Surface>

      {submitted && (
        <Surface className="rounded-xl p-4">
          <Text variant="heading3" as="h2">
            Results
          </Text>
          {error ? (
            <FunnelError onRetry={() => setAttempt((n) => n + 1)} />
          ) : !result ? (
            <FunnelSkeleton />
          ) : (
            <>
              <div className="mt-3 overflow-x-auto">
                <Table layout="fixed" className="min-w-xl">
                  <Table.Header>
                    <Table.Row>
                      <Table.Head>
                        <span className="mono-label">Step</span>
                      </Table.Head>
                      <Table.Head className="w-24 text-right">
                        <span className="mono-label">Visitors</span>
                      </Table.Head>
                      <Table.Head className="w-28 text-right">
                        <span className="mono-label">From previous</span>
                      </Table.Head>
                      <Table.Head className="w-24 text-right">
                        <span className="mono-label">From first</span>
                      </Table.Head>
                      {!hasFilters && (
                        <Table.Head className="w-24 text-right">
                          <span className="mono-label">Total events</span>
                        </Table.Head>
                      )}
                    </Table.Row>
                  </Table.Header>
                  <Table.Body>
                    {result.steps.map((step, index) => {
                      const first = result.steps[0].visitors;
                      const previous = index > 0 ? result.steps[index - 1].visitors : 0;
                      const pct = (part: number, whole: number) =>
                        whole > 0 ? `${Math.round((part / whole) * 100)}%` : "0%";
                      return (
                        <Table.Row key={step.step}>
                          <Table.Cell>
                            <span className="truncate">{step.step}</span>
                          </Table.Cell>
                          <Table.Cell className="tabular-nums text-right">
                            {step.visitors}
                          </Table.Cell>
                          <Table.Cell className="tabular-nums text-right">
                            {index === 0 ? "—" : pct(step.visitors, previous)}
                          </Table.Cell>
                          <Table.Cell className="tabular-nums text-right">
                            {pct(step.visitors, first)}
                          </Table.Cell>
                          {!hasFilters && (
                            <Table.Cell className="tabular-nums text-right">
                              {step.events}
                            </Table.Cell>
                          )}
                        </Table.Row>
                      );
                    })}
                  </Table.Body>
                </Table>
              </div>
              <Text variant="secondary" size="sm" DANGEROUS_className="mt-3 block">
                Counts visitors who complete the steps in order on the same UTC day and hostname.
                {!hasFilters && " Visitors who convert on a later day appear only in total events."}
              </Text>
            </>
          )}
        </Surface>
      )}
    </div>
  );
}
