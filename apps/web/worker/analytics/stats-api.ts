import { z } from "zod";
import { ColumnMappings } from "./schema";
import type {
  R2BreakdownOptions,
  R2OrderClause,
  R2OrderField,
  R2SQLAPI,
  R2StatsFilter,
  SessionDimension,
  SessionMetrics,
  SessionTimeBucket,
} from "./r2-sql";
import type { SearchFilters } from "../lib/types";
import { InvalidInputError } from "../lib/context";
import type { Goal } from "../goals/repository";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import timezone from "dayjs/plugin/timezone";

dayjs.extend(utc);
dayjs.extend(timezone);

export const METRICS = [
  "visitors",
  "visits",
  "pageviews",
  "views_per_visit",
  "bounce_rate",
  "visit_duration",
  "events",
  "conversion_rate",
  "total_revenue",
  "average_revenue",
] as const;
type Metric = (typeof METRICS)[number];

const SCALAR_DIMENSIONS = {
  "event:page": { column: ColumnMappings.path, filter: "path" },
  "event:hostname": { column: ColumnMappings.host, filter: "host" },
  "event:name": { column: ColumnMappings.path, filter: "name" },
} as const;
const TIME_DIMENSIONS = ["time", "time:hour", "time:day", "time:week", "time:month"] as const;
type ScalarDimension = keyof typeof SCALAR_DIMENSIONS;
type TimeDimension = (typeof TIME_DIMENSIONS)[number];
// Public Stats API visit dimensions → internal SessionDimension passed to
// getSessionBreakdown. Plausible's visit:region / visit:city /
// visit:country_name / visit:channel stay unsupported: they resolve to
// ISO-3166-2 codes / GeoNames ids / channel groups we do not store.
const VISIT_DIMENSIONS = {
  "visit:entry_page": "visit:entry_page",
  "visit:exit_page": "visit:exit_page",
  "visit:source": "visit:source",
  "visit:referrer": "visit:referrer",
  "visit:utm_source": "visit:utm_source",
  "visit:utm_medium": "visit:utm_medium",
  "visit:utm_campaign": "visit:utm_campaign",
  "visit:utm_term": "visit:utm_term",
  "visit:utm_content": "visit:utm_content",
  "visit:country": "visit:country",
  "visit:region_name": "visit:region",
  "visit:city_name": "visit:city",
  "visit:browser": "visit:browser",
  "visit:browser_version": "visit:browser_version",
  "visit:os": "visit:os",
  "visit:os_version": "visit:os_version",
  "visit:device": "visit:device_type",
} as const satisfies Record<string, SessionDimension>;
type VisitDimension = keyof typeof VISIT_DIMENSIONS;
const NOT_SET_VISIT_DIMENSIONS = new Set<VisitDimension>([
  "visit:utm_source",
  "visit:utm_medium",
  "visit:utm_campaign",
  "visit:utm_term",
  "visit:utm_content",
  "visit:region_name",
  "visit:city_name",
  "visit:browser",
  "visit:browser_version",
  "visit:os",
  "visit:os_version",
]);
const DEVICE_TYPE_LABELS: Record<string, string> = {
  desktop: "Desktop",
  mobile: "Mobile",
  tablet: "Tablet",
};

// Public Stats API visit filter dimensions → internal SearchFilters keys.
const VISIT_FILTER_DIMENSIONS = {
  "visit:source": "source",
  "visit:referrer": "referrer",
  "visit:utm_source": "utmSource",
  "visit:utm_medium": "utmMedium",
  "visit:utm_campaign": "utmCampaign",
  "visit:utm_term": "utmTerm",
  "visit:utm_content": "utmContent",
  "visit:country": "country",
  "visit:browser": "browserName",
  "visit:browser_version": "browserVersion",
  "visit:device": "deviceType",
} as const satisfies Record<string, keyof SearchFilters>;
type VisitFilterDimension = keyof typeof VISIT_FILTER_DIMENSIONS;

// Plausible-style labels for empty/raw visit dimension values, applied in the
// Stats API response layer only.
function formatVisitDimensionValue(dimension: VisitDimension, value: string): string {
  if (dimension === "visit:device") {
    if (value === "") return "(not set)";
    return DEVICE_TYPE_LABELS[value] ?? value.charAt(0).toUpperCase() + value.slice(1);
  }
  if (value !== "") return value;
  if (dimension === "visit:source" || dimension === "visit:referrer") return "Direct / None";
  if (NOT_SET_VISIT_DIMENSIONS.has(dimension)) return "(not set)";
  return value;
}
type Dimension = ScalarDimension | TimeDimension | VisitDimension | "event:goal";
type FilterOperator = "is" | "is_not" | "contains" | "contains_not";
type StatsFilter = [
  FilterOperator,
  ScalarDimension | VisitFilterDimension | "event:goal",
  string[],
];

interface StatsQuery {
  site_id: string;
  metrics: Metric[];
  date_range: string | [string, string];
  dimensions: Dimension[];
  filters: StatsFilter[];
  order_by: [Metric | Dimension, "asc" | "desc"][];
  include: { imports?: boolean; time_labels?: boolean; total_rows?: boolean };
  pagination: { limit: number; offset: number };
}

