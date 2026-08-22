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

function captureTool(extension?: ExtensionFactory): RegisteredTool {
  const tools = captureTools(extension);
  expect(tools).toHaveLength(1);
  const tool = tools[0];
  if (!tool) throw new Error("Expected exa_search registration");
  return tool;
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
    const promptMetadata = [
      tool.promptSnippet,
      ...(tool.promptGuidelines ?? []),
    ]
      .filter(Boolean)
      .join(" ");
    expect(promptMetadata).toMatch(/exa_search/);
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

  it("keeps private output usable until session shutdown, then removes it", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(jsonResponse(oversizedResponse())),
    );
    const extension = captureExtension();
    const tool = extension.tools[0];
    if (!tool) throw new Error("Expected exa_search registration");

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

  it("cleans every tracked output directory on session shutdown", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(jsonResponse(oversizedResponse("req-large-1")))
        .mockResolvedValueOnce(jsonResponse(oversizedResponse("req-large-2"))),
    );
    const extension = captureExtension();
    const tool = extension.tools[0];
    if (!tool) throw new Error("Expected exa_search registration");

    const results = await Promise.all([
      execute(tool, { query: "large result one" }),
      execute(tool, { query: "large result two" }),
    ]);
    const paths = results.map(
      (result) =>
        (result.details as { fullOutputPath?: string })
          .fullOutputPath as string,
    );
    expect(new Set(paths).size).toBe(2);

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
    const tool = extension.tools[0];
    if (!tool) throw new Error("Expected exa_search registration");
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

  it.each(["writeFile", "chmod"] as const)(
    "degrades safely when %s fails and cleans partial output",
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
      const tool = extension.tools[0];
      if (!tool) throw new Error("Expected exa_search registration");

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
    const tool = extension.tools[0];
    if (!tool) throw new Error("Expected exa_search registration");

    await expect(
      execute(tool, { query: "cancelled search" }, controller.signal),
    ).rejects.toThrow("Exa search request was cancelled.");
    expect(mkdtempOutput).not.toHaveBeenCalled();
  });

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
    const tool = extension.tools[0];
    if (!tool) throw new Error("Expected exa_search registration");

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
