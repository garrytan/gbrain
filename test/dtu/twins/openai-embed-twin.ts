/**
 * Local loopback HTTP Digital Twin for OpenAI-compatible /v1/embeddings (Bun.serve on 127.0.0.1:0).
 *
 * Mirrors real OpenAI wire headers, auth enforcement, 429 Retry-After, quota exhaustion,
 * configurable latency/timeout faults, dimension skew, short counts, zero-norm vectors,
 * and malformed JSON payloads. Zero external API calls.
 */

import {
  deterministicVector,
  validateEmbedRequest,
  type OpenAIEmbedViolation,
} from '../contracts/openai-embed-contract.ts';

export interface EmbedWireLog {
  seq: number;
  tsMs: number;
  method: string;
  path: string;
  authHeader: string | null;
  model: string | null;
  inputCount: number;
  status: number;
  retryAfterSent?: string;
  violations: OpenAIEmbedViolation[];
}

export interface OpenAIEmbedTwinConfig {
  /** Expected bearer token; when set, mismatched/missing auth gets HTTP 401. */
  expectedBearer?: string | null;
  /** Default output vector dimensions if request omits dimensions. */
  defaultDimensions: number;
  /** Number of transient 429 rate-limit responses to emit before succeeding. */
  fail429Count: number;
  /** Retry-After seconds header sent on transient 429. */
  retryAfterSeconds: number;
  /** Compute an RFC 7231 HTTP-date Retry-After header at response time (seconds ahead of Date.now()). */
  retryAfterHttpDateSeconds: number | null;
  /** If true, omit OpenAI's English prose "Please try again in ..." from 429 body (header-only RFC 7231 test). */
  omitProseRetryHint: boolean;
  /** If true, every call gets HTTP 429 insufficient_quota. */
  permanentQuota429: boolean;
  /** Artificial delay in ms (for timeout testing). */
  delayMs: number;
  /** Override returned vector dimensions (to inject dimension-skew faults). */
  skewDimensions: number | null;
  /** Drop the last vector from data[] (to inject count-mismatch faults). */
  dropLastVector: boolean;
  /** Return an all-zero vector at this index (to inject zero-norm faults). */
  zeroNormIndex: number | null;
  /** Return malformed non-JSON body on HTTP 200. */
  malformedJson: boolean;
  /** Return null data array on HTTP 200. */
  nullDataPayload: boolean;
}

export interface OpenAIEmbedTwinHandle {
  baseUrl: string;
  origin: string;
  port: number;
  config: OpenAIEmbedTwinConfig;
  requests: EmbedWireLog[];
  resetLogs(): void;
  resetFaults(): void;
  stop(): void;
}