interface BasicMetrics {
  visitors: number;
  pageviews: number;
  events: number;
}

export class StatsAPIError extends InvalidInputError {}

const ROOT_KEYS = [
  "site_id",
  "metrics",
  "date_range",
  "dimensions",
  "filters",
  "order_by",
  "include",
  "pagination",
] as const;
export const FILTER_OPERATORS = ["is", "is_not", "contains", "contains_not"] as const;
export const DATE_RANGE_PRESETS = [
  "day",
  "24h",
  "7d",
  "28d",
  "30d",
  "91d",
  "month",
  "6mo",
  "12mo",
  "year",
  "all",
] as const;
export const SUPPORTED_DIMENSIONS = [
  ...Object.keys(SCALAR_DIMENSIONS),
  ...TIME_DIMENSIONS,
  ...Object.keys(VISIT_DIMENSIONS),
  "event:goal",
  "event:props:<key>",
];
export const SUPPORTED_FILTER_DIMENSIONS = [
  ...Object.keys(SCALAR_DIMENSIONS),
  ...Object.keys(VISIT_FILTER_DIMENSIONS),
  "event:goal",
] as [
  ScalarDimension | VisitFilterDimension | "event:goal",
  ...(ScalarDimension | VisitFilterDimension | "event:goal")[],
];
export const SUPPORTED_FUNNEL_FILTER_DIMENSIONS = [
  ...Object.keys(SCALAR_DIMENSIONS),
  ...Object.keys(VISIT_FILTER_DIMENSIONS),
] as [ScalarDimension | VisitFilterDimension, ...(ScalarDimension | VisitFilterDimension)[]];

export function echoValue(value: unknown): string {
  const text = typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
  return text.slice(0, 100);
}

export const PROP_KEY_RE = /^[A-Za-z0-9_.-]{1,64}$/;

/** Steps starting with "/" are pages; anything else is an event name. */
export function stepList(maxLength: number) {
  return z
    .array(z.string().trim().min(1).max(maxLength, `Steps can be at most ${maxLength} characters.`))
    .min(2)
    .max(8)
    .refine((steps) => new Set(steps).size === steps.length);
}
export const funnelSteps = stepList(2048);

function isSupportedDimension(dimension: unknown): boolean {
  return (
    typeof dimension === "string" &&
    (Object.hasOwn(SCALAR_DIMENSIONS, dimension) ||
      (TIME_DIMENSIONS as readonly string[]).includes(dimension) ||
      Object.hasOwn(VISIT_DIMENSIONS, dimension) ||
      dimension === "event:goal" ||
      /^event:props:[A-Za-z0-9_.-]{1,64}$/.test(dimension))
  );
}

function formatRangeDate(
  value: Date,
  reportingTimezone: string,
  includeMilliseconds = false,
): string {
  return dayjs(value)
    .tz(reportingTimezone)
    .format(includeMilliseconds ? "YYYY-MM-DDTHH:mm:ss.SSSZ" : "YYYY-MM-DDTHH:mm:ssZ");
}

export function parseDateRange(
  value: unknown,
  reportingTimezone: string,
): {
  input: StatsQuery["date_range"];
  start: Date;
  end: Date;
  normalized: [string, string];
} {
  const now = new Date();
  const localNow = dayjs(now).tz(reportingTimezone);
  let start: Date;
  let end = now;
  let normalizedEnd = now;
  let preserveStartMilliseconds = false;
  let preserveEndMilliseconds = false;
  if (value === "day") {
    start = localNow.startOf("day").toDate();
  } else if (value === "24h") {
    start = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  } else if (typeof value === "string" && /^(7|28|30|91)d$/.test(value)) {
    const days = Number(value.slice(0, -1));
    start = localNow
      .startOf("day")
      .subtract(days - 1, "day")
      .toDate();
  } else if (value === "month") {
    start = localNow.startOf("month").toDate();
  } else if (value === "6mo" || value === "12mo") {
    const months = Number(value.slice(0, -2));
    start = localNow.subtract(months, "month").startOf("month").toDate();
  } else if (value === "year") {
    start = localNow.startOf("year").toDate();
  } else if (value === "all") {
    start = new Date(0);
  } else if (
    Array.isArray(value) &&
    value.length === 2 &&
    value.every((part) => typeof part === "string")
  ) {
    const startIsDate = /^\d{4}-\d{2}-\d{2}$/.test(value[0]);
    const endIsDate = /^\d{4}-\d{2}-\d{2}$/.test(value[1]);
    start = startIsDate
      ? dayjs.tz(value[0], reportingTimezone).startOf("day").toDate()
      : new Date(value[0]);
    end = endIsDate
      ? dayjs.tz(value[1], reportingTimezone).add(1, "day").startOf("day").toDate()
      : new Date(value[1]);
    if (endIsDate) {
      normalizedEnd = new Date(end.getTime() - 1);
    } else {
      normalizedEnd = end;
    }
    preserveStartMilliseconds = !startIsDate && start.getUTCMilliseconds() !== 0;
    preserveEndMilliseconds = !endIsDate && end.getUTCMilliseconds() !== 0;
  } else {
    throw new StatsAPIError(
      `Unsupported date_range "${echoValue(value)}". Supported: ${DATE_RANGE_PRESETS.join(", ")}, or [start, end]`,
    );
  }
  const values = Array.isArray(value) ? value : [];
  if (
    !Number.isFinite(start.getTime()) ||
    !Number.isFinite(end.getTime()) ||
    start >= end ||
    values.some((part) => !isStrictISODate(part))
  ) {
    throw new StatsAPIError("date_range must contain valid ascending dates");
  }
  return {
    input: value as StatsQuery["date_range"],
    start,
    end,
    normalized: [
      formatRangeDate(start, reportingTimezone, preserveStartMilliseconds),
      formatRangeDate(normalizedEnd, reportingTimezone, preserveEndMilliseconds),
    ],
  };
}

