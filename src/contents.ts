import { isPlainObject, isRecord, postExaJson } from "./http.js";

const EXA_CONTENTS_URL = "https://api.exa.ai/contents";
const CONTENTS_TIMEOUT_MS = 120_000;
const MIN_URLS = 1;
const MAX_URLS = 10;
const MAX_URL_LENGTH = 2_048;

/** Supported inputs for Exa's non-streaming `/contents` endpoint. */
export interface ExaContentsParams {
  urls: readonly string[];
  maxCharacters?: number;
  maxAgeHours?: number;
  livecrawlTimeout?: number;
}

/** Dependencies supplied by callers which need custom fetch or cancellation. */
export interface GetExaContentsOptions {
  fetch?: typeof fetch;
  signal?: AbortSignal;
  /** Internal deterministic-test seam; not part of public tool input. */
  timeoutMs?: number;
}

/** Known document fields. Unknown safe fields remain available to formatters. */
export interface ExaContentsResult {
  id?: string;
  url?: string;
  title?: string;
  publishedDate?: string;
  author?: string;
  text?: string;
  highlights?: string[];
  [field: string]: unknown;
}

/** Known per-URL error fields. */
export interface ExaContentsStatusError {
  tag?: string;
  httpStatusCode?: number;
  [field: string]: unknown;
}

/** Known per-URL retrieval status fields. */
export interface ExaContentsStatus {
  id?: string;
  status?: string;
  source?: string;
  error?: ExaContentsStatusError;
  [field: string]: unknown;
}

/** Finite cost leaves grouped by Exa operation. */
export interface ExaContentsCostDollars {
  [field: string]: number | ExaContentsCostDollars;
}

/** Exa response fields, including unmodeled future fields returned by API. */
export interface ExaContentsResponse {
  requestId?: string;
  results: ExaContentsResult[];
  statuses: ExaContentsStatus[];
  costDollars?: ExaContentsCostDollars;
  [field: string]: unknown;
}

interface ExaContentsRequest {
  urls: string[];
  highlights: true;
  text?: {
    maxCharacters: number;
  };
  maxAgeHours?: number;
  livecrawlTimeout?: number;
}

/**
 * Retrieve highlights and optional bounded text for already-known Exa URLs/IDs.
 * Reads EXA_API_KEY per invocation and performs one shared-transport attempt.
 */
export async function getExaContents(
  params: ExaContentsParams,
  options: GetExaContentsOptions = {},
): Promise<ExaContentsResponse> {
  const request = buildContentsRequest(params);

  // [ref:exa_single_attempt] Shared transport owns one-attempt fetch behavior.
  // [ref:exa_secret_redaction] Shared transport validates and redacts responses.
  return postExaJson({
    endpoint: EXA_CONTENTS_URL,
    operation: "contents",
    requestBody: request,
    timeoutMs: options.timeoutMs ?? CONTENTS_TIMEOUT_MS,
    validateResponse: isExaContentsResponse,
    fetch: options.fetch,
    signal: options.signal,
  });
}

function buildContentsRequest(params: ExaContentsParams): ExaContentsRequest {
  if (!isPlainObject(params)) {
    throw new Error("Contents parameters must be an object.");
  }

  assertKnownProperties(params);
  const urls = validateUrls(params.urls);
  validateBoundedInteger(params.maxCharacters, "maxCharacters", 1, 10_000);
  validateBoundedInteger(params.maxAgeHours, "maxAgeHours", -1, 720);
  validateBoundedInteger(
    params.livecrawlTimeout,
    "livecrawlTimeout",
    1,
    90_000,
  );

  const request: ExaContentsRequest = {
    urls,
    highlights: true,
  };
  if (params.maxCharacters !== undefined) {
    request.text = { maxCharacters: params.maxCharacters };
  }
  if (params.maxAgeHours !== undefined) {
    request.maxAgeHours = params.maxAgeHours;
  }
  if (params.livecrawlTimeout !== undefined) {
    request.livecrawlTimeout = params.livecrawlTimeout;
  }

  return request;
}

function isExaContentsResponse(value: unknown): value is ExaContentsResponse {
  return (
    isRecord(value) &&
    !Array.isArray(value) &&
    Array.isArray(value.results) &&
    Array.isArray(value.statuses)
  );
}

function assertKnownProperties(params: Record<string, unknown>): void {
  const knownProperties = new Set<keyof ExaContentsParams>([
    "urls",
    "maxCharacters",
    "maxAgeHours",
    "livecrawlTimeout",
  ]);

  for (const property of Object.keys(params)) {
    if (!knownProperties.has(property as keyof ExaContentsParams)) {
      throw new Error(`Unsupported Exa contents option: ${property}.`);
    }
  }

  if (Object.getOwnPropertySymbols(params).length > 0) {
    throw new Error("Unsupported Exa contents option: symbol property.");
  }
}

function validateUrls(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new Error(
      "urls must be an array of 1 through 10 absolute HTTP URLs.",
    );
  }
  if (value.length < MIN_URLS || value.length > MAX_URLS) {
    throw new Error("urls must contain 1 through 10 entries.");
  }

  const seen = new Set<string>();
  const urls: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || entry.trim() === "") {
      throw new Error("urls must contain nonblank absolute HTTP URLs.");
    }
    if (entry !== entry.trim()) {
      throw new Error("urls must not contain surrounding whitespace.");
    }
    if (entry.length > MAX_URL_LENGTH) {
      throw new Error("urls entries must be no more than 2,048 characters.");
    }

    let parsed: URL;
    try {
      parsed = new URL(entry);
    } catch {
      throw new Error("urls must contain absolute HTTP or HTTPS URLs.");
    }
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.hostname === ""
    ) {
      throw new Error("urls must contain absolute HTTP or HTTPS URLs.");
    }
    if (parsed.username !== "" || parsed.password !== "") {
      throw new Error("urls must not contain embedded credentials.");
    }
    if (seen.has(entry)) {
      throw new Error(
        "urls must contain unique entries; duplicates are invalid.",
      );
    }

    seen.add(entry);
    urls.push(entry);
  }

  return urls;
}

function validateBoundedInteger(
  value: unknown,
  field: "maxCharacters" | "maxAgeHours" | "livecrawlTimeout",
  minimum: number,
  maximum: number,
): void {
  if (value === undefined) return;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    throw new Error(
      `${field} must be an integer from ${minimum.toLocaleString("en-US")} through ${maximum.toLocaleString("en-US")}.`,
    );
  }
}
