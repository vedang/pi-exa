import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ExaContentsParams, getExaContents } from "../src/contents.js";

const FAKE_API_KEY = "exa-contents-key-never-real";
const CONTENTS_URL = "https://api.exa.ai/contents";
const SOURCE_URL = "https://example.com/source";

type FetchMock = ReturnType<typeof vi.fn<typeof fetch>>;

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  });
}

function validResponse(extra: Record<string, unknown> = {}): Response {
  return jsonResponse({ results: [], statuses: [], ...extra });
}

function streamResponse(
  chunks: Uint8Array[],
  init: ResponseInit = {},
  onCancel?: () => void | PromiseLike<void>,
): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        if (!onCancel) controller.close();
      },
      cancel() {
        return onCancel?.();
      },
    }),
    { status: 200, ...init },
  );
}

function pendingResponse(
  init: ResponseInit = {},
  onCancel?: () => void | PromiseLike<void>,
): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      pull: () => new Promise(() => undefined),
      cancel() {
        return onCancel?.();
      },
    }),
    { status: 200, ...init },
  );
}

function sizedSuccessBody(byteLength: number): Uint8Array {
  const encoder = new TextEncoder();
  const prefix = '{"results":[],"statuses":[],"padding":"';
  const suffix = '"}';
  const paddingLength =
    byteLength -
    encoder.encode(prefix).byteLength -
    encoder.encode(suffix).byteLength;
  if (paddingLength < 0) throw new Error("Requested body size is too small");
  return encoder.encode(`${prefix}${"x".repeat(paddingLength)}${suffix}`);
}

function exactLengthUrl(length: number): string {
  const prefix = "https://example.com/";
  return `${prefix}${"a".repeat(length - prefix.length)}`;
}

function nestedObject(depth: number, leaf: unknown): unknown {
  let value = leaf;
  for (let index = 0; index < depth; index += 1) {
    value = { nested: value };
  }
  return value;
}

function requestBody(fetchMock: FetchMock): Record<string, unknown> {
  const init = fetchMock.mock.calls[0]?.[1];
  if (typeof init?.body !== "string") {
    throw new Error("Expected contents request to have a JSON string body");
  }
  return JSON.parse(init.body) as Record<string, unknown>;
}

async function expectRejectedBeforeFetch(
  params: unknown,
  pattern: RegExp,
): Promise<void> {
  vi.stubEnv("EXA_API_KEY", undefined);
  const fetchMock = vi.fn<typeof fetch>();

  await expect(
    getExaContents(params as ExaContentsParams, { fetch: fetchMock }),
  ).rejects.toThrow(pattern);
  expect(fetchMock).not.toHaveBeenCalled();
}