function isStrictISODate(value: string): boolean {
  const match =
    /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.exec(value);
  if (!match) return false;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return (
    date.getUTCFullYear() === Number(match[1]) &&
    date.getUTCMonth() === Number(match[2]) - 1 &&
    date.getUTCDate() === Number(match[3])
  );
}

function parseQuery(
  value: unknown,
  reportingTimezone: string,
): StatsQuery & {
  start: Date;
  end: Date;
  normalizedRange: [string, string];
  reportingTimezone: string;
} {
  if (!value || typeof value !== "object")
    throw new StatsAPIError("Request body must be an object");
  const input = value as Record<string, unknown>;
  const unknownKey = Object.keys(input).find(
    (key) => !(ROOT_KEYS as readonly string[]).includes(key),
  );
  if (unknownKey !== undefined) {
    throw new StatsAPIError(
      `Unknown key "${echoValue(unknownKey)}". Allowed: ${ROOT_KEYS.join(", ")}`,
    );
  }
  if (typeof input.site_id !== "string" || !input.site_id)
    throw new StatsAPIError("site_id is required");
  if (!Array.isArray(input.metrics) || input.metrics.length === 0) {
    throw new StatsAPIError(`metrics must be a non-empty array. Supported: ${METRICS.join(", ")}`);
  }
  const badMetric = input.metrics.find((metric) => !METRICS.includes(metric as Metric));
  if (badMetric !== undefined) {
    throw new StatsAPIError(
      `Unsupported metric "${echoValue(badMetric)}". Supported: ${METRICS.join(", ")}`,
    );
  }
  if (new Set(input.metrics).size !== input.metrics.length) {
    throw new StatsAPIError("metrics must be unique");
  }
  const dimensions = input.dimensions ?? [];
  if (!Array.isArray(dimensions)) {
    throw new StatsAPIError(
      `dimensions must be an array. Supported: ${SUPPORTED_DIMENSIONS.join(", ")}`,
    );
  }
  const badDimension = dimensions.find((dimension) => !isSupportedDimension(dimension));
  if (badDimension !== undefined) {
    throw new StatsAPIError(
      `Unsupported dimension "${echoValue(badDimension)}". Supported: ${SUPPORTED_DIMENSIONS.join(", ")}`,
    );
  }
  if (new Set(dimensions).size !== dimensions.length) {
    throw new StatsAPIError("dimensions must be unique");
  }
  if (dimensions.length > 1) {
    throw new StatsAPIError(
      `At most one dimension can be queried at a time (got ${dimensions.length})`,
    );
  }
  const filters = parseStatsFilters(input.filters ?? [], { allowGoal: true });
  const metrics = input.metrics as Metric[];
  if (
    input.pagination !== undefined &&
    (!input.pagination || typeof input.pagination !== "object" || Array.isArray(input.pagination))
  ) {
    throw new StatsAPIError("pagination must be an object");
  }
  const pagination = (input.pagination ?? {}) as Record<string, unknown>;
  if (Object.keys(pagination).some((key) => !["limit", "offset"].includes(key))) {
    throw new StatsAPIError("pagination contains unknown keys");
  }
  const limit = pagination.limit === undefined ? 10_000 : Number(pagination.limit);
  const offset = pagination.offset === undefined ? 0 : Number(pagination.offset);
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 10_000 ||
    !Number.isInteger(offset) ||
    offset < 0
  ) {
    throw new StatsAPIError("pagination limit or offset is invalid");
  }
  if (
    input.include !== undefined &&
    (!input.include || typeof input.include !== "object" || Array.isArray(input.include))
  ) {
    throw new StatsAPIError("include must be an object");
  }
  const include = (input.include ?? {}) as StatsQuery["include"];
  if (Object.keys(include).some((key) => !["imports", "time_labels", "total_rows"].includes(key))) {
    throw new StatsAPIError("include contains unknown keys");
  }
  if (
    [include.imports, include.time_labels, include.total_rows].some(
      (option) => option !== undefined && typeof option !== "boolean",
    )
  ) {
    throw new StatsAPIError("include options must be booleans");
  }
  if (
    include.time_labels &&
    !dimensions.some((dimension) => TIME_DIMENSIONS.includes(dimension as TimeDimension))
  ) {
    throw new StatsAPIError("time_labels requires a time dimension");
  }
  const orderBy = (input.order_by ?? []) as StatsQuery["order_by"];
  if (!Array.isArray(orderBy)) {
    throw new StatsAPIError("order_by must be an array");
  }
  if (orderBy.length > 1) {
    throw new StatsAPIError("At most one order_by clause is supported");
  }
  const allowedOrderFields = [...metrics, ...dimensions];
  for (const item of orderBy) {
    if (!Array.isArray(item) || item.length !== 2) {
      throw new StatsAPIError("Each order_by entry must be a [field, direction] tuple");
    }
    if (!allowedOrderFields.includes(item[0])) {
      throw new StatsAPIError(
        `Unknown order_by field "${echoValue(item[0])}". Allowed: ${allowedOrderFields.join(", ")}`,
      );
    }
    if (item[1] !== "asc" && item[1] !== "desc") {
      throw new StatsAPIError(
        `Unsupported order_by direction "${echoValue(item[1])}". Supported: asc, desc`,
      );
    }
  }
  const range = parseDateRange(input.date_range, reportingTimezone);
  return {
    site_id: input.site_id,
    metrics,
    date_range: range.input,
    dimensions: dimensions as Dimension[],
    filters: filters as StatsQuery["filters"],
    order_by: orderBy,
    include,
    pagination: { limit, offset },
    start: range.start,
    end: range.end,
    normalizedRange: range.normalized,
    reportingTimezone,
  };
}

