const EXA_SEARCH_URL = "https://api.exa.ai/search";
const MAX_ERROR_EXCERPT_LENGTH = 1_000;
const MAX_SUCCESS_BODY_BYTES = 5 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 64 * 1024;
const MAX_RESPONSE_TREE_DEPTH = 64;
const MAX_RESPONSE_TREE_NODES = 100_000;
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
type AbortKind = "caller" | "timeout";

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
  const apiKey = readApiKey();
  const fetcher = options.fetch ?? globalThis.fetch;

  if (typeof fetcher !== "function") {
    throw new Error("Native fetch is unavailable for Exa search.");
  }

  const timeoutMs = resolveTimeoutMs(options.timeoutMs, request.type);
  const lifecycle = createRequestLifecycle(options.signal, timeoutMs);

  try {
    throwIfAborted(lifecycle);

    let response: Response;
    try {
      // [tag:exa_single_attempt] Search can be billable, so every invocation
      // performs exactly one HTTP attempt and never retries ambiguous failures.
      response = await fetcher(EXA_SEARCH_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey.value}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(request),
        redirect: "error",
        signal: lifecycle.signal,
      });
    } catch {
      if (lifecycle.signal.aborted) throw lifecycleError(lifecycle);
      throw new Error("Exa search request failed.");
    }

    throwIfAborted(lifecycle);

    if (!isResponse(response)) {
      throw new Error("Exa returned an invalid response.");
    }

    if (!response.ok) {
      throw new Error(
        await nonSuccessError(response, apiKey.secrets, lifecycle),
      );
    }

    const result = await parseSuccessResponse(
      response,
      apiKey.secrets,
      lifecycle,
    );
    throwIfAborted(lifecycle);
    return result;
  } finally {
    lifecycle.cleanup();
  }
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

