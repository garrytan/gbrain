/**
 * Reads the local openclaw gateway's health by shelling to
 * `openclaw gateway health`. Cheap (~100-300ms each), reuses the
 * gateway's own auth (CLI uses the same token from openclaw config).
 *
 * Returns a normalized result. Never throws — a thrown shell command
 * becomes `{ ok: false }` so the heartbeat loop stays robust.
 */

import { spawn } from "node:child_process";

export interface HealthResult {
  /** Did the local gateway report OK? */
  ok: boolean;
  /** Raw output, useful for debugging. Trimmed; may be truncated. */
  raw: string;
}

const HEALTH_TIMEOUT_MS = 5_000;
const MAX_OUTPUT_BYTES = 4_096;

export async function runOpenclawGatewayHealth(): Promise<HealthResult> {
  return new Promise<HealthResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const child = spawn("openclaw", ["gateway", "health"], {
      stdio: ["ignore", "pipe", "pipe"],
    });

    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore — process may already be gone
        }
        resolve({ ok: false, raw: "timeout" });
      }
    }, HEALTH_TIMEOUT_MS);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT_BYTES) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT_BYTES) stderr += chunk.toString("utf8");
    });

    child.on("error", () => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        resolve({ ok: false, raw: stderr.trim() || "spawn-error" });
      }
    });

    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        const raw = (stdout + stderr).trim();
        const ok = code === 0 && /\bOK\b/i.test(raw);
        resolve({ ok, raw: raw.slice(0, MAX_OUTPUT_BYTES) });
      }
    });
  });
}
