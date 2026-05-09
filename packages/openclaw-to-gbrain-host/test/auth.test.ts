/**
 * Unit tests for the brain-runtime auth verifier.
 *
 * These tests pin every claim and rejection class without standing
 * up an HTTP server. The integration test in `notes.test.ts` exists
 * to prove the wiring is correct end-to-end; this file is where we
 * exhaustively cover *the verifier* itself: alg-confusion, audience
 * mismatch, expired tokens, request-binding mismatch, malformed
 * payloads, clock-skew tolerance, etc.
 *
 * Why split: when you add a second HTTP server (skill output reads,
 * for example) it shouldn't have to re-test that "alg=none is
 * rejected" — that's a property of the verifier, not the server.
 */

import { describe, expect, test } from "bun:test";
import jwt from "jsonwebtoken";

import {
  ALLOWED_ALGORITHMS,
  CLOCK_TOLERANCE_SECONDS,
  ISSUER,
  audForHarness,
  verifyAuthHeader,
  verifyRequest,
} from "../src/auth.js";

const SECRET = "test-shared-secret";
const HARNESS_ID = 5;

const baseOpts = {
  secret: SECRET,
  harnessId: HARNESS_ID,
  method: "GET",
  pathOnly: "/gbrain/notes",
};

function mint(overrides: Partial<jwt.JwtPayload> = {}, secret = SECRET, alg: jwt.Algorithm = "HS256"): string {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: ISSUER,
    aud: audForHarness(HARNESS_ID),
    sub: "system",
    iat: now,
    exp: now + 60,
    req: "GET /gbrain/notes",
    ...overrides,
  };
  return jwt.sign(payload, secret, { algorithm: alg });
}

describe("audForHarness", () => {
  test("formats the audience claim as `brain:<id>`", () => {
    expect(audForHarness(7)).toBe("brain:7");
  });

  test("rejects non-positive ids", () => {
    expect(() => audForHarness(0)).toThrow();
    expect(() => audForHarness(-1)).toThrow();
    expect(() => audForHarness(1.5)).toThrow();
    expect(() => audForHarness(Number.NaN)).toThrow();
  });
});

describe("constants", () => {
  test("only HS256 is allowed (no algorithm-confusion attack surface)", () => {
    expect(ALLOWED_ALGORITHMS).toEqual(["HS256"]);
  });

  test("issuer is pinned to gbrain-mothership", () => {
    expect(ISSUER).toBe("gbrain-mothership");
  });

  test("clock tolerance is small but non-zero", () => {
    // Big enough to absorb routine NTP jitter; small enough that a
    // leaked token's effective lifetime is roughly the mint TTL.
    expect(CLOCK_TOLERANCE_SECONDS).toBeGreaterThan(0);
    expect(CLOCK_TOLERANCE_SECONDS).toBeLessThanOrEqual(10);
  });
});

describe("verifyAuthHeader — happy path", () => {
  test("accepts a well-formed bearer JWT", () => {
    const token = mint();
    const result = verifyAuthHeader(`Bearer ${token}`, baseOpts);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.payload.req).toBe("GET /gbrain/notes");
      expect(result.payload.aud).toBe("brain:5");
    }
  });

  test("accepts case-insensitive `bearer` prefix", () => {
    const token = mint();
    const result = verifyAuthHeader(`bearer ${token}`, baseOpts);
    expect(result.ok).toBe(true);
  });

  test("tolerates extra whitespace around the token", () => {
    const token = mint();
    const result = verifyAuthHeader(`Bearer   ${token}  `, baseOpts);
    expect(result.ok).toBe(true);
  });
});

describe("verifyAuthHeader — bearer rejection", () => {
  test("401 missing_bearer when header is undefined", () => {
    const result = verifyAuthHeader(undefined, baseOpts);
    expect(result).toEqual({ ok: false, status: 401, reason: "missing_bearer" });
  });

  test("401 missing_bearer when header has no `Bearer` prefix", () => {
    const result = verifyAuthHeader("Basic dXNlcjpwYXNz", baseOpts);
    expect(result).toEqual({ ok: false, status: 401, reason: "missing_bearer" });
  });

  test("401 empty_bearer when prefix is present but token is blank", () => {
    const result = verifyAuthHeader("Bearer    ", baseOpts);
    expect(result).toEqual({ ok: false, status: 401, reason: "empty_bearer" });
  });
});

