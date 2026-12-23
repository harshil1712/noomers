import { useEffect, useState } from "react";
import { Autocomplete } from "@cloudflare/kumo";
import { dashboardApi, type DashboardQuery } from "../../lib/dashboard-api";

type BreakdownRows = Awaited<ReturnType<typeof dashboardApi.breakdown>>["countsByProperty"];
const labels = (rows: BreakdownRows) =>
  rows.flatMap((row) => (Array.isArray(row[0]) ? [row[0][1]] : [row[0]]));

/** Top pages + events for the interval, unfiltered, as autocomplete suggestions. */
export function usePageEventSuggestions(query: DashboardQuery): string[] {
  const [suggestions, setSuggestions] = useState<string[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    const unfiltered = { ...query, filters: {} };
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
  return suggestions;
}

export function PageOrEventInput({
  label,
  value,
  onChange,
  suggestions,
  error,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  suggestions: string[];
  error?: string;
}) {
  return (
    <Autocomplete
      items={suggestions}
      value={value}
      onValueChange={(v) => onChange(String(v))}
      label={label}
      error={error}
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
  );
}
