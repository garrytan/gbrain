/**
 * Integration tests for POST /gbrain/call/:tool — the MCP-tool
 * passthrough the mothership uses for brain-browser surfaces.
 *
 * The gbrain CLI subprocess is replaced via the test-injectable
 * `gbrainRunner` so tests don't need a real gbrain binary on PATH.
 * The injection point is the only test-only seam in the production
 * code path; in dev/prod the runner is `spawn("gbrain", …)`.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import jwt from "jsonwebtoken";

import {
  startNotesServer,
  type NotesServer,
  type GbrainRunner,
} from "../src/notes.js";

const SECRET = "test-shared-secret";
const HARNESS_ID = 7;
const AUD = `brain:${HARNESS_ID}`;
const ISS = "gbrain-mothership";

interface Fixture {
  server: NotesServer;
  baseUrl: string;
  calls: Array<{ tool: string; args: unknown }>;
  cleanup: () => Promise<void>;
}

async function startFixture(runner?: GbrainRunner): Promise<Fixture> {
  const root = await mkdtemp(path.join(tmpdir(), "gbrain-mcp-call-test-"));

  const calls: Array<{ tool: string; args: unknown }> = [];
  const recordingRunner: GbrainRunner = async (tool, args) => {
    calls.push({ tool, args });
    return runner
      ? runner(tool, args)
      : { stdout: JSON.stringify({ ok: true, tool, args }) };
  };

  const server = startNotesServer({
    port: 0,
    host: "127.0.0.1",
    authToken: SECRET,
    harnessId: HARNESS_ID,
    notesRoot: root,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
    gbrainRunner: recordingRunner,
  });

  await new Promise<void>((resolve) =>
    server.server.once("listening", () => resolve()),
  );

  const addr = server.server.address();
  if (!addr || typeof addr === "string") throw new Error("no address");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    server,
    baseUrl,
    calls,
    cleanup: async () => {
      await server.stop();
      await rm(root, { recursive: true, force: true });
    },
  };
}

function mint(method: string, pathOnly: string): string {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: ISS,
    aud: AUD,
    sub: "system",
    iat: now,
    exp: now + 60,
    req: `${method} ${pathOnly}`,
  };
  return jwt.sign(payload, SECRET, { algorithm: "HS256" });
}

let f: Fixture;
afterEach(async () => {
  await f.cleanup();
});

describe("POST /gbrain/call/:tool — happy path", () => {
  test("invokes the runner with the parsed JSON body and returns stdout verbatim", async () => {
    f = await startFixture();

    const token = mint("POST", "/gbrain/call/list_pages");
    const res = await fetch(`${f.baseUrl}/gbrain/call/list_pages`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ limit: 5, type: "person" }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");

    const body = (await res.json()) as {
      ok: boolean;
      tool: string;
      args: { limit: number; type: string };
    };
    expect(body.ok).toBe(true);
    expect(body.tool).toBe("list_pages");
    expect(body.args).toEqual({ limit: 5, type: "person" });

    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).toEqual({
      tool: "list_pages",
      args: { limit: 5, type: "person" },
    });
  });

  test("treats an empty body as `{}` rather than rejecting", async () => {
    f = await startFixture();

    const token = mint("POST", "/gbrain/call/stats");
    const res = await fetch(`${f.baseUrl}/gbrain/call/stats`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(200);
    expect(f.calls[0]).toEqual({ tool: "stats", args: {} });
  });
});

describe("POST /gbrain/call/:tool — security", () => {
  test("403 when the tool is not on the allowlist", async () => {
    f = await startFixture();

    // delete_page is a real MCP tool but explicitly NOT in the
    // allowlist — the mothership has no business invoking it.
    const token = mint("POST", "/gbrain/call/delete_page");
    const res = await fetch(`${f.baseUrl}/gbrain/call/delete_page`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ slug: "anything" }),
    });

    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("tool_not_allowed");
    expect(f.calls).toHaveLength(0);
  });

  test("400 when the tool name has unsafe characters", async () => {
    f = await startFixture();

    // Shell-metachar tool names must never reach the runner. The
    // production runner spawns with argv (not shell), so this is
    // defense-in-depth — but cheap, and surfaces the wrong call shape.
    const token = mint("POST", "/gbrain/call/list_pages;rm");
    const res = await fetch(`${f.baseUrl}/gbrain/call/list_pages;rm`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(400);
    expect(f.calls).toHaveLength(0);
  });

  test("401 when no Authorization header is present", async () => {
    f = await startFixture();

    const res = await fetch(`${f.baseUrl}/gbrain/call/list_pages`, {
      method: "POST",
      body: "{}",
    });
    expect(res.status).toBe(401);
    expect(f.calls).toHaveLength(0);
  });

  test("403 when the JWT is request-bound to a different tool", async () => {
    f = await startFixture();

    // Mint a token bound to /gbrain/call/list_pages, then try to use it
    // against /gbrain/call/search. Request-binding (the `req` claim)
    // must reject this.
    const token = mint("POST", "/gbrain/call/list_pages");
    const res = await fetch(`${f.baseUrl}/gbrain/call/search`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(403);
    expect(f.calls).toHaveLength(0);
  });

  test("400 when the body isn't valid JSON", async () => {
    f = await startFixture();

    const token = mint("POST", "/gbrain/call/list_pages");
    const res = await fetch(`${f.baseUrl}/gbrain/call/list_pages`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: "{this isn't json}",
    });

    expect(res.status).toBe(400);
    expect(f.calls).toHaveLength(0);
  });
});

describe("POST /gbrain/call/:tool — runner failures", () => {
  test("502 when gbrain exits non-zero (real runner shape)", async () => {
    f = await startFixture(async () => {
      throw new Error("gbrain exited with code 1: brain not found");
    });

    const token = mint("POST", "/gbrain/call/list_pages");
    const res = await fetch(`${f.baseUrl}/gbrain/call/list_pages`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: string; reason: string };
    expect(body.error).toBe("gbrain_call_failed");
    expect(body.reason).toContain("brain not found");
  });
});