function readApiKey(): { value: string; secrets: string[] } {
  const configuredKey = process.env.EXA_API_KEY ?? "";
  const apiKey = configuredKey.trim();

  if (!apiKey) {
    throw new Error("EXA_API_KEY must be set to use Exa search.");
  }

  return {
    value: apiKey,
    secrets: configuredKey === apiKey ? [apiKey] : [configuredKey, apiKey],
  };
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

interface RequestLifecycle {
  signal: AbortSignal;
  abortKind: () => AbortKind | undefined;
  cleanup: () => void;
}

interface BoundedBody {
  text: string;
  truncated: boolean;
}

class SuccessBodyLimitError extends Error {}

function resolveTimeoutMs(
  override: number | undefined,
  searchType: ExaSearchType,
): number {
  if (override === undefined) return SEARCH_TIMEOUT_MS[searchType];
  if (!Number.isFinite(override) || override < 0) {
    throw new Error(
      "Internal Exa timeout must be a non-negative finite number.",
    );
  }
  return override;
}

function createRequestLifecycle(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): RequestLifecycle {
  const controller = new AbortController();
  let kind: AbortKind | undefined;

  const abort = (nextKind: AbortKind): void => {
    if (controller.signal.aborted) return;
    kind = nextKind;
    controller.abort();
  };
  const onCallerAbort = (): void => abort("caller");

  if (callerSignal?.aborted) {
    abort("caller");
  } else {
    callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  }

  const timer = controller.signal.aborted
    ? undefined
    : setTimeout(() => abort("timeout"), timeoutMs);

  return {
    signal: controller.signal,
    abortKind: () => kind,
    cleanup: () => {
      if (timer !== undefined) clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    },
  };
}

function lifecycleError(lifecycle: RequestLifecycle): Error {
  return lifecycle.abortKind() === "timeout"
    ? new Error("Exa search request timed out.")
    : new Error("Exa search request was cancelled.");
}

function throwIfAborted(lifecycle: RequestLifecycle): void {
  if (lifecycle.signal.aborted) throw lifecycleError(lifecycle);
}

async function nonSuccessError(
  response: Response,
  secrets: string[],
  lifecycle: RequestLifecycle,
): Promise<string> {
  let responseBody = "";
  if (response.body !== null) {
    try {
      responseBody = (
        await readBoundedBody(
          response.body,
          MAX_ERROR_BODY_BYTES,
          lifecycle,
          true,
        )
      ).text;
    } catch {
      if (lifecycle.signal.aborted) throw lifecycleError(lifecycle);
      // HTTP status remains useful when response body cannot be read.
    }
  }

  const excerpt = errorExcerpt(responseBody, secrets);
  return excerpt
    ? `Exa API request failed with HTTP ${response.status}: ${excerpt}`
    : `Exa API request failed with HTTP ${response.status}.`;
}

async function parseSuccessResponse(
  response: Response,
  secrets: string[],
  lifecycle: RequestLifecycle,
): Promise<ExaSearchResponse> {
  if (response.body === null) {
    throw new Error("Exa returned an invalid or malformed JSON response.");
  }

  let parsed: unknown;
  try {
    const body = await readBoundedBody(
      response.body,
      MAX_SUCCESS_BODY_BYTES,
      lifecycle,
      false,
    );
    parsed = JSON.parse(body.text) as unknown;
  } catch (error) {
    if (lifecycle.signal.aborted) throw lifecycleError(lifecycle);
    if (error instanceof SuccessBodyLimitError) throw error;
    throw new Error("Exa returned an invalid or malformed JSON response.");
  }

  if (
    !isRecord(parsed) ||
    Array.isArray(parsed) ||
    !Array.isArray(parsed.results)
  ) {
    throw new Error("Exa returned an invalid or malformed JSON response.");
  }

  let redacted: unknown;
  try {
    assertResponseTreeWithinBudget(parsed);
    // [tag:exa_secret_redaction] Clone iteratively so configured and trimmed
    // key variants cannot survive in response keys or string values.
    redacted = redactResponse(parsed, secrets);
  } catch {
    throw new Error("Exa returned an invalid or malformed JSON response.");
  }

  if (!isRecord(redacted) || !Array.isArray(redacted.results)) {
    throw new Error("Exa returned an invalid or malformed JSON response.");
  }

  throwIfAborted(lifecycle);
  return redacted as ExaSearchResponse;
}

async function readBoundedBody(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  lifecycle: RequestLifecycle,
  truncateOnOverflow: boolean,
): Promise<BoundedBody> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let byteCount = 0;
  let cancelStarted = false;

  const cancelReader = (): void => {
    if (cancelStarted) return;
    cancelStarted = true;
    try {
      void reader.cancel().catch(() => undefined);
    } catch {
      // Cancellation is best-effort cleanup and must never delay the outcome.
    }
  };

  try {
    while (true) {
      throwIfAborted(lifecycle);
      const { done, value } = await readWithAbort(
        reader,
        lifecycle,
        cancelReader,
      );
      throwIfAborted(lifecycle);

      if (done) {
        chunks.push(decoder.decode());
        return { text: chunks.join(""), truncated: false };
      }

      const nextByteCount = byteCount + value.byteLength;
      if (nextByteCount > maxBytes) {
        if (!truncateOnOverflow) {
          cancelReader();
          throw new SuccessBodyLimitError(
            "Exa success response body exceeded 5 MiB limit.",
          );
        }

        const remainingBytes = maxBytes - byteCount;
        if (remainingBytes > 0) {
          chunks.push(
            decoder.decode(value.subarray(0, remainingBytes), { stream: true }),
          );
        }
        chunks.push(decoder.decode());
        cancelReader();
        return { text: chunks.join(""), truncated: true };
      }

      byteCount = nextByteCount;
      chunks.push(decoder.decode(value, { stream: true }));
    }
  } catch (error) {
    if (lifecycle.signal.aborted) {
      cancelReader();
      throw lifecycleError(lifecycle);
    }
    throw error;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Reader may still be settling after a hostile stream failure.
    }
  }
}

async function readWithAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  lifecycle: RequestLifecycle,
  cancelReader: () => void,
): Promise<
  Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>
> {
  throwIfAborted(lifecycle);

  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      void cancelReader();
      reject(lifecycleError(lifecycle));
    };
    lifecycle.signal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    return await Promise.race([reader.read(), aborted]);
  } finally {
    if (onAbort) lifecycle.signal.removeEventListener("abort", onAbort);
  }
}

function errorExcerpt(responseBody: string, secrets: string[]): string {
  let candidate = responseBody;
  try {
    const parsed = JSON.parse(responseBody) as unknown;
    if (isRecord(parsed) && !Array.isArray(parsed)) {
      const fields = ["requestId", "error", "tag"]
        .map((field) => {
          const value = parsed[field];
          return typeof value === "string" && value.trim()
            ? `${field}: ${value}`
            : undefined;
        })
        .filter((value): value is string => value !== undefined);
      if (fields.length > 0) candidate = fields.join("; ");
    }
  } catch {
    // A bounded plain-text excerpt is the safe fallback.
  }

  return sanitizeErrorText(candidate, secrets).slice(
    0,
    MAX_ERROR_EXCERPT_LENGTH,
  );
}

