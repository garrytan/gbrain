/**
 * #13500: on a brain without managed writes, POST /ingest answered 202 for a note gbrain would not store (frontmatter it
 * cannot read, a tag or a page over its limit), and the note's job then ended `completed` with no reason. Nothing said that
 * the note was gone, and the finished job kept the idempotency key, so the same note sent again got the same job back.
 *
 * Protects:
 * - every content refusal ends the job `dead` on its first attempt with its code, reason and, for frontmatter, the line; nothing is stored;
 * - the same note and the corrected note are both new attempts, and the corrected one is stored;
 * - a job an older version marked `completed` for a refused note no longer answers for that note, under the current key and
 *   the key from before v0.60.609.0; a completed job that did store its note still does;
 * - another caller's authority still cannot take such a key.
 * Real route, real queue, real worker. PGLite always; Postgres too when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mountWebhooks } from '../src/commands/serve-http-webhooks.ts';
import type { ServeHttpContext } from '../src/commands/serve-http.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { MAX_FILE_SIZE } from '../src/core/import-file.ts';
import { computeContentHash } from '../src/core/ingestion/types.ts';
import { makeIngestCaptureHandler } from '../src/core/minions/handlers/ingest-capture.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { jobRefusal } from '../src/core/minions/refusal.ts';
import { APPLICATION_AUTHORITY, coalesceDecision } from '../src/core/minions/submission-authority.ts';
import type { MinionJob, MinionJobContext } from '../src/core/minions/types.ts';
import { MinionWorker } from '../src/core/minions/worker.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { waitFor } from './helpers/wait-for.ts';

const SOURCE = 'source-a';
interface Brain { engine: BrainEngine; queue: MinionQueue; server: Server; base: string; token: string; close: () => Promise<void> }
const brains = new Map<string, Brain>();
const backends = testBackends();

async function openBrain(engine: BrainEngine, closeEngine: () => Promise<void>): Promise<Brain> {
  await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [SOURCE]);
  const token = (await mintLegacyToken(engine, { name: 'refused-note-writer', scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: [SOURCE] })).token;
  const app = express();
  const pass: express.RequestHandler = (_req, _res, next) => next();
  mountWebhooks(app, {
    engine, resourceVerifier: new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) }),
    resourceMetadataUrl: 'http://127.0.0.1/.well-known/oauth-protected-resource', ingestRateLimiter: pass, githubWebhookLimiter: pass, broadcastEvent: () => {},
  } as unknown as ServeHttpContext);
  const server = await new Promise<Server>(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  return { engine, queue: new MinionQueue(engine), server, token, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => { await new Promise<void>(resolve => server.close(() => resolve())); await closeEngine(); } };
}

beforeAll(async () => {
  if (backends.includes('pglite')) {
    const pglite = new PGLiteEngine();
    await pglite.connect({});
    await pglite.initSchema();
    brains.set('pglite', await openBrain(pglite, () => pglite.disconnect()));
  }
  if (backends.includes('postgres')) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    brains.set('postgres', await openBrain(pg.engine, pg.close));
  }
}, 120_000);
afterAll(async () => { for (const brain of brains.values()) await brain.close(); }, 60_000);

const note = (frontmatter: string, body = 'Notes from alice-example.') => `---\ntitle: Captured example\ntype: note\n${frontmatter}---\n${body}\n`;
const UNCLOSED = 'tags: [alpha, beta\n';
const REFUSALS = [
  ['an unclosed list', UNCLOSED, { code: 'invalid_frontmatter', reason: 'needs_interpretation' }, /line \d+/],
  ['a repeated key', 'project: alpha\nproject: beta\n', { code: 'invalid_frontmatter', reason: 'needs_interpretation' }, /line \d+/],
  ['a tag over its limit', `tags: [${'t'.repeat(2700)}]\n`, { code: 'tag_too_long' }, /2688 bytes/],
] as const;

for (const backend of backends) describe(`[${backend}] POST /ingest of a note gbrain refuses (#13500)`, () => {
  const brain = () => brains.get(backend)!;
  const send = async (content: string, slug: string) => {
    const res = await fetch(`${brain().base}/ingest`, { method: 'POST', body: content,
      headers: { authorization: `Bearer ${brain().token}`, 'content-type': 'text/markdown', 'x-gbrain-slug': slug } });
    expect(res.status).toBe(202);
    return (await res.json() as { job_id: number }).job_id;
  };
  const settle = async (id: number): Promise<MinionJob> => {
    const worker = new MinionWorker(brain().engine, { concurrency: 1, pollInterval: 20, healthCheckInterval: 0, stalledInterval: 60_000 });
    worker.register('ingest_capture', makeIngestCaptureHandler(brain().engine));
    const running = worker.start();
    try {
      await waitFor(async () => ['completed', 'dead', 'failed', 'delayed'].includes((await brain().queue.getJob(id))?.status ?? ''), { timeoutMs: 60_000, label: `job ${id} settled` });
    } finally { worker.stop(); await running; }
    return (await brain().queue.getJob(id))!;
  };
  const stored = (slug: string) => brain().engine.readPageSnapshot(slug, { sourceId: SOURCE, includeDeleted: true });
  /** Leaves the job as a version before this fix did: finished, nothing stored, no reason. */
  const markLostByOlderVersion = (id: number, slug: string) => brain().engine.executeRaw(
    "UPDATE minion_jobs SET status = 'completed', finished_at = now(), result = $2::text::jsonb WHERE id = $1",
    [id, JSON.stringify({ slug, status: 'error', chunks: 0, untrusted_payload: true, source_kind: 'webhook', source_uri: 'mcp-webhook:example:1' })]);

  for (const [label, frontmatter, refusal, where] of REFUSALS) {
    test(`${label}: the job is dead with the reason, nothing is stored, and the same or the corrected note is a new attempt`, async () => {
      const slug = `notes/${refusal.code}-${label.replaceAll(' ', '-')}`;
      const first = await send(note(frontmatter), slug);
      const done = await settle(first);
      expect(done.status).toBe('dead');
      expect(done.attempts_made).toBe(1);
      expect(done.result).toMatchObject({ job_outcome: 'refused', refusal });
      expect((done.result as { refusal: { message: string } }).refusal.message).toMatch(where);
      expect(done.error_text).toMatch(where);
      expect(await stored(slug)).toBeNull();

      const again = await send(note(frontmatter), slug);
      expect(again).not.toBe(first);
      expect((await settle(again)).status).toBe('dead');

      const fixed = await settle(await send(note('tags: [alpha, beta]\n'), slug));
      expect([fixed.status, fixed.result?.status]).toEqual(['completed', 'imported']);
      expect((await stored(slug))?.page.compiled_truth).toContain('Notes from alice-example.');
    }, 120_000);
  }

  test('a refused note leaves the page that is already there as it was', async () => {
    const slug = 'notes/kept';
    await settle(await send(note('', 'The first version.'), slug));
    const before = (await stored(slug))!;
    expect((await settle(await send(note(UNCLOSED, 'The second version.'), slug))).status).toBe('dead');
    expect((await stored(slug))!.revision).toBe(before.revision);
  }, 120_000);

  test('a note over the page limit is refused, not skipped', async () => {
    const content = note('', 'x'.repeat(MAX_FILE_SIZE));
    const event = { source_id: 'source-a', source_kind: 'webhook', source_uri: 'mcp-webhook:example:1', received_at: '2026-12-22T12:00:00.000Z',
      content_type: 'text/markdown', content, content_hash: computeContentHash(content), untrusted_payload: true };
    const job = { id: 1, name: 'ingest_capture', data: { event, slug: 'notes/too-large', sourceId: SOURCE }, attempts_made: 0, idempotency_key: 'too-large-13500',
      signal: new AbortController().signal, deadlineAtMs: null, shutdownSignal: new AbortController().signal } as unknown as MinionJobContext;
    const thrown = await makeIngestCaptureHandler(brain().engine)(job).then(() => null, (error: unknown) => error);
    expect(jobRefusal(thrown)?.code).toBe('file_too_large');
    expect(await stored('notes/too-large')).toBeNull();
  }, 120_000);

  test('a job an older version marked completed for a lost note no longer answers for it', async () => {
    for (const legacyKey of [false, true]) {
      const slug = `notes/lost-${legacyKey ? 'legacy' : 'current'}-key`;
      const lost = await send(note(UNCLOSED), slug);
      await markLostByOlderVersion(lost, slug);
      if (legacyKey) {
        const { data } = (await brain().queue.getJob(lost))!;
        const event = data.event as { content_hash: string; metadata: { client_id: string } };
        await brain().engine.executeRaw('UPDATE minion_jobs SET idempotency_key = $2 WHERE id = $1', [lost, `ingest:webhook:${event.metadata.client_id}:${SOURCE}:${event.content_hash}`]);
      }
      const again = await send(note(UNCLOSED), slug);
      expect(again).not.toBe(lost);
      expect((await settle(again)).result).toMatchObject({ refusal: { code: 'invalid_frontmatter' } });
      const old = (await brain().queue.getJob(lost))!;
      expect([old.status, old.idempotency_key, (old.data.event as { content: string }).content]).toEqual(['completed', null, note(UNCLOSED)]);
    }
  }, 120_000);

  test('control: a completed job that stored its note still answers for the same note', async () => {
    const slug = 'notes/stored-once';
    const first = await send(note(''), slug);
    expect((await settle(first)).result?.status).toBe('imported');
    expect(await send(note(''), slug)).toBe(first);
  }, 120_000);

  test('another authority cannot take the key of a lost note, and other jobs keep theirs', () => {
    const lost = { id: 7, name: 'ingest_capture', status: 'completed', result: { status: 'error' }, submission_authority: APPLICATION_AUTHORITY, legacy_authority_is_null: false };
    const remote = { version: 1, kind: 'remote_generic', principal: { kind: 'oauth_client', id: 'client-a' } } as never;
    expect(coalesceDecision(lost, APPLICATION_AUTHORITY)).toBe('release');
    expect(() => coalesceDecision(lost, remote)).toThrow('coalescing across');
    expect(coalesceDecision({ ...lost, name: 'sync' }, APPLICATION_AUTHORITY)).toBe('coalesce');
    expect(coalesceDecision({ ...lost, result: { status: 'skipped' } }, APPLICATION_AUTHORITY)).toBe('coalesce');
    expect(coalesceDecision({ ...lost, status: 'active' }, APPLICATION_AUTHORITY)).toBe('coalesce');
  });
});
