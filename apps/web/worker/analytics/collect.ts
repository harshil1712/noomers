import UAParserDefault, { IDevice } from "ua-parser-js";

// CJS/ESM interop: under workerd the UMD bundle surfaces the parser on the
// default export (or nested under `.UAParser`); node resolves the named
// export directly.
const UAParser =
  (UAParserDefault as unknown as { UAParser?: typeof UAParserDefault }).UAParser ?? UAParserDefault;
import { isDatacenterAsn, lacksChromeClientHints, shouldDropBot } from "./bot";
import { shouldDropForeignHost } from "./hostname";
import { shouldDropByFilters } from "../../src/lib/collection-filters";
import { hasServerEventsToken } from "./server-token";
import { maskBrowserVersion } from "../lib/utils";
import { getDailyVisitorSalt } from "./visitor-salt";
import {
  SitesRepository,
  type SiteCollectionStatus,
  type SiteIdentityMode,
} from "../sites/repository";

export interface SiteEventsStub {
  record(event: DurableEvent): Promise<void>;
  realtime(): Promise<import("./site-events").RealtimeStats>;
  purge(): Promise<void>;
}
export interface SiteEventsNamespace {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): SiteEventsStub;
}

export type CollectEnv = Partial<
  Pick<Env, "DB" | "SITE_EVENTS" | "EVENT_STREAM" | "SERVER_EVENTS_TOKEN" | "COLLECT_RATE_LIMIT">
>;

/** Optional per-site collection gate, consulted after the site resolves but
 * before any event is written. Returning false denies collection; throwing is
 * fail-closed. When unset, collection proceeds as usual.
 * `onIngestFailure` registers one cleanup for an admitted event. It runs only
 * before storage confirms ingestion (the pipeline, or realtime alone in local
 * development). A gate that denies or throws owns its own cleanup. */
export type CollectionGate = (site: {
  siteKey: string;
  ownerId: string | null;
  eventType: NormalizedEvent["eventType"];
  /** Register a single cleanup for an admitted event that never reaches storage. */
  onIngestFailure: (release: () => Promise<void>) => void;
}) => Promise<boolean>;

