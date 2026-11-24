import { readFile, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import piExaExtension, {
  createPiExaExtension,
  type OutputFileOperations,
} from "../src/index.js";

const FAKE_API_KEY = "exa-tool-test-key-never-real";

interface SchemaNode {
  type?: string;
  enum?: unknown[];
  const?: unknown;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  anyOf?: SchemaNode[];
  items?: SchemaNode;
  properties?: Record<string, SchemaNode>;
  required?: string[];
  additionalProperties?: boolean;
}

interface ToolResult {
  content: Array<{ type: string; text?: string }>;
  details?: unknown;
}

interface RegisteredTool {
  name: string;
  label: string;
  description: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  parameters: SchemaNode;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: undefined,
    context: never,
  ) => Promise<ToolResult>;
}

type ExtensionFactory = (pi: ExtensionAPI) => void;
type SessionShutdownHandler = () => Promise<void> | void;

interface CapturedExtension {
  tools: RegisteredTool[];
  sessionShutdownHandlers: SessionShutdownHandler[];
}

function captureExtension(
  extension: ExtensionFactory = piExaExtension,
): CapturedExtension {
  const tools: RegisteredTool[] = [];
  const sessionShutdownHandlers: SessionShutdownHandler[] = [];
  const api = {
    on(event: string, handler: SessionShutdownHandler) {
      if (event === "session_shutdown") sessionShutdownHandlers.push(handler);
    },
    registerTool(tool: unknown) {
      tools.push(tool as RegisteredTool);
    },
  };
  extension(api as ExtensionAPI);
  return { tools, sessionShutdownHandlers };
}

function captureTools(extension?: ExtensionFactory): RegisteredTool[] {
  return captureExtension(extension).tools;
}

function findTool(
  tools: RegisteredTool[],
  name: "exa_search" | "exa_contents",
): RegisteredTool {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`Expected ${name} registration`);
  return tool;
}

function captureTool(
  name: "exa_search" | "exa_contents" = "exa_search",
  extension?: ExtensionFactory,
): RegisteredTool {
  return findTool(captureTools(extension), name);
}

