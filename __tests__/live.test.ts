import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, it } from "vitest";
import piExaExtension from "../src/index.js";

const LIVE_TEST_TIMEOUT_MS = 70_000;

interface LiveToolResult {
  content: Array<{ type: string; text?: string }>;
  details?: {
    requestId?: string;
    resultCount?: number;
  };
}

interface LiveTool {
  name: string;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: undefined,
    context: never,
  ) => Promise<LiveToolResult>;
}

interface CapturedLiveExtension {
  tool: LiveTool;
  shutdown(): Promise<void>;
}

function captureExaSearchTool(): CapturedLiveExtension {
  const tools: LiveTool[] = [];
  const shutdownHandlers: Array<() => Promise<void> | void> = [];
  const api = {
    on(event: string, handler: () => Promise<void> | void) {
      if (event === "session_shutdown") shutdownHandlers.push(handler);
    },
    registerTool(tool: unknown) {
      tools.push(tool as LiveTool);
    },
  };
  piExaExtension(api as ExtensionAPI);

  const matches = tools.filter((tool) => tool.name === "exa_search");
  const tool = matches[0];
  if (matches.length !== 1 || !tool) {
    throw new Error(
      "Live Exa smoke did not capture exactly one exa_search tool.",
    );
  }
  return {
    tool,
    async shutdown() {
      await Promise.all(shutdownHandlers.map((handler) => handler()));
    },
  };
}

function serializedValueContainsSecret(
  value: unknown,
  secrets: readonly string[],
): boolean {
  try {
    const serialized = JSON.stringify(value, (_key, nestedValue) => {
      if (!(nestedValue instanceof Error)) return nestedValue;
      return {
        name: nestedValue.name,
        message: nestedValue.message,
        stack: nestedValue.stack,
        cause: nestedValue.cause,
      };
    });
    return (
      typeof serialized === "string" &&
      secrets.some((secret) => secret !== "" && serialized.includes(secret))
    );
  } catch {
    return true;
  }
}

function modelVisibleText(result: LiveToolResult): string {
  return result.content
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("\n");
}

describe("opt-in live Exa acceptance", () => {
  it(
    "performs exactly one instant search against official Exa documentation",
    async () => {
      // [tag:exa_live_opt_in] Live acceptance requires explicit intent plus an
      // inherited nonblank key, independent of Make and Vitest configuration.
      if (process.env.PI_EXA_LIVE !== "1") {
        throw new Error("Live Exa smoke requires PI_EXA_LIVE=1.");
      }
      const configuredApiKey = process.env.EXA_API_KEY ?? "";
      const apiKey = configuredApiKey.trim();
      if (!apiKey) {
        throw new Error("Live Exa smoke requires a nonblank EXA_API_KEY.");
      }
      const apiKeySecrets =
        configuredApiKey === apiKey ? [apiKey] : [configuredApiKey, apiKey];

      const extension = captureExaSearchTool();
      const originalFetch = globalThis.fetch;
      let attemptCount = 0;
      let result: LiveToolResult | undefined;
      let executionError: unknown;

      // [tag:exa_single_attempt] Wrapper records only count, refuses a second
      // attempt before network I/O, and forwards first call unchanged.
      globalThis.fetch = (...request) => {
        attemptCount += 1;
        if (attemptCount > 1) {
          throw new Error("Live Exa smoke blocked a second HTTP attempt.");
        }
        return originalFetch(...request);
      };

      try {
        result = await extension.tool.execute(
          "pi-exa-live-acceptance",
          {
            query: "official Exa Search API documentation",
            type: "instant",
            numResults: 1,
            includeDomains: ["exa.ai"],
            maxAgeHours: -1,
          },
          undefined,
          undefined,
          {} as never,
        );
      } catch (error) {
        executionError = error;
      } finally {
        globalThis.fetch = originalFetch;
        await extension.shutdown();
      }

      // [tag:exa_secret_redaction] Boolean-only checks and fixed errors prevent
      // key or received output from entering Vitest assertion diagnostics.
      if (
        executionError !== undefined &&
        serializedValueContainsSecret(executionError, apiKeySecrets)
      ) {
        throw new Error("Live Exa smoke error exposed configured secret.");
      }
      if (attemptCount !== 1) {
        throw new Error(
          "Live Exa smoke did not perform exactly one HTTP attempt.",
        );
      }
      if (executionError !== undefined) {
        throw new Error("Live Exa smoke request failed.");
      }
      if (!result) {
        throw new Error("Live Exa smoke returned no tool result.");
      }
      if (serializedValueContainsSecret(result, apiKeySecrets)) {
        throw new Error("Live Exa smoke result exposed configured secret.");
      }
      if (
        typeof result.details?.resultCount !== "number" ||
        result.details.resultCount < 1
      ) {
        throw new Error("Live Exa smoke returned no search results.");
      }
      if (
        typeof result.details?.requestId !== "string" ||
        result.details.requestId.trim() === ""
      ) {
        throw new Error("Live Exa smoke returned no request ID.");
      }
      if (!modelVisibleText(result).includes("https://")) {
        throw new Error("Live Exa smoke returned no model-visible source URL.");
      }
    },
    LIVE_TEST_TIMEOUT_MS,
  );
});