export async function getSiteCollectionStatus(
  env: CollectEnv,
  siteId: string,
  mode: SiteIdentityMode = "domain",
): Promise<SiteCollectionStatus | { status: "error" }> {
  if (!env.DB) return { status: "error" };
  try {
    return await new SitesRepository(env.DB, mode).collectionStatus(siteId);
  } catch (error) {
    console.error(
      JSON.stringify({
        message: "site collection status lookup failed",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    return { status: "error" };
  }
}

export function collectionStatusResponse(
  status: Exclude<SiteCollectionStatus, { status: "active" }> | { status: "error" },
  headers?: HeadersInit,
): Response {
  switch (status.status) {
    case "deleted":
      return new Response("Site deleted", { status: 410, headers });
    case "unknown":
      return new Response("Site not found", { status: 404, headers });
    default:
      return new Response("Site registry unavailable", { status: 503, headers });
  }
}

// Cookieless visitor/session tracking
// Uses the approach described here: https://notes.normally.com/cookieless-unique-visitor-counts/

function getMidnightDate(): Date {
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  return midnight;
}

function getNextLastModifiedDate(current: Date | null): Date {
  // in case date is an 'Invalid Date'
  if (current && isNaN(current.getTime())) {
    current = null;
  }

  const midnight = getMidnightDate();

  // check if new day, if it is then set to midnight
  let next = current ? current : midnight;
  next = midnight.getTime() - next.getTime() > 0 ? midnight : next;

  // Next seconds value is the current seconds value + 1, capped at 3
  const currentSeconds = next.getSeconds();
  next.setSeconds(Math.min(3, currentSeconds + 1));

  return next;
}

/**
 * Checks if the request indicates a new visitor based on the If-Modified-Since header.
 * Mimics browser caching behavior for cookieless tracking.
 * @param ifModifiedSince The value of the If-Modified-Since header.
 * @returns Object containing `newVisitor` boolean.
 */
function checkVisitorSession(ifModifiedSince: string | null): {
  newVisitor: boolean;
} {
  let newVisitor = true;

  if (ifModifiedSince) {
    // check today is a new day vs ifModifiedSince
    const today = new Date();
    const ifModifiedSinceDate = new Date(ifModifiedSince);
    if (
      today.getFullYear() === ifModifiedSinceDate.getFullYear() &&
      today.getMonth() === ifModifiedSinceDate.getMonth() &&
      today.getDate() === ifModifiedSinceDate.getDate()
    ) {
      // if ifModifiedSince is today, this is not a new visitor
      newVisitor = false;
    }
  }

  return { newVisitor };
}

/**
 * Handles cache-related headers (If-Modified-Since, Last-Modified) to determine
 * visitor status based on hit count for cookieless tracking.
 *
 * @param ifModifiedSince The value of the If-Modified-Since header from the request.
 * @returns An object containing:
 *  - `hits`: Number indicating the count of hits within the current session.
 *  - `nextLastModifiedDate`: The Date object to be set in the Last-Modified response header.
 */
export function handleCacheHeaders(ifModifiedSince: string | null): {
  hits: number;
  nextLastModifiedDate: Date;
} {
  const { newVisitor } = checkVisitorSession(ifModifiedSince);
  const nextLastModifiedDate = getNextLastModifiedDate(
    ifModifiedSince ? new Date(ifModifiedSince) : null,
  );

  // Calculate hits from the seconds component of the date
  // If it's a new day or first visit, hits will be 1
  // Otherwise, it's based on the seconds value, but capped at 3
  // 1 - first visit
  // 2 - anti bounce
  // 3 - regular page view (3+ hits)
  let hits = newVisitor ? 1 : nextLastModifiedDate.getSeconds();

  // Cap the hit count at 3 to avoid exposing exact hit counts publicly
  if (hits > 3) {
    hits = 3;
  }

  return {
    hits,
    nextLastModifiedDate,
  };
}

function extractParamsFromQueryString(requestUrl: string): {
  [key: string]: string;
} {
  const url = new URL(requestUrl);
  const queryString = url.search.slice(1).split("&");

  const params: { [key: string]: string } = {};

  queryString.forEach((item) => {
    const kv = item.split("=");
    if (kv[0]) params[kv[0]] = decodeURIComponent(kv[1]);
  });
  return params;
}

function extractParams(value: string): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(value));
}

function getDeviceTypeFromDevice(device: IDevice): string {
  // see: https://github.com/faisalman/ua-parser-js/issues/182
  return device.type === undefined ? "desktop" : device.type;
}

const MAX_EVENT_NAME_LENGTH = 64;
const MAX_EVENT_PROPERTIES_LENGTH = 2048;
const MAX_REVENUE_AMOUNT_LENGTH = 32;
const MAX_COLLECT_BODY_BYTES = 32 * 1024;
const MIN_ENGAGEMENT_TIME_MS = 1000;
const MAX_ENGAGEMENT_TIME_MS = 30 * 24 * 60 * 60 * 1000;

export interface DurableEvent {
  schema_version: 2;
  event_id: string;
  received_at: string;
  site_id: string;
  event_type: "pageview" | "custom" | "engagement";
  event_name: string;
  event_properties: string;
  url: string;
  hostname: string;
  pathname: string;
  referrer: string;
  interactive: boolean;
  revenue_amount: string;
  revenue_currency: string;
  engagement_time: number;
  scroll_depth: number;
  country: string;
  region: string;
  city: string;
  browser: string;
  browser_version: string;
  operating_system: string;
  operating_system_version: string;
  device_type: string;
  device_model: string;
  utm_source: string;
  utm_medium: string;
  utm_campaign: string;
  utm_term: string;
  utm_content: string;
  visitor_id: string;
}

export interface NormalizedEvent {
  eventId: string;
  receivedAt: string;
  siteId: string;
  eventType: "pageview" | "custom" | "engagement";
  eventName: string;
  eventProperties: string;
  url: string;
  host: string;
  path: string;
  referrer: string;
  interactive: boolean;
  revenueAmount: string;
  revenueCurrency: string;
  engagementTime: number;
  scrollDepth: number;
  country: string;
  region: string;
  city: string;
  userAgent: string;
  browserName: string;
  browserVersion: string;
  operatingSystem: string;
  operatingSystemVersion: string;
  deviceModel: string;
  deviceType: string;
  utmSource: string;
  utmMedium: string;
  utmCampaign: string;
  utmTerm: string;
  utmContent: string;
  visitorId: string;
}

export interface EventInput {
  siteId: string;
  eventType: NormalizedEvent["eventType"];
  eventName: string;
  eventProperties?: string;
  url?: string;
  host?: string;
  path?: string;
  referrer?: string;
  interactive?: boolean;
  revenueAmount?: string;
  revenueCurrency?: string;
  engagementTime?: number;
  scrollDepth?: number;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmTerm?: string;
  utmContent?: string;
  suppliedIp?: string;
}

export async function readCollectBody(
  request: Request,
  maxBytes = MAX_COLLECT_BODY_BYTES,
): Promise<string | null> {
  const contentLength = Number(request.headers.get("content-length"));
  if (contentLength > maxBytes) return null;
  if (!request.body) return "";

  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let body = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return null;
    }
    body += decoder.decode(value, { stream: true });
  }
  return body + decoder.decode();
}

