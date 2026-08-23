import { isPlainObject, isRecord, postExaJson } from "./http.js";

const EXA_SEARCH_URL = "https://api.exa.ai/search";
const MAX_DOMAIN_FILTER_ENTRIES = 1_200;
const MAX_ADDITIONAL_QUERIES = 10;
const MAX_OUTPUT_SCHEMA_OBJECT_DEPTH = 2;
const MAX_OUTPUT_SCHEMA_PROPERTIES = 10;

const SEARCH_TYPES = [
  "auto",
  "fast",
  "instant",
  "deep-lite",
  "deep",
  "deep-reasoning",
] as const;
const CATEGORIES = [
  "company",
  "people",
  "publication",
  "news",
  "personal site",
  "financial report",
] as const;
const DEEP_SEARCH_TYPES = new Set<ExaSearchType>([
  "deep-lite",
  "deep",
  "deep-reasoning",
]);
const RESTRICTED_CATEGORIES = new Set<ExaCategory>(["company", "people"]);

type ExaSearchType = (typeof SEARCH_TYPES)[number];
type ExaCategory = (typeof CATEGORIES)[number];

const SEARCH_TIMEOUT_MS: Record<ExaSearchType, number> = {
  auto: 60_000,
  fast: 60_000,
  instant: 60_000,
  "deep-lite": 90_000,
  deep: 150_000,
  "deep-reasoning": 180_000,
};

/** Supported inputs for Exa's non-streaming `/search` endpoint. */
export interface ExaSearchParams {
  query: string;
  type?: ExaSearchType;
  numResults?: number;
  category?: ExaCategory;
  userLocation?: string;
  includeDomains?: readonly string[];
  excludeDomains?: readonly string[];
  startPublishedDate?: string;
  endPublishedDate?: string;
  moderation?: boolean;
  additionalQueries?: readonly string[];
  maxAgeHours?: number;
  systemPrompt?: string;
  outputSchema?: Record<string, unknown>;
}

/** Dependencies supplied by callers which need a custom fetch or cancellation. */
export interface SearchExaOptions {
  fetch?: typeof fetch;
  signal?: AbortSignal;
  /** Internal deterministic-test seam; not part of the public tool input. */
  timeoutMs?: number;
}

export interface ExaSearchResult {
  id?: string;
  title?: string;
  url?: string;
  publishedDate?: string;
  author?: string;
  highlights?: string[];
  [field: string]: unknown;
}

/** Finite cost leaves grouped by Exa operation. */
export interface ExaCostDollars {
  [field: string]: number | ExaCostDollars;
}

interface ExaGroundingCitation {
  url?: string;
  title?: string;
  [field: string]: unknown;
}

interface ExaGrounding {
  field?: string;
  citations?: ExaGroundingCitation[];
  confidence?: string;
  [field: string]: unknown;
}

interface ExaStructuredOutput {
  content?: unknown;
  grounding?: ExaGrounding[];
  [field: string]: unknown;
}

/** Exa response fields, including unmodeled future fields returned by API. */
export interface ExaSearchResponse {
  requestId?: string;
  searchType?: string;
  resolvedSearchType?: string;
  results: ExaSearchResult[];
  output?: ExaStructuredOutput;
  costDollars?: ExaCostDollars;
  [field: string]: unknown;
}

type ExaSearchRequest = {
  query: string;
  type: ExaSearchType;
  numResults: number;
  contents: {
    highlights: true;
    maxAgeHours?: number;
  };
} & Partial<
  Omit<ExaSearchParams, "query" | "type" | "numResults" | "maxAgeHours">
>;

/**
 * Search Exa with canonical Bearer authentication and highlights-first defaults.
 * Reads EXA_API_KEY for each invocation so runtime environment changes take effect.
 */