/**
 * Validates a Plausible `[operator, dimension, values]` filter list, shared by
 * /api/v1/query (allowGoal) and /api/v1/funnel (no event:goal filters).
 */
export function parseStatsFilters(
  rawFilters: unknown,
  options: { allowGoal?: boolean } = {},
): StatsFilter[] {
  const supported = options.allowGoal
    ? SUPPORTED_FILTER_DIMENSIONS
    : SUPPORTED_FUNNEL_FILTER_DIMENSIONS;
  if (!Array.isArray(rawFilters)) {
    throw new StatsAPIError("filters must be an array");
  }
  for (const filter of rawFilters) {
    if (!Array.isArray(filter) || filter.length !== 3) {
      throw new StatsAPIError("Each filter must be a [operator, dimension, values] tuple");
    }
    if (!(FILTER_OPERATORS as readonly string[]).includes(filter[0])) {
      throw new StatsAPIError(
        `Unsupported filter operator "${echoValue(filter[0])}". Supported: ${FILTER_OPERATORS.join(", ")}`,
      );
    }
    if (typeof filter[1] !== "string" || !supported.includes(filter[1])) {
      throw new StatsAPIError(
        `Unsupported filter dimension "${echoValue(filter[1])}". Supported: ${supported.join(", ")}`,
      );
    }
    if (filter[1] === "event:goal" && filter[0] !== "is") {
      throw new StatsAPIError(
        `Unsupported filter operator "${echoValue(filter[0])}" for event:goal. Supported: is`,
      );
    }
    if (
      !Array.isArray(filter[2]) ||
      filter[2].length === 0 ||
      filter[2].length > 100 ||
      filter[2].some((item: unknown) => typeof item !== "string")
    ) {
      throw new StatsAPIError("Filter values must be a non-empty array of at most 100 strings");
    }
  }
  return rawFilters as StatsFilter[];
}

/**
 * Maps a normalized StatsFilter list to Basin filters. Label values round-trip:
 * the caller's `query.filters` echo keeps "Direct / None", "(not set)" and
 * "Desktop", while the generated predicate sees '' and lowercase.
 */
export function toR2Filters(filters: StatsFilter[]): R2StatsFilter[] {
  return filters.flatMap(([operator, dimension, values]) => {
    if (dimension === "event:goal") return [];
    const field = (
      Object.hasOwn(SCALAR_DIMENSIONS, dimension)
        ? SCALAR_DIMENSIONS[dimension as ScalarDimension].filter
        : VISIT_FILTER_DIMENSIONS[dimension as VisitFilterDimension]
    ) as keyof SearchFilters;
    return [{ operator, field, values: values.map((v) => filterValue(operator, dimension, v)) }];
  });
}

function filterValue(operator: FilterOperator, dimension: string, value: string): string {
  if (operator === "is" || operator === "is_not") {
    if (
      (dimension === "visit:referrer" || dimension === "visit:source") &&
      value === "Direct / None"
    )
      return "";
    if (dimension === "visit:device") return value === "(not set)" ? "" : value.toLowerCase();
    if (NOT_SET_VISIT_DIMENSIONS.has(dimension as VisitDimension) && value === "(not set)")
      return "";
    return value;
  }
  if (dimension === "visit:device") return value.toLowerCase();
  return value;
}

function r2BreakdownOptions(
  query: StatsQuery & { start: Date; end: Date; reportingTimezone: string },
): R2BreakdownOptions {
  const dimension = query.dimensions[0];
  const isTimeDimension =
    dimension !== undefined && TIME_DIMENSIONS.includes(dimension as TimeDimension);
  const orderBy = query.order_by[0] ?? [
    isTimeDimension ? dimension : query.metrics[0],
    isTimeDimension ? "asc" : "desc",
  ];
  const [field, direction] = orderBy as [Metric | Dimension, "asc" | "desc"];
  const clause: R2OrderClause =
    field === dimension
      ? { field: "dimension", direction }
      : { field: field as R2OrderField, direction };
  return {
    orderBy: [clause],
    pagination: query.pagination,
    count: query.include.total_rows,
  };
}

