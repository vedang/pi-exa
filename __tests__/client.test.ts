import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ExaSearchParams, searchExa } from "../src/client.js";

const FAKE_API_KEY = "exa-test-key-never-real";
const SEARCH_URL = "https://api.exa.ai/search";

type FetchMock = ReturnType<typeof vi.fn<typeof fetch>>;

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  });
}

function requestBody(fetchMock: FetchMock): Record<string, unknown> {
  const init = fetchMock.mock.calls[0]?.[1];
  if (typeof init?.body !== "string") {
    throw new Error("Expected search request to have a JSON string body");
  }
  return JSON.parse(init.body) as Record<string, unknown>;
}

async function expectRejectedBeforeFetch(
  params: Record<string, unknown>,
  pattern: RegExp,
): Promise<void> {
  const fetchMock = vi.fn<typeof fetch>();

  await expect(
    searchExa(params as unknown as ExaSearchParams, { fetch: fetchMock }),
  ).rejects.toThrow(pattern);
  expect(fetchMock).not.toHaveBeenCalled();
}

describe("searchExa", () => {
  beforeEach(() => {
    vi.stubEnv("EXA_API_KEY", FAKE_API_KEY);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("sends canonical auto/highlights defaults with Bearer authentication", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        requestId: "req-default",
        searchType: "auto",
        results: [],
      }),
    );

    await searchExa({ query: "Pi coding agent" }, { fetch: fetchMock });

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(SEARCH_URL);
    expect(init).toMatchObject({ method: "POST" });
    expect(new Headers(init?.headers)).toEqual(
      new Headers({
        Authorization: `Bearer ${FAKE_API_KEY}`,
        "Content-Type": "application/json",
      }),
    );
    expect(new Headers(init?.headers).has("x-api-key")).toBe(false);
    expect(requestBody(fetchMock)).toEqual({
      query: "Pi coding agent",
      type: "auto",
      numResults: 10,
      contents: { highlights: true },
    });
  });

  it("maps supplied options exactly and nests maxAgeHours under contents", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        requestId: "req-options",
        searchType: "deep",
        results: [],
      }),
    );
    const outputSchema = {
      type: "object",
      required: ["summary"],
      properties: { summary: { type: "string" } },
    };

    await searchExa(
      {
        query: "official TypeScript release notes",
        type: "deep",
        numResults: 4,
        category: "publication",
        userLocation: "us",
        includeDomains: ["typescriptlang.org"],
        excludeDomains: ["devblogs.microsoft.com"],
        startPublishedDate: "2025-01-01T00:00:00.000Z",
        endPublishedDate: "2025-12-31T23:59:59.000Z",
        moderation: true,
        additionalQueries: ["TypeScript compiler release notes"],
        maxAgeHours: 24,
        systemPrompt: "Prefer official sources.",
        outputSchema,
      },
      { fetch: fetchMock },
    );

    expect(requestBody(fetchMock)).toEqual({
      query: "official TypeScript release notes",
      type: "deep",
      numResults: 4,
      category: "publication",
      userLocation: "US",
      includeDomains: ["typescriptlang.org"],
      excludeDomains: ["devblogs.microsoft.com"],
      startPublishedDate: "2025-01-01T00:00:00.000Z",
      endPublishedDate: "2025-12-31T23:59:59.000Z",
      moderation: true,
      additionalQueries: ["TypeScript compiler release notes"],
      systemPrompt: "Prefer official sources.",
      outputSchema,
      contents: { highlights: true, maxAgeHours: 24 },
    });
  });

  it("omits undefined options from the request", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        requestId: "req-omitted",
        searchType: "fast",
        results: [],
      }),
    );

    await searchExa(
      {
        query: "Exa",
        type: "fast",
        numResults: undefined,
        category: undefined,
        includeDomains: undefined,
        maxAgeHours: undefined,
      },
      { fetch: fetchMock },
    );

    expect(requestBody(fetchMock)).toEqual({
      query: "Exa",
      type: "fast",
      numResults: 10,
      contents: { highlights: true },
    });
  });

  it.each([undefined, "", "   "])(
    "rejects missing or blank EXA_API_KEY before fetch (%s)",
    async (apiKey) => {
      if (apiKey === undefined) {
        vi.stubEnv("EXA_API_KEY", undefined);
      } else {
        vi.stubEnv("EXA_API_KEY", apiKey);
      }
      const fetchMock = vi.fn<typeof fetch>();

      await expect(
        searchExa({ query: "Exa" }, { fetch: fetchMock }),
      ).rejects.toThrow(/EXA_API_KEY/);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    [{ query: "" }, /query/i],
    [{ query: "   " }, /query/i],
    [{ query: "Exa", numResults: 0 }, /numResults/i],
    [{ query: "Exa", numResults: 101 }, /numResults/i],
    [{ query: "Exa", numResults: 1.5 }, /numResults/i],
    [{ query: "Exa", userLocation: "USA" }, /userLocation/i],
    [{ query: "Exa", includeDomains: [" "] }, /includeDomains/i],
    [{ query: "Exa", excludeDomains: [""] }, /excludeDomains/i],
    [
      { query: "Exa", additionalQueries: [" "], type: "deep" },
      /additionalQueries/i,
    ],
    [{ query: "Exa", maxAgeHours: -2 }, /maxAgeHours/i],
  ] as const)(
    "rejects invalid input before fetch: %j",
    async (params, pattern) => {
      const fetchMock = vi.fn<typeof fetch>();

      await expect(searchExa(params, { fetch: fetchMock })).rejects.toThrow(
        pattern,
      );
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each(["auto", "fast", "instant"] as const)(
    "rejects additionalQueries for non-deep type %s",
    async (type) => {
      const fetchMock = vi.fn<typeof fetch>();

      await expect(
        searchExa(
          { query: "Exa", type, additionalQueries: ["another angle"] },
          { fetch: fetchMock },
        ),
      ).rejects.toThrow(/additionalQueries.*deep/i);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    [-2, "below minimum"],
    [721, "above maximum"],
    [1.5, "fractional"],
    ["24", "non-number"],
  ])("rejects %s maxAgeHours (%s) before fetch", async (value) => {
    await expectRejectedBeforeFetch(
      { query: "Exa", maxAgeHours: value },
      /maxAgeHours/i,
    );
  });

  it.each([-1, 0, 720])("accepts maxAgeHours boundary %s", async (value) => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ results: [] }));

    await searchExa({ query: "Exa", maxAgeHours: value }, { fetch: fetchMock });

    expect(requestBody(fetchMock).contents).toEqual({
      highlights: true,
      maxAgeHours: value,
    });
  });

  it.each([
    [[], "empty"],
    [Array.from({ length: 11 }, (_, index) => `query ${index}`), "too long"],
    [["valid", "   "], "blank entry"],
  ])("rejects %s additionalQueries (%s) before fetch", async (value) => {
    await expectRejectedBeforeFetch(
      { query: "Exa", type: "deep", additionalQueries: value },
      /additionalQueries/i,
    );
  });

  it.each([1, 10])(
    "accepts %s additionalQueries in deep mode",
    async (length) => {
      const additionalQueries = Array.from(
        { length },
        (_, index) => `query ${index}`,
      );
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValue(jsonResponse({ results: [] }));

      await searchExa(
        { query: "Exa", type: "deep", additionalQueries },
        { fetch: fetchMock },
      );

      expect(requestBody(fetchMock).additionalQueries).toEqual(
        additionalQueries,
      );
    },
  );

  it.each([
    ["2025-02-29", "impossible date"],
    ["2025-01-01T12:00:00", "timestamp without timezone"],
    ["2025-01-01T12:00Z", "timestamp without seconds"],
    ["2025-01-01T12:00:00+24:00", "invalid timezone offset"],
  ])("rejects invalid publication date %s (%s)", async (value) => {
    await expectRejectedBeforeFetch(
      { query: "Exa", startPublishedDate: value },
      /startPublishedDate/i,
    );
  });

  it.each([
    ["2024-02-29", "date-only"],
    ["2025-01-01T12:34:56Z", "UTC timestamp"],
    ["2025-01-01T12:34:56.123+05:30", "offset timestamp"],
  ])("accepts publication date %s (%s)", async (value) => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ results: [] }));

    await searchExa(
      { query: "Exa", endPublishedDate: value },
      { fetch: fetchMock },
    );

    expect(requestBody(fetchMock).endPublishedDate).toBe(value);
  });

  it.each([
    [{}, "missing root type"],
    [{ type: "string" }, "unsupported root type"],
    [{ type: 1 }, "non-string root type"],
  ])("rejects output schema with %s (%s)", async (outputSchema) => {
    await expectRejectedBeforeFetch(
      { query: "Exa", outputSchema },
      /outputSchema.*type/i,
    );
  });

  it("rejects output schema object nesting deeper than two levels", async () => {
    const outputSchema = {
      type: "object",
      properties: {
        child: {
          type: "object",
          properties: {
            grandchild: { type: "object", properties: {} },
          },
        },
      },
    };

    await expectRejectedBeforeFetch(
      { query: "Exa", outputSchema },
      /outputSchema.*depth/i,
    );
  });

  it("rejects output schemas with more than ten total properties", async () => {
    const rootProperties = Object.fromEntries(
      Array.from({ length: 6 }, (_, index) => [
        `root${index}`,
        { type: "string" },
      ]),
    );
    const nestedProperties = Object.fromEntries(
      Array.from({ length: 5 }, (_, index) => [
        `nested${index}`,
        { type: "string" },
      ]),
    );
    rootProperties.child = {
      type: "object",
      properties: nestedProperties,
    };

    await expectRejectedBeforeFetch(
      {
        query: "Exa",
        outputSchema: { type: "object", properties: rootProperties },
      },
      /outputSchema.*10.*properties/i,
    );
  });

  it("rejects cyclic and non-JSON output schema values", async () => {
    const cyclic: Record<string, unknown> = { type: "object" };
    cyclic.properties = { self: cyclic };

    const invalidSchemas: Record<string, unknown>[] = [
      cyclic,
      { type: "text", example: undefined },
      { type: "text", example: () => "not JSON" },
      { type: "text", example: 1n },
      { type: "text", example: Number.NaN },
      { type: "text", example: new Date("2025-01-01T00:00:00Z") },
    ];

    for (const outputSchema of invalidSchemas) {
      await expectRejectedBeforeFetch(
        { query: "Exa", outputSchema },
        /outputSchema.*JSON/i,
      );
    }
  });

  it.each([
    { type: "text" },
    {
      type: "object",
      properties: {
        entries: {
          type: "array",
          items: {
            type: "object",
            properties: { label: { type: "string" } },
          },
        },
      },
    },
  ])("accepts supported output schema %#", async (outputSchema) => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ results: [] }));

    await searchExa({ query: "Exa", outputSchema }, { fetch: fetchMock });

    expect(requestBody(fetchMock).outputSchema).toEqual(outputSchema);
  });

  it.each([
    ["company", { excludeDomains: ["example.com"] }, "excludeDomains"],
    [
      "company",
      { startPublishedDate: "2025-01-01T00:00:00Z" },
      "startPublishedDate",
    ],
    [
      "people",
      { endPublishedDate: "2025-01-02T00:00:00Z" },
      "endPublishedDate",
    ],
  ] as const)(
    "rejects %s category combined with %s",
    async (category, option, field) => {
      const fetchMock = vi.fn<typeof fetch>();

      await expect(
        searchExa({ query: "Exa", category, ...option }, { fetch: fetchMock }),
      ).rejects.toThrow(new RegExp(`${field}.*${category}`, "i"));
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("passes the AbortSignal to fetch and reports cancellation safely", async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async (_url, init) => {
        expect(init?.signal).toBe(controller.signal);
        throw new DOMException("request aborted", "AbortError");
      });

    const promise = searchExa(
      { query: "Exa" },
      { fetch: fetchMock, signal: controller.signal },
    );

    await expect(promise).rejects.toThrow(/cancel|abort/i);
    await expect(promise).rejects.not.toThrow(FAKE_API_KEY);
  });

  it.each([
    [
      "JSON",
      jsonResponse(
        { error: `invalid request for ${FAKE_API_KEY}`, detail: "bad filter" },
        { status: 400 },
      ),
    ],
    [
      "text",
      new Response(`rate limited ${FAKE_API_KEY} ${"x".repeat(10_000)}`, {
        status: 429,
        headers: { "Content-Type": "text/plain" },
      }),
    ],
  ])("sanitizes and bounds non-2xx %s errors", async (_kind, response) => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response);

    const error = await searchExa({ query: "Exa" }, { fetch: fetchMock }).catch(
      (cause: unknown) => cause,
    );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/HTTP (400|429)/);
    expect((error as Error).message).not.toContain(FAKE_API_KEY);
    expect((error as Error).message.length).toBeLessThan(1_500);
  });

  it("rejects a non-JSON success response without leaking its body", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(`not-json ${FAKE_API_KEY}`, { status: 200 }),
      );

    const error = await searchExa({ query: "Exa" }, { fetch: fetchMock }).catch(
      (cause: unknown) => cause,
    );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/invalid|malformed|JSON/i);
    expect((error as Error).message).not.toContain(FAKE_API_KEY);
  });

  it("preserves current and deprecated search type metadata", async () => {
    const response = {
      requestId: "req-search-types",
      searchType: "deep",
      resolvedSearchType: "deep-lite",
      results: [],
    };
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse(response));

    const result = await searchExa(
      { query: "Exa", type: "deep" },
      { fetch: fetchMock },
    );

    expect(result.searchType).toBe("deep");
    expect(result.resolvedSearchType).toBe("deep-lite");
  });

  it("returns parsed raw and structured response fields", async () => {
    const response = {
      requestId: "req-response",
      searchType: "deep",
      results: [
        { title: "Exa", url: "https://exa.ai", highlights: ["Search"] },
      ],
      output: {
        content: { summary: "Grounded summary" },
        grounding: [
          {
            field: "summary",
            citations: [{ url: "https://exa.ai", title: "Exa" }],
            confidence: "high",
          },
        ],
      },
      costDollars: { total: 0.01 },
    };
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse(response));

    await expect(
      searchExa({ query: "Exa", type: "deep" }, { fetch: fetchMock }),
    ).resolves.toEqual(response);
  });
});