export async function searchExa(
  params: ExaSearchParams,
  options: SearchExaOptions = {},
): Promise<ExaSearchResponse> {
  const request = buildSearchRequest(params);
  const timeoutMs =
    options.timeoutMs === undefined
      ? SEARCH_TIMEOUT_MS[request.type]
      : options.timeoutMs;

  // [ref:exa_single_attempt] Shared transport owns one-attempt fetch behavior.
  // [ref:exa_secret_redaction] Shared transport validates and redacts responses.
  return postExaJson({
    endpoint: EXA_SEARCH_URL,
    operation: "search",
    requestBody: request,
    timeoutMs,
    validateResponse: isExaSearchResponse,
    fetch: options.fetch,
    signal: options.signal,
  });
}

function isExaSearchResponse(value: unknown): value is ExaSearchResponse {
  return (
    isRecord(value) && !Array.isArray(value) && Array.isArray(value.results)
  );
}

function buildSearchRequest(params: ExaSearchParams): ExaSearchRequest {
  if (!isRecord(params)) {
    throw new Error("Search parameters must be an object.");
  }

  assertKnownProperties(params);
  assertNonBlankString(params.query, "query");

  const type = validateSearchType(params.type);
  const numResults = validateNumResults(params.numResults);
  const category = validateCategory(params.category);
  const userLocation = validateUserLocation(params.userLocation);

  validateStringArray(params.includeDomains, "includeDomains", isDomain);
  validateStringArray(params.excludeDomains, "excludeDomains", isDomain);
  validateIsoDate(params.startPublishedDate, "startPublishedDate");
  validateIsoDate(params.endPublishedDate, "endPublishedDate");
  validateBoolean(params.moderation, "moderation");
  validateStringArray(params.additionalQueries, "additionalQueries");
  validateMaxAgeHours(params.maxAgeHours);
  validateOptionalString(params.systemPrompt, "systemPrompt");
  validateOutputSchema(params.outputSchema);
  validateCrossFieldConstraints(params, type, category);

  const contents: ExaSearchRequest["contents"] = { highlights: true };
  if (params.maxAgeHours !== undefined) {
    contents.maxAgeHours = params.maxAgeHours;
  }

  const request: ExaSearchRequest = {
    query: params.query,
    type,
    numResults,
    contents,
  };

  addIfDefined(request, "category", category);
  addIfDefined(request, "userLocation", userLocation);
  addIfDefined(request, "includeDomains", params.includeDomains);
  addIfDefined(request, "excludeDomains", params.excludeDomains);
  addIfDefined(request, "startPublishedDate", params.startPublishedDate);
  addIfDefined(request, "endPublishedDate", params.endPublishedDate);
  addIfDefined(request, "moderation", params.moderation);
  addIfDefined(request, "additionalQueries", params.additionalQueries);
  addIfDefined(request, "systemPrompt", params.systemPrompt);
  addIfDefined(request, "outputSchema", params.outputSchema);

  return request;
}

function validateSearchType(value: unknown): ExaSearchType {
  if (value === undefined) return "auto";
  if (
    typeof value === "string" &&
    SEARCH_TYPES.includes(value as ExaSearchType)
  ) {
    return value as ExaSearchType;
  }
  throw new Error(`type must be one of: ${SEARCH_TYPES.join(", ")}.`);
}

function validateNumResults(value: unknown): number {
  if (value === undefined) return 10;
  if (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 100
  ) {
    return value;
  }
  throw new Error("numResults must be an integer from 1 through 100.");
}

function validateCategory(value: unknown): ExaCategory | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string" && CATEGORIES.includes(value as ExaCategory)) {
    return value as ExaCategory;
  }
  throw new Error(`category must be one of: ${CATEGORIES.join(", ")}.`);
}

function validateUserLocation(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^[a-z]{2}$/i.test(value)) {
    throw new Error("userLocation must be a two-letter ISO country code.");
  }
  return value.toUpperCase();
}

