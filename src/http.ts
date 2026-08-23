const MAX_ERROR_EXCERPT_LENGTH = 1_000;
const MAX_SUCCESS_BODY_BYTES = 5 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 64 * 1024;
const MAX_RESPONSE_TREE_DEPTH = 64;
const MAX_RESPONSE_TREE_NODES = 100_000;
const REDACTION_MARKER = "[REDACTED]";

type AbortKind = "caller" | "timeout";

interface ExaPostJsonOptions<T> {
  endpoint: string;
  operation: string;
  requestBody: unknown;
  timeoutMs: number;
  validateResponse: (value: unknown) => value is T;
  fetch?: typeof fetch;
  signal?: AbortSignal;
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

/**
 * Execute one bounded Exa JSON POST and return a validated, secret-redacted clone.
 * Endpoint-specific request construction and response validation stay with callers.
 */
export async function postExaJson<T>(
  options: ExaPostJsonOptions<T>,
): Promise<T> {
  const apiKey = readApiKey(options.operation);
  const fetcher = options.fetch ?? globalThis.fetch;

  if (typeof fetcher !== "function") {
    throw new Error(
      `Native fetch is unavailable for Exa ${options.operation}.`,
    );
  }

  validateTimeoutMs(options.timeoutMs);
  const lifecycle = createRequestLifecycle(options.signal, options.timeoutMs);

  try {
    throwIfAborted(lifecycle, options.operation);

    let response: Response;
    try {
      // [tag:exa_single_attempt] Exa calls may be billable, so each transport
      // invocation performs exactly one HTTP attempt without automatic retries.
      response = await fetcher(options.endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey.value}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(options.requestBody),
        redirect: "error",
        signal: lifecycle.signal,
      });
    } catch {
      if (lifecycle.signal.aborted) {
        throw lifecycleError(lifecycle, options.operation);
      }
      throw new Error(`Exa ${options.operation} request failed.`);
    }

    throwIfAborted(lifecycle, options.operation);

    if (!isResponse(response)) {
      throw new Error("Exa returned an invalid response.");
    }

    if (!response.ok) {
      throw new Error(
        await nonSuccessError(
          response,
          apiKey.secrets,
          lifecycle,
          options.operation,
        ),
      );
    }

    const result = await parseSuccessResponse(
      response,
      apiKey.secrets,
      lifecycle,
      options.operation,
      options.validateResponse,
    );
    throwIfAborted(lifecycle, options.operation);
    return result;
  } finally {
    lifecycle.cleanup();
  }
}

function readApiKey(operation: string): {
  value: string;
  secrets: string[];
} {
  const configuredKey = process.env.EXA_API_KEY ?? "";
  const apiKey = configuredKey.trim();

  if (!apiKey) {
    throw new Error(`EXA_API_KEY must be set to use Exa ${operation}.`);
  }

  return {
    value: apiKey,
    secrets: configuredKey === apiKey ? [apiKey] : [configuredKey, apiKey],
  };
}

function validateTimeoutMs(timeoutMs: number): void {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new Error(
      "Internal Exa timeout must be a non-negative finite number.",
    );
  }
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

function lifecycleError(lifecycle: RequestLifecycle, operation: string): Error {
  return lifecycle.abortKind() === "timeout"
    ? new Error(`Exa ${operation} request timed out.`)
    : new Error(`Exa ${operation} request was cancelled.`);
}

function throwIfAborted(lifecycle: RequestLifecycle, operation: string): void {
  if (lifecycle.signal.aborted) throw lifecycleError(lifecycle, operation);
}

async function nonSuccessError(
  response: Response,
  secrets: string[],
  lifecycle: RequestLifecycle,
  operation: string,
): Promise<string> {
  let responseBody = "";
  if (response.body !== null) {
    try {
      responseBody = (
        await readBoundedBody(
          response.body,
          MAX_ERROR_BODY_BYTES,
          lifecycle,
          operation,
          true,
        )
      ).text;
    } catch {
      if (lifecycle.signal.aborted) {
        throw lifecycleError(lifecycle, operation);
      }
      // HTTP status remains useful when response body cannot be read.
    }
  }

  const excerpt = errorExcerpt(responseBody, secrets);
  return excerpt
    ? `Exa API request failed with HTTP ${response.status}: ${excerpt}`
    : `Exa API request failed with HTTP ${response.status}.`;
}