export function resolveTimeDimension(
  dimension: TimeDimension,
  start: Date,
  end: Date,
): Exclude<TimeDimension, "time"> {
  if (dimension !== "time") return dimension;
  const duration = end.getTime() - start.getTime();
  if (duration <= 2 * 24 * 60 * 60 * 1000) return "time:hour";
  if (duration <= 40 * 24 * 60 * 60 * 1000) return "time:day";
  if (duration <= 52 * 7 * 24 * 60 * 60 * 1000) return "time:week";
  return "time:month";
}

function formatTimeLabel(value: string, dimension: TimeDimension, start: Date, end: Date): string {
  const resolved = resolveTimeDimension(dimension, start, end);
  if (resolved === "time:week") {
    const bucket = new Date(value.replace(" ", "T") + (value.includes("Z") ? "" : "Z"));
    const rangeStart = new Date(
      Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()),
    );
    if (bucket < rangeStart) return rangeStart.toISOString().slice(0, 10);
  }
  return resolved === "time:hour" ? value.replace("T", " ").slice(0, 19) : value.slice(0, 10);
}

export function getTimeBuckets(
  dimension: TimeDimension,
  start: Date,
  end: Date,
  reportingTimezone: string,
): SessionTimeBucket[] {
  const resolved = resolveTimeDimension(dimension, start, end);
  let cursor = dayjs(start).tz(reportingTimezone);
  if (resolved === "time:hour") cursor = cursor.startOf("hour");
  if (resolved === "time:day") cursor = cursor.startOf("day");
  if (resolved === "time:week") {
    cursor = cursor.startOf("day").subtract((cursor.day() + 6) % 7, "day");
  }
  if (resolved === "time:month") cursor = cursor.startOf("month");
  const buckets: SessionTimeBucket[] = [];
  let first = true;
  while (cursor.valueOf() < end.getTime() && buckets.length < 10_000) {
    const bucketStart = new Date(Math.max(cursor.valueOf(), start.getTime()));
    const label =
      resolved === "time:week" && first && cursor.valueOf() < start.getTime()
        ? dayjs(start).tz(reportingTimezone).format("YYYY-MM-DD")
        : resolved === "time:hour"
          ? cursor.format("YYYY-MM-DD HH:mm:ss")
          : cursor.format("YYYY-MM-DD");
    // dayjs().tz().add() on a Date-sourced instance returns the same
    // instant in this environment, so advance from the epoch millis
    // instead of chaining .add() on the tz-aware cursor.
    let next = dayjs(cursor.valueOf()).tz(reportingTimezone);
    if (resolved === "time:hour")
      next = dayjs(cursor.valueOf() + 60 * 60 * 1000).tz(reportingTimezone);
    if (resolved === "time:day") next = next.add(1, "day").startOf("day");
    if (resolved === "time:week") next = next.add(1, "week").startOf("day");
    if (resolved === "time:month") next = next.add(1, "month").startOf("month");
    buckets.push({
      label,
      start: bucketStart,
      end: new Date(Math.min(next.valueOf(), end.getTime())),
    });
    cursor = next;
    first = false;
  }
  if (cursor.valueOf() < end.getTime())
    throw new StatsAPIError("Requested time range has too many labels");
  return buckets;
}

function getTimeLabels(
  dimension: TimeDimension,
  start: Date,
  end: Date,
  reportingTimezone: string,
): string[] {
  return [
    ...new Set(getTimeBuckets(dimension, start, end, reportingTimezone).map(({ label }) => label)),
  ];
}

function metricValue(
  metric: Metric,
  basic: BasicMetrics,
  sessions?: SessionMetrics,
): number | null {
  if (metric === "visitors" || metric === "pageviews" || metric === "events") return basic[metric];
  if (!sessions) throw new StatsAPIError("R2 SQL is required for session metrics");
  if (metric === "visits") return sessions.visits;
  if (metric === "views_per_visit") return sessions.visits ? sessions.views / sessions.visits : 0;
  if (metric === "bounce_rate")
    return sessions.visits ? (sessions.bounces / sessions.visits) * 100 : 0;
  return sessions.averageVisitDuration === null ? 0 : Math.round(sessions.averageVisitDuration);
}

function formatRevenue(value: number, currency: string) {
  const rounded = Math.round(value * 100) / 100;
  return {
    value: rounded,
    currency,
    short: new Intl.NumberFormat("en", {
      style: "currency",
      currency,
      notation: "compact",
      maximumFractionDigits: 1,
    }).format(rounded),
    long: new Intl.NumberFormat("en", { style: "currency", currency }).format(rounded),
  };
}

