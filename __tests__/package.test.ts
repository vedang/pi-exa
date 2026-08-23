import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

interface PackageManifest {
  name: string;
  version: string;
  description: string;
  keywords: string[];
  type: string;
  main: string;
  packageManager: string;
  engines: Record<string, string>;
  pi: { extensions: string[] };
  scripts: Record<string, string>;
  files: string[];
  peerDependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  dependencies?: Record<string, string>;
}

const packageRoot = new URL("../", import.meta.url);
const manifest = JSON.parse(
  readFileSync(new URL("package.json", packageRoot), "utf8"),
) as PackageManifest;

// [tag:exa_non_goals] Keep runtime surface on Pi core APIs and native fetch.
const piPackages = ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent"];

describe("package metadata", () => {
  it("publishes v0.2 search and contents metadata", () => {
    expect(manifest.name).toBe("pi-exa");
    expect(manifest.version).toBe("0.2.0");
    expect(manifest.description).toMatch(/search/i);
    expect(manifest.description).toMatch(/content/i);
    expect(manifest.keywords).toEqual(
      expect.arrayContaining(["exa", "search", "contents"]),
    );
  });

  it("registers the pi-exa TypeScript extension entry", () => {
    expect(manifest.type).toBe("module");
    expect(manifest.main).toBe("./src/index.ts");
    expect(manifest.pi.extensions).toEqual(["./src/index.ts"]);
  });

  it("publishes only the complete runtime source tree", () => {
    expect(manifest.files).toEqual(["src"]);

    for (const moduleName of ["index", "client", "contents", "http"]) {
      expect(existsSync(new URL(`src/${moduleName}.ts`, packageRoot))).toBe(
        true,
      );
    }
  });

  it("pins Bun and the authoritative Node runtime floor", () => {
    expect(manifest.packageManager).toBe("bun@1.3.14");
    expect(manifest.engines.node).toBe(">=22.19.0");
    expect(existsSync(new URL("bun.lock", packageRoot))).toBe(true);
    expect(existsSync(new URL("package-lock.json", packageRoot))).toBe(false);
  });

  it("pins development SDKs while using Pi host peer ranges", () => {
    expect(Object.keys(manifest.peerDependencies).sort()).toEqual(piPackages);

    for (const packageName of piPackages) {
      expect(manifest.peerDependencies[packageName]).toBe("*");
      expect(manifest.devDependencies[packageName]).toBe("0.84.2");
    }
    expect(manifest.devDependencies).not.toHaveProperty(
      "@earendil-works/pi-tui",
    );
  });

  it("delegates standard scripts to Make without an Exa SDK dependency", () => {
    expect(manifest.scripts).toMatchObject({
      format: "make format",
      check: "make check",
      test: "make test",
    });
    expect(manifest.dependencies).toBeUndefined();
    expect(Object.keys(manifest.devDependencies)).not.toContain("exa-js");
  });
});
