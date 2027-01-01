/**
 * Doctor says when saved passages have waited more than two days for their vector, how many and why
 * (src/core/embedding-waiting.ts, check `embeddings`; the marked-page count in `oversized_pages`).
 *
 * Protects: pages no embed run may send (held, capped, marked) are named with a reason and a count, a page stored in
 * segments too, and the ones that should have ended by themselves warn.
 * Fails when: the check answers "100% coverage, 0 missing" while passages wait, or blames a page younger than two days.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Check } from '../src/commands/doctor.ts';
import { contentSanityEntry } from '../src/commands/doctor/checks/content-quality.ts';
import { embeddingsEntry } from '../src/commands/doctor/checks/schema-health.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { RELEASE_ASK_KEY } from '../src/core/embedding-release.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { PAGE_INLINE_MAX_BYTES } from '../src/core/page-size-policy.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { conversationPage } from './helpers/conversation-page.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const home = mkdtempSync(join(tmpdir(), 'doctor-embedding-waiting-'));
const env = { GBRAIN_HOME: home, HOME: home, GBRAIN_AUDIT_DIR: home };
const engines: BrainEngine[] = [];
let closePostgres: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const lite = new PGLiteEngine();
  await lite.connect({});
  await lite.initSchema();
  engines.push(lite);
  if (process.env.DATABASE_URL) { const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL); closePostgres = pg.close; engines.push(pg.engine); }
}, 180_000);
afterAll(async () => {
  for (const engine of engines) await engine.disconnect().catch(() => {});
  await closePostgres?.();
  rmSync(home, { recursive: true, force: true });
});

const context = (engine: BrainEngine) => ({ engine, args: [], progress: { heartbeat() {} } }) as unknown as DoctorContext;
const embeddings = async (engine: BrainEngine) => (await embeddingsEntry.run(context(engine)) as Check[])[0]!;
const oversized = async (engine: BrainEngine) => (await contentSanityEntry.run(context(engine)) as Check[]).find(check => check.name === 'oversized_pages')!;

/** A page with `chunks` passages that have waited `days` days. */
async function seed(engine: BrainEngine, slug: string, chunks: number, opts: { days?: number; large?: boolean; frontmatter?: Record<string, unknown>; budget?: [state: string, reason: string | null]; sourceId?: string } = {}): Promise<void> {
  const sourceId = opts.sourceId ?? 'default';
  await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: opts.large ? 'alice-example met acme-example. '.repeat(Math.ceil((PAGE_INLINE_MAX_BYTES + 4096) / 32)) : `Notes of ${slug}.`,
    ...(opts.frontmatter && { frontmatter: opts.frontmatter }) }, { sourceId });
  await installFixtureChunks(engine, slug, Array.from({ length: chunks }, (_, i) => ({ chunk_index: i, chunk_text: `${slug} passage ${i}`, chunk_source: 'compiled_truth' as const, token_count: 4 })), { sourceId });
  if (opts.budget) await engine.executeRaw('INSERT INTO page_embedding_budget (page_id, state, reason) SELECT id, $2, $3 FROM pages WHERE slug = $1', [slug, ...opts.budget]);
  await age(engine, slug, opts.days ?? 9);
}
const age = (engine: BrainEngine, slug: string, days: number) => engine.executeRaw(
  'UPDATE content_chunks SET embedding_pending_since = now() - make_interval(days => $2::int) WHERE page_id = (SELECT id FROM pages WHERE slug = $1)', [slug, days]);

const onEach = (title: string, run: (engine: BrainEngine) => Promise<void>) => test(title, () => withEnv(env, async () => {
  for (const engine of engines) {
    await engine.executeRaw('DELETE FROM pages');
    await engine.executeRaw("DELETE FROM sources WHERE id <> 'default'");
    for (const key of [RELEASE_ASK_KEY, 'content_sanity.bytes_block', 'pages.segmented_storage']) await engine.unsetConfig(key);
    await run(engine);
  }
}), 180_000);