async function parseSuccessResponse<T>(
  response: Response,
  secrets: string[],
  lifecycle: RequestLifecycle,
  operation: string,
  validateResponse: (value: unknown) => value is T,
): Promise<T> {
  if (response.body === null) {
    throw new Error("Exa returned an invalid or malformed JSON response.");
  }

  let parsed: unknown;
  try {
    const body = await readBoundedBody(
      response.body,
      MAX_SUCCESS_BODY_BYTES,
      lifecycle,
      operation,
      false,
    );
    parsed = JSON.parse(body.text) as unknown;
  } catch (error) {
    if (lifecycle.signal.aborted) {
      throw lifecycleError(lifecycle, operation);
    }
    if (error instanceof SuccessBodyLimitError) throw error;
    throw new Error("Exa returned an invalid or malformed JSON response.");
  }

  if (!validateResponse(parsed)) {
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

  if (!validateResponse(redacted)) {
    throw new Error("Exa returned an invalid or malformed JSON response.");
  }

  throwIfAborted(lifecycle, operation);
  return redacted;
}

async function readBoundedBody(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  lifecycle: RequestLifecycle,
  operation: string,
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
      throwIfAborted(lifecycle, operation);
      const { done, value } = await readWithAbort(
        reader,
        lifecycle,
        operation,
        cancelReader,
      );
      throwIfAborted(lifecycle, operation);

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
      throw lifecycleError(lifecycle, operation);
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
  operation: string,
  cancelReader: () => void,
): Promise<
  Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>
> {
  throwIfAborted(lifecycle, operation);

  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      void cancelReader();
      reject(lifecycleError(lifecycle, operation));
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
  let scheduledNodes = stack.length;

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

    if (Array.isArray(current)) {
      for (let index = current.length - 1; index >= 0; index -= 1) {
        scheduledNodes += 1;
        if (scheduledNodes > MAX_RESPONSE_TREE_NODES) {
          throw new Error("Response tree node budget exceeded.");
        }
        const child = current[index];
        stack.push({
          value: child,
          depth: isRecord(child) ? frame.depth + 1 : frame.depth,
        });
      }
      continue;
    }

    for (const key in current) {
      if (!Object.hasOwn(current, key)) continue;
      scheduledNodes += 1;
      if (scheduledNodes > MAX_RESPONSE_TREE_NODES) {
        throw new Error("Response tree node budget exceeded.");
      }
      const child = current[key];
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
        redactSecretText(frame.value, secrets),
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
        key: redactSecretText(key, secrets),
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
  return redactSecretText(value, secrets)
    .replaceAll("\r", " ")
    .replaceAll("\n", " ")
    .replaceAll("\t", " ")
    .trim();
}

export function containsSecretText(
  value: string,
  secrets: readonly string[],
): boolean {
  return normalizedSecrets(secrets).some((secret) => value.includes(secret));
}

export function redactSecretText(
  value: string,
  secrets: readonly string[],
): string {
  const normalized = normalizedSecrets(secrets);
  if (normalized.length === 0) return value;

  const replacement = normalized.some((secret) =>
    REDACTION_MARKER.includes(secret),
  )
    ? ""
    : REDACTION_MARKER;
  let redacted = value;
  for (const secret of normalized) {
    redacted = redacted.replaceAll(secret, replacement);
  }

  // Replacement boundaries can form another configured secret. Removing any
  // survivor strictly shortens the string and guarantees the redaction
  // postcondition without trusting a fixed marker.
  while (normalized.some((secret) => redacted.includes(secret))) {
    for (const secret of normalized) {
      redacted = redacted.replaceAll(secret, "");
    }
  }
  return redacted;
}

function normalizedSecrets(secrets: readonly string[]): string[] {
  return [...new Set(secrets.filter((secret) => secret.length > 0))].sort(
    (left, right) => right.length - left.length,
  );
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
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
