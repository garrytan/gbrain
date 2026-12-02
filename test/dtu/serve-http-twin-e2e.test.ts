/**
 * Surface 2 — Headless E2E suite driving a real gbrain serve --http process on PGLite
 * wired to a local loopback Bun.serve OpenAI-compatible embedding HTTP digital twin
 * (OPENAI_BASE_URL override, ZERO __setEmbedTransportForTests mocks, ZERO Docker, ZERO paid API calls).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { configureGateway, embed, resetGateway } from '../../src/core/ai/gateway.ts';
import { AIConfigError } from '../../src/core/ai/errors.ts';
import { embedBatchWithBackoff } from '../../src/core/embed-retry.ts';
import { runCli } from '../helpers/cli-spawn.ts';
import { startServeHttp, type ServeHttp } from '../helpers/serve-http.ts';
import { emitDtuArtifact, runDtuScenario, type DtuScenarioOutcome } from './artifacts.ts';
import { startOpenAIEmbedTwin, type OpenAIEmbedTwinHandle } from './twins/openai-embed-twin.ts';

const EXPLICIT_ARTIFACT_DIR = process.env.DTU_ARTIFACT_DIR?.trim() || null;
const TWIN_BEARER = 'dtu-loopback-bearer-0001';
const MODEL = 'openai:text-embedding-3-small';
const DIMS = 1536;

function parseJsonRpc(text: string): Record<string, unknown> {
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) return JSON.parse(trimmed) as Record<string, unknown>;
  const dataLines = trimmed.split('\n').filter((l) => l.startsWith('data:'));
  if (dataLines.length === 0) throw new Error(`No JSON-RPC payload: ${trimmed.slice(0, 200)}`);
  return JSON.parse(dataLines[dataLines.length - 1]!.slice('data:'.length).trim()) as Record<string, unknown>;
}

describe('Surface 2: Hosted gbrain serve HTTP + OpenAI embedding HTTP digital twin', () => {
  let embedTwin: OpenAIEmbedTwinHandle;
  let serve: ServeHttp;
  let home: string;
  let rwClient: { id: string; secret: string };
  let roClient: { id: string; secret: string };
  const outcomes: DtuScenarioOutcome[] = [];

  async function registerClient(name: string, scopes: string, extraArgs: string[] = []) {
    const res = await runCli(
      ['auth', 'register-client', name, '--grant-types', 'client_credentials', '--scopes', scopes, ...extraArgs],
      {
        home,
        env: { OPENAI_API_KEY: TWIN_BEARER, OPENAI_BASE_URL: embedTwin.baseUrl, ANTHROPIC_API_KEY: undefined, GEMINI_API_KEY: undefined, VOYAGE_API_KEY: undefined },
        timeoutMs: 30_000,
      },
    );
    if (res.exitCode !== 0) throw new Error(`register-client ${name} exited ${res.exitCode}:\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);
    const id = res.stdout.match(/Client ID:\s+(gbrain_cl_\S+)/)?.[1];
    const secret = res.stdout.match(/Client Secret:\s+(gbrain_cs_\S+)/)?.[1];
    if (!id || !secret) throw new Error(`register-client failed:\n${res.stdout}\n${res.stderr}`);
    return { id, secret };
  }

  async function mintToken(client: { id: string; secret: string }, scope: string) {
    return fetch(`${serve.base}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: client.id,
        client_secret: client.secret,
        scope,
      }).toString(),
    });
  }

  beforeAll(async () => {
    embedTwin = startOpenAIEmbedTwin({ expectedBearer: TWIN_BEARER, defaultDimensions: DIMS });
    home = mkdtempSync(join(tmpdir(), 'gbrain-dtu-serve-'));

    const init = await runCli(['init', '--pglite', '--no-embedding', '--non-interactive'], {
      home,
      env: { OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined, GEMINI_API_KEY: undefined, VOYAGE_API_KEY: undefined },
      timeoutMs: 60_000,
    });
    expect(init.exitCode).toBe(0);

    const gbrainDir = existsSync(join(home, 'config.json')) ? home : join(home, '.gbrain');
    const cfgPath = join(gbrainDir, 'config.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf-8')) as Record<string, unknown>;
    cfg.embedding_model = MODEL;
    cfg.embedding_dimensions = DIMS;
    cfg.embedding_disabled = false;
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n', 'utf-8');

    const noKeys = { OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined, GEMINI_API_KEY: undefined, VOYAGE_API_KEY: undefined };
    const addA = await runCli(['sources', 'add', 'twin-source-a', '--name', 'Twin Source A'], { home, env: noKeys, timeoutMs: 30_000 });
    expect(addA.exitCode).toBe(0);
    const addB = await runCli(['sources', 'add', 'twin-source-b', '--name', 'Twin Source B'], { home, env: noKeys, timeoutMs: 30_000 });
    expect(addB.exitCode).toBe(0);

    rwClient = await registerClient('dtu-rw-client', 'read write', ['--source', 'twin-source-a', '--reads-unscoped', '--yes']);
    roClient = await registerClient('dtu-ro-client', 'read', ['--source', 'twin-source-a']);

    const serveEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) serveEnv[k] = v;
    for (const k of ['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'VOYAGE_API_KEY', 'JEV_TYPESAFE_API_KEY']) {
      delete serveEnv[k];
    }
    Object.assign(serveEnv, {
      HOME: home,
      GBRAIN_HOME: home,
      GBRAIN_SKIP_STARTUP_HOOKS: '1',
      OPENAI_API_KEY: TWIN_BEARER,
      OPENAI_BASE_URL: embedTwin.baseUrl,
    });

    serve = await startServeHttp({
      cwd: process.cwd(),
      env: serveEnv,
      timeoutMs: 60_000,
    });
  }, 90_000);

  afterAll(async () => {
    resetGateway();
    if (serve) await serve.stop();
    if (embedTwin) embedTwin.stop();
    const artifactDir = EXPLICIT_ARTIFACT_DIR ?? (home ? join(home, 'artifacts') : null);
    if (artifactDir) emitDtuArtifact(artifactDir, 'surface2-serve-embed-twin', outcomes);
    if (home) rmSync(home, { recursive: true, force: true });
  });

  test('1. OAuth /token minting & auth header enforcement on gbrain serve --http', async () => {
    let httpCalls = 0;
    await runDtuScenario(
      outcomes,
      'serve-oauth-token-and-auth-headers',
      async () => {
        httpCalls++;
        const meta = await fetch(`${serve.base}/.well-known/oauth-authorization-server`);
        expect(meta.status).toBe(200);
        const metaJson = (await meta.json()) as { grant_types_supported?: string[] };
        expect(metaJson.grant_types_supported).toContain('client_credentials');

        httpCalls++;
        const badSecret = await mintToken({ id: rwClient.id, secret: 'gbrain_cs_wrong_secret' }, 'read');
        expect(badSecret.status).toBe(401);

        httpCalls++;
        const ok = await mintToken(rwClient, 'read write');
        expect(ok.status).toBe(200);
        const tokBody = (await ok.json()) as { access_token: string; token_type: string; scope: string };
        expect(tokBody.access_token.length).toBeGreaterThan(10);
        expect(tokBody.scope).toContain('write');

        httpCalls++;
        const unauthMcp = await fetch(`${serve.base}/mcp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        });
        expect(unauthMcp.status).toBe(401);

        return {
          httpCalls,
          contractViolations: 0,
          keyAssertions: { badSecretStatus: badSecret.status, unauthMcpStatus: unauthMcp.status, mintedToken: true },
        };
      },
      () => ({ httpCalls, contractViolations: 0 }),
    );
  });

  test('2. MCP Streamable HTTP put_page + search hits loopback OpenAI embedding twin with Bearer header', async () => {
    embedTwin.resetLogs();
    embedTwin.resetFaults();
    let serveCalls = 0;
    await runDtuScenario(
      outcomes,
      'serve-mcp-put-and-search-via-embed-twin',
      async () => {
        serveCalls++;
        const tokRes = await mintToken(rwClient, 'read write');
        const { access_token: token } = (await tokRes.json()) as { access_token: string };

        const mcpCall = async (method: string, params?: Record<string, unknown>) => {
          serveCalls++;
          const res = await fetch(`${serve.base}/mcp`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
              Accept: 'application/json, text/event-stream',
            },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
          });
          expect(res.status).toBe(200);
          return parseJsonRpc(await res.text());
        };

        const putRpc = await mcpCall('tools/call', {
          name: 'put_page',
          arguments: {
            slug: 'projects/acme-dtu-notes',
            content: '---\ntitle: Acme DTU Architecture Notes\ntype: concept\n---\n# Acme DTU Architecture\n\nLoopback HTTP digital twin verified over real sockets.',
          },
        });
        expect(putRpc.error).toBeUndefined();
        const putResult = putRpc.result as { isError?: boolean; content?: unknown };
        if (putResult.isError) throw new Error(`put_page returned isError: ${JSON.stringify(putResult)}`);

        const searchRpc = await mcpCall('tools/call', {
          name: 'search',
          arguments: { query: 'loopback digital twin architecture', limit: 5 },
        });
        expect(searchRpc.error).toBeUndefined();
        const searchText = JSON.stringify(searchRpc.result);
        expect(searchText).toContain('projects/acme-dtu-notes');

        expect(embedTwin.requests.length).toBeGreaterThanOrEqual(1);
        expect(embedTwin.requests.every((r) => r.authHeader === `Bearer ${TWIN_BEARER}`)).toBe(true);
        expect(embedTwin.requests.every((r) => r.violations.length === 0)).toBe(true);

        return {
          httpCalls: serveCalls + embedTwin.requests.length,
          contractViolations: embedTwin.requests.reduce((n, r) => n + r.violations.length, 0),
          keyAssertions: { embedTwinCalls: embedTwin.requests.length, bearerVerified: true, searchMatchedSlug: true },
        };
      },
      () => ({
        httpCalls: serveCalls + embedTwin.requests.length,
        contractViolations: embedTwin.requests.reduce((n, r) => n + r.violations.length, 0),
      }),
    );
  });

  test('3. Webhook POST /ingest enforces scopes, content-types, idempotency, and ignores X-Gbrain-Source-Id spoofing', async () => {
    let httpCalls = 0;
    await runDtuScenario(
      outcomes,
      'serve-webhook-ingest-auth-spoof-idempotency',
      async () => {
        httpCalls++;
        const rwTok = ((await (await mintToken(rwClient, 'read write')).json()) as { access_token: string }).access_token;
        httpCalls++;
        const roTok = ((await (await mintToken(roClient, 'read')).json()) as { access_token: string }).access_token;

        httpCalls++;
        const r401 = await fetch(`${serve.base}/ingest`, { method: 'POST', headers: { 'Content-Type': 'text/markdown' }, body: '# hi' });
        expect(r401.status).toBe(401);

        httpCalls++;
        const r403 = await fetch(`${serve.base}/ingest`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${roTok}`, 'Content-Type': 'text/markdown' },
          body: '# forbidden',
        });
        expect(r403.status).toBe(403);

        httpCalls++;
        const r415 = await fetch(`${serve.base}/ingest`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${rwTok}`, 'Content-Type': 'image/png' },
          body: new Uint8Array([137, 80, 78, 71]),
        });
        expect(r415.status).toBe(415);

        httpCalls++;
        const r400 = await fetch(`${serve.base}/ingest`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${rwTok}`, 'Content-Type': 'text/markdown' },
          body: '',
        });
        expect(r400.status).toBe(400);

        const payload = '# Webhook Capture\n\nCaptured from headless HTTP test.';
        httpCalls++;
        const ok1 = await fetch(`${serve.base}/ingest`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${rwTok}`,
            'Content-Type': 'text/markdown',
            'X-Gbrain-Slug': 'notes/webhook-capture-1',
            'X-Gbrain-Source-Id': 'twin-source-b',
          },
          body: payload,
        });
        expect([200, 202]).toContain(ok1.status);
        const body1 = (await ok1.json()) as { job_id: string; source_id?: string };
        expect(body1.job_id).toBeTruthy();
        // X-Gbrain-Source-Id: twin-source-b must NEVER be honored; server derives webhook-<clientId>
        expect(body1.source_id).toBe(`webhook-${rwClient.id}`);
        expect(body1.source_id).not.toBe('twin-source-b');

        httpCalls++;
        const ok2 = await fetch(`${serve.base}/ingest`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${rwTok}`,
            'Content-Type': 'text/markdown',
            'X-Gbrain-Slug': 'notes/webhook-capture-1',
            'X-Gbrain-Source-Id': 'twin-source-b',
          },
          body: payload,
        });
        expect([200, 202]).toContain(ok2.status);
        const body2 = (await ok2.json()) as { job_id: string };
        expect(body2.job_id).toBe(body1.job_id);

        return {
          httpCalls,
          contractViolations: 0,
          keyAssertions: { status401: r401.status, status403: r403.status, status415: r415.status, idempotentMatch: body2.job_id === body1.job_id },
        };
      },
      () => ({ httpCalls, contractViolations: 0 }),
    );
  });

  test('4. Embedding HTTP twin resilience: auth mismatch 401, 429 Retry-After, timeout, and payload skew over real HTTP', async () => {
    embedTwin.resetLogs();
    embedTwin.resetFaults();
    try {
      await runDtuScenario(
        outcomes,
        'embed-http-twin-auth-429-timeout-skew',
        async () => {
          configureGateway({
            embedding_model: MODEL,
            embedding_dimensions: DIMS,
            env: { OPENAI_API_KEY: 'sk-wrong-key', OPENAI_BASE_URL: embedTwin.baseUrl },
          });
          await expect(embed(['auth check'], { maxRetries: 0 })).rejects.toThrow(/401|Incorrect API key|auth/i);
          expect(embedTwin.requests.filter((r) => r.status === 401).length).toBe(1);

          configureGateway({
            embedding_model: MODEL,
            embedding_dimensions: DIMS,
            env: { OPENAI_API_KEY: TWIN_BEARER, OPENAI_BASE_URL: embedTwin.baseUrl },
          });

          embedTwin.config.fail429Count = 2;
          embedTwin.config.retryAfterSeconds = 0;
          const retried = await embedBatchWithBackoff(['alpha doc', 'beta doc']);
          expect(retried).toHaveLength(2);
          expect(retried[0]!.length).toBe(DIMS);
          expect(embedTwin.requests.filter((r) => r.status === 429).length).toBe(2);

          embedTwin.resetFaults();
          embedTwin.config.delayMs = 500;
          const timeoutStart = Date.now();
          await expect(
            embed(['slow request'], { maxRetries: 0, abortSignal: AbortSignal.timeout(120) }),
          ).rejects.toThrow();
          expect(Date.now() - timeoutStart).toBeLessThan(450);

          embedTwin.resetFaults();
          embedTwin.config.skewDimensions = 512;
          await expect(embed(['dim skew'], { maxRetries: 0 })).rejects.toThrow(/dimension|512|1536/i);

          embedTwin.resetFaults();
          embedTwin.config.dropLastVector = true;
          await expect(embed(['one', 'two'], { maxRetries: 0 })).rejects.toThrow(AIConfigError);

          embedTwin.resetFaults();
          embedTwin.config.malformedJson = true;
          await expect(embed(['truncated'], { maxRetries: 0 })).rejects.toThrow();

          embedTwin.resetFaults();
          embedTwin.config.permanentQuota429 = true;
          await expect(embed(['quota hit'], { maxRetries: 0 })).rejects.toThrow(/quota|429/i);

          return {
            httpCalls: embedTwin.requests.length,
            contractViolations: embedTwin.requests.reduce((n, r) => n + r.violations.length, 0),
            keyAssertions: {
              auth401Caught: true,
              retry429Recovered: true,
              timeoutAborted: true,
              dimSkewCaught: true,
              countMismatchCaught: true,
              malformedJsonCaught: true,
              quota429Caught: true,
            },
          };
        },
        () => ({
          httpCalls: embedTwin.requests.length,
          contractViolations: embedTwin.requests.reduce((n, r) => n + r.violations.length, 0),
        }),
      );
    } finally {
      embedTwin.resetFaults();
      resetGateway();
    }
  }, 60_000);

  test('5. RFC 7231 Retry-After header (delta-seconds 0 and HTTP-date ~1s ahead) without OpenAI prose recovers fast', async () => {
    embedTwin.resetLogs();
    embedTwin.resetFaults();

    configureGateway({
      embedding_model: MODEL,
      embedding_dimensions: DIMS,
      env: { OPENAI_API_KEY: TWIN_BEARER, OPENAI_BASE_URL: embedTwin.baseUrl },
    });

    try {
      await runDtuScenario(
        outcomes,
        'embed-rfc7231-retry-after-header-only',
        async () => {
          // Case A: HTTP 429 with Retry-After: 0 and NO "Please try again in ..." prose
          embedTwin.config.fail429Count = 1;
          embedTwin.config.retryAfterSeconds = 0;
          embedTwin.config.omitProseRetryHint = true;
          const startZero = Date.now();
          const vecsZero = await embedBatchWithBackoff(['rfc7231 delta zero'], {
            abortSignal: AbortSignal.timeout(3_500),
          });
          const elapsedZero = Date.now() - startZero;
          expect(vecsZero).toHaveLength(1);
          expect(vecsZero[0]!.length).toBe(DIMS);
          expect(elapsedZero).toBeLessThan(2_500);

          // Case B: HTTP 429 with RFC 7231 HTTP-date Retry-After (~1s ahead, computed at response time) and NO prose
          embedTwin.resetFaults();
          embedTwin.config.fail429Count = 1;
          embedTwin.config.retryAfterHttpDateSeconds = 1;
          embedTwin.config.omitProseRetryHint = true;
          const startDate = Date.now();
          const vecsDate = await embedBatchWithBackoff(['rfc7231 http-date'], {
            abortSignal: AbortSignal.timeout(3_500),
          });
          const elapsedDate = Date.now() - startDate;
          expect(vecsDate).toHaveLength(1);
          expect(vecsDate[0]!.length).toBe(DIMS);
          expect(elapsedDate).toBeLessThan(3_000);

          const rateLimited = embedTwin.requests.filter((r) => r.status === 429);
          expect(rateLimited).toHaveLength(2);
          expect(rateLimited[0]!.retryAfterSent).toBe('0');
          expect(rateLimited[1]!.retryAfterSent).toMatch(/GMT$/);

          return {
            httpCalls: embedTwin.requests.length,
            contractViolations: embedTwin.requests.reduce((n, r) => n + r.violations.length, 0),
            keyAssertions: {
              deltaZeroFast: elapsedZero < 2_500,
              httpDateFast: elapsedDate < 3_000,
              rateLimitedCount: rateLimited.length,
            },
            metrics: {
              deltaZeroElapsedMs: elapsedZero,
              httpDateElapsedMs: elapsedDate,
            },
          };
        },
        () => ({
          httpCalls: embedTwin.requests.length,
          contractViolations: embedTwin.requests.reduce((n, r) => n + r.violations.length, 0),
        }),
      );
    } finally {
      embedTwin.resetFaults();
      resetGateway();
    }
  }, 60_000);
});