async function getDailyVisitorId(
  request: Request,
  salt: string,
  day: string,
  siteId: string,
  hostname: string,
  userAgent: string,
  suppliedIp?: string,
): Promise<string> {
  const ip = suppliedIp || request.headers.get("cf-connecting-ip");
  if (!ip || !salt) return "";

  // A leading www. is stripped so www.example.com and example.com are one
  // visitor; the stored hostname is unaffected. Other subdomains stay distinct.
  const input = new TextEncoder().encode(
    `${salt}:${day}:${siteId}:${hostname.replace(/^www\./, "")}:${ip}:${userAgent}`,
  );
  const digest = await crypto.subtle.digest("SHA-256", input);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Drop self-referrals: a referrer whose host matches the event host is
 * navigation-internal, matching Plausible's behaviour. */
export function stripSelfReferrer(referrer: string, host: string): string {
  if (!referrer || !host) return referrer;
  try {
    const refHost = new URL(referrer).hostname.replace(/^www\./, "");
    const evHost = host.replace(/^www\./, "");
    return refHost === evHost ? "" : referrer;
  } catch {
    return referrer;
  }
}

export async function normalizeEvent(
  request: Request,
  input: EventInput,
  visitorSalt: string,
  utcDay: string,
  extra: Record<string, string> = {},
): Promise<NormalizedEvent> {
  const userAgent = request.headers.get("user-agent") || "";
  const parsedUserAgent = new UAParser(userAgent);
  const browser = parsedUserAgent.getBrowser();
  const operatingSystem = parsedUserAgent.getOS();
  const device = parsedUserAgent.getDevice();
  const visitorId = await getDailyVisitorId(
    request,
    visitorSalt,
    utcDay,
    input.siteId,
    input.host || "",
    userAgent,
    input.suppliedIp,
  );

  return {
    eventId: crypto.randomUUID(),
    receivedAt: new Date().toISOString(),
    siteId: input.siteId,
    eventType: input.eventType,
    eventName: input.eventName,
    eventProperties: input.eventProperties || "",
    url: input.url || "",
    host: input.host || "",
    path: input.path || "",
    referrer: stripSelfReferrer(input.referrer || "", input.host || ""),
    interactive: input.interactive !== false,
    revenueAmount: input.revenueAmount || "",
    revenueCurrency: input.revenueCurrency || "",
    engagementTime: input.engagementTime || 0,
    scrollDepth: input.scrollDepth || 0,
    country: typeof extra.country === "string" ? extra.country : "",
    region: typeof extra.region === "string" ? extra.region : "",
    city: typeof extra.city === "string" ? extra.city : "",
    userAgent,
    browserName: browser.name || "",
    browserVersion: maskBrowserVersion(browser.version) || "",
    operatingSystem: operatingSystem.name || "",
    operatingSystemVersion: operatingSystem.version || "",
    deviceModel: device.model || "",
    deviceType: getDeviceTypeFromDevice(device),
    utmSource: input.utmSource || "",
    utmMedium: input.utmMedium || "",
    utmCampaign: input.utmCampaign || "",
    utmTerm: input.utmTerm || "",
    utmContent: input.utmContent || "",
    visitorId,
  };
}

export async function recordNormalizedEvent(
  env: CollectEnv,
  event: NormalizedEvent,
  onIngested?: () => void,
): Promise<void> {
  const durableEvent: DurableEvent = {
    schema_version: 2,
    event_id: event.eventId,
    received_at: event.receivedAt,
    site_id: event.siteId,
    event_type: event.eventType,
    event_name: event.eventName,
    event_properties: event.eventProperties,
    url: event.url,
    hostname: event.host,
    pathname: event.path,
    referrer: event.referrer,
    interactive: event.interactive,
    revenue_amount: event.revenueAmount,
    revenue_currency: event.revenueCurrency,
    engagement_time: event.engagementTime,
    scroll_depth: event.scrollDepth,
    country: event.country,
    region: event.region,
    city: event.city,
    browser: event.browserName,
    browser_version: event.browserVersion,
    operating_system: event.operatingSystem,
    operating_system_version: event.operatingSystemVersion,
    device_type: event.deviceType,
    device_model: event.deviceModel,
    utm_source: event.utmSource,
    utm_medium: event.utmMedium,
    utm_campaign: event.utmCampaign,
    utm_term: event.utmTerm,
    utm_content: event.utmContent,
    visitor_id: event.visitorId,
  };

  if (!env.SITE_EVENTS) {
    throw new Error("SITE_EVENTS binding is not configured");
  }
  const namespace = env.SITE_EVENTS as unknown as SiteEventsNamespace;
  // Pipelines confirms ingest on send() resolution; only then does the DO
  // keep the event for realtime, so realtime never counts an event that never
  // reached history. Awaited — either failing is fail-closed 500.
  if (env.EVENT_STREAM) {
    const record = durableEvent as unknown as import("cloudflare:pipelines").PipelineRecord;
    const delays = [200, 600];
    for (let attempt = 0; ; attempt++) {
      try {
        await env.EVENT_STREAM.send([record]);
        break;
      } catch (error) {
        const baseDelay = delays[attempt];
        if (baseDelay === undefined) throw error;
        const delay = Math.round(baseDelay * (0.8 + Math.random() * 0.4));
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
    // Ingestion is confirmed — a later realtime failure must not undo it.
    onIngested?.();
  }
  await namespace.get(namespace.idFromName(event.siteId)).record(durableEvent);
}

const TRACKING_PIXEL_GIF = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

function encodeTrackingPixel(): ArrayBuffer {
  const gifData = atob(TRACKING_PIXEL_GIF);
  const buffer = new ArrayBuffer(gifData.length);
  const view = new Uint8Array(buffer);
  for (let i = 0; i < gifData.length; i++) {
    view[i] = gifData.charCodeAt(i);
  }
  return buffer;
}

const TRACKING_PIXEL_BUFFER = encodeTrackingPixel();

// The native tracker sends `h` as a full origin; older snippets/tests send the
// bare host. Store the hostname so `event:hostname` matches the Plausible path.
function pageHost(h = ""): string {
  try {
    return new URL(h.includes("://") ? h.trim() : `https://${h.trim()}`).hostname;
  } catch {
    return "";
  }
}

function trackingPixelResponse({
  dropped,
  nextLastModifiedDate,
}: {
  dropped?: string;
  nextLastModifiedDate?: Date;
} = {}): Response {
  const headers: HeadersInit = {
    "Content-Type": "image/gif",
    Expires: "Mon, 01 Jan 1990 00:00:00 GMT",
    "Cache-Control": "no-cache",
    Pragma: "no-cache",
    Tk: "N",
  };

  if (dropped) {
    headers["x-noomers-dropped"] = dropped;
    headers["Access-Control-Expose-Headers"] = "x-noomers-dropped";
  }

  if (nextLastModifiedDate) {
    headers["Last-Modified"] = nextLastModifiedDate.toUTCString();
  }

  return new Response(TRACKING_PIXEL_BUFFER, { headers, status: 200 });
}

// Revenue is stored as the raw amount string plus an uppercase ISO-4217
// currency — reporting only counts events whose currency matches the goal.
function parseRevenue(params: Record<string, string>): {
  amount?: string;
  currency?: string;
  error?: string;
} {
  const amount = params.ra;
  const currency = params.rc;
  if (amount === undefined && currency === undefined) return {};
  if (
    amount === undefined ||
    currency === undefined ||
    amount.trim() === "" ||
    amount.length > MAX_REVENUE_AMOUNT_LENGTH ||
    !Number.isFinite(Number(amount))
  ) {
    return { error: "Invalid revenue" };
  }
  const normalizedCurrency = currency.toUpperCase();
  if (!/^[A-Z]{3}$/.test(normalizedCurrency)) {
    return { error: "Invalid revenue" };
  }
  return { amount, currency: normalizedCurrency };
}

function parseEvent(params: Record<string, string>): {
  eventName?: string;
  eventProperties?: string;
  revenueAmount?: string;
  revenueCurrency?: string;
  error?: string;
} {
  if (!Object.hasOwn(params, "en")) {
    if (Object.hasOwn(params, "ep")) {
      return { error: "Event properties require an event name" };
    }
    if (params.ra !== undefined || params.rc !== undefined) {
      return { error: "Revenue requires an event name" };
    }
    return {};
  }

  const eventName = params.en.trim();
  if (!eventName || eventName.length > MAX_EVENT_NAME_LENGTH) {
    return { error: "Invalid event name" };
  }

  const revenue = parseRevenue(params);
  if (revenue.error) return { error: revenue.error };

  if (!params.ep) {
    return {
      eventName,
      revenueAmount: revenue.amount,
      revenueCurrency: revenue.currency,
    };
  }
  if (params.ep.length > MAX_EVENT_PROPERTIES_LENGTH) {
    return { error: "Event properties are too large" };
  }

  try {
    const properties = JSON.parse(params.ep);
    if (
      properties === null ||
      Array.isArray(properties) ||
      typeof properties !== "object" ||
      Object.values(properties).some(
        (value) => !["string", "number", "boolean"].includes(typeof value),
      )
    ) {
      return { error: "Invalid event properties" };
    }
    return {
      eventName,
      eventProperties: JSON.stringify(properties),
      revenueAmount: revenue.amount,
      revenueCurrency: revenue.currency,
    };
  } catch {
    return { error: "Invalid event properties" };
  }
}

function parseEngagement(
  params: Record<string, string>,
  method: string,
): {
  engagementTime?: number;
  scrollDepth?: number;
  error?: string;
} {
  if (params.et === undefined) {
    return {};
  }

  if (params.et !== "engagement") {
    return { error: "Invalid event type" };
  }

  if (method !== "POST") {
    return { error: "Engagement events must use POST" };
  }

  // Native engagement events do not support a custom event name. A request
  // with custom event name "engagement" remains a custom event only when et
  // is absent and neither e nor sd is present.
  if (
    params.en !== undefined ||
    params.ep !== undefined ||
    params.ht !== undefined ||
    params.ra !== undefined ||
    params.rc !== undefined
  ) {
    return { error: "Invalid engagement parameters" };
  }

  // Native engagement requires an explicit engagement time. Duration events
  // use e>=1000; scroll-only events must explicitly use e=0 with sd 1..100.
  if (params.e === undefined) {
    return { error: "Invalid engagement parameters" };
  }

  if (!isUnsignedDecimalString(params.e)) {
    return { error: "Invalid engagement time" };
  }

  const engagementTime = Number(params.e);
  const hasSd = params.sd !== undefined;

  if (hasSd && !isUnsignedDecimalString(params.sd)) {
    return { error: "Invalid scroll depth" };
  }
  const scrollDepth = hasSd ? Number(params.sd) : 0;

  if (
    !Number.isInteger(engagementTime) ||
    engagementTime < 0 ||
    engagementTime > MAX_ENGAGEMENT_TIME_MS
  ) {
    return { error: "Invalid engagement time" };
  }

  // Positive engagement time must meet the 1s floor; e=0 is reserved for
  // scroll-only events paired with sd 1..100.
  if (engagementTime > 0 && engagementTime < MIN_ENGAGEMENT_TIME_MS) {
    return { error: "Invalid engagement time" };
  }

  if (hasSd) {
    if (!Number.isInteger(scrollDepth) || scrollDepth < 0 || scrollDepth > 100) {
      return { error: "Invalid scroll depth" };
    }
  }

  // e=0 is valid only when a meaningful scroll depth is present.
  if (engagementTime === 0 && (!hasSd || scrollDepth < 1)) {
    return { error: "Invalid engagement parameters" };
  }

  return { engagementTime, scrollDepth };
}

function isUnsignedDecimalString(value: string): boolean {
  return /^[0-9]+$/.test(value);
}

export async function collectRequestHandler(
  request: Request,
  env: CollectEnv,
  extra: Record<string, string> = {}, // extra request properties (i.e. Cloudflare properties)
  mode: SiteIdentityMode = "domain",
  collectionGate?: CollectionGate,
) {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Max-Age": "86400",
      },
    });
  }
  if (request.method !== "GET" && request.method !== "POST") {
    return new Response(null, {
      status: 405,
      headers: { Allow: "GET, POST, OPTIONS", "Access-Control-Allow-Origin": "*" },
    });
  }
  const body = request.method === "POST" ? await readCollectBody(request) : "";
  if (body === null) {
    return new Response("Request body is too large", { status: 413 });
  }
  const queryParams = extractParamsFromQueryString(request.url);
  const params =
    request.method === "POST" ? { ...queryParams, ...extractParams(body) } : queryParams;

  const siteId = params.sid;
  if (!siteId || siteId === "") {
    return new Response("Missing siteId", { status: 400 });
  }
  const trusted = await hasServerEventsToken(request, env);
  const collectIp =
    (trusted && params.ip && params.ip.length <= 45 && /^[0-9a-f:.]+$/i.test(params.ip)
      ? params.ip
      : request.headers.get("cf-connecting-ip")) || "unknown";
  const limited = await env.COLLECT_RATE_LIMIT?.limit({
    key: `${collectIp}:${siteId}`,
  });
  if (limited && !limited.success) {
    return new Response("Rate limit exceeded", { status: 429 });
  }
  const collectionStatus = await getSiteCollectionStatus(env, siteId, mode);
  if (collectionStatus.status !== "active") {
    return collectionStatusResponse(collectionStatus);
  }
  const storageSiteId = collectionStatus.siteKey;

  if (shouldDropBot(request)) {
    return trackingPixelResponse({ dropped: "bot" });
  }

  if (!trusted && isDatacenterAsn(extra.asn)) {
    return trackingPixelResponse({ dropped: "datacenter" });
  }

  if (!trusted && lacksChromeClientHints(request)) {
    return trackingPixelResponse({ dropped: "client_hints" });
  }

  if (!trusted && shouldDropForeignHost(request, params.h ?? "", collectionStatus.domain)) {
    return trackingPixelResponse({ dropped: "foreign_host" });
  }

  if (
    !trusted &&
    shouldDropByFilters(
      collectionStatus.collectionFilters,
      request.headers.get("origin"),
      params.h ?? "",
      params.r ?? "",
    )
  ) {
    return trackingPixelResponse({ dropped: "filtered" });
  }

  const event = parseEvent(params);
  if (event.error) {
    return new Response(event.error, { status: 400 });
  }

  const engagement = parseEngagement(params, request.method);
  if (engagement.error) {
    return new Response(engagement.error, { status: 400 });
  }

  // Engagement deltas/depth are only meaningful with et=engagement.
  if (
    engagement.engagementTime === undefined &&
    (params.e !== undefined || params.sd !== undefined)
  ) {
    return new Response("Invalid engagement parameters", { status: 400 });
  }

  const eventType: NormalizedEvent["eventType"] =
    engagement.engagementTime !== undefined
      ? "engagement"
      : event.eventName
        ? "custom"
        : "pageview";
  let release: (() => Promise<void>) | undefined;

  if (collectionGate) {
    // A gate that admits an event may register cleanup for it; without the DO
    // there is nowhere for the event to land, so admission is impossible.
    if (!env.SITE_EVENTS) {
      return new Response("Event recording failed", { status: 500 });
    }
    try {
      const allowed = await collectionGate({
        siteKey: storageSiteId,
        ownerId: collectionStatus.ownerId,
        eventType,
        onIngestFailure: (callback) => {
          release = callback;
        },
      });
      // Denials use the ordinary filtered-visit response.
      if (allowed !== true) {
        return trackingPixelResponse({ dropped: "filtered" });
      }
    } catch {
      return collectionStatusResponse({ status: "error" });
    }
  }

  try {
    const trustedIp = trusted
      ? params.ip && params.ip.length <= 45 && /^[0-9a-f:.]+$/i.test(params.ip)
        ? params.ip
        : undefined
      : undefined;

    const utcDay = new Date().toISOString().slice(0, 10);
    let visitorSalt: string;
    try {
      if (!env.DB) {
        throw new Error("DB binding is not configured");
      }
      visitorSalt = await getDailyVisitorSalt(env.DB, utcDay);
    } catch (error) {
      console.error(
        JSON.stringify({
          message: "visitor salt resolution failed",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return new Response("Visitor salt unavailable", { status: 500 });
    }

    const isEngagement = eventType === "engagement";
    const normalizedEvent = await normalizeEvent(
      request,
      {
        siteId: storageSiteId,
        eventType,
        eventName: isEngagement ? "engagement" : event.eventName || "pageview",
        eventProperties: isEngagement ? "" : event.eventProperties,
        host: pageHost(params.h),
        path: params.p,
        referrer: params.r,
        interactive: !isEngagement,
        engagementTime: engagement.engagementTime,
        scrollDepth: engagement.scrollDepth,
        revenueAmount: event.revenueAmount,
        revenueCurrency: event.revenueCurrency,
        suppliedIp: trustedIp,
        utmSource: params.us,
        utmMedium: params.um,
        utmCampaign: params.uc,
        utmTerm: params.ut,
        utmContent: params.uco,
      },
      visitorSalt,
      utcDay,
      extra,
    );

    try {
      // Realtime failure after confirmed ingestion must not undo admission.
      await recordNormalizedEvent(env, normalizedEvent, () => {
        release = undefined;
      });
      release = undefined; // local development without a pipeline
    } catch (error) {
      console.error(
        JSON.stringify({
          message: "event recording failed",
          eventType: normalizedEvent.eventType,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return new Response("Event recording failed", { status: 500 });
    }

    return trackingPixelResponse();
  } finally {
    if (release) {
      try {
        await release();
      } catch {
        console.error(JSON.stringify({ message: "collection gate cleanup failed" }));
      }
    }
  }
}