function assertResponseTreeWithinBudget(value: unknown): void {
  const activePath = new Set<object>();
  const stack: Array<
    | { value: unknown; depth: number; exit?: false }
    | { value: object; depth: number; exit: true }
  > = [{ value, depth: isRecord(value) ? 1 : 0 }];
  let visitedNodes = 0;

  while (stack.length > 0) {
    const frame = stack.pop();
    if (!frame) continue;

    if (frame.exit) {
      activePath.delete(frame.value);
      continue;
    }

    visitedNodes += 1;
    if (visitedNodes > MAX_RESPONSE_TREE_NODES) {
      throw new Error("Response tree node budget exceeded.");
    }

    const current = frame.value;
    if (!isRecord(current)) continue;
    if (frame.depth > MAX_RESPONSE_TREE_DEPTH) {
      throw new Error("Response tree depth budget exceeded.");
    }
    if (activePath.has(current)) {
      throw new Error("Response tree must be acyclic.");
    }

    activePath.add(current);
    stack.push({ value: current, depth: frame.depth, exit: true });

    const children = Array.isArray(current) ? current : Object.values(current);
    for (let index = children.length - 1; index >= 0; index -= 1) {
      const child = children[index];
      stack.push({
        value: child,
        depth: isRecord(child) ? frame.depth + 1 : frame.depth,
      });
    }
  }
}

function redactResponse(value: unknown, secrets: string[]): unknown {
  type CloneTarget = unknown[] | Record<string, unknown>;
  interface CloneFrame {
    value: unknown;
    parent: CloneTarget;
    key: string | number;
    depth: number;
  }

  const holder: Record<string, unknown> = {};
  const stack: CloneFrame[] = [
    {
      value,
      parent: holder,
      key: "value",
      depth: isRecord(value) ? 1 : 0,
    },
  ];
  let visitedNodes = 0;

  while (stack.length > 0) {
    const frame = stack.pop();
    if (!frame) continue;

    visitedNodes += 1;
    if (visitedNodes > MAX_RESPONSE_TREE_NODES) {
      throw new Error("Response clone node budget exceeded.");
    }

    if (typeof frame.value === "string") {
      assignCloneValue(
        frame.parent,
        frame.key,
        redactText(frame.value, secrets),
      );
      continue;
    }
    if (!isRecord(frame.value)) {
      assignCloneValue(frame.parent, frame.key, frame.value);
      continue;
    }
    if (frame.depth > MAX_RESPONSE_TREE_DEPTH) {
      throw new Error("Response clone depth budget exceeded.");
    }

    if (Array.isArray(frame.value)) {
      const clone = new Array<unknown>(frame.value.length);
      assignCloneValue(frame.parent, frame.key, clone);
      for (let index = frame.value.length - 1; index >= 0; index -= 1) {
        if (!(index in frame.value)) continue;
        const child = frame.value[index];
        stack.push({
          value: child,
          parent: clone,
          key: index,
          depth: isRecord(child) ? frame.depth + 1 : frame.depth,
        });
      }
      continue;
    }

    const clone: Record<string, unknown> = {};
    assignCloneValue(frame.parent, frame.key, clone);
    const entries = Object.entries(frame.value);
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index];
      if (!entry) continue;
      const [key, child] = entry;
      stack.push({
        value: child,
        parent: clone,
        key: redactText(key, secrets),
        depth: isRecord(child) ? frame.depth + 1 : frame.depth,
      });
    }
  }

  return holder.value;
}

function assignCloneValue(
  parent: unknown[] | Record<string, unknown>,
  key: string | number,
  value: unknown,
): void {
  if (Array.isArray(parent) && typeof key === "number") {
    parent[key] = value;
    return;
  }

  Object.defineProperty(parent, key, {
    value,
    configurable: true,
    enumerable: true,
    writable: true,
  });
}

function sanitizeErrorText(value: string, secrets: string[]): string {
  return redactText(value, secrets)
    .replaceAll("\r", " ")
    .replaceAll("\n", " ")
    .replaceAll("\t", " ")
    .trim();
}

function redactText(value: string, secrets: string[]): string {
  return secrets.reduce(
    (text, secret) => (secret ? text.replaceAll(secret, "[REDACTED]") : text),
    value,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value) || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isResponse(value: unknown): value is Response {
  return (
    isRecord(value) &&
    typeof value.ok === "boolean" &&
    typeof value.status === "number" &&
    typeof value.text === "function"
  );
}
