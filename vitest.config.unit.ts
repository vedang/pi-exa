import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["__tests__/client.test.ts", "__tests__/package.test.ts"],
    exclude: [
      "__tests__/index.test.ts",
      "__tests__/pi-load.test.ts",
      "__tests__/live.test.ts",
    ],
    passWithNoTests: true,
  },
});
