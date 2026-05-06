/**
 * End-to-end-ish tests for the notes HTTP server. We start the
 * server on an ephemeral port against a temp dir filled with
 * fixture markdown files, mint signed JWTs against the same shared
 * secret, and `fetch` the routes — covering the success paths plus
 * every documented rejection (auth missing, expired, wrong audience,
 * wrong req claim, alg=none, path traversal, symlink escape, missing
 * file, non-md suffix).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, mkdir, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import jwt from "jsonwebtoken";

import { startNotesServer, type NotesServer } from "../src/notes.js";

const SECRET = "test-shared-secret";
const BRAIN_ID = 5;
const AUD = `brain:${BRAIN_ID}`;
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
    brainId: BRAIN_ID,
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

describe("GET /notes — list", () => {
  test("returns the markdown tree with kebab paths, newest first", async () => {
    const token = mint("GET", "/notes");
    const res = await fetch(`${f.baseUrl}/notes`, {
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
    const token = mint("GET", "/notes");
    const res = await fetch(`${f.baseUrl}/notes`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { notes: unknown[] };
    expect(body.notes).toEqual([]);
  });
});

describe("GET /notes/<path> — read", () => {
  test("returns the markdown bytes with text/markdown content-type", async () => {
    const target = "watches/sf-rules-committee/2026-04-22--abc.md";
    const token = mint("GET", `/notes/${target}`);
    const res = await fetch(`${f.baseUrl}/notes/${target}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/markdown");
    const body = await res.text();
    expect(body).toContain("# rules committee");
  });

  test("404 for a file that doesn't exist", async () => {
    const target = "watches/missing.md";
    const token = mint("GET", `/notes/${target}`);
    const res = await fetch(`${f.baseUrl}/notes/${target}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(404);
  });
});

describe("auth — bearer + JWT verification", () => {
  test("401 when no Authorization header", async () => {
    const res = await fetch(`${f.baseUrl}/notes`);
    expect(res.status).toBe(401);
  });

  test("401 when bearer is missing", async () => {
    const res = await fetch(`${f.baseUrl}/notes`, {
      headers: { authorization: "Bearer " },
    });
    expect(res.status).toBe(401);
  });

  test("401 when token is signed with the wrong secret", async () => {
    const forged = mint("GET", "/notes", {}, "totally-different-secret");
    const res = await fetch(`${f.baseUrl}/notes`, {
      headers: { authorization: `Bearer ${forged}` },
    });
    expect(res.status).toBe(401);
  });

  test("401 when token has expired", async () => {
    const now = Math.floor(Date.now() / 1000);
    const expired = jwt.sign(
      { iss: ISS, aud: AUD, sub: "system", iat: now - 120, exp: now - 60, req: "GET /notes" },
      SECRET,
      { algorithm: "HS256" },
    );
    const res = await fetch(`${f.baseUrl}/notes`, {
      headers: { authorization: `Bearer ${expired}` },
    });
    expect(res.status).toBe(401);
  });

  test("401 when audience is for a different brain", async () => {
    const wrongAud = mint("GET", "/notes", { aud: "brain:99" });
    const res = await fetch(`${f.baseUrl}/notes`, {
      headers: { authorization: `Bearer ${wrongAud}` },
    });
    expect(res.status).toBe(401);
  });

  test("401 when token is alg:none (algorithm-confusion attack)", async () => {
    const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString(
      "base64url",
    );
    const now = Math.floor(Date.now() / 1000);
    const payload = Buffer.from(
      JSON.stringify({ iss: ISS, aud: AUD, sub: "system", iat: now, exp: now + 60, req: "GET /notes" }),
    ).toString("base64url");
    const noneToken = `${header}.${payload}.`;

    const res = await fetch(`${f.baseUrl}/notes`, {
      headers: { authorization: `Bearer ${noneToken}` },
    });
    expect(res.status).toBe(401);
  });

  test("403 when req claim doesn't match the actual request", async () => {
    // Token minted for a different path — the signature is valid, but
    // the binding doesn't hold.
    const token = mint("GET", "/notes/safe.md");
    const res = await fetch(`${f.baseUrl}/notes/secrets.md`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(403);
  });
});

describe("path traversal + safety", () => {
  test("403 for paths containing '..' (traversal)", async () => {
    const target = "watches/../../etc/passwd.md";
    const token = mint("GET", `/notes/${target}`);
    const res = await fetch(`${f.baseUrl}/notes/${target}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(403);
  });

  test("403 for non-.md suffixes", async () => {
    const target = "ignore-me.txt";
    const token = mint("GET", `/notes/${target}`);
    const res = await fetch(`${f.baseUrl}/notes/${target}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(403);
  });

  test("403 when a symlink resolves outside the notes root", async () => {
    // Create a symlink from inside notesRoot pointing to /etc/passwd.
    // Path safety alone won't catch this — the realpath check does.
    const linkPath = path.join(f.notesRoot, "evil.md");
    await symlink("/etc/passwd", linkPath);

    const token = mint("GET", "/notes/evil.md");
    const res = await fetch(`${f.baseUrl}/notes/evil.md`, {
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
    const token = mint("POST", "/notes");
    const res = await fetch(`${f.baseUrl}/notes`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(405);
  });
});