export function startOpenAIEmbedTwin(overrides: Partial<OpenAIEmbedTwinConfig> = {}): OpenAIEmbedTwinHandle {
  const defaults: OpenAIEmbedTwinConfig = {
    expectedBearer: 'dtu-loopback-bearer-0001',
    defaultDimensions: 1536,
    fail429Count: 0,
    retryAfterSeconds: 0,
    retryAfterHttpDateSeconds: null,
    omitProseRetryHint: false,
    permanentQuota429: false,
    delayMs: 0,
    skewDimensions: null,
    dropLastVector: false,
    zeroNormIndex: null,
    malformedJson: false,
    nullDataPayload: false,
    ...overrides,
  };
  const config: OpenAIEmbedTwinConfig = { ...defaults };
  const requests: EmbedWireLog[] = [];
  let seq = 0;

  const jsonRes = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      seq++;
      const authHeader = req.headers.get('authorization');

      if (url.pathname !== '/v1/embeddings' || req.method !== 'POST') {
        requests.push({
          seq, tsMs: Date.now(), method: req.method, path: url.pathname,
          authHeader, model: null, inputCount: 0, status: 404, violations: [],
        });
        return jsonRes({ error: { message: `Route not found: ${url.pathname}`, type: 'invalid_request_error' } }, 404);
      }

      const rawBody = await req.text();
      const { violations, parsed } = validateEmbedRequest(req.headers, rawBody);

      if (config.expectedBearer) {
        const expected = `Bearer ${config.expectedBearer}`;
        if (authHeader !== expected) {
          requests.push({
            seq, tsMs: Date.now(), method: req.method, path: url.pathname,
            authHeader, model: parsed?.model ?? null, inputCount: parsed?.inputs.length ?? 0, status: 401, violations,
          });
          return jsonRes(
            { error: { message: 'Incorrect API key provided.', type: 'invalid_request_error', code: 'invalid_api_key' } },
            401,
          );
        }
      }

      if (violations.length > 0 || !parsed) {
        requests.push({
          seq, tsMs: Date.now(), method: req.method, path: url.pathname,
          authHeader, model: null, inputCount: 0, status: 400, violations,
        });
        return jsonRes(
          { error: { message: violations.map((v) => v.detail).join('; '), type: 'invalid_request_error' } },
          400,
        );
      }

      if (config.delayMs > 0) {
        await Bun.sleep(config.delayMs);
      }

      if (config.permanentQuota429) {
        requests.push({
          seq, tsMs: Date.now(), method: req.method, path: url.pathname,
          authHeader, model: parsed.model, inputCount: parsed.inputs.length, status: 429, violations,
        });
        return jsonRes(
          { error: { message: 'You exceeded your current quota.', type: 'insufficient_quota', code: 'insufficient_quota' } },
          429,
        );
      }

      if (config.fail429Count > 0) {
        config.fail429Count--;
        const ra = config.retryAfterHttpDateSeconds !== null
          ? new Date(Date.now() + config.retryAfterHttpDateSeconds * 1000).toUTCString()
          : String(config.retryAfterSeconds);
        requests.push({
          seq, tsMs: Date.now(), method: req.method, path: url.pathname,
          authHeader, model: parsed.model, inputCount: parsed.inputs.length, status: 429, retryAfterSent: ra, violations,
        });
        const delayHint = config.retryAfterSeconds > 0 ? `${config.retryAfterSeconds}s` : '10ms';
        const message = config.omitProseRetryHint
          ? 'Rate limit reached for embeddings.'
          : `Rate limit reached for embeddings. Please try again in ${delayHint}.`;
        return jsonRes(
          { error: { message, type: 'requests', code: 'rate_limit_exceeded' } },
          429,
          { 'retry-after': ra },
        );
      }

      if (config.malformedJson) {
        requests.push({
          seq, tsMs: Date.now(), method: req.method, path: url.pathname,
          authHeader, model: parsed.model, inputCount: parsed.inputs.length, status: 200, violations,
        });
        return new Response('{"object":"list","data":[TRUNCATED', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (config.nullDataPayload) {
        requests.push({
          seq, tsMs: Date.now(), method: req.method, path: url.pathname,
          authHeader, model: parsed.model, inputCount: parsed.inputs.length, status: 200, violations,
        });
        return jsonRes({ object: 'list', data: null, model: parsed.model, usage: { prompt_tokens: 1, total_tokens: 1 } });
      }

      const dims = config.skewDimensions ?? parsed.dimensions ?? config.defaultDimensions;
      const count = config.dropLastVector && parsed.inputs.length > 1 ? parsed.inputs.length - 1 : parsed.inputs.length;
      const data = Array.from({ length: count }, (_, idx) => ({
        object: 'embedding',
        index: idx,
        embedding: config.zeroNormIndex === idx
          ? new Array<number>(dims).fill(0)
          : deterministicVector(parsed.inputs[idx]!, dims),
      }));
      const tokens = parsed.inputs.reduce((sum, s) => sum + Math.max(1, Math.ceil(s.length / 4)), 0);

      requests.push({
        seq, tsMs: Date.now(), method: req.method, path: url.pathname,
        authHeader, model: parsed.model, inputCount: parsed.inputs.length, status: 200, violations,
      });
      return jsonRes({
        object: 'list',
        data,
        model: parsed.model,
        usage: { prompt_tokens: tokens, total_tokens: tokens },
      });
    },
  });

  return {
    origin: `http://127.0.0.1:${server.port!}`,
    baseUrl: `http://127.0.0.1:${server.port!}/v1`,
    port: server.port!,
    config,
    requests,
    resetLogs() {
      requests.length = 0;
    },
    resetFaults() {
      config.fail429Count = 0;
      config.retryAfterSeconds = 0;
      config.retryAfterHttpDateSeconds = null;
      config.omitProseRetryHint = false;
      config.permanentQuota429 = false;
      config.delayMs = 0;
      config.skewDimensions = null;
      config.dropLastVector = false;
      config.zeroNormIndex = null;
      config.malformedJson = false;
      config.nullDataPayload = false;
    },
    stop() {
      server.stop(true);
    },
  };
}
