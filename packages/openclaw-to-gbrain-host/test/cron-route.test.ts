/**
 * Integration tests for the `/cron` HTTP route. Drives the route
 * handler with a fake `IncomingMessage`/`ServerResponse` pair, a
 * stubbed cron service, and real signed JWTs against the shared
 * verifier — covers the auth wiring, the happy path, the
 * service-unavailable branch, and the underlying-service-throws
 * branch.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import jwt from "jsonwebtoken";

import { audForBrain, ISSUER } from "../src/auth.js";
import {
  captureFromStartupEvent,
  resetServices,
} from "../src/gateway-services.js";
import { makeCronRoute } from "../src/routes/cron.js";

const SECRET = "shared-secret-for-tests";
const BRAIN_ID = 7;

function mintToken(method: string, pathOnly: string, secret = SECRET): string {
  const now = Math.floor(Date.now() / 1000);
  return jwt.sign(
    {
      iss: ISSUER,
      aud: audForBrain(BRAIN_ID),
      sub: "system",
      iat: now,
      exp: now + 60,
      req: `${method} ${pathOnly}`,
    },
    secret,
    { algorithm: "HS256" },
  );
}

interface FakeRes {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  headersSent: boolean;
  setHeader(k: string, v: string): void;
  end(payload: string): void;
}

function fakeReq(method: string, path: string, headers: Record<string, string> = {}) {
  return { method, url: path, headers } as unknown as import("node:http").IncomingMessage;
}

function fakeRes(): FakeRes {
  const r: FakeRes = {
    statusCode: 0,
    headers: {},
    body: "",
    headersSent: false,
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    },
    end(payload: string) {
      this.body = payload;
      this.headersSent = true;
    },
  };
  return r;
}

const route = makeCronRoute({
  authToken: SECRET,
  brainId: BRAIN_ID,
  logger: { log: () => {}, warn: () => {}, error: () => {} },
});

beforeEach(() => {
  resetServices();
});

afterEach(() => {
  resetServices();
});

describe("GET /cron — happy path", () => {
  test("returns the captured cron service's job list as { jobs, total, hasMore }", async () => {
    const jobs = [
      { id: "uuid-1", name: "Weekly roundup", enabled: true },
      { id: "uuid-2", name: "Morning briefing", enabled: false },
    ];

    captureFromStartupEvent({ context: { cron: { list: async () => jobs } } });

    const req = fakeReq("GET", "/cron", {
      authorization: `Bearer ${mintToken("GET", "/cron")}`,
    });
    const res = fakeRes();

    await route(req, res);

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.jobs).toEqual(jobs);
    expect(body.total).toBe(2);
    expect(body.hasMore).toBe(false);
  });

  test("passes includeDisabled: true so disabled jobs surface in the UI", async () => {
    let captured: { includeDisabled?: boolean } | undefined;
    captureFromStartupEvent({
      context: {
        cron: {
          list: async (opts?: { includeDisabled?: boolean }) => {
            captured = opts;
            return [];
          },
        },
      },
    });

    const req = fakeReq("GET", "/cron", {
      authorization: `Bearer ${mintToken("GET", "/cron")}`,
    });
    await route(req, fakeRes());

    expect(captured).toEqual({ includeDisabled: true });
  });
});

describe("GET /cron — service availability", () => {
  test("503 when the cron service hasn't been captured yet", async () => {
    // Don't capture anything.
    const req = fakeReq("GET", "/cron", {
      authorization: `Bearer ${mintToken("GET", "/cron")}`,
    });
    const res = fakeRes();

    await route(req, res);

    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "cron_service_unavailable" });
  });

  test("500 when the cron service throws", async () => {
    captureFromStartupEvent({
      context: {
        cron: {
          list: async () => {
            throw new Error("kapow");
          },
        },
      },
    });

    const req = fakeReq("GET", "/cron", {
      authorization: `Bearer ${mintToken("GET", "/cron")}`,
    });
    const res = fakeRes();

    await route(req, res);

    expect(res.statusCode).toBe(500);
    expect(JSON.parse(res.body)).toEqual({ error: "cron_list_failed" });
  });
});

describe("GET /cron — auth wiring smoke test", () => {
  // Auth-detail rejections live in auth.test.ts. This proves the
  // route actually consults the verifier — if a future refactor
  // skips it, this is the first thing that breaks.
  test("401 when no Authorization header is present", async () => {
    captureFromStartupEvent({ context: { cron: { list: async () => [] } } });

    const req = fakeReq("GET", "/cron");
    const res = fakeRes();

    await route(req, res);

    expect(res.statusCode).toBe(401);
  });

  test("403 when the JWT is bound to a different request path", async () => {
    captureFromStartupEvent({ context: { cron: { list: async () => [] } } });

    const req = fakeReq("GET", "/cron", {
      // Token is for /skills, but we hit /cron — request_mismatch.
      authorization: `Bearer ${mintToken("GET", "/skills")}`,
    });
    const res = fakeRes();

    await route(req, res);

    expect(res.statusCode).toBe(403);
  });
});

describe("GET /cron — method enforcement", () => {
  test("405 for non-GET", async () => {
    captureFromStartupEvent({ context: { cron: { list: async () => [] } } });

    const req = fakeReq("POST", "/cron", {
      authorization: `Bearer ${mintToken("POST", "/cron")}`,
    });
    const res = fakeRes();

    await route(req, res);

    expect(res.statusCode).toBe(405);
  });
});
