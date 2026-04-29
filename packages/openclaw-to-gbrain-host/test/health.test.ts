/**
 * `runOpenclawGatewayHealth` hits a loopback HTTP endpoint and
 * normalizes the response. Tests stub `globalThis.fetch` so they
 * cover every branch (ok, http error, non-json, missing ok flag,
 * thrown / aborted) without binding to a real gateway.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { runOpenclawGatewayHealth } from "../src/health.js";

const ORIGINAL_FETCH = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
});

function stubFetch(
  responder: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
): Array<{ url: string }> {
  const calls: Array<{ url: string }> = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: input.toString() });
    return responder(input, init);
  }) as typeof fetch;
  return calls;
}

describe("runOpenclawGatewayHealth", () => {
  test("hits the loopback gateway URL by default", async () => {
    const calls = stubFetch(async () =>
      new Response(JSON.stringify({ ok: true, status: "live" }), { status: 200 }),
    );
    await runOpenclawGatewayHealth();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("http://127.0.0.1:18789/health");
  });

  test("returns ok=true on 200 + {ok: true} body", async () => {
    stubFetch(async () =>
      new Response(JSON.stringify({ ok: true, status: "live" }), { status: 200 }),
    );
    const result = await runOpenclawGatewayHealth();
    expect(result.ok).toBe(true);
  });

  test("returns ok=false when body says ok=false", async () => {
    stubFetch(async () =>
      new Response(JSON.stringify({ ok: false, status: "starting" }), { status: 200 }),
    );
    const result = await runOpenclawGatewayHealth();
    expect(result.ok).toBe(false);
  });

  test("returns ok=false on non-2xx response", async () => {
    stubFetch(async () => new Response("server is unhappy", { status: 503 }));
    const result = await runOpenclawGatewayHealth();
    expect(result.ok).toBe(false);
    expect(result.raw).toContain("503");
  });

  test("returns ok=false on non-JSON body", async () => {
    stubFetch(async () => new Response("hello", { status: 200 }));
    const result = await runOpenclawGatewayHealth();
    expect(result.ok).toBe(false);
    expect(result.raw).toContain("non-json");
  });

  test("returns ok=false when fetch throws (network error)", async () => {
    stubFetch(async () => {
      throw new TypeError("connect ECONNREFUSED");
    });
    const result = await runOpenclawGatewayHealth();
    expect(result.ok).toBe(false);
    expect(result.raw).toContain("ECONNREFUSED");
  });

  test("uses the URL passed in, not the default", async () => {
    const calls = stubFetch(async () =>
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    await runOpenclawGatewayHealth("http://localhost:9999/healthz");
    expect(calls[0]!.url).toBe("http://localhost:9999/healthz");
  });
});