describe("getExaContents", () => {
  beforeEach(() => {
    vi.stubEnv("EXA_API_KEY", FAKE_API_KEY);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("sends canonical highlights-only request with Bearer authentication", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(validResponse({ requestId: "req-default" }));

    await getExaContents({ urls: [SOURCE_URL] }, { fetch: fetchMock });

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(CONTENTS_URL);
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(new Headers(init?.headers)).toEqual(
      new Headers({
        Authorization: `Bearer ${FAKE_API_KEY}`,
        "Content-Type": "application/json",
      }),
    );
    expect(new Headers(init?.headers).has("x-api-key")).toBe(false);
    expect(requestBody(fetchMock)).toEqual({
      urls: [SOURCE_URL],
      highlights: true,
    });
  });

  it("maps bounded text and freshness options at top level", async () => {
    const urls = [
      "https://example.com/first",
      "http://example.org/second?id=2#section",
    ];
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(validResponse());

    await getExaContents(
      {
        urls,
        maxCharacters: 10_000,
        maxAgeHours: 24,
        livecrawlTimeout: 15_000,
      },
      { fetch: fetchMock },
    );

    expect(requestBody(fetchMock)).toEqual({
      urls,
      highlights: true,
      text: { maxCharacters: 10_000 },
      maxAgeHours: 24,
      livecrawlTimeout: 15_000,
    });
    expect(requestBody(fetchMock)).not.toHaveProperty("contents");
  });

  it("omits every undefined optional field", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(validResponse());

    await getExaContents(
      {
        urls: [SOURCE_URL],
        maxCharacters: undefined,
        maxAgeHours: undefined,
        livecrawlTimeout: undefined,
      },
      { fetch: fetchMock },
    );

    expect(requestBody(fetchMock)).toEqual({
      urls: [SOURCE_URL],
      highlights: true,
    });
  });

  it("preserves supplied URL strings and order without normalization", async () => {
    const urls = [
      "https://EXAMPLE.com/path",
      "http://example.com:80/source?b=2&a=1#fragment",
    ];
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(validResponse());

    await getExaContents({ urls }, { fetch: fetchMock });

    expect(requestBody(fetchMock).urls).toEqual(urls);
  });

  it.each([
    ["one URL", { urls: [SOURCE_URL] }],
    [
      "ten URLs",
      {
        urls: Array.from(
          { length: 10 },
          (_, index) => `https://example.com/${index}`,
        ),
      },
    ],
    ["2,048-character URL", { urls: [exactLengthUrl(2_048)] }],
    ["minimum maxCharacters", { urls: [SOURCE_URL], maxCharacters: 1 }],
    ["maximum maxCharacters", { urls: [SOURCE_URL], maxCharacters: 10_000 }],
    ["minimum maxAgeHours", { urls: [SOURCE_URL], maxAgeHours: -1 }],
    ["maximum maxAgeHours", { urls: [SOURCE_URL], maxAgeHours: 720 }],
    ["minimum livecrawlTimeout", { urls: [SOURCE_URL], livecrawlTimeout: 1 }],
    [
      "maximum livecrawlTimeout",
      { urls: [SOURCE_URL], livecrawlTimeout: 90_000 },
    ],
  ])("accepts %s boundary", async (_label, params) => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(validResponse());

    await expect(
      getExaContents(params, { fetch: fetchMock }),
    ).resolves.toMatchObject({ results: [], statuses: [] });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([
    ["null params", null, /parameters.*object/i],
    ["array params", [], /parameters.*object/i],
    ["unknown property", { urls: [SOURCE_URL], summary: true }, /unsupported/i],
    ["missing urls", {}, /urls/i],
    ["non-array urls", { urls: SOURCE_URL }, /urls.*array/i],
    ["empty urls", { urls: [] }, /urls.*1.*10/i],
    [
      "eleven urls",
      {
        urls: Array.from(
          { length: 11 },
          (_, index) => `https://example.com/${index}`,
        ),
      },
      /urls.*1.*10/i,
    ],
    ["non-string URL", { urls: [42] }, /urls.*url/i],
    ["blank URL", { urls: ["   "] }, /urls.*url/i],
    ["leading whitespace", { urls: [` ${SOURCE_URL}`] }, /whitespace|url/i],
    ["trailing whitespace", { urls: [`${SOURCE_URL}\n`] }, /whitespace|url/i],
    ["relative URL", { urls: ["/source"] }, /absolute|http/i],
    ["unsupported protocol", { urls: ["ftp://example.com/source"] }, /http/i],
    [
      "embedded username",
      { urls: ["https://user@example.com/source"] },
      /credentials/i,
    ],
    [
      "embedded password",
      { urls: ["https://user:secret@example.com/source"] },
      /credentials/i,
    ],
    ["oversized URL", { urls: [exactLengthUrl(2_049)] }, /2,?048/i],
    ["duplicate URL", { urls: [SOURCE_URL, SOURCE_URL] }, /duplicate|unique/i],
    [
      "maxCharacters below range",
      { urls: [SOURCE_URL], maxCharacters: 0 },
      /maxCharacters.*1.*10,?000/i,
    ],
    [
      "maxCharacters above range",
      { urls: [SOURCE_URL], maxCharacters: 10_001 },
      /maxCharacters.*1.*10,?000/i,
    ],
    [
      "fractional maxCharacters",
      { urls: [SOURCE_URL], maxCharacters: 1.5 },
      /maxCharacters.*integer/i,
    ],
    [
      "maxAgeHours below range",
      { urls: [SOURCE_URL], maxAgeHours: -2 },
      /maxAgeHours.*-1.*720/i,
    ],
    [
      "maxAgeHours above range",
      { urls: [SOURCE_URL], maxAgeHours: 721 },
      /maxAgeHours.*-1.*720/i,
    ],
    [
      "non-finite maxAgeHours",
      { urls: [SOURCE_URL], maxAgeHours: Number.POSITIVE_INFINITY },
      /maxAgeHours.*integer/i,
    ],
    [
      "livecrawlTimeout below range",
      { urls: [SOURCE_URL], livecrawlTimeout: 0 },
      /livecrawlTimeout.*1.*90,?000/i,
    ],
    [
      "livecrawlTimeout above range",
      { urls: [SOURCE_URL], livecrawlTimeout: 90_001 },
      /livecrawlTimeout.*1.*90,?000/i,
    ],
    [
      "fractional livecrawlTimeout",
      { urls: [SOURCE_URL], livecrawlTimeout: 1.5 },
      /livecrawlTimeout.*integer/i,
    ],
  ])(
    "rejects %s before API-key lookup or fetch",
    async (_label, params, pattern) => {
      await expectRejectedBeforeFetch(params, pattern as RegExp);
    },
  );

  it.each([undefined, "", "   "])(
    "rejects missing or blank EXA_API_KEY before fetch (%s)",
    async (apiKey) => {
      if (apiKey === undefined) vi.stubEnv("EXA_API_KEY", undefined);
      else vi.stubEnv("EXA_API_KEY", apiKey);
      const fetchMock = vi.fn<typeof fetch>();

      await expect(
        getExaContents({ urls: [SOURCE_URL] }, { fetch: fetchMock }),
      ).rejects.toThrow(/EXA_API_KEY.*contents/i);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("distinguishes caller cancellation from timeout without exposing secrets", async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchMock = vi.fn<typeof fetch>();

    const error = await getExaContents(
      { urls: [SOURCE_URL] },
      { fetch: fetchMock, signal: controller.signal, timeoutMs: 10 },
    ).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      "Exa contents request was cancelled.",
    );
    expect((error as Error).message).not.toContain(FAKE_API_KEY);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses a 120-second default deadline covering pending fetch", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("request aborted", "AbortError"));
          });
        }),
    );

    const promise = getExaContents(
      { urls: [SOURCE_URL] },
      { fetch: fetchMock },
    );
    const rejection = expect(promise).rejects.toThrow(
      "Exa contents request timed out.",
    );
    await vi.advanceTimersByTimeAsync(119_999);
    expect(fetchMock).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);

    await rejection;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("applies timeout to pending body reads and cancels reader", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(pendingResponse({}, cancel));

    const promise = getExaContents(
      { urls: [SOURCE_URL] },
      { fetch: fetchMock, timeoutMs: 10 },
    );
    const rejection = expect(promise).rejects.toThrow(
      "Exa contents request timed out.",
    );
    await vi.advanceTimersByTimeAsync(10);

    await rejection;
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("does not await hanging reader cancellation after timeout", async () => {
    const cancel = vi.fn(() => new Promise<void>(() => undefined));
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(pendingResponse({}, cancel));
    const stillPending = Symbol("still pending");

    const outcome = await Promise.race([
      getExaContents(
        { urls: [SOURCE_URL] },
        { fetch: fetchMock, timeoutMs: 1 },
      ).catch((error: unknown) => error),
      new Promise<typeof stillPending>((resolve) => {
        setTimeout(() => resolve(stillPending), 50);
      }),
    ]);

    expect(outcome).not.toBe(stillPending);
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toBe("Exa contents request timed out.");
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("unblocks pending body read when caller aborts", async () => {
    const controller = new AbortController();
    const cancel = vi.fn();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(pendingResponse({}, cancel));

    const promise = getExaContents(
      { urls: [SOURCE_URL] },
      { fetch: fetchMock, signal: controller.signal, timeoutMs: 60_000 },
    );
    await Promise.resolve();
    controller.abort();

    await expect(promise).rejects.toThrow(
      "Exa contents request was cancelled.",
    );
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("accepts success body at 5 MiB", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(sizedSuccessBody(5 * 1024 * 1024), { status: 200 }),
      );

    await expect(
      getExaContents({ urls: [SOURCE_URL] }, { fetch: fetchMock }),
    ).resolves.toMatchObject({ results: [], statuses: [] });
  });

  it("rejects and cancels success body over 5 MiB without awaiting cancel", async () => {
    const cancel = vi.fn(() => new Promise<void>(() => undefined));
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        streamResponse([sizedSuccessBody(5 * 1024 * 1024 + 1)], {}, cancel),
      );
    const stillPending = Symbol("still pending");

    const outcome = await Promise.race([
      getExaContents({ urls: [SOURCE_URL] }, { fetch: fetchMock }).catch(
        (error: unknown) => error,
      ),
      new Promise<typeof stillPending>((resolve) => {
        setTimeout(() => resolve(stillPending), 50);
      }),
    ]);

    expect(outcome).not.toBe(stillPending);
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toMatch(/5 MiB/i);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("bounds and cancels error body over 64 KiB", async () => {
    const cancel = vi.fn();
    const response = streamResponse(
      [new TextEncoder().encode(`failure ${"x".repeat(64 * 1024)}`)],
      { status: 429 },
      cancel,
    );
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response);

    const error = await getExaContents(
      { urls: [SOURCE_URL] },
      { fetch: fetchMock },
    ).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/HTTP 429/);
    expect((error as Error).message.length).toBeLessThan(1_500);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each([402, 429, 500, 503])(
    "does not retry HTTP %s responses",
    async (status) => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(null, { status }));

      await expect(
        getExaContents({ urls: [SOURCE_URL] }, { fetch: fetchMock }),
      ).rejects.toThrow(new RegExp(`HTTP ${status}`));
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );

  it("does not retry thrown network failures", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error("socket failed"));

    await expect(
      getExaContents({ urls: [SOURCE_URL] }, { fetch: fetchMock }),
    ).rejects.toThrow("Exa contents request failed.");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("sanitizes bounded request-level errors", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse(
        {
          requestId: `request-${FAKE_API_KEY}`,
          error: `bad URL for ${FAKE_API_KEY}`,
        },
        { status: 400 },
      ),
    );

    const error = await getExaContents(
      { urls: [SOURCE_URL] },
      { fetch: fetchMock },
    ).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/HTTP 400/);
    expect((error as Error).message).not.toContain(FAKE_API_KEY);
    expect((error as Error).message.length).toBeLessThan(1_500);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("does not reproduce a marker-shaped API key in a success response", async () => {
    const markerShapedKey = "[REDACTED]";
    vi.stubEnv("EXA_API_KEY", markerShapedKey);
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        requestId: `request-${markerShapedKey}`,
        results: [{ title: `Title ${markerShapedKey}` }],
        statuses: [],
      }),
    );

    const result = await getExaContents(
      { urls: [SOURCE_URL] },
      { fetch: fetchMock },
    );

    expect(JSON.stringify(result)).not.toContain(markerShapedKey);
  });

  it("does not reproduce a short API key in a request-level error", async () => {
    const shortKey = "RED";
    vi.stubEnv("EXA_API_KEY", shortKey);
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        jsonResponse(
          { error: `request rejected for ${shortKey}` },
          { status: 400 },
        ),
      );

    const error = await getExaContents(
      { urls: [SOURCE_URL] },
      { fetch: fetchMock },
    ).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain(shortKey);
  });

  it.each([
    ["null", null],
    ["array", []],
    ["missing results", { statuses: [] }],
    ["missing statuses", { results: [] }],
    ["non-array results", { results: {}, statuses: [] }],
    ["non-array statuses", { results: [], statuses: {} }],
  ])("rejects malformed top-level response: %s", async (_label, response) => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse(response));

    await expect(
      getExaContents({ urls: [SOURCE_URL] }, { fetch: fetchMock }),
    ).rejects.toThrow("Exa returned an invalid or malformed JSON response.");
  });

  it("accepts mixed per-URL statuses and preserves both array orders", async () => {
    const response = {
      requestId: "req-mixed",
      results: [
        {
          id: "https://example.com/second",
          url: "https://example.com/second",
          title: "Second",
          publishedDate: "2026-01-02",
          author: "Author",
          text: "Bounded text",
          highlights: ["Highlight"],
          futureResultField: { retained: true },
        },
        { id: "https://example.com/first", url: "https://example.com/first" },
      ],
      statuses: [
        {
          id: "https://example.com/first",
          status: "error",
          error: { tag: "CRAWL_TIMEOUT", httpStatusCode: 408 },
        },
        {
          id: "https://example.com/second",
          status: "success",
          source: "cached",
        },
      ],
      costDollars: { total: 0.002, contents: { text: 0.001 } },
      futureTopLevelField: { retained: true },
    };
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse(response));

    await expect(
      getExaContents({ urls: [SOURCE_URL] }, { fetch: fetchMock }),
    ).resolves.toEqual(response);
  });

  it("accepts HTTP 200 with all-error statuses and no results", async () => {
    const response = {
      results: [],
      statuses: [
        { id: SOURCE_URL, status: "error", error: { tag: "CRAWL_FAILED" } },
      ],
    };
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse(response));

    await expect(
      getExaContents({ urls: [SOURCE_URL] }, { fetch: fetchMock }),
    ).resolves.toEqual(response);
  });

  it("retains malformed individual entries for defensive formatting later", async () => {
    const response = {
      results: [null, 42, "unexpected", { title: "valid enough" }],
      statuses: [null, false, { status: "error" }],
    };
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse(response));

    await expect(
      getExaContents({ urls: [SOURCE_URL] }, { fetch: fetchMock }),
    ).resolves.toEqual(response);
  });

  it("rejects excessively deep response tree with fixed safe error", async () => {
    const response = new Response("{}", { status: 200 });
    vi.spyOn(JSON, "parse").mockReturnValue({
      results: [],
      statuses: [],
      extra: nestedObject(20_000, `hidden ${FAKE_API_KEY}`),
    });
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response);

    const error = await getExaContents(
      { urls: [SOURCE_URL] },
      { fetch: fetchMock },
    ).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      "Exa returned an invalid or malformed JSON response.",
    );
    expect((error as Error).message).not.toContain(FAKE_API_KEY);
  });

  it("rejects excessively wide response tree with fixed safe error", async () => {
    const response = new Response("{}", { status: 200 });
    vi.spyOn(JSON, "parse").mockReturnValue({
      results: [],
      statuses: [],
      extra: Array.from({ length: 100_001 }, () => null),
    });
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response);

    await expect(
      getExaContents({ urls: [SOURCE_URL] }, { fetch: fetchMock }),
    ).rejects.toThrow("Exa returned an invalid or malformed JSON response.");
  });

  it("stops reading wide response children at the node budget", async () => {
    let indexedReads = 0;
    const wideResults = new Proxy(new Array<unknown>(200_000), {
      get(target, property, receiver) {
        if (typeof property === "string" && /^\d+$/.test(property)) {
          indexedReads += 1;
        }
        return Reflect.get(target, property, receiver);
      },
    });
    const response = new Response("{}", { status: 200 });
    vi.spyOn(JSON, "parse").mockReturnValue({
      results: wideResults,
      statuses: [],
    });
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response);

    await expect(
      getExaContents({ urls: [SOURCE_URL] }, { fetch: fetchMock }),
    ).rejects.toThrow("Exa returned an invalid or malformed JSON response.");
    expect(indexedReads).toBeLessThanOrEqual(100_000);
  });

  it("stops reading wide object values at the node budget", async () => {
    let propertyReads = 0;
    const keys = Array.from({ length: 200_000 }, (_, index) => String(index));
    const wideObject = new Proxy<Record<string, unknown>>(
      {},
      {
        ownKeys: () => keys,
        getOwnPropertyDescriptor: () => ({
          configurable: true,
          enumerable: true,
        }),
        get: () => {
          propertyReads += 1;
          return null;
        },
      },
    );
    const response = new Response("{}", { status: 200 });
    vi.spyOn(JSON, "parse").mockReturnValue({
      results: [],
      statuses: [],
      extra: wideObject,
    });
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response);

    await expect(
      getExaContents({ urls: [SOURCE_URL] }, { fetch: fetchMock }),
    ).rejects.toThrow("Exa returned an invalid or malformed JSON response.");
    expect(propertyReads).toBeLessThanOrEqual(100_000);
  });

  it("redacts key variants through results, statuses, cost, and unknown fields", async () => {
    const configuredKey = `  ${FAKE_API_KEY}\n`;
    vi.stubEnv("EXA_API_KEY", configuredKey);
    const response = {
      requestId: `request-${FAKE_API_KEY}`,
      results: [
        {
          id: `id-${FAKE_API_KEY}`,
          title: `Title ${configuredKey}`,
          text: `Text ${FAKE_API_KEY}`,
          highlights: [`Highlight ${configuredKey}`],
          [`result-${FAKE_API_KEY}`]: configuredKey,
        },
      ],
      statuses: [
        {
          id: `id-${FAKE_API_KEY}`,
          status: "error",
          error: {
            tag: `tag-${FAKE_API_KEY}`,
            [`error-${FAKE_API_KEY}`]: configuredKey,
          },
        },
      ],
      costDollars: { [`cost-${FAKE_API_KEY}`]: 0.01 },
      [`extra-${FAKE_API_KEY}`]: { nested: configuredKey },
    };
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse(response));

    const result = await getExaContents(
      { urls: [SOURCE_URL] },
      { fetch: fetchMock },
    );
    const serialized = JSON.stringify(result);

    expect(serialized).not.toContain(FAKE_API_KEY);
    expect(serialized).toContain("[REDACTED]");
    expect(result).toMatchObject({
      requestId: "request-[REDACTED]",
      results: [
        {
          id: "id-[REDACTED]",
          title: "Title [REDACTED]",
          text: "Text [REDACTED]",
          highlights: ["Highlight [REDACTED]"],
          "result-[REDACTED]": "[REDACTED]",
        },
      ],
      statuses: [
        {
          id: "id-[REDACTED]",
          error: {
            tag: "tag-[REDACTED]",
            "error-[REDACTED]": "[REDACTED]",
          },
        },
      ],
      costDollars: { "cost-[REDACTED]": 0.01 },
      "extra-[REDACTED]": { nested: "[REDACTED]" },
    });
  });
});