const NO_REVENUE_GOALS = {
  code: "no_revenue_goals_matching",
  warning: "Revenue metrics are null as there are no matching revenue goals.",
};
const NO_SINGLE_CURRENCY = {
  code: "no_single_revenue_currency",
  warning:
    "Revenue metrics are null as there are multiple currencies for the selected event:goals.",
};
const REVENUE_METRICS = ["total_revenue", "average_revenue"] as const;
type RevenueMetric = (typeof REVENUE_METRICS)[number];
type RevenueValue = ReturnType<typeof formatRevenue>;
type MetricValue = number | RevenueValue | null;

function isRevenueMetric(metric: string): metric is RevenueMetric {
  return REVENUE_METRICS.includes(metric as RevenueMetric);
}

function revenueWarnings(requested: RevenueMetric[], warning: { code: string; warning: string }) {
  return Object.fromEntries(requested.map((m) => [m, warning]));
}

/** The revenue goals in scope, the single currency when there is one, and
 *  the warnings to attach when there are none or several. */
function resolveRevenue(goals: Goal[], requested: RevenueMetric[]) {
  const revenueGoals = goals.filter((goal) => goal.currency);
  const currencies = new Set(revenueGoals.map((goal) => goal.currency as string));
  let currency: string | null = null;
  let warnings: Record<string, { code: string; warning: string }> = {};
  if (revenueGoals.length === 0) {
    warnings = revenueWarnings(requested, NO_REVENUE_GOALS);
  } else if (currencies.size !== 1) {
    warnings = revenueWarnings(requested, NO_SINGLE_CURRENCY);
  } else {
    currency = [...currencies][0];
  }
  return { revenueGoals, currency, warnings };
}

function revenueMetricValue(
  metric: Metric,
  rev: { total: number; count: number } | null,
  currency: string | null,
): MetricValue {
  if (!rev || !currency) return null;
  const value = metric === "total_revenue" ? rev.total : rev.count > 0 ? rev.total / rev.count : 0;
  return formatRevenue(value, currency);
}

