import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const PI_REGISTRATION_MARKER = "PI_EXA_REGISTRATION_OK";

const packageRoot = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const packageEntry = resolve(packageRoot, "src/index.ts");

const EXPECTED_TOOL_NAMES = ["exa_contents", "exa_search"];

export default function registrationProbe(pi: ExtensionAPI): void {
  let fetchAttempts = 0;
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async () => {
    fetchAttempts += 1;
    throw new Error("Pi registration probe blocked unexpected network access.");
  };

  pi.on("session_start", () => {
    const packageTools = pi
      .getAllTools()
      .filter((tool) => tool.sourceInfo.path === packageEntry);
    const toolNames = packageTools.map((tool) => tool.name).sort();
    const hasExactOwnership = packageTools.every(
      (tool) =>
        tool.sourceInfo.source === "cli" &&
        tool.sourceInfo.scope === "temporary" &&
        tool.sourceInfo.origin === "top-level" &&
        tool.sourceInfo.baseDir === undefined,
    );
    const hasExactTools =
      toolNames.length === EXPECTED_TOOL_NAMES.length &&
      toolNames.every((name, index) => name === EXPECTED_TOOL_NAMES[index]);

    if (fetchAttempts !== 0 || !hasExactOwnership || !hasExactTools) {
      throw new Error("Pi registration probe failed.");
    }

    process.stderr.write(`${PI_REGISTRATION_MARKER}\n`);
  });

  pi.on("session_shutdown", () => {
    globalThis.fetch = originalFetch;
    if (fetchAttempts !== 0) {
      throw new Error(
        "Pi registration probe observed unexpected network access.",
      );
    }
  });
}
