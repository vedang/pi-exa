import { defineConfig } from "vitest/config";

// [tag:exa_live_opt_in] Default suites explicitly exclude billable acceptance.
export default defineConfig({
  test: {
    environment: "node",
    include: [
      "__tests__/client.test.ts",
      "__tests__/contents.test.ts",
      "__tests__/package.test.ts",
    ],
    exclude: [
      "__tests__/index.test.ts",
      "__tests__/pi-load.test.ts",
      "__tests__/live.test.ts",
      "__tests__/live-contents.test.ts",
    ],
    passWithNoTests: true,
  },
});
