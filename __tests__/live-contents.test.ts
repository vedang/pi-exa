import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, it } from "vitest";
import piExaExtension from "../src/index.js";

const LIVE_CONTENTS_TEST_TIMEOUT_MS = 130_000;
const OFFICIAL_EXA_CONTENTS_URL =
  "https://exa.ai/docs/reference/contents-retrieval";

interface LiveContentsToolResult {
  content: Array<{ type: string; text?: string }>;
  details?: {
    requestId?: string;
    resultCount?: number;
    statusCount?: number;
    successCount?: number;
  };
}

interface LiveContentsTool {
  name: string;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: undefined,
    context: never,
  ) => Promise<LiveContentsToolResult>;
}

interface CapturedLiveContentsExtension {
  tool: LiveContentsTool;
  shutdown(): Promise<void>;
}

function captureExaContentsTool(): CapturedLiveContentsExtension {
  const tools: LiveContentsTool[] = [];
  const shutdownHandlers: Array<() => Promise<void> | void> = [];
  const api = {
    on(event: string, handler: () => Promise<void> | void) {
      if (event === "session_shutdown") shutdownHandlers.push(handler);
    },
    registerTool(tool: unknown) {
      tools.push(tool as LiveContentsTool);
    },
  };
  piExaExtension(api as ExtensionAPI);

  const matches = tools.filter((tool) => tool.name === "exa_contents");
  const tool = matches[0];
  if (matches.length !== 1 || !tool) {
    throw new Error(
      "Live Exa contents smoke did not capture exactly one exa_contents tool.",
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

function modelVisibleText(result: LiveContentsToolResult): string {
  return result.content
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("\n");
}

describe("opt-in live Exa contents acceptance", () => {
  it(
    "performs exactly one highlights-only contents request for official Exa documentation",
    async () => {
      // [tag:exa_live_opt_in] Live acceptance requires explicit intent plus an
      // inherited nonblank key, independent of Make and Vitest configuration.
      if (process.env.PI_EXA_LIVE !== "1") {
        throw new Error("Live Exa contents smoke requires PI_EXA_LIVE=1.");
      }
      const configuredApiKey = process.env.EXA_API_KEY ?? "";
      const apiKey = configuredApiKey.trim();
      if (!apiKey) {
        throw new Error(
          "Live Exa contents smoke requires a nonblank EXA_API_KEY.",
        );
      }
      const apiKeySecrets =
        configuredApiKey === apiKey ? [apiKey] : [configuredApiKey, apiKey];

      const extension = captureExaContentsTool();
      const originalFetch = globalThis.fetch;
      let attemptCount = 0;
      let result: LiveContentsToolResult | undefined;
      let executionError: unknown;
      let shutdownFailed = false;

      // [tag:exa_single_attempt] Wrapper records only count, refuses a second
      // attempt before network I/O, and forwards first call unchanged.
      globalThis.fetch = (...request) => {
        attemptCount += 1;
        if (attemptCount > 1) {
          throw new Error(
            "Live Exa contents smoke blocked a second HTTP attempt.",
          );
        }
        return originalFetch(...request);
      };

      try {
        result = await extension.tool.execute(
          "pi-exa-live-contents-acceptance",
          {
            urls: [OFFICIAL_EXA_CONTENTS_URL],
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
        try {
          await extension.shutdown();
        } catch {
          shutdownFailed = true;
        }
      }

      // [tag:exa_secret_redaction] Boolean-only checks and fixed errors prevent
      // keys, headers, bodies, request IDs, or returned content from entering
      // Vitest assertion diagnostics.
      if (
        executionError !== undefined &&
        serializedValueContainsSecret(executionError, apiKeySecrets)
      ) {
        throw new Error(
          "Live Exa contents smoke error exposed configured secret.",
        );
      }
      if (attemptCount !== 1) {
        throw new Error(
          "Live Exa contents smoke did not perform exactly one HTTP attempt.",
        );
      }
      if (executionError !== undefined) {
        throw new Error("Live Exa contents smoke request failed.");
      }
      if (shutdownFailed) {
        throw new Error("Live Exa contents smoke cleanup failed.");
      }
      if (!result) {
        throw new Error("Live Exa contents smoke returned no tool result.");
      }
      if (serializedValueContainsSecret(result, apiKeySecrets)) {
        throw new Error(
          "Live Exa contents smoke result exposed configured secret.",
        );
      }
      if (
        typeof result.details?.resultCount !== "number" ||
        result.details.resultCount < 1
      ) {
        throw new Error("Live Exa contents smoke returned no documents.");
      }
      if (
        typeof result.details?.successCount !== "number" ||
        result.details.successCount < 1
      ) {
        throw new Error(
          "Live Exa contents smoke returned no successful URL status.",
        );
      }

      const hasRequestId =
        typeof result.details?.requestId === "string" &&
        result.details.requestId.trim() !== "";
      if (!hasRequestId) {
        throw new Error("Live Exa contents smoke returned no request ID.");
      }

      const visibleText = modelVisibleText(result);
      if (!visibleText.includes("URL: https://")) {
        throw new Error(
          "Live Exa contents smoke returned no model-visible HTTPS source URL.",
        );
      }
      if (!visibleText.includes("Highlights:\n")) {
        throw new Error(
          "Live Exa contents smoke returned no model-visible highlight.",
        );
      }
    },
    LIVE_CONTENTS_TEST_TIMEOUT_MS,
  );
});
