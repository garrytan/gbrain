/**
 * POST /ingest answers 400 invalid_slug, with nothing queued, for an X-Gbrain-Slug the managed brain's put_page would
 * refuse (a space, a .md suffix, a hyphen run), instead of a 202 whose job then stores nothing.
 * Fails when: such a slug is accepted with 202 on a managed brain, or refused on an unmanaged brain whose import stores it.
 * Real token verifier, real Express route, PGLite brain switched managed and unmanaged.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { mountWebhooks } from '../src/commands/serve-http-webhooks.ts';
import type { ServeHttpContext } from '../src/commands/serve-http.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { makeIngestCaptureHandler } from '../src/core/minions/handlers/ingest-capture.ts';
import type { MinionJobContext } from '../src/core/minions/types.ts';
import { computeContentHash } from '../src/core/ingestion/types.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { withEnv } from './helpers/with-env.ts';

const SRC = 'source-slug';
let engine: PGLiteEngine;
let server: Server;
let base: string;
let token: string;
let dir: string;
let root: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  dir = mkdtempSync(join(tmpdir(), 'gbrain-ingest-slug-'));
  root = join(dir, 'brain');
  mkdirSync(root);
  writeFileSync(join(root, '.gitignore'), 'tmp/\n');
  durableGitRepo(root, ['.gitignore']);
  await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [SRC, root]);
  token = (await mintLegacyToken(engine, { name: 'writer', scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: [SRC] })).token;

  const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
  const app = express();
  const pass: express.RequestHandler = (_req, _res, next) => next();
  mountWebhooks(app, {
    engine,
    resourceVerifier: provider,
    resourceMetadataUrl: 'http://127.0.0.1/.well-known/oauth-protected-resource',
    ingestRateLimiter: pass,
    githubWebhookLimiter: pass,
    broadcastEvent: () => {},
  } as unknown as ServeHttpContext);
  server = await new Promise<Server>(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 120_000);

afterAll(async () => {
  await new Promise<void>(resolve => server?.close(() => resolve()));
  await disposePersistenceConsumer(engine);
  await engine?.disconnect();
  rmSync(dir, { recursive: true, force: true });
}, 60_000);

const note = (title: string) => `---\ntype: note\ntitle: ${title}\n---\n# ${title}\n\nA captured note.\n`;
const ingest = (slug: string, body: string) => fetch(`${base}/ingest`, {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'text/markdown', 'x-gbrain-slug': slug, 'x-gbrain-source-id': SRC },
  body,
});
const queuedJobs = async () => (await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM minion_jobs WHERE name = 'ingest_capture'"))[0]!.n;
const jobCtx = (data: Record<string, unknown>): MinionJobContext => ({ id: 1, name: 'ingest_capture', data, attempts_made: 0, idempotency_key: null,
  signal: new AbortController().signal, deadlineAtMs: null, shutdownSignal: new AbortController().signal, updateProgress: async () => {},
  updateTokens: async () => {}, log: async () => {}, isActive: async () => true, readInbox: async () => [] });
async function runJob(jobId: number): Promise<string> {
  const [row] = await engine.executeRaw<{ data: unknown }>('SELECT data FROM minion_jobs WHERE id = $1', [jobId]);
  const data = (typeof row!.data === 'string' ? JSON.parse(row!.data) : row!.data) as Record<string, unknown>;
  return (await makeIngestCaptureHandler(engine)(jobCtx(data))).status;
}

async function managed<T>(on: boolean, fn: () => Promise<T>): Promise<T> {
  return withEnv({ GBRAIN_HOME: join(dir, 'home') }, async () => {
    await disposePersistenceConsumer(engine);
    if (on) {
      await engine.setConfig('sync.write_through', 'true');
      await claimWorktree(engine, SRC, root);
    }
    await engine.executeRaw('UPDATE persistence_brain SET enabled=$1 WHERE singleton=1', [on]);
    try { return await fn(); } finally {
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    }
  });
}

describe('POST /ingest on a managed brain refuses a slug put_page would refuse', () => {
  for (const [slug, message] of [
    ['notes/My Page', 'Invalid page_slug: notes/my page'],
    ['notes/x.md', 'put_page slugs must not end in .md or .mdx.'],
    ['notes/a--b', 'New page slugs must not contain a hyphen run or end a segment in a hyphen.'],
  ] as const) {
    test(`${slug}: 400 invalid_slug naming the reason, nothing queued`, async () => {
      await managed(true, async () => {
        const before = await queuedJobs();
        const res = await ingest(slug, note('Refused'));
        const json = await res.json() as { error: string; message: string };
        expect(res.status).toBe(400);
        expect(json.error).toBe('invalid_slug');
        expect(json.message).toContain(message);
        expect(await queuedJobs()).toBe(before);
      });
    }, 120_000);
  }

  test('the job itself refuses each of these slugs on a managed brain, so a 202 would only queue a write that stores nothing', async () => {
    await managed(true, async () => {
      for (const slug of ['notes/my page', 'notes/x.md', 'notes/a--b']) {
        const content = note('Refused');
        const event = { source_id: 'webhook-writer', source_kind: 'webhook', source_uri: 'mcp-webhook:writer:1', received_at: new Date().toISOString(),
          content_type: 'text/markdown', content, content_hash: computeContentHash(content), untrusted_payload: true };
        await expect(makeIngestCaptureHandler(engine)(jobCtx({ event, slug, sourceId: SRC }))).rejects.toThrow();
        expect(await engine.readPageSnapshot(slug, { sourceId: SRC, includeDeleted: true })).toBeNull();
      }
    });
  }, 120_000);

  test('a slug put_page accepts still gets 202 and its job imports the page', async () => {
    await managed(true, async () => {
      const res = await ingest('notes/ok-page', note('Kept'));
      expect(res.status).toBe(202);
      expect(await runJob((await res.json() as { job_id: number }).job_id)).toBe('imported');
      expect((await engine.readPageSnapshot('notes/ok-page', { sourceId: SRC }))?.page.title).toBe('Kept');
    });
  }, 120_000);
});

describe('POST /ingest on an unmanaged brain keeps storing the slugs its import accepts', () => {
  test('notes/My Page: 202 and the job imports notes/my page, as before', async () => {
    await managed(false, async () => {
      const res = await ingest('notes/My Page', note('Unmanaged'));
      expect(res.status).toBe(202);
      expect(await runJob((await res.json() as { job_id: number }).job_id)).toBe('imported');
      expect((await engine.readPageSnapshot('notes/my page', { sourceId: SRC }))?.page.title).toBe('Unmanaged');
    });
  }, 120_000);
});
