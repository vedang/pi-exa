import { defineConfig } from "vitest/config";

// [tag:exa_live_opt_in] Dedicated config keeps potentially billable contents
// acceptance isolated from deterministic and search-live suites.
export default defineConfig({
  test: {
    environment: "node",
    include: ["__tests__/live-contents.test.ts"],
    exclude: [
      "__tests__/client.test.ts",
      "__tests__/contents.test.ts",
      "__tests__/index.test.ts",
      "__tests__/live.test.ts",
      "__tests__/package.test.ts",
      "__tests__/pi-load.test.ts",
    ],
    passWithNoTests: false,
  },
});