function validateStringArray(
  value: unknown,
  field: "includeDomains" | "excludeDomains" | "additionalQueries",
  entryValidator?: (entry: string) => boolean,
): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    throw new Error(`${field} must be an array of non-blank strings.`);
  }
  if (field === "additionalQueries") {
    if (value.length < 1 || value.length > MAX_ADDITIONAL_QUERIES) {
      throw new Error(
        `additionalQueries must contain 1 through ${MAX_ADDITIONAL_QUERIES} entries.`,
      );
    }
  } else if (value.length > MAX_DOMAIN_FILTER_ENTRIES) {
    throw new Error(
      `${field} must contain no more than ${MAX_DOMAIN_FILTER_ENTRIES} entries.`,
    );
  }
  for (const entry of value) {
    if (typeof entry !== "string" || entry.trim() === "") {
      throw new Error(`${field} must not contain blank entries.`);
    }
    if (entryValidator && !entryValidator(entry)) {
      throw new Error(`${field} must contain valid domain names.`);
    }
  }
}

function isDomain(value: string): boolean {
  if (
    value !== value.trim() ||
    /\s/.test(value) ||
    value.includes("://") ||
    value.includes("@") ||
    value.includes("?") ||
    value.includes("#") ||
    value.includes("\\") ||
    value.includes("//") ||
    /^[a-z][a-z0-9+.-]*:/i.test(value)
  ) {
    return false;
  }

  const [host, ...pathSegments] = value.split("/");
  const hostname = host.startsWith("*.") ? host.slice(2) : host;
  if (!isHostname(hostname)) return false;

  return pathSegments.every(
    (segment, index) =>
      (segment !== "" || index === pathSegments.length - 1) &&
      segment !== "." &&
      segment !== ".." &&
      !segment.includes("*") &&
      !/%(?![0-9a-f]{2})/i.test(segment),
  );
}

function isHostname(value: string): boolean {
  const labels = value.split(".");
  return (
    labels.length >= 2 &&
    value.length <= 253 &&
    labels.every(
      (label) =>
        label.length > 0 &&
        label.length <= 63 &&
        /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label),
    )
  );
}

function validateIsoDate(
  value: unknown,
  field: "startPublishedDate" | "endPublishedDate",
): void {
  if (value === undefined) return;
  if (typeof value !== "string" || !isValidPublicationDate(value)) {
    throw new Error(
      `${field} must be a real YYYY-MM-DD date or timezone-qualified RFC 3339 timestamp.`,
    );
  }
}

function isValidPublicationDate(value: string): boolean {
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (dateOnly) {
    return isValidCalendarDate(
      Number(dateOnly[1]),
      Number(dateOnly[2]),
      Number(dateOnly[3]),
    );
  }

  const timestamp =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/i.exec(
      value,
    );
  if (!timestamp) return false;

  const [, year, month, day, hour, minute, second, offsetHour, offsetMinute] =
    timestamp;
  return (
    isValidCalendarDate(Number(year), Number(month), Number(day)) &&
    Number(hour) <= 23 &&
    Number(minute) <= 59 &&
    Number(second) <= 59 &&
    (offsetHour === undefined || Number(offsetHour) <= 23) &&
    (offsetMinute === undefined || Number(offsetMinute) <= 59)
  );
}

