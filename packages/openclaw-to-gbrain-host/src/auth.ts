/**
 * Brain-runtime auth verifier.
 *
 * Single source of truth for "is this incoming request from the
 * GBrain Host signed correctly for this brain?" Any in-container
 * HTTP server (notes today; future skill-output, exec-result, etc.)
 * goes through this module so we audit the auth surface in one
 * place instead of grepping across servers.
 *
 * The Host (Elixir-side `GBrain.OpenClaw.JWT`) mints HS256 JWTs
 * signed with the brain's `openclaw_credentials.auth_token`. Every
 * token is:
 *
 *   - Issuer-bound: `iss = "gbrain-mothership"`. Rejects tokens
 *     forged by anything that doesn't claim to be us.
 *   - Audience-bound: `aud = "brain:<id>"`. Rejects a token minted
 *     for brain N being replayed against brain M.
 *   - Request-bound: `req = "<METHOD> <PATH>"`. Rejects a token
 *     minted for `GET /notes/safe.md` being replayed against
 *     `GET /notes/secrets.md`.
 *   - Algorithm-pinned: only HS256 verified. Defends against the
 *     classic alg=none / alg-confusion attacks.
 *   - Short-lived: `exp` is enforced by `jsonwebtoken` with a small
 *     clock-skew tolerance so a few seconds of drift between the
 *     mothership and the brain don't reject every request.
 */

import jwt, { type Algorithm, type JwtPayload } from "jsonwebtoken";
import type { IncomingMessage } from "node:http";

export const ISSUER = "gbrain-mothership";
export const ALLOWED_ALGORITHMS: Algorithm[] = ["HS256"];

/**
 * Allow this many seconds of clock drift either side of `exp`/`iat`.
 * The mothership mints tokens with a ~60s TTL, so 5s of slack is
 * meaningful protection against NTP jitter without meaningfully
 * widening the leak window.
 */
export const CLOCK_TOLERANCE_SECONDS = 5;

/** Compose the canonical audience claim for a brain. */
export function audForHarness(harnessId: number): string {
  if (!Number.isInteger(harnessId) || harnessId <= 0) {
    throw new TypeError(`harness id must be a positive integer, got: ${String(harnessId)}`);
  }
  return `brain:${harnessId}`;
}

export interface VerifyOptions {
  /** Shared secret — same one OpenClaw's operator-role WS uses. */
  secret: string;
  /** Harness id this server runs for; used for the audience claim. */
  harnessId: number;
  /** HTTP method of the incoming request, e.g. "GET". */
  method: string;
  /** Path of the incoming request, query string already stripped. */
  pathOnly: string;
}

export interface VerifyOk {
  ok: true;
  /** Decoded JWT payload. The verifier already enforced every claim
   * we care about — callers can read `sub` if they want to log who. */
  payload: JwtPayload;
}

/**
 * 401 = caller couldn't prove identity (no/expired/forged token).
 * 403 = caller proved identity but the token doesn't authorize THIS
 *       request (e.g. minted for a different path).
 *
 * The split matters for clients: 401 means "mint a fresh token and
 * retry", 403 means "you're using the wrong token for this request."
 */
export interface VerifyFail {
  ok: false;
  status: 401 | 403;
  reason: string;
}

export type VerifyResult = VerifyOk | VerifyFail;

/**
 * Verify the `Authorization` header of an incoming HTTP request.
 *
 * Returns a discriminated union the caller turns into a response.
 * Centralized here so we have one audited code path, one set of
 * tests, and one place that knows the JWT claim shape.
 */
export function verifyAuthHeader(
  headerValue: string | undefined,
  opts: VerifyOptions,
): VerifyResult {
  if (!headerValue) {
    return { ok: false, status: 401, reason: "missing_bearer" };
  }

  if (!headerValue.toLowerCase().startsWith("bearer ")) {
    return { ok: false, status: 401, reason: "missing_bearer" };
  }

  const token = headerValue.slice("Bearer ".length).trim();
  if (!token) {
    return { ok: false, status: 401, reason: "empty_bearer" };
  }

  let payload: JwtPayload;
  try {
    const verified = jwt.verify(token, opts.secret, {
      algorithms: ALLOWED_ALGORITHMS,
      issuer: ISSUER,
      audience: audForHarness(opts.harnessId),
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
    });
    if (typeof verified === "string") {
      // jsonwebtoken returns string for a non-JSON payload. The
      // mothership always signs object payloads, so a string here
      // is either malformed or attacker-crafted.
      return { ok: false, status: 401, reason: "malformed_payload" };
    }
    payload = verified;
  } catch (err) {
    return { ok: false, status: 401, reason: classifyVerifyError(err) };
  }

  // Request-binding: the `req` claim is "<METHOD> <PATH>". Mismatch
  // means a token was minted for a different request and is being
  // replayed here. Distinct status from "couldn't verify" so clients
  // know to mint a fresh, correctly-bound token rather than retry
  // with the same one.
  const expectedReq = `${opts.method} ${opts.pathOnly}`;
  if (payload.req !== expectedReq) {
    return { ok: false, status: 403, reason: "request_mismatch" };
  }

  return { ok: true, payload };
}

/** Convenience wrapper for handlers that already have a request. */
export function verifyRequest(
  req: Pick<IncomingMessage, "headers" | "method" | "url">,
  opts: Omit<VerifyOptions, "method" | "pathOnly">,
): VerifyResult {
  const method = req.method ?? "";
  const url = req.url ?? "/";
  const [pathOnly] = url.split("?", 2);
  return verifyAuthHeader(req.headers.authorization, {
    ...opts,
    method,
    pathOnly: pathOnly ?? "/",
  });
}

function classifyVerifyError(err: unknown): string {
  if (err instanceof jwt.TokenExpiredError) return "expired";
  if (err instanceof jwt.NotBeforeError) return "not_yet_valid";
  if (err instanceof jwt.JsonWebTokenError) return "invalid_token";
  return "verify_failed";
}
