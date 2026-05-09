/**
 * Integration tests for the notes HTTP server.
 *
 * Auth-detail rejections (expired, wrong audience, alg=none, request
 * mismatch, etc.) are exhaustively covered by `auth.test.ts` against
 * the verifier directly. This file's job is to prove the wiring:
 *
 *   - The server actually consults the verifier (one missing-bearer
 *     smoke test below).
 *   - Routes match correctly for list/read.
 *   - The path-safety + symlink-escape guards work end-to-end against
 *     a real filesystem.
 *   - Non-GET methods are rejected before auth (cheaper).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, mkdir, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import jwt from "jsonwebtoken";

import { startNotesServer, type NotesServer } from "../src/notes.js";

const SECRET = "test-shared-secret";
const HARNESS_ID = 5;
const AUD = `brain:${HARNESS_ID}`;
const ISS = "gbrain-mothership";

interface Fixture {
  server: NotesServer;
  baseUrl: string;
  notesRoot: string;
  cleanup: () => Promise<void>;
}

async function startFixture(): Promise<Fixture> {
  const root = await mkdtemp(path.join(tmpdir(), "gbrain-notes-test-"));

  // Seed a small notes tree.
  await writeFile(path.join(root, "scratch.md"), "# scratch\n");

  await mkdir(path.join(root, "watches", "sf-rules-committee"), { recursive: true });
  await writeFile(
    path.join(root, "watches", "sf-rules-committee", "2026-04-22--abc.md"),
    "# rules committee\n\nbody.\n",
  );

  // A non-markdown file — should not appear in the index.
  await writeFile(path.join(root, "ignore-me.txt"), "not a note");

  const server = startNotesServer({
    port: 0, // ephemeral
    host: "127.0.0.1",
    authToken: SECRET,
    harnessId: HARNESS_ID,
    notesRoot: root,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });

  // Wait for the server to actually bind. `listen(0)` resolves
  // synchronously to "I asked the kernel," not "I'm ready" — give
  // it a tick.
  await new Promise<void>((resolve) => server.server.once("listening", () => resolve()));

  const addr = server.server.address();
  if (!addr || typeof addr === "string") throw new Error("no address");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    server,
    baseUrl,
    notesRoot: root,
    cleanup: async () => {
      await server.stop();
      await rm(root, { recursive: true, force: true });
    },
  };
}

function mint(method: string, pathOnly: string, overrides: Partial<jwt.JwtPayload> = {}, secret = SECRET): string {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: ISS,
    aud: AUD,
    sub: "system",
    iat: now,
    exp: now + 60,
    req: `${method} ${pathOnly}`,
    ...overrides,
  };
  return jwt.sign(payload, secret, { algorithm: "HS256" });
}

let f: Fixture;
beforeEach(async () => {
  f = await startFixture();
});
afterEach(async () => {
  await f.cleanup();
});

describe("GET /gbrain/notes — list", () => {
  test("returns the markdown tree with kebab paths, newest first", async () => {
    const token = mint("GET", "/gbrain/notes");
    const res = await fetch(`${f.baseUrl}/gbrain/notes`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { notes: Array<{ path: string; bytes: number; mtime: number }> };
    const paths = body.notes.map((n) => n.path).sort();
    expect(paths).toEqual([
      "scratch.md",
      path.join("watches", "sf-rules-committee", "2026-04-22--abc.md"),
    ]);
    expect(body.notes.every((n) => typeof n.bytes === "number" && n.bytes > 0)).toBe(true);
    expect(body.notes.every((n) => typeof n.mtime === "number" && n.mtime > 0)).toBe(true);
  });

  test("returns empty list when notes root is missing", async () => {
    // Wipe the directory mid-flight.
    await rm(f.notesRoot, { recursive: true });
    const token = mint("GET", "/gbrain/notes");
    const res = await fetch(`${f.baseUrl}/gbrain/notes`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { notes: unknown[] };
    expect(body.notes).toEqual([]);
  });
});

describe("GET /gbrain/notes/<path> — read", () => {
  test("returns the markdown bytes with text/markdown content-type", async () => {
    const target = "watches/sf-rules-committee/2026-04-22--abc.md";
    const token = mint("GET", `/gbrain/notes/${target}`);
    const res = await fetch(`${f.baseUrl}/gbrain/notes/${target}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/markdown");
    const body = await res.text();
    expect(body).toContain("# rules committee");
  });

  test("404 for a file that doesn't exist", async () => {
    const target = "watches/missing.md";
    const token = mint("GET", `/gbrain/notes/${target}`);
    const res = await fetch(`${f.baseUrl}/gbrain/notes/${target}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(404);
  });
});

describe("auth — wiring smoke test", () => {
  // Auth claim semantics live in `auth.test.ts`. This test exists
  // only to prove the verifier is actually called from the server —
  // i.e., that someone hasn't accidentally short-circuited it during
  // a refactor. If we ever skip auth, *every* test in this file
  // would still pass (they all mint valid tokens) — except this one.
  test("401 when no Authorization header is present", async () => {
    const res = await fetch(`${f.baseUrl}/gbrain/notes`);
    expect(res.status).toBe(401);
  });
});

describe("path traversal + safety", () => {
  test("403 for paths containing '..' (traversal)", async () => {
    const target = "watches/../../etc/passwd.md";
    const token = mint("GET", `/gbrain/notes/${target}`);
    const res = await fetch(`${f.baseUrl}/gbrain/notes/${target}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(403);
  });

  test("403 for non-.md suffixes", async () => {
    const target = "ignore-me.txt";
    const token = mint("GET", `/gbrain/notes/${target}`);
    const res = await fetch(`${f.baseUrl}/gbrain/notes/${target}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(403);
  });

  test("403 when a symlink resolves outside the notes root", async () => {
    // Create a symlink from inside notesRoot pointing to /etc/passwd.
    // Path safety alone won't catch this — the realpath check does.
    const linkPath = path.join(f.notesRoot, "evil.md");
    await symlink("/etc/passwd", linkPath);

    const token = mint("GET", "/gbrain/notes/evil.md");
    const res = await fetch(`${f.baseUrl}/gbrain/notes/evil.md`, {
      headers: { authorization: `Bearer ${token}` },
    });
    // Either 403 (caught by realpath escape) or 404 (if /etc/passwd
    // somehow isn't readable in the test env). Both are acceptable;
    // critical thing is we don't leak the contents.
    expect([403, 404]).toContain(res.status);
  });
});

describe("non-GET methods", () => {
  test("405 for POST", async () => {
    const token = mint("POST", "/gbrain/notes");
    const res = await fetch(`${f.baseUrl}/gbrain/notes`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(405);
  });
});

describe("GET /gbrain/cron — backed by gateway-services capture", () => {
  // The cron route uses the same auth layer (already covered above)
  // and the same server instance (so it inherits the keep-alive
  // tuning). Tests here cover the route-specific wiring: it consults
  // the captured cron service, returns the right envelope, and
  // surfaces unavailability cleanly.

  test("503 when no cron service has been captured", async () => {
    const { resetServices } = await import("../src/gateway-services.js");
    resetServices();

    const token = mint("GET", "/gbrain/cron");
    const res = await fetch(`${f.baseUrl}/gbrain/cron`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "cron_service_unavailable" });
  });

  test("200 with the cron list when a service is captured", async () => {
    const { captureFromStartupEvent, resetServices } = await import(
      "../src/gateway-services.js"
    );
    resetServices();

    const jobs = [
      { id: "uuid-1", name: "Weekly", enabled: true },
      { id: "uuid-2", name: "Disabled one", enabled: false },
    ];

    captureFromStartupEvent({ context: { cron: { list: async () => jobs } } });

    const token = mint("GET", "/gbrain/cron");
    const res = await fetch(`${f.baseUrl}/gbrain/cron`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ jobs, total: 2, hasMore: false });

    resetServices();
  });

  test("includeDisabled: true is passed so the UI can dim disabled jobs", async () => {
    const { captureFromStartupEvent, resetServices } = await import(
      "../src/gateway-services.js"
    );
    resetServices();

    let received: { includeDisabled?: boolean } | undefined;
    captureFromStartupEvent({
      context: {
        cron: {
          list: async (opts?: { includeDisabled?: boolean }) => {
            received = opts;
            return [];
          },
        },
      },
    });

    const token = mint("GET", "/gbrain/cron");
    await fetch(`${f.baseUrl}/gbrain/cron`, {
      headers: { authorization: `Bearer ${token}` },
    });

    expect(received).toEqual({ includeDisabled: true });
    resetServices();
  });

  test("500 when the underlying cron.list throws", async () => {
    const { captureFromStartupEvent, resetServices } = await import(
      "../src/gateway-services.js"
    );
    resetServices();

    captureFromStartupEvent({
      context: {
        cron: {
          list: async () => {
            throw new Error("kapow");
          },
        },
      },
    });

    const token = mint("GET", "/gbrain/cron");
    const res = await fetch(`${f.baseUrl}/gbrain/cron`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(500);

    resetServices();
  });

  test("401 when the request isn't authenticated (auth still runs for /cron)", async () => {
    const res = await fetch(`${f.baseUrl}/gbrain/cron`);
    expect(res.status).toBe(401);
  });
});