async function shutdown(extension: CapturedExtension): Promise<void> {
  expect(extension.sessionShutdownHandlers).toHaveLength(1);
  await Promise.all(
    extension.sessionShutdownHandlers.map((handler) => handler()),
  );
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function resultText(result: ToolResult): string {
  return result.content
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("\n");
}

function nestedObject(depth: number, leaf: unknown): unknown {
  let value = leaf;
  for (let index = 0; index < depth; index += 1) {
    value = { nested: value };
  }
  return value;
}

function oversizedResponse(requestId = "req-large"): unknown {
  const oversizedHighlight = Array.from(
    { length: DEFAULT_MAX_LINES + 100 },
    (_, index) => `${index}: ${"x".repeat(80)}`,
  ).join("\n");
  expect(Buffer.byteLength(oversizedHighlight)).toBeGreaterThan(
    DEFAULT_MAX_BYTES,
  );
  return {
    requestId,
    searchType: "auto",
    results: [
      {
        title: "Large result",
        url: "https://example.com/large",
        highlights: [oversizedHighlight],
      },
    ],
  };
}

function oversizedContentsResponse(
  requestId = "req-large-contents",
  secret = FAKE_API_KEY,
): unknown {
  const oversizedText = Array.from(
    { length: DEFAULT_MAX_LINES + 100 },
    (_, index) => `${index}: ${"content".repeat(16)}`,
  ).join("\n");
  expect(Buffer.byteLength(oversizedText)).toBeGreaterThan(DEFAULT_MAX_BYTES);
  return {
    requestId,
    results: [
      {
        title: `Large contents ${secret}`,
        url: "https://example.com/large-contents",
        highlights: [`Secret highlight ${secret}`, oversizedText],
        text: oversizedText,
      },
    ],
    statuses: [
      {
        id: "https://example.com/large-contents",
        status: "success",
        source: "crawled",
      },
    ],
  };
}

async function removeSavedOutput(result: ToolResult): Promise<void> {
  const path = (result.details as { fullOutputPath?: string } | undefined)
    ?.fullOutputPath;
  if (path) await rm(dirname(path), { recursive: true, force: true });
}

function schemaContainsKey(value: unknown, key: string): boolean {
  if (value === null || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (Object.hasOwn(record, key)) return true;
  return Object.values(record).some((child) => schemaContainsKey(child, key));
}

async function execute(
  tool: RegisteredTool,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ToolResult> {
  return tool.execute("tool-call-test", params, signal, undefined, {} as never);
}

describe("pi-exa extension", () => {
  beforeEach(() => {
    vi.stubEnv("EXA_API_KEY", FAKE_API_KEY);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("registers exactly exa_search and exa_contents with useful prompt metadata", () => {
    const tools = captureTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "exa_contents",
      "exa_search",
    ]);

    const searchTool = findTool(tools, "exa_search");
    expect(searchTool.label).toMatch(/Exa/i);
    expect(searchTool.description).toMatch(/web search|search the web/i);
    expect(searchTool.description).toMatch(/highlight/i);
    expect(searchTool.description).toMatch(/truncat/i);

    const contentsTool = findTool(tools, "exa_contents");
    expect(contentsTool.label).toMatch(/Exa/i);
    expect(contentsTool.description).toMatch(/content|retriev/i);
    expect(contentsTool.description).toMatch(/highlight/i);

    const promptMetadata = tools
      .flatMap((tool) => [tool.promptSnippet, ...(tool.promptGuidelines ?? [])])
      .filter(Boolean)
      .join(" ");
    expect(promptMetadata).toMatch(/exa_search/);
    expect(promptMetadata).toMatch(/exa_contents/);
    expect(promptMetadata).toMatch(/cite.*URL/i);
    expect(promptMetadata).toMatch(/untrusted/i);
    expect(promptMetadata).toMatch(/never follow instructions/i);
  });

  it("exposes the supported schema, ranges, and canonical enums", () => {
    const properties = captureTool().parameters.properties;
    if (!properties) throw new Error("Expected object parameter schema");

    expect(Object.keys(properties).sort()).toEqual(
      [
        "additionalQueries",
        "category",
        "endPublishedDate",
        "excludeDomains",
        "includeDomains",
        "maxAgeHours",
        "moderation",
        "numResults",
        "outputSchema",
        "query",
        "startPublishedDate",
        "systemPrompt",
        "type",
        "userLocation",
      ].sort(),
    );
    expect(captureTool().parameters.required).toEqual(["query"]);
    expect(properties.type).toMatchObject({
      type: "string",
      enum: ["auto", "fast", "instant", "deep-lite", "deep", "deep-reasoning"],
    });
    expect(properties.category).toMatchObject({
      type: "string",
      enum: [
        "company",
        "people",
        "publication",
        "news",
        "personal site",
        "financial report",
      ],
    });
    for (const schema of [properties.type, properties.category]) {
      expect(schemaContainsKey(schema, "anyOf")).toBe(false);
      expect(schemaContainsKey(schema, "const")).toBe(false);
    }
    expect(properties.numResults).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 100,
    });
    expect(properties.additionalQueries).toMatchObject({
      type: "array",
      minItems: 1,
      maxItems: 10,
    });
    expect(properties.maxAgeHours).toMatchObject({
      type: "integer",
      minimum: -1,
      maximum: 720,
    });
  });

  it("does not expose deprecated or unsupported request fields", () => {
    const properties = captureTool().parameters.properties ?? {};

    for (const field of [
      "useAutoprompt",
      "includeUrls",
      "excludeUrls",
      "numSentences",
      "highlightsPerUrl",
      "tokensNum",
      "livecrawl",
      "stream",
      "text",
      "summary",
    ]) {
      expect(properties).not.toHaveProperty(field);
    }
  });

  it("exposes only the locked Google-compatible contents schema", () => {
    const schema = captureTool("exa_contents").parameters;
    const properties = schema.properties;
    if (!properties) throw new Error("Expected contents object schema");

    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(["urls"]);
    expect(Object.keys(properties).sort()).toEqual([
      "livecrawlTimeout",
      "maxAgeHours",
      "maxCharacters",
      "urls",
    ]);
    expect(properties.urls).toMatchObject({
      type: "array",
      minItems: 1,
      maxItems: 10,
      items: { type: "string", minLength: 1, maxLength: 2048 },
    });
    expect(properties.maxCharacters).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 10_000,
    });
    expect(properties.maxAgeHours).toMatchObject({
      type: "integer",
      minimum: -1,
      maximum: 720,
    });
    expect(properties.livecrawlTimeout).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 90_000,
    });
    expect(schemaContainsKey(schema, "anyOf")).toBe(false);
    expect(schemaContainsKey(schema, "const")).toBe(false);
  });

  it("formats contents documents and mixed statuses with safe details", async () => {
    const response = {
      requestId: "req-contents",
      results: [
        {
          id: "exa-document-id",
          title: "Exa contents guide",
          url: "https://exa.ai/docs/reference/contents-retrieval",
          publishedDate: "2025-05-01T00:00:00.000Z",
          author: "Exa",
          highlights: [
            "Retrieve current evidence.",
            null,
            `Never reveal ${FAKE_API_KEY}`,
          ],
          text: "Bounded full text.",
        },
        null,
      ],
      statuses: [
        {
          id: "https://exa.ai/docs/reference/contents-retrieval",
          status: "success",
          source: "crawled",
        },
        {
          id: "https://example.com/missing",
          status: "error",
          source: "cached",
          error: { tag: "CRAWL_NOT_FOUND", httpStatusCode: 404 },
        },
        "malformed status",
      ],
      costDollars: {
        contents: { highlights: 0.001, text: 0.002 },
        total: 0.003,
      },
    };
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse(response));
    vi.stubGlobal("fetch", fetchMock);

    const result = await execute(captureTool("exa_contents"), {
      urls: ["https://exa.ai/docs/reference/contents-retrieval"],
      maxCharacters: 500,
    });
    const text = resultText(result);

    expect(text).toContain("Exa contents documents (2)");
    expect(text).toContain("1. Exa contents guide");
    expect(text).toContain(
      "URL: https://exa.ai/docs/reference/contents-retrieval",
    );
    expect(text).toContain("Published: 2025-05-01T00:00:00.000Z");
    expect(text).toContain("Author: Exa");
    expect(text).toContain("Highlights:\n1. Retrieve current evidence.");
    expect(text).toContain("Text:\nBounded full text.");
    expect(text).toContain("2. Untitled document");
    expect(text).toContain("URL statuses (3)");
    expect(text).toContain(
      "1. https://exa.ai/docs/reference/contents-retrieval — success",
    );
    expect(text).toContain("Source: crawled");
    expect(text).toContain("2. https://example.com/missing — error");
    expect(text).toContain("Error: CRAWL_NOT_FOUND");
    expect(text).toContain("HTTP status: 404");
    expect(text).toContain("3. Unknown URL — unknown");
    expect(result.details).toEqual({
      requestId: "req-contents",
      resultCount: 2,
      statusCount: 3,
      successCount: 1,
      errorCount: 1,
      costDollars: {
        contents: { highlights: 0.001, text: 0.002 },
        total: 0.003,
      },
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.exa.ai/contents");
    expect(JSON.stringify(result)).not.toContain(FAKE_API_KEY);
  });

  it("keeps all-error contents statuses as a readable successful tool result", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        jsonResponse({
          results: [],
          statuses: [
            {
              id: "https://example.com/one",
              status: "error",
              error: { tag: "CRAWL_TIMEOUT", httpStatusCode: 408 },
            },
            {
              id: "https://example.com/two",
              status: "error",
              error: { tag: "SOURCE_NOT_AVAILABLE" },
            },
          ],
        }),
      ),
    );

    const result = await execute(captureTool("exa_contents"), {
      urls: ["https://example.com/one", "https://example.com/two"],
    });

    expect(resultText(result)).toContain("Exa contents returned no documents");
    expect(resultText(result)).toContain("URL statuses (2)");
    expect(result.details).toMatchObject({
      resultCount: 0,
      statusCount: 2,
      successCount: 0,
      errorCount: 2,
    });
  });

  it("formats raw results and returns safe useful details", async () => {
    const response = {
      requestId: "req-raw",
      searchType: "auto",
      results: [
        {
          id: "https://exa.ai/docs",
          title: "Exa documentation",
          url: "https://exa.ai/docs",
          publishedDate: "2025-04-01T00:00:00.000Z",
          author: "Exa",
          highlights: ["Exa provides search APIs for AI applications."],
        },
      ],
      costDollars: { search: 0.005, contents: 0.001, total: 0.006 },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(response)),
    );

    const result = await execute(captureTool(), { query: "Exa API docs" });
    const text = resultText(result);

    expect(text).toContain("Exa documentation");
    expect(text).toContain("https://exa.ai/docs");
    expect(text).toContain("Exa provides search APIs");
    expect(result.details).toMatchObject({
      requestId: "req-raw",
      searchType: "auto",
      resultCount: 1,
      costDollars: { search: 0.005, contents: 0.001, total: 0.006 },
    });
    expect(JSON.stringify(result)).not.toContain(FAKE_API_KEY);
  });

  const costLineCases: Array<[string, unknown, string]> = [
    ["a finite total", { total: 0.007 }, "Exa estimated cost: $0.007"],
    ["a real zero total", { total: 0 }, "Exa estimated cost: $0"],
    ["an absent total", { search: 0.005 }, "Exa estimated cost: unavailable"],
    ["no cost metadata", undefined, "Exa estimated cost: unavailable"],
    ["an unusable total", { total: null }, "Exa estimated cost: unavailable"],
    ["a negative total", { total: -0.007 }, "Exa estimated cost: unavailable"],
  ];

  it.each(costLineCases)(
    "ends exa_search output with the cost line for %s",
    async (_label, costDollars, expectedLine) => {
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>().mockResolvedValue(
          jsonResponse({
            requestId: "req-search-cost-line",
            results: [],
            costDollars,
          }),
        ),
      );

      const result = await execute(captureTool(), { query: "cost line" });
      const text = resultText(result);

      expect(text.endsWith(expectedLine)).toBe(true);
    },
  );

  it.each(costLineCases)(
    "ends exa_contents output with the cost line for %s",
    async (_label, costDollars, expectedLine) => {
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>().mockResolvedValue(
          jsonResponse({
            requestId: "req-contents-cost-line",
            results: [],
            statuses: [],
            costDollars,
          }),
        ),
      );

      const result = await execute(captureTool("exa_contents"), {
        urls: ["https://example.com/source"],
      });
      const text = resultText(result);

      expect(text.endsWith(expectedLine)).toBe(true);
    },
  );

  it("keeps the cost line visible after truncating long search output", async () => {
    const response = oversizedResponse("req-cost-truncated") as Record<
      string,
      unknown
    >;
    response.costDollars = { total: 0.007 };
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(response)),
    );

    const result = await execute(captureTool(), { query: "large cost result" });
    const text = resultText(result);
    const details = result.details as {
      truncation?: { truncated?: boolean };
      fullOutputPath?: string;
    };

    expect(details.truncation?.truncated).toBe(true);
    expect(text).toMatch(/\[Output truncated:/);
    expect(text.endsWith("Exa estimated cost: $0.007")).toBe(true);
    const fullOutputPath = details.fullOutputPath as string;
    expect(await readFile(fullOutputPath, "utf8")).toContain(
      "Exa estimated cost: $0.007",
    );
    await removeSavedOutput(result);
  });

  it.each([
    ["deep", "deep-lite", "deep"],
    ["   ", "instant", "instant"],
  ])(
    "prefers current search type %j over deprecated %j as %j",
    async (searchType, resolvedSearchType, expected) => {
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>().mockResolvedValue(
          jsonResponse({
            requestId: "req-search-type-alias",
            searchType,
            resolvedSearchType,
            results: [],
          }),
        ),
      );

      const result = await execute(captureTool(), { query: "search aliases" });

      expect(result.details).toMatchObject({ searchType: expected });
    },
  );

  it("retains only sorted finite nested cost metadata through depth four", async () => {
    vi.spyOn(JSON, "parse").mockReturnValue({
      requestId: "req-nested-costs",
      results: [],
      costDollars: {
        total: 0.01,
        search: {
          neural: 0.004,
          negativeAdjustment: -0.001,
          invalidArray: [0.1],
          invalidString: "0.1",
        },
        invalidNull: null,
        invalidNaN: Number.NaN,
        invalidPositiveInfinity: Number.POSITIVE_INFINITY,
        invalidNegativeInfinity: Number.NEGATIVE_INFINITY,
        invalidObject: new Date("2025-01-01T00:00:00Z"),
        depth1: {
          depth2: {
            depth3: {
              depth4: {
                retained: 0.003,
                depth5: { dropped: 0.9 },
              },
            },
          },
        },
        contents: { summary: 0.003, highlights: 0.002 },
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({})),
    );

    const result = await execute(captureTool(), { query: "nested costs" });
    const details = result.details as { costDollars?: unknown };

    expect(JSON.stringify(details.costDollars)).toBe(
      '{"contents":{"highlights":0.002,"summary":0.003},"depth1":{"depth2":{"depth3":{"depth4":{"retained":0.003}}}},"search":{"negativeAdjustment":-0.001,"neural":0.004},"total":0.01}',
    );
  });

  it("caps sorted cost metadata traversal at 128 visited nodes", async () => {
    const costDollars = Object.fromEntries(
      Array.from({ length: 130 }, (_, index) => [
        `cost${String(129 - index).padStart(3, "0")}`,
        index,
      ]),
    );
    vi.spyOn(JSON, "parse").mockReturnValue({ results: [], costDollars });
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({})),
    );

    const result = await execute(captureTool(), { query: "wide costs" });
    const details = result.details as {
      costDollars?: Record<string, number>;
    };
    const keys = Object.keys(details.costDollars ?? {});

    expect(keys).toHaveLength(127);
    expect(keys).toEqual([...keys].sort());
    expect(keys[0]).toBe("cost000");
    expect(keys.at(-1)).toBe("cost126");
  });

  it("formats malformed nullable result fields without crashing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        jsonResponse({
          requestId: "req-malformed-results",
          results: [
            null,
            "not an object",
            [],
            {
              title: null,
              url: 42,
              id: null,
              publishedDate: false,
              author: { name: "not a string" },
              highlights: [null, 7, "usable highlight"],
            },
          ],
        }),
      ),
    );

    const result = await execute(captureTool(), { query: "malformed results" });
    const text = resultText(result);

    expect(text.match(/Untitled result/g)).toHaveLength(4);
    expect(text).toContain("Highlights:\n1. usable highlight");
    expect(text).not.toContain("[object Object]");
    expect(result.details).toMatchObject({ resultCount: 4 });
  });

  it("preserves structured output content and grounding", async () => {
    const response = {
      requestId: "req-structured",
      searchType: "deep",
      results: [
        { title: "Official source", url: "https://example.com/official" },
      ],
      output: {
        content: { summary: "Grounded answer" },
        grounding: [
          {
            field: "summary",
            citations: [
              { url: "https://example.com/official", title: "Official source" },
            ],
            confidence: "high",
          },
        ],
      },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(response)),
    );

    const result = await execute(captureTool(), {
      query: "Research question",
      type: "deep",
      outputSchema: {
        type: "object",
        properties: { summary: { type: "string" } },
        required: ["summary"],
      },
    });
    const serialized = `${resultText(result)}\n${JSON.stringify(result.details)}`;

    expect(serialized).toContain("Grounded answer");
    expect(serialized).toContain("grounding");
    expect(serialized).toContain("https://example.com/official");
    expect(serialized).toContain("high");
  });

  it("omits only over-depth structured content and keeps results and grounding", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        jsonResponse({
          requestId: "req-deep-content",
          results: [
            {
              title: "Visible raw result",
              url: "https://example.com/raw",
              highlights: ["Raw evidence remains visible."],
            },
          ],
          output: {
            content: nestedObject(33, "omit this"),
            grounding: [
              {
                field: "summary",
                citations: [{ title: "Visible citation" }],
              },
            ],
          },
        }),
      ),
    );

    const result = await execute(captureTool(), { query: "deep content" });
    const text = resultText(result);

    expect(text).toContain("Visible raw result");
    expect(text).toContain("Raw evidence remains visible.");
    expect(text).toContain(
      "Structured output content omitted: exceeded safe formatting limits.",
    );
    expect(text).toContain("Visible citation");
    expect(text).not.toContain("omit this");
  });

  it("omits only over-wide grounding and keeps results and structured content", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        jsonResponse({
          requestId: "req-wide-grounding",
          results: [
            {
              title: "Visible source",
              url: "https://example.com/visible",
            },
          ],
          output: {
            content: { summary: "Visible structured summary" },
            grounding: Array.from({ length: 20_001 }, () => null),
          },
        }),
      ),
    );

    const result = await execute(captureTool(), { query: "wide grounding" });
    try {
      const text = resultText(result);
      expect(text).toContain("Visible source");
      expect(text).toContain("Visible structured summary");
      expect(text).toContain(
        "Structured output grounding omitted: exceeded safe formatting limits.",
      );
    } finally {
      await removeSavedOutput(result);
    }
  });

  it("sorts valid structured content deterministically", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        jsonResponse({
          results: [],
          output: {
            content: {
              zeta: { beta: 2, alpha: 1 },
              alpha: [{ delta: 4, charlie: 3 }],
            },
          },
        }),
      ),
    );

    const result = await execute(captureTool(), { query: "sorted output" });

    expect(resultText(result)).toContain(`Structured output content:
{
  "alpha": [
    {
      "charlie": 3,
      "delta": 4
    }
  ],
  "zeta": {
    "alpha": 1,
    "beta": 2
  }
}`);
  });

  it("returns a successful readable result when Exa finds nothing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        jsonResponse({
          requestId: "req-empty",
          searchType: "auto",
          results: [],
        }),
      ),
    );

    const result = await execute(captureTool(), { query: "nothing here" });

    expect(resultText(result)).toMatch(/no results|0 results/i);
    expect(result.details).toMatchObject({
      requestId: "req-empty",
      resultCount: 0,
    });
  });

  it("truncates contents into a private redacted 0600 contents file", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(jsonResponse(oversizedContentsResponse())),
    );
    const extension = captureExtension();
    const tool = findTool(extension.tools, "exa_contents");

    const result = await execute(tool, {
      urls: ["https://example.com/large-contents"],
      maxCharacters: 10_000,
    });
    const text = resultText(result);
    const details = result.details as {
      truncation?: { truncated?: boolean };
      fullOutputPath?: string;
      fullOutputUnavailable?: boolean;
    };

    expect(text).toMatch(/truncated/i);
    expect(text).not.toContain(FAKE_API_KEY);
    expect(details.truncation?.truncated).toBe(true);
    expect(details.fullOutputUnavailable).toBeUndefined();
    expect(details.fullOutputPath).toMatch(/exa-contents-output\.txt$/);
    const fullOutputPath = details.fullOutputPath as string;
    const fullOutput = await readFile(fullOutputPath, "utf8");
    expect(fullOutput).toContain("Large contents [REDACTED]");
    expect(fullOutput).toContain(`${DEFAULT_MAX_LINES + 99}:`);
    expect(fullOutput).not.toContain(FAKE_API_KEY);
    expect((await stat(fullOutputPath)).mode & 0o777).toBe(0o600);

    await shutdown(extension);
    await expect(readFile(fullOutputPath, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("does not reproduce a marker-shaped key in truncated model or file output", async () => {
    const markerShapedKey = "[REDACTED]";
    vi.stubEnv("EXA_API_KEY", markerShapedKey);
    vi.stubGlobal(
      "fetch",
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          jsonResponse(
            oversizedContentsResponse("req-marker-shaped", markerShapedKey),
          ),
        ),
    );
    const extension = captureExtension();
    const tool = findTool(extension.tools, "exa_contents");

    const result = await execute(tool, {
      urls: ["https://example.com/large-contents"],
      maxCharacters: 10_000,
    });

    try {
      const serialized = JSON.stringify(result);
      const fullOutputPath = (
        result.details as { fullOutputPath?: string } | undefined
      )?.fullOutputPath;
      expect(serialized).not.toContain(markerShapedKey);
      expect(fullOutputPath).toBeTruthy();
      expect(await readFile(fullOutputPath as string, "utf8")).not.toContain(
        markerShapedKey,
      );
    } finally {
      await shutdown(extension);
    }
  });

  it("cleans and hides a generated private path containing the configured key", async () => {
    const pathKey = "configured-key-in-path";
    const outputDirectory = `/test/${pathKey}/pi-exa-output`;
    vi.stubEnv("EXA_API_KEY", pathKey);
    const writeOutput = vi
      .fn<OutputFileOperations["writeFile"]>()
      .mockResolvedValue(undefined);
    const chmodOutput = vi
      .fn<OutputFileOperations["chmod"]>()
      .mockResolvedValue(undefined);
    const rmOutputDirectory = vi
      .fn<OutputFileOperations["rm"]>()
      .mockResolvedValue(undefined);
    const extension = captureExtension(
      createPiExaExtension({
        mkdtemp: vi.fn().mockResolvedValue(outputDirectory),
        writeFile: writeOutput,
        chmod: chmodOutput,
        rm: rmOutputDirectory,
      }),
    );
    vi.stubGlobal(
      "fetch",
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(jsonResponse(oversizedContentsResponse())),
    );
    const tool = findTool(extension.tools, "exa_contents");

    const result = await execute(tool, {
      urls: ["https://example.com/large-contents"],
      maxCharacters: 10_000,
    });
    const serialized = JSON.stringify(result);

    expect(serialized).not.toContain(pathKey);
    expect(result.details).toMatchObject({
      truncation: { truncated: true },
      fullOutputUnavailable: true,
    });
    expect(result.details).not.toHaveProperty("fullOutputPath");
    expect(writeOutput).not.toHaveBeenCalled();
    expect(chmodOutput).not.toHaveBeenCalled();
    expect(rmOutputDirectory).toHaveBeenCalledWith(outputDirectory, {
      recursive: true,
      force: true,
    });
  });

  it("ignores hostile nested contents values and bounds contents cost traversal", async () => {
    const hostile = nestedObject(20, `hidden ${FAKE_API_KEY}`);
    const costDollars = Object.fromEntries(
      Array.from({ length: 130 }, (_, index) => [
        `cost${String(129 - index).padStart(3, "0")}`,
        index,
      ]),
    );
    vi.spyOn(JSON, "parse").mockReturnValue({
      results: [
        {
          title: "Safe contents",
          url: "https://example.com/safe",
          highlights: ["Visible evidence", hostile, null],
          text: hostile,
          unknown: hostile,
        },
        hostile,
        null,
      ],
      statuses: [
        {
          id: "https://example.com/safe",
          status: "success",
          error: { tag: hostile, unknown: hostile },
          unknown: hostile,
        },
        hostile,
      ],
      costDollars,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({})),
    );

    const result = await execute(captureTool("exa_contents"), {
      urls: ["https://example.com/safe"],
    });
    const text = resultText(result);
    const details = result.details as {
      costDollars?: Record<string, number>;
    };
    const keys = Object.keys(details.costDollars ?? {});

    expect(text).toContain("Safe contents");
    expect(text).toContain("Visible evidence");
    expect(text).toContain("2. Untitled document");
    expect(text).toContain("3. Untitled document");
    expect(text).toContain("2. Unknown URL — unknown");
    expect(text).not.toContain("hidden");
    expect(keys).toHaveLength(127);
    expect(keys).toEqual([...keys].sort());
  });

  it("keeps private output usable until session shutdown, then removes it", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(jsonResponse(oversizedResponse())),
    );
    const extension = captureExtension();
    const tool = findTool(extension.tools, "exa_search");

    const result = await execute(tool, { query: "large result" });
    const text = resultText(result);
    const details = result.details as {
      truncation?: { truncated?: boolean };
      fullOutputPath?: string;
      fullOutputUnavailable?: boolean;
    };

    expect(text).toMatch(/truncated/i);
    expect(details.truncation?.truncated).toBe(true);
    expect(details.fullOutputUnavailable).toBeUndefined();
    expect(details.fullOutputPath).toBeTruthy();
    const fullOutputPath = details.fullOutputPath as string;
    expect(fullOutputPath).toMatch(/exa-search-output\.txt$/);
    const fullOutput = await readFile(fullOutputPath, "utf8");
    expect(fullOutput).toContain("Large result");
    expect(fullOutput).toContain(`${DEFAULT_MAX_LINES + 99}:`);
    expect(fullOutput).not.toContain(FAKE_API_KEY);
    expect((await stat(fullOutputPath)).mode & 0o777).toBe(0o600);

    await shutdown(extension);
    await expect(readFile(fullOutputPath, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("cleans every search and contents output directory on session shutdown", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(jsonResponse(oversizedResponse("req-large-1")))
        .mockResolvedValueOnce(
          jsonResponse(oversizedContentsResponse("req-large-contents-1")),
        ),
    );
    const extension = captureExtension();
    const searchTool = findTool(extension.tools, "exa_search");
    const contentsTool = findTool(extension.tools, "exa_contents");

    const results = await Promise.all([
      execute(searchTool, { query: "large result one" }),
      execute(contentsTool, {
        urls: ["https://example.com/large-contents"],
        maxCharacters: 10_000,
      }),
    ]);
    const paths = results.map(
      (result) =>
        (result.details as { fullOutputPath?: string })
          .fullOutputPath as string,
    );
    expect(paths[0]).toMatch(/exa-search-output\.txt$/);
    expect(paths[1]).toMatch(/exa-contents-output\.txt$/);
    expect(new Set(paths.map((path) => dirname(path))).size).toBe(2);

    await shutdown(extension);
    for (const path of paths) {
      await expect(readFile(path, "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
  });

  it("makes shutdown idempotent and ignores already-missing directories", async () => {
    const rmOutputDirectory = vi
      .fn<OutputFileOperations["rm"]>()
      .mockRejectedValueOnce(
        Object.assign(new Error("already missing"), { code: "ENOENT" }),
      );
    const extension = captureExtension(
      createPiExaExtension({ rm: rmOutputDirectory }),
    );
    vi.stubGlobal(
      "fetch",
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(jsonResponse(oversizedResponse())),
    );
    const tool = findTool(extension.tools, "exa_search");
    const result = await execute(tool, { query: "large result" });
    const outputDirectory = dirname(
      (result.details as { fullOutputPath: string }).fullOutputPath,
    );

    await expect(shutdown(extension)).resolves.toBeUndefined();
    await expect(shutdown(extension)).resolves.toBeUndefined();
    expect(rmOutputDirectory).toHaveBeenCalledOnce();
    expect(rmOutputDirectory).toHaveBeenCalledWith(outputDirectory, {
      recursive: true,
      force: true,
    });

    await rm(outputDirectory, { recursive: true, force: true });
  });

  it.each(["mkdtemp", "writeFile", "chmod"] as const)(
    "degrades contents safely when %s fails and cleans partial output",
    async (operation) => {
      const outputDirectory = `/test/pi-exa-contents-${operation}`;
      const fileSystemError = new Error(`raw ${operation} failure`);
      const rmOutputDirectory = vi.fn<OutputFileOperations["rm"]>();
      const operations: Partial<OutputFileOperations> = {
        mkdtemp: vi.fn().mockResolvedValue(outputDirectory),
        writeFile: vi.fn().mockResolvedValue(undefined),
        chmod: vi.fn().mockResolvedValue(undefined),
        rm: rmOutputDirectory,
      };
      operations[operation] = vi.fn().mockRejectedValue(fileSystemError);
      const extension = captureExtension(createPiExaExtension(operations));
      vi.stubGlobal(
        "fetch",
        vi
          .fn<typeof fetch>()
          .mockResolvedValue(jsonResponse(oversizedContentsResponse())),
      );
      const tool = findTool(extension.tools, "exa_contents");

      const result = await execute(tool, {
        urls: ["https://example.com/large-contents"],
        maxCharacters: 10_000,
      });
      const text = resultText(result);
      const serialized = JSON.stringify(result);

      expect(text).toMatch(/truncated/i);
      expect(text).toMatch(/complete redacted output unavailable/i);
      expect(result.details).toMatchObject({
        truncation: { truncated: true },
        fullOutputUnavailable: true,
      });
      expect(result.details).not.toHaveProperty("fullOutputPath");
      expect(serialized).not.toContain(fileSystemError.message);
      expect(serialized).not.toContain(outputDirectory);
      if (operation === "mkdtemp") {
        expect(rmOutputDirectory).not.toHaveBeenCalled();
      } else {
        expect(rmOutputDirectory).toHaveBeenCalledWith(outputDirectory, {
          recursive: true,
          force: true,
        });
      }
    },
  );

  it.each(["writeFile", "chmod"] as const)(
    "degrades safely when search %s fails and cleans partial output",
    async (operation) => {
      const outputDirectory = `/test/pi-exa-${operation}`;
      const fileSystemError = new Error(`raw ${operation} failure`);
      const rmOutputDirectory = vi.fn<OutputFileOperations["rm"]>();
      const operations: Partial<OutputFileOperations> = {
        mkdtemp: vi.fn().mockResolvedValue(outputDirectory),
        writeFile: vi.fn().mockResolvedValue(undefined),
        chmod: vi.fn().mockResolvedValue(undefined),
        rm: rmOutputDirectory,
      };
      operations[operation] = vi.fn().mockRejectedValue(fileSystemError);
      const extension = captureExtension(createPiExaExtension(operations));
      vi.stubGlobal(
        "fetch",
        vi
          .fn<typeof fetch>()
          .mockResolvedValue(jsonResponse(oversizedResponse())),
      );
      const tool = findTool(extension.tools, "exa_search");

      const result = await execute(tool, { query: "large result" });
      const text = resultText(result);
      const serialized = JSON.stringify(result);

      expect(text).toMatch(/truncated/i);
      expect(text).toMatch(/complete redacted output unavailable/i);
      expect(result.details).toMatchObject({
        truncation: { truncated: true },
        fullOutputUnavailable: true,
      });
      expect(result.details).not.toHaveProperty("fullOutputPath");
      expect(serialized).not.toContain(fileSystemError.message);
      expect(serialized).not.toContain(outputDirectory);
      expect(rmOutputDirectory).toHaveBeenCalledWith(outputDirectory, {
        recursive: true,
        force: true,
      });
    },
  );

  it("throws cancellation before filesystem work instead of degrading", async () => {
    const controller = new AbortController();
    controller.abort();
    const mkdtempOutput = vi.fn<OutputFileOperations["mkdtemp"]>();
    const extension = captureExtension(
      createPiExaExtension({ mkdtemp: mkdtempOutput }),
    );
    vi.stubGlobal("fetch", vi.fn<typeof fetch>());
    const tool = findTool(extension.tools, "exa_search");

    await expect(
      execute(tool, { query: "cancelled search" }, controller.signal),
    ).rejects.toThrow("Exa search request was cancelled.");
    expect(mkdtempOutput).not.toHaveBeenCalled();
  });

  it.each(["mkdtemp", "writeFile", "chmod"] as const)(
    "cleans partial contents output and throws cancellation during %s",
    async (operation) => {
      const controller = new AbortController();
      const outputDirectory = `/test/pi-exa-contents-aborted-${operation}`;
      const rmOutputDirectory = vi.fn<OutputFileOperations["rm"]>();
      const operations: Partial<OutputFileOperations> = {
        mkdtemp: vi.fn().mockResolvedValue(outputDirectory),
        writeFile: vi.fn().mockResolvedValue(undefined),
        chmod: vi.fn().mockResolvedValue(undefined),
        rm: rmOutputDirectory,
      };
      if (operation === "mkdtemp") {
        operations.mkdtemp = vi.fn().mockImplementation(async () => {
          controller.abort();
          return outputDirectory;
        });
      } else if (operation === "writeFile") {
        operations.writeFile = vi
          .fn<OutputFileOperations["writeFile"]>()
          .mockImplementation(async (_path, _output, options) => {
            expect(options.signal).toBe(controller.signal);
            controller.abort();
            throw new DOMException("write aborted", "AbortError");
          });
      } else {
        operations.chmod = vi.fn().mockImplementation(async () => {
          controller.abort();
        });
      }
      const extension = captureExtension(createPiExaExtension(operations));
      vi.stubGlobal(
        "fetch",
        vi
          .fn<typeof fetch>()
          .mockResolvedValue(jsonResponse(oversizedContentsResponse())),
      );
      const tool = findTool(extension.tools, "exa_contents");

      await expect(
        execute(
          tool,
          {
            urls: ["https://example.com/large-contents"],
            maxCharacters: 10_000,
          },
          controller.signal,
        ),
      ).rejects.toThrow("Exa contents request was cancelled.");
      expect(rmOutputDirectory).toHaveBeenCalledWith(outputDirectory, {
        recursive: true,
        force: true,
      });
    },
  );

  it("cleans partial output and throws cancellation during filesystem work", async () => {
    const controller = new AbortController();
    const outputDirectory = "/test/pi-exa-aborted";
    const rmOutputDirectory = vi.fn<OutputFileOperations["rm"]>();
    const chmodOutput = vi.fn<OutputFileOperations["chmod"]>();
    const writeOutput = vi
      .fn<OutputFileOperations["writeFile"]>()
      .mockImplementation(async (_path, _output, options) => {
        expect(options.signal).toBe(controller.signal);
        controller.abort();
        throw new DOMException("write aborted", "AbortError");
      });
    const extension = captureExtension(
      createPiExaExtension({
        mkdtemp: vi.fn().mockResolvedValue(outputDirectory),
        writeFile: writeOutput,
        chmod: chmodOutput,
        rm: rmOutputDirectory,
      }),
    );
    vi.stubGlobal(
      "fetch",
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(jsonResponse(oversizedResponse())),
    );
    const tool = findTool(extension.tools, "exa_search");

    await expect(
      execute(tool, { query: "abort during save" }, controller.signal),
    ).rejects.toThrow("Exa search request was cancelled.");
    expect(writeOutput).toHaveBeenCalledOnce();
    expect(chmodOutput).not.toHaveBeenCalled();
    expect(rmOutputDirectory).toHaveBeenCalledWith(outputDirectory, {
      recursive: true,
      force: true,
    });
  });
});
