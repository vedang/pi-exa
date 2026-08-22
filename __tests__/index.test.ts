import { readFile, rm } from "node:fs/promises";
import { dirname } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import piExaExtension from "../src/index.js";

const FAKE_API_KEY = "exa-tool-test-key-never-real";

interface SchemaNode {
  type?: string;
  enum?: unknown[];
  const?: unknown;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  anyOf?: SchemaNode[];
  properties?: Record<string, SchemaNode>;
  required?: string[];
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

function captureTools(): RegisteredTool[] {
  const tools: RegisteredTool[] = [];
  const api = {
    registerTool(tool: unknown) {
      tools.push(tool as RegisteredTool);
    },
  };
  piExaExtension(api as ExtensionAPI);
  return tools;
}

function captureTool(): RegisteredTool {
  const tools = captureTools();
  expect(tools).toHaveLength(1);
  const tool = tools[0];
  if (!tool) throw new Error("Expected exa_search registration");
  return tool;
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

  it("registers exactly one exa_search tool with useful prompt metadata", () => {
    const tool = captureTool();

    expect(tool.name).toBe("exa_search");
    expect(tool.label).toMatch(/Exa/i);
    expect(tool.description).toMatch(/web search|search the web/i);
    expect(tool.description).toMatch(/highlight/i);
    expect(tool.description).toMatch(/truncat/i);
    expect(
      [tool.promptSnippet, ...(tool.promptGuidelines ?? [])]
        .filter(Boolean)
        .join(" "),
    ).toMatch(/exa_search/);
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
    });
    expect(JSON.stringify(result)).not.toContain(FAKE_API_KEY);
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

  it("truncates oversized output and saves complete non-secret output", async () => {
    const oversizedHighlight = Array.from(
      { length: DEFAULT_MAX_LINES + 100 },
      (_, index) => `${index}: ${"x".repeat(80)}`,
    ).join("\n");
    expect(Buffer.byteLength(oversizedHighlight)).toBeGreaterThan(
      DEFAULT_MAX_BYTES,
    );
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        jsonResponse({
          requestId: "req-large",
          searchType: "auto",
          results: [
            {
              title: "Large result",
              url: "https://example.com/large",
              highlights: [oversizedHighlight],
            },
          ],
        }),
      ),
    );

    const result = await execute(captureTool(), { query: "large result" });
    const text = resultText(result);
    const details = result.details as {
      truncation?: { truncated?: boolean };
      fullOutputPath?: string;
    };

    expect(text).toMatch(/truncated/i);
    expect(details.truncation?.truncated).toBe(true);
    expect(details.fullOutputPath).toBeTruthy();
    const fullOutputPath = details.fullOutputPath as string;
    try {
      const fullOutput = await readFile(fullOutputPath, "utf8");
      expect(fullOutput).toContain("Large result");
      expect(fullOutput).toContain(`${DEFAULT_MAX_LINES + 99}:`);
      expect(fullOutput).not.toContain(FAKE_API_KEY);
    } finally {
      await rm(dirname(fullOutputPath), { recursive: true, force: true });
    }
  });
});
