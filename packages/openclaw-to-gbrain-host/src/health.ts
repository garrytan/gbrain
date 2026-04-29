/**
 * Reads the local openclaw gateway's health by hitting its loopback
 * HTTP endpoint at `http://127.0.0.1:18789/health` (typical
 * response: `{"ok": true, "status": "live"}`, ~20ms round trip).
 *
 * Why not shell out to `openclaw gateway health`? That CLI takes
 * ~18s to cold-boot Node + openclaw on every invocation, which
 * blows past any reasonable heartbeat timeout and made the plugin
 * permanently report `gateway_ok: false` even when the gateway was
 * fine. The HTTP endpoint the CLI uses under the hood is fast and
 * reachable from in-process; we just call it directly.
 *
 * Returns a normalized result. Never throws — any failure becomes
 * `{ ok: false }` so the heartbeat loop stays robust.
 */

export interface HealthResult {
  /** Did the local gateway report OK? */
  ok: boolean;
  /** Raw output, useful for debugging. Trimmed; may be truncated. */
  raw: string;
}

const HEALTH_TIMEOUT_MS = 3_000;
const MAX_OUTPUT_BYTES = 4_096;
const DEFAULT_GATEWAY_HEALTH_URL = "http://127.0.0.1:18789/health";

export async function runOpenclawGatewayHealth(
  url: string = DEFAULT_GATEWAY_HEALTH_URL,
): Promise<HealthResult> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), HEALTH_TIMEOUT_MS);

  try {
    const res = await fetch(url, { signal: ac.signal });
    const text = (await res.text()).slice(0, MAX_OUTPUT_BYTES);
    if (!res.ok) {
      return { ok: false, raw: `http ${res.status}: ${text}` };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, raw: `non-json: ${text}` };
    }
    const ok =
      !!parsed &&
      typeof parsed === "object" &&
      (parsed as { ok?: unknown }).ok === true;
    return { ok, raw: text };
  } catch (err) {
    const reason =
      err instanceof Error
        ? `${err.constructor.name}: ${err.message}`
        : String(err);
    return { ok: false, raw: reason };
  } finally {
    clearTimeout(timer);
  }
}
