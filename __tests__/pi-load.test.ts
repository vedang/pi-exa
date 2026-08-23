import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";
import { PI_REGISTRATION_MARKER } from "./fixtures/pi-registration-probe";

const STARTUP_TIMEOUT_MS = 10_000;
const TERMINATION_GRACE_MS = 250;

interface ExitResult {
  code: number | null;
  signal: NodeJS.Signals | null;
}

function waitForExit(
  child: ChildProcessWithoutNullStreams,
): Promise<ExitResult> {
  return new Promise((resolveExit, rejectExit) => {
    child.once("error", rejectExit);
    child.once("close", (code, signal) => resolveExit({ code, signal }));
  });
}

async function stopChild(
  child: ChildProcessWithoutNullStreams,
  exitPromise: Promise<ExitResult>,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;

  child.kill("SIGTERM");
  const exited = await Promise.race([
    exitPromise.then(
      () => true,
      () => true,
    ),
    delay(TERMINATION_GRACE_MS).then(() => false),
  ]);

  if (!exited && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await Promise.race([
      exitPromise.catch(() => undefined),
      delay(TERMINATION_GRACE_MS),
    ]);
  }
}

const packageRoot = resolve(fileURLToPath(new URL("../", import.meta.url)));
const localPi = resolve(packageRoot, "node_modules/.bin/pi");
const probe = resolve(
  packageRoot,
  "__tests__/fixtures/pi-registration-probe.ts",
);

describe("real Pi package registration", () => {
  it(
    "loads exactly one package-owned exa_search and exa_contents without network access",
    async () => {
      const agentDir = await mkdtemp(join(tmpdir(), "pi-exa-registration-"));
      await writeFile(join(agentDir, "auth.json"), "{}\n", { mode: 0o600 });
      let child: ChildProcessWithoutNullStreams | undefined;
      let exitPromise: Promise<ExitResult> | undefined;
      let startupTimer: NodeJS.Timeout | undefined;
      let forceKillTimer: NodeJS.Timeout | undefined;
      let timedOut = false;
      let stdout = "";
      let stderr = "";

      try {
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          PI_CODING_AGENT_DIR: agentDir,
          PI_OFFLINE: "1",
        };
        delete env.EXA_API_KEY;
        delete env.PI_CODING_AGENT_SESSION_DIR;

        child = spawn(
          localPi,
          [
            "--no-extensions",
            "-e",
            packageRoot,
            "-e",
            probe,
            "--offline",
            "--no-session",
            "--mode",
            "rpc",
          ],
          {
            cwd: agentDir,
            env,
            stdio: ["pipe", "pipe", "pipe"],
          },
        );
        exitPromise = waitForExit(child);
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          stdout += chunk;
        });
        child.stderr.on("data", (chunk: string) => {
          stderr += chunk;
        });

        startupTimer = setTimeout(() => {
          timedOut = true;
          if (child?.exitCode === null && child.signalCode === null) {
            child.kill("SIGTERM");
            forceKillTimer = setTimeout(() => {
              if (child?.exitCode === null && child.signalCode === null) {
                child.kill("SIGKILL");
              }
            }, TERMINATION_GRACE_MS);
          }
        }, STARTUP_TIMEOUT_MS);

        child.stdin.end();
        const exit = await exitPromise;

        if (timedOut) {
          throw new Error(
            "Local Pi registration smoke exceeded startup timeout.",
          );
        }
        if (exit.code !== 0 || exit.signal !== null) {
          throw new Error("Local Pi registration smoke did not exit cleanly.");
        }
        if (stdout.length !== 0) {
          throw new Error(
            "Local Pi registration smoke emitted unexpected RPC output.",
          );
        }

        const markerCount = stderr.split(PI_REGISTRATION_MARKER).length - 1;
        if (markerCount !== 1) {
          throw new Error(
            "Local Pi registration smoke did not report exactly two owned tools.",
          );
        }
      } finally {
        if (startupTimer) clearTimeout(startupTimer);
        if (forceKillTimer) clearTimeout(forceKillTimer);
        if (child && exitPromise) await stopChild(child, exitPromise);
        await rm(agentDir, { recursive: true, force: true });
      }
    },
    STARTUP_TIMEOUT_MS + 2_000,
  );
});
