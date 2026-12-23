import { useEffect, useState } from "react";
import { Button, Pagination, Select, Table, Text } from "@cloudflare/kumo";
import { dashboardApi, type BreakdownResponse, type DashboardQuery } from "../../lib/dashboard-api";

const number = new Intl.NumberFormat("en");

function ErrorNotice({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="py-6 text-center">
      <Text variant="secondary" size="sm">
        {message}
      </Text>
      <div className="mt-2">
        <Button variant="ghost" size="sm" onClick={onRetry}>
          Retry
        </Button>
      </div>
    </div>
  );
}

function SkeletonRows() {
  return (
    <div className="mt-3 space-y-2 py-1" aria-hidden="true">
      {[0.9, 0.7, 0.55].map((w) => (
        <div key={w} className="skeleton h-5 rounded" style={{ width: `${w * 100}%` }} />
      ))}
    </div>
  );
}

export function EventProperties({ query, event }: { query: DashboardQuery; event: string }) {
  const [keys, setKeys] = useState<string[] | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [selected, setSelected] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    setError(false);
    setKeys(null);
    dashboardApi
      .propKeys(query, event, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setKeys(data.keys);
        setSelected((prev) => (data.keys.includes(prev) ? prev : (data.keys[0] ?? "")));
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => {
      controller.abort();
    };
  }, [query.site, query.interval, query.filters, query.nonce, event, attempt]);

  if (error) {
    return (
      <ErrorNotice
        message="Couldn't load the event properties."
        onRetry={() => setAttempt((n) => n + 1)}
      />
    );
  }
  if (!keys) return <SkeletonRows />;
  if (keys.length === 0) {
    return (
      <Text variant="secondary" size="sm" DANGEROUS_className="mt-3 block">
        This event has no properties.
      </Text>
    );
  }

  return (
    <div className="mt-4">
      <Text variant="heading3" as="h3">
        Properties
      </Text>
      <div className="mb-1 mt-3">
        <Select
          aria-label="Property"
          value={selected}
          onValueChange={(v) => setSelected(String(v))}
        >
          {keys.map((key) => (
            <Select.Option key={key} value={key}>
              {key}
            </Select.Option>
          ))}
        </Select>
      </div>
      {selected && (
        <PropertyValues key={selected} query={query} event={event} property={selected} />
      )}
    </div>
  );
}

function PropertyValues({
  query,
  event,
  property,
}: {
  query: DashboardQuery;
  event: string;
  property: string;
}) {
  const [page, setPage] = useState(1);
  const [data, setData] = useState<BreakdownResponse | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => setPage(1), [event, query.site, query.interval, query.filters]);
  useEffect(() => {
    const controller = new AbortController();
    setError(false);
    setData(null);
    dashboardApi
      .props({ ...query, page }, event, property, controller.signal)
      .then((report) => {
        if (!controller.signal.aborted) setData(report);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => {
      controller.abort();
    };
  }, [property, event, query.site, query.interval, query.filters, query.nonce, page, attempt]);

  if (error) {
    return (
      <ErrorNotice
        message="Couldn't load the property values."
        onRetry={() => setAttempt((n) => n + 1)}
      />
    );
  }
  if (!data) return <SkeletonRows />;

  const rows = data.countsByProperty;
  const max = Math.max(...rows.map((row) => row[1]), 1);

  return (
    <div className="mt-3">
      <Table layout="fixed">
        <Table.Header>
          <Table.Row>
            <Table.Head>
              <span className="mono-label">Value</span>
            </Table.Head>
            <Table.Head className="w-24 text-right">
              <span className="mono-label">Events</span>
            </Table.Head>
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {rows.map((row, index) => {
            const raw = Array.isArray(row[0]) ? row[0][1] : row[0];
            const label = raw === "" ? "(not set)" : raw;
            return (
              <Table.Row key={`${raw}-${index}`} className="relative [&>*]:bg-transparent">
                <Table.Cell className="relative">
                  <span
                    aria-hidden="true"
                    className="absolute inset-y-0 left-0 rounded bg-kumo-tint"
                    style={{ width: `${(row[1] / max) * 100}%` }}
                  />
                  <span className="relative block truncate" title={label}>
                    {label}
                  </span>
                </Table.Cell>
                <Table.Cell className="relative tabular-nums text-right">
                  {number.format(row[1])}
                </Table.Cell>
              </Table.Row>
            );
          })}
        </Table.Body>
      </Table>
      {(page > 1 || data.hasNextPage) && (
        <div className="mt-3 flex justify-end">
          <Pagination
            controls="simple"
            page={page}
            setPage={setPage}
            perPage={10}
            hasNextPage={data.hasNextPage}
          />
        </div>
      )}
    </div>
  );
}