onEach('pages an embed run leaves out are named with their reason, and an old size mark warns', async engine => {
  await seed(engine, 'chats/marked', 5, { large: true, frontmatter: { embed_skip: { reason: 'oversized', bytes: 1_500_000 } }, budget: ['held', 'upgrade_backfill'] });
  await seed(engine, 'chats/day', 3, { days: 4, budget: ['held', 'archive_backfill'] });
  await seed(engine, 'notes/capped', 2, { large: true, budget: ['capped', null] });
  await seed(engine, 'notes/own-mark', 1, { frontmatter: { embed_skip: { reason: 'owner' } } });
  await seed(engine, 'notes/young', 7, { days: 1, budget: ['held', 'archive_backfill'] });
  await seed(engine, 'notes/deleted', 7);
  await engine.executeRaw("UPDATE pages SET deleted_at = now() WHERE slug = 'notes/deleted'");

  const check = await embeddings(engine);
  expect(check).toMatchObject({ status: 'warn', details: { backlog: 0, code: 'embedding_waiting', waiting: { passages: 11, pages: 4, needs_repair: true, needs_approval: false } } });
  const reasons = (check.details as { waiting: { reasons: Array<{ reason: string; passages: number; pages: number }> } }).waiting.reasons;
  expect(reasons.map(({ reason, passages, pages }) => [reason, passages, pages])).toEqual([
    ['outdated_size_mark', 5, 1], ['held:archive_backfill', 3, 1], ['capped', 2, 1], ['embed_skip', 1, 1]]);
  expect(check.message).toContain('11 passage(s) on 4 page(s) have waited more than 2 days for their vector');
  expect(check.message).toContain('3 on 1 page(s): held by an earlier gbrain or by the conversation archive; the next gbrain embed --stale opens them, or asks');
  expect(check.fix?.argv).toEqual(['gbrain', 'embed', '--stale', '--catch-up', '--yes']);
});

onEach("a hold that waits for the user's yes is told, and partial_embedding keeps the warning", async engine => {
  await seed(engine, 'chats/day', 3, { budget: ['held', 'archive_backfill'] });
  await engine.setConfig(RELEASE_ASK_KEY, JSON.stringify({ pages: 1, passages: 3, est_usd: 9, told: [] }));
  const check = await embeddings(engine);
  expect(check).toMatchObject({ status: 'ok', details: { waiting: { passages: 3, needs_repair: false, needs_approval: true } } });
  expect(check.message).toContain('held for your approval: embedding what waited costs more than gbrain spends without asking');
});

onEach('passages in the ordinary queue, on a page not rebuilt yet and in an archived source have their own reasons', async engine => {
  await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('old-notes', 'old-notes')");
  await seed(engine, 'notes/queued', 2);
  await seed(engine, 'notes/changed', 4);
  await seed(engine, 'notes/archived', 1, { sourceId: 'old-notes' });
  await engine.executeRaw("UPDATE sources SET archived = true WHERE id = 'old-notes'");
  await engine.executeRaw("UPDATE pages SET text_projection_revision = NULL WHERE slug = 'notes/changed'");
  const check = await embeddings(engine);
  expect((check.details as { waiting: { reasons: unknown[] } }).waiting.reasons).toEqual([
    expect.objectContaining({ reason: 'rebuild_pending', passages: 4, needs_repair: true }), expect.objectContaining({ reason: 'not_reached', passages: 2, needs_repair: false }),
    expect.objectContaining({ reason: 'archived_source', passages: 1, needs_repair: false })]);
  expect(check.message).toContain('Backlog: 7 chunk(s) without embeddings.');
  await age(engine, 'notes/queued', 1);
  await age(engine, 'notes/changed', 1);
  await age(engine, 'notes/archived', 1);
  expect((await embeddings(engine)).details).not.toHaveProperty('waiting');
});

onEach('a page stored in segments is counted by its size and its reason', async engine => {
  await engine.setConfig('pages.segmented_storage', 'on');
  await engine.setConfig('content_sanity.bytes_block', '500000');
  expect((await importFromContent(engine, 'chats/long', conversationPage(1_300_000, { seed: 7 }), { noEmbed: true })).status).toBe('imported');
  await age(engine, 'chats/long', 9);
  expect((await embeddings(engine)).details).toMatchObject({ waiting: { pages: 1, reasons: [{ reason: 'over_size_limit' }] } });
  await engine.unsetConfig('content_sanity.bytes_block');
  expect((await engine.executeRaw<{ body_storage: string }>('SELECT body_storage FROM pages'))[0]!.body_storage).toBe('segmented');
  expect(await embeddings(engine)).toMatchObject({ status: 'warn', details: { waiting: { pages: 1, reasons: [{ reason: 'outdated_size_mark' }] } } });
  expect(await oversized(engine)).toMatchObject({ status: 'warn', details: { marked: 1, chunkless: 0 } });
});