function isValidCalendarDate(
  year: number,
  month: number,
  day: number,
): boolean {
  if (month < 1 || month > 12 || day < 1) return false;

  const daysInMonth = [
    31,
    isLeapYear(year) ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  return day <= (daysInMonth[month - 1] ?? 0);
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function validateBoolean(value: unknown, field: "moderation"): void {
  if (value !== undefined && typeof value !== "boolean") {
    throw new Error(`${field} must be a boolean.`);
  }
}

function validateOptionalString(value: unknown, field: "systemPrompt"): void {
  if (value !== undefined) assertNonBlankString(value, field);
}

function validateMaxAgeHours(value: unknown): void {
  if (
    value !== undefined &&
    (typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < -1 ||
      value > 720)
  ) {
    throw new Error("maxAgeHours must be an integer from -1 through 720.");
  }
}

function validateOutputSchema(value: unknown): void {
  if (value === undefined) return;
  if (!isPlainObject(value)) {
    throw new Error("outputSchema must be a JSON schema object.");
  }
  if (value.type !== "text" && value.type !== "object") {
    throw new Error('outputSchema type must be "text" or "object".');
  }

  const activePath = new Set<object>();
  const stack: Array<
    | { value: unknown; objectDepth: number; exit?: false }
    | { value: object; objectDepth: number; exit: true }
  > = [{ value, objectDepth: 0 }];
  let propertyCount = 0;

  while (stack.length > 0) {
    const frame = stack.pop();
    if (!frame) continue;

    if (frame.exit) {
      activePath.delete(frame.value);
      continue;
    }

    const current = frame.value;
    if (
      current === null ||
      typeof current === "string" ||
      typeof current === "boolean"
    ) {
      continue;
    }
    if (typeof current === "number") {
      if (!Number.isFinite(current)) {
        throw new Error("outputSchema must contain only JSON-safe values.");
      }
      continue;
    }
    if (typeof current !== "object") {
      throw new Error("outputSchema must contain only JSON-safe values.");
    }
    if (activePath.has(current)) {
      throw new Error("outputSchema must be acyclic JSON-safe data.");
    }
    if (!Array.isArray(current) && !isPlainObject(current)) {
      throw new Error("outputSchema must contain only JSON-safe values.");
    }
    if (
      !Array.isArray(current) &&
      Object.getOwnPropertySymbols(current).length > 0
    ) {
      throw new Error("outputSchema must contain only JSON-safe values.");
    }

    activePath.add(current);
    stack.push({ value: current, objectDepth: frame.objectDepth, exit: true });

    let childObjectDepth = frame.objectDepth;
    if (!Array.isArray(current) && current.type === "object") {
      childObjectDepth += 1;
      if (childObjectDepth > MAX_OUTPUT_SCHEMA_OBJECT_DEPTH) {
        throw new Error(
          `outputSchema object depth must not exceed ${MAX_OUTPUT_SCHEMA_OBJECT_DEPTH}.`,
        );
      }

      if (isPlainObject(current.properties)) {
        propertyCount += Object.keys(current.properties).length;
        if (propertyCount > MAX_OUTPUT_SCHEMA_PROPERTIES) {
          throw new Error(
            `outputSchema must declare no more than ${MAX_OUTPUT_SCHEMA_PROPERTIES} properties.`,
          );
        }
      }
    }

    const children = Array.isArray(current) ? current : Object.values(current);
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push({ value: children[index], objectDepth: childObjectDepth });
    }
  }
}

function validateCrossFieldConstraints(
  params: ExaSearchParams,
  type: ExaSearchType,
  category: ExaCategory | undefined,
): void {
  if (params.additionalQueries !== undefined && !DEEP_SEARCH_TYPES.has(type)) {
    throw new Error("additionalQueries is only valid with a deep search type.");
  }

  if (!category || !RESTRICTED_CATEGORIES.has(category)) return;

  for (const field of [
    "excludeDomains",
    "startPublishedDate",
    "endPublishedDate",
  ] as const) {
    if (params[field] !== undefined) {
      throw new Error(`${field} cannot be combined with category ${category}.`);
    }
  }
}

function assertKnownProperties(params: Record<string, unknown>): void {
  const knownProperties = new Set<keyof ExaSearchParams>([
    "query",
    "type",
    "numResults",
    "category",
    "userLocation",
    "includeDomains",
    "excludeDomains",
    "startPublishedDate",
    "endPublishedDate",
    "moderation",
    "additionalQueries",
    "maxAgeHours",
    "systemPrompt",
    "outputSchema",
  ]);

  for (const property of Object.keys(params)) {
    if (!knownProperties.has(property as keyof ExaSearchParams)) {
      throw new Error(`Unsupported Exa search option: ${property}.`);
    }
  }
}

function assertNonBlankString(
  value: unknown,
  field: string,
): asserts value is string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${field} must be a non-blank string.`);
  }
}

function addIfDefined<K extends keyof ExaSearchRequest>(
  target: ExaSearchRequest,
  field: K,
  value: ExaSearchRequest[K] | undefined,
): void {
  if (value !== undefined) target[field] = value;
}