describe("verifyAuthHeader — JWT verification", () => {
  test("401 invalid_token when signed with wrong secret", () => {
    const forged = mint({}, "totally-different-secret");
    const result = verifyAuthHeader(`Bearer ${forged}`, baseOpts);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(401);
      expect(result.reason).toBe("invalid_token");
    }
  });

  test("401 expired when exp is in the past beyond clock tolerance", () => {
    const now = Math.floor(Date.now() / 1000);
    const expired = mint({ iat: now - 600, exp: now - 120 });
    const result = verifyAuthHeader(`Bearer ${expired}`, baseOpts);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(401);
      expect(result.reason).toBe("expired");
    }
  });

  test("accepts a token whose exp is barely in the past (clock skew slack)", () => {
    const now = Math.floor(Date.now() / 1000);
    // Within tolerance — should still verify.
    const skewed = mint({ exp: now - (CLOCK_TOLERANCE_SECONDS - 1) });
    const result = verifyAuthHeader(`Bearer ${skewed}`, baseOpts);
    expect(result.ok).toBe(true);
  });

  test("401 invalid_token when audience is for a different brain", () => {
    const wrongAud = mint({ aud: "brain:99" });
    const result = verifyAuthHeader(`Bearer ${wrongAud}`, baseOpts);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(401);
      expect(result.reason).toBe("invalid_token");
    }
  });

  test("401 invalid_token when issuer doesn't match", () => {
    const wrongIss = mint({ iss: "evil-issuer" });
    const result = verifyAuthHeader(`Bearer ${wrongIss}`, baseOpts);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(401);
      expect(result.reason).toBe("invalid_token");
    }
  });

  test("401 when token is alg:none (algorithm-confusion attack)", () => {
    const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const payload = Buffer.from(
      JSON.stringify({
        iss: ISSUER,
        aud: audForHarness(HARNESS_ID),
        sub: "system",
        iat: now,
        exp: now + 60,
        req: "GET /gbrain/notes",
      }),
    ).toString("base64url");
    const noneToken = `${header}.${payload}.`;

    const result = verifyAuthHeader(`Bearer ${noneToken}`, baseOpts);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(401);
    }
  });

  test("401 when token is signed with a non-allowed algorithm (HS512)", () => {
    // HS512 also uses the shared secret, so the only thing stopping
    // a successful forge if we ever loosened ALLOWED_ALGORITHMS is
    // this pinned check. Lock it.
    const wrongAlg = mint({}, SECRET, "HS512");
    const result = verifyAuthHeader(`Bearer ${wrongAlg}`, baseOpts);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(401);
      expect(result.reason).toBe("invalid_token");
    }
  });
});

describe("verifyAuthHeader — request binding", () => {
  test("403 request_mismatch when token's req claim is for a different path", () => {
    const token = mint({ req: "GET /gbrain/notes/safe.md" });
    const result = verifyAuthHeader(`Bearer ${token}`, {
      ...baseOpts,
      pathOnly: "/gbrain/notes/secrets.md",
    });
    expect(result).toMatchObject({ ok: false, status: 403, reason: "request_mismatch" });
  });

  test("403 request_mismatch when token's req claim is for a different method", () => {
    const token = mint({ req: "POST /gbrain/notes" });
    const result = verifyAuthHeader(`Bearer ${token}`, baseOpts);
    expect(result).toMatchObject({ ok: false, status: 403, reason: "request_mismatch" });
  });

  test("403 request_mismatch when req claim is missing entirely", () => {
    const token = mint({ req: undefined });
    const result = verifyAuthHeader(`Bearer ${token}`, baseOpts);
    expect(result).toMatchObject({ ok: false, status: 403, reason: "request_mismatch" });
  });
});

describe("verifyRequest convenience wrapper", () => {
  test("strips query string from URL before computing the bound path", () => {
    const token = mint({ req: "GET /gbrain/notes" });
    const fakeReq = {
      headers: { authorization: `Bearer ${token}` },
      method: "GET",
      url: "/gbrain/notes?limit=10",
    };
    const result = verifyRequest(fakeReq, { secret: SECRET, harnessId: HARNESS_ID });
    expect(result.ok).toBe(true);
  });

  test("falls back to `/` when url is missing", () => {
    const token = mint({ req: "GET /" });
    const fakeReq = {
      headers: { authorization: `Bearer ${token}` },
      method: "GET",
      url: undefined,
    };
    const result = verifyRequest(fakeReq, { secret: SECRET, harnessId: HARNESS_ID });
    expect(result.ok).toBe(true);
  });
});