export async function executeStatsQuery(
  sessions: R2SQLAPI | undefined,
  input: unknown,
  reportingTimezone = "Etc/UTC",
  goals: Goal[] = [],
  storageSiteId: string,
) {
  const query = parseQuery(input, reportingTimezone);
  if (!sessions) throw new StatsAPIError("Basin SQL is not configured");
  const r2SiteId = storageSiteId;

  const goalDimension = query.dimensions[0] === "event:goal";
  const goalFilter = query.filters?.find((f) => f[1] === "event:goal");
  const rowFilters = (query.filters ?? []).filter((f) => f[1] !== "event:goal") as StatsFilter[];
  if (goalDimension || goalFilter) {
    const names = new Set(goals.map((goal) => goal.name));
    const wanted = goalFilter ? (goalFilter[2] as string[]) : null;
    if (wanted) {
      for (const name of wanted) {
        if (!names.has(name)) throw new StatsAPIError(`Unknown goal: ${name}`);
      }
    }
    const selected = wanted ? goals.filter((g) => wanted.includes(g.name)) : goals;
    const revenueRequested = query.metrics.filter(isRevenueMetric);
    const allowed = goalDimension
      ? ["visitors", "events", "conversion_rate", ...REVENUE_METRICS]
      : ["conversion_rate", "visitors", "events", ...REVENUE_METRICS];
    if (query.metrics.some((m) => !allowed.includes(m))) {
      throw new StatsAPIError(
        goalDimension
          ? "event:goal supports only visitors, events and conversion_rate"
          : "goal-filtered queries support only conversion_rate, visitors and events",
      );
    }
    const result = await sessions.getGoalBreakdown(
      r2SiteId,
      query.start,
      query.end,
      toR2Filters(rowFilters),
      selected,
    );
    const {
      revenueGoals,
      currency: aggregateCurrency,
      warnings: aggregateWarnings,
    } = resolveRevenue(selected, revenueRequested);
    const metricWarnings = goalDimension
      ? revenueGoals.length === 0
        ? revenueWarnings(revenueRequested, NO_REVENUE_GOALS)
        : {}
      : aggregateWarnings;
    let results;
    if (goalDimension) {
      results = selected
        .map((goal, i) => ({
          name: goal.name,
          currency: goal.currency,
          uniques: result.goals[i]?.uniques ?? 0,
          total: result.goals[i]?.total ?? 0,
          revenue: result.goals[i]?.revenue ?? null,
        }))
        .filter((g) => g.uniques > 0)
        .map((g) => ({
          dimensions: [g.name],
          metrics: query.metrics.map((m) =>
            m === "visitors"
              ? g.uniques
              : m === "events"
                ? g.total
                : m === "conversion_rate"
                  ? Math.round((g.uniques / (result.visitors || 1)) * 100 * 100) / 100
                  : revenueMetricValue(m, g.revenue, g.currency),
          ),
        }));
    } else {
      const total = result.goals.reduce((acc, g) => acc + g.total, 0);
      results = [
        {
          dimensions: [] as string[],
          metrics: query.metrics.map((m) =>
            m === "conversion_rate"
              ? Math.round((result.anyUniques / (result.visitors || 1)) * 100 * 100) / 100
              : m === "visitors"
                ? result.anyUniques
                : m === "events"
                  ? total
                  : revenueMetricValue(m, result.anyRevenue, aggregateCurrency),
          ),
        },
      ];
    }
    const orderBy = query.order_by[0] ?? ["visitors", "desc"];
    const fieldIndex = query.metrics.indexOf(orderBy[0] as Metric);
    const orderByRevenue = isRevenueMetric(orderBy[0] as string);
    const sortKey = (value: MetricValue | string | undefined): number | string | null =>
      orderByRevenue ? ((value as RevenueValue | null)?.value ?? null) : (value as number | null);
    results.sort((a, b) => {
      const left = sortKey(fieldIndex >= 0 ? a.metrics[fieldIndex] : a.dimensions[0]);
      const right = sortKey(fieldIndex >= 0 ? b.metrics[fieldIndex] : b.dimensions[0]);
      if (left === null && right !== null) return 1;
      if (left !== null && right === null) return -1;
      const comparison = left === right ? 0 : (left ?? 0) < (right ?? 0) ? -1 : 1;
      if (comparison !== 0) return orderBy[1] === "asc" ? comparison : -comparison;
      const ld = String(a.dimensions[0] || "");
      const rd = String(b.dimensions[0] || "");
      return ld === rd ? 0 : ld < rd ? -1 : 1;
    });
    const totalRows = results.length;
    results = results.slice(
      query.pagination.offset,
      query.pagination.offset + query.pagination.limit,
    );
    const meta: {
      total_rows?: number;
      imports_included?: boolean;
      metric_warnings?: Record<string, { code: string; warning: string }>;
    } = {};
    if (query.include.imports) meta.imports_included = false;
    if (query.include.total_rows) meta.total_rows = totalRows;
    if (Object.keys(metricWarnings).length) meta.metric_warnings = metricWarnings;
    return {
      results,
      meta,
      query: {
        site_id: query.site_id,
        metrics: query.metrics,
        date_range: query.normalizedRange,
        filters: query.filters,
        dimensions: query.dimensions,
        order_by: query.order_by.length ? query.order_by : [orderBy],
        include: query.include,
        pagination: query.pagination,
      },
    };
  }
  const revenueOnly = query.metrics.filter(isRevenueMetric);
  if (revenueOnly.length && query.dimensions[0] !== undefined) {
    throw new StatsAPIError(
      `${revenueOnly.join("/")} require no dimension or the event:goal dimension`,
    );
  }
  if (query.metrics.includes("conversion_rate")) {
    throw new StatsAPIError("conversion_rate requires an event:goal filter or dimension");
  }
  const visitDimension =
    query.dimensions[0] !== undefined && Object.hasOwn(VISIT_DIMENSIONS, query.dimensions[0]);
  const needsSessions =
    visitDimension ||
    query.metrics.some((metric) => !["visitors", "pageviews", "events"].includes(metric));
  if (needsSessions && !sessions) throw new StatsAPIError("R2 SQL is required for session metrics");
  const dimension = query.dimensions[0];
  if (visitDimension && query.metrics.includes("events")) {
    throw new StatsAPIError(`events is not supported with ${dimension}`);
  }
  if (needsSessions && dimension === "event:name") {
    throw new StatsAPIError("event:name does not support session metrics");
  }
  if (needsSessions && dimension === "event:hostname") {
    throw new StatsAPIError("event:hostname requires event:page when querying session metrics");
  }
  if (
    dimension?.startsWith("event:props:") &&
    !query.filters?.some(
      (f) => f[0] === "is" && f[1] === "event:name" && Array.isArray(f[2]) && f[2].length === 1,
    )
  ) {
    throw new StatsAPIError(
      "event:props breakdown requires an event:name is-filter naming exactly one event",
    );
  }
  const resolvedDimension =
    dimension && TIME_DIMENSIONS.includes(dimension as TimeDimension)
      ? resolveTimeDimension(dimension as TimeDimension, query.start, query.end)
      : dimension && Object.hasOwn(VISIT_DIMENSIONS, dimension)
        ? VISIT_DIMENSIONS[dimension as VisitDimension]
        : dimension;
  const timeBuckets =
    sessions && resolvedDimension?.startsWith("time:")
      ? getTimeBuckets(
          resolvedDimension as TimeDimension,
          query.start,
          query.end,
          reportingTimezone,
        )
      : undefined;
  if (needsSessions && timeBuckets && timeBuckets.length > 500) {
    throw new StatsAPIError("R2 SQL session time dimensions support at most 500 buckets");
  }
  const sessionMetrics =
    needsSessions && !dimension
      ? await sessions!.getSessionMetrics(
          r2SiteId,
          query.start,
          query.end,
          toR2Filters(query.filters),
        )
      : undefined;
  const sessionBreakdown =
    needsSessions && dimension
      ? await sessions!.getSessionBreakdown(
          r2SiteId,
          query.start,
          query.end,
          toR2Filters(query.filters),
          resolvedDimension as SessionDimension,
          timeBuckets,
          r2BreakdownOptions(query),
        )
      : undefined;
  let basicResult: {
    rows: Array<{ dimension?: string; sessionMetrics?: SessionMetrics } & BasicMetrics>;
    totalRows: number;
    serverPaged?: boolean;
  };
  if (sessionBreakdown) {
    basicResult = {
      rows: sessionBreakdown.rows.map((row) => ({
        ...row,
        dimension: resolvedDimension?.startsWith("time:")
          ? formatTimeLabel(
              row.dimension,
              resolvedDimension as TimeDimension,
              query.start,
              query.end,
            )
          : row.dimension,
        pageviews: row.views,
        sessionMetrics: row,
      })),
      totalRows: sessionBreakdown.totalRows ?? sessionBreakdown.rows.length,
      serverPaged: true,
    };
  } else if (sessionMetrics) {
    basicResult = {
      rows: [
        {
          visitors: sessionMetrics.visitors,
          pageviews: sessionMetrics.views,
          events: sessionMetrics.events,
        },
      ],
      totalRows: 1,
    };
  } else if (sessions) {
    const breakdown = await sessions.getBasicMetrics(
      r2SiteId,
      query.start,
      query.end,
      toR2Filters(query.filters),
      resolvedDimension as SessionDimension | undefined,
      timeBuckets,
      r2BreakdownOptions(query),
    );
    basicResult = {
      rows: breakdown.rows.map((row) => ({
        ...row,
        pageviews: row.views,
        dimension:
          row.dimension && resolvedDimension?.startsWith("time:")
            ? formatTimeLabel(
                row.dimension,
                resolvedDimension as TimeDimension,
                query.start,
                query.end,
              )
            : row.dimension,
      })),
      totalRows: breakdown.totalRows ?? breakdown.rows.length,
      serverPaged: Boolean(resolvedDimension),
    };
  } else {
    throw new StatsAPIError("Basin SQL is not configured");
  }
  // Per Plausible's docs, revenue metrics without an event:goal filter or
  // dimension are null with a warning — no goal query runs at all.
  const revenueNoContext = revenueOnly.length > 0 && query.dimensions.length === 0;
  const noContextWarnings = revenueNoContext ? revenueWarnings(revenueOnly, NO_REVENUE_GOALS) : {};
  const basicRows = basicResult.rows;
  let results = basicRows.map((row) => {
    const rowSessionMetrics =
      "sessionMetrics" in row ? (row.sessionMetrics as SessionMetrics) : sessionMetrics;
    return {
      dimensions: query.dimensions.length
        ? [
            visitDimension
              ? formatVisitDimensionValue(dimension as VisitDimension, row.dimension || "")
              : row.dimension || "",
          ]
        : [],
      metrics: query.metrics.map((metric) => {
        if (REVENUE_METRICS.includes(metric as (typeof REVENUE_METRICS)[number])) {
          return null;
        }
        return metricValue(metric, row, rowSessionMetrics);
      }),
    };
  });
  const timeDimension = query.dimensions.find((dimension) =>
    TIME_DIMENSIONS.includes(dimension as TimeDimension),
  ) as TimeDimension | undefined;
  const orderBy = query.order_by[0] ?? [
    timeDimension || query.metrics[0],
    timeDimension ? "asc" : "desc",
  ];
  if (!basicResult.serverPaged) {
    const fieldIndex = query.metrics.indexOf(orderBy[0] as Metric);
    results.sort((a, b) => {
      const left = fieldIndex >= 0 ? a.metrics[fieldIndex] : a.dimensions[0];
      const right = fieldIndex >= 0 ? b.metrics[fieldIndex] : b.dimensions[0];
      const comparison = left === right ? 0 : (left ?? 0) < (right ?? 0) ? -1 : 1;
      if (comparison !== 0) return orderBy[1] === "asc" ? comparison : -comparison;
      const leftDimension = String(a.dimensions[0] || "");
      const rightDimension = String(b.dimensions[0] || "");
      return leftDimension === rightDimension ? 0 : leftDimension < rightDimension ? -1 : 1;
    });
    results = results.slice(
      query.pagination.offset,
      query.pagination.offset + query.pagination.limit,
    );
  }
  const meta: {
    total_rows?: number;
    time_labels?: string[];
    imports_included?: boolean;
    metric_warnings?: Record<string, { code: string; warning: string }>;
  } = {};
  if (query.include.imports) meta.imports_included = false;
  if (query.include.total_rows) meta.total_rows = basicResult.totalRows;
  if (Object.keys(noContextWarnings).length) {
    meta.metric_warnings = noContextWarnings;
  }
  if (query.include.time_labels && timeDimension) {
    meta.time_labels = getTimeLabels(
      timeDimension,
      query.start,
      query.end,
      query.reportingTimezone,
    );
  }
  const normalizedOrderBy = query.order_by.length ? query.order_by : [orderBy];
  return {
    results,
    meta,
    query: {
      site_id: query.site_id,
      metrics: query.metrics,
      date_range: query.normalizedRange,
      filters: query.filters,
      dimensions: query.dimensions.map((dimension) =>
        dimension === "time" ? resolveTimeDimension(dimension, query.start, query.end) : dimension,
      ),
      order_by: normalizedOrderBy.map(([field, direction]) => [
        field === "time" ? resolveTimeDimension("time", query.start, query.end) : field,
        direction,
      ]),
      include: query.include,
      pagination: query.pagination,
    },
  };
}
