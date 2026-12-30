/**
 * #11880: publishing a conversation's facts holds the brain's counter row, which every other save needs. Three statements
 * read the whole facts table for each page, one batch carried any number of facts, and one insert carried up to 500 rows of
 * the vector index, more than a publication's 5 s per statement on a slow database. PGLite and Postgres.
 */
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { currentConversationVersionToken, runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import { CONVERSATION_FACTS_SOURCE_PREFIX, TERMINAL_AUDIT_SOURCE } from '../src/core/facts/audit-sources.ts';
import { conversationGeneration, CONVERSATION_FACTS_INTENT, publishConversationFacts } from '../src/core/facts/conversation-publication.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { maintenancePreflight } from '../src/core/persistence/prepared-maintenance.ts';
import { managedBrain, type ManagedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const transcript = ['---', 'title: Plan sync', 'type: meeting', 'date: 2026-01-01', '---',
  ...Array.from({ length: 32 }, (_, i) => `**${i % 2 ? 'Bob' : 'Alice'} Example:** Turn ${i + 1} about the project plan.`), ''].join('\n');
const put = ({ ctx }: ManagedBrain, slug: string) => submitPageMutation(ctx, { operation: 'put_page', params: { slug, request_id: randomUUID(), content: transcript } });
const row = (slug: string, i: number, fact: string) => ({ row_num: i, source_markdown_slug: slug, source: CONVERSATION_FACTS_SOURCE_PREFIX, fact, entity_slug: null });

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  test(`[${backend}] publishing one page's facts reads that page's rows, not every fact of the brain`, () => managedBrain(async brain => {
    const { engine } = brain, slug = 'meetings/plan-sync', others = 6000;
    await put(brain, slug);
    const authority = (await maintenancePreflight(engine, 'default'))!;
    await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw(
      `INSERT INTO facts (source_id, fact, kind, visibility, source, source_session, source_markdown_slug, row_num)
       SELECT 'default', 'Other plan fact ' || i, 'fact', 'world', $1, $1 || ':' || i, 'meetings/other-' || (i % 60), i / 60 FROM generate_series(1, ${others}) i`, // gbrain-allow-direct-insert: facts of other pages, written as extraction stores them
      [CONVERSATION_FACTS_SOURCE_PREFIX]), TEST_WRITE_ATTRIBUTION));
    await engine.executeRaw('ANALYZE facts');
    const page = (await engine.getPage(slug, { sourceId: 'default' }))!;
    const versionToken = await currentConversationVersionToken(engine, page);
    for (const run of ['first', 'second']) {
      const read = await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
        await conversationGeneration(tx, authority, { slug, page, versionToken, since: null, segmentLimit: 0 });
        const published = await publishConversationFacts(tx, 'default', slug, [...Array.from({ length: 5 }, (_, i) => row(slug, i, `The ${run} plan fact ${i}`)),
          { ...row(slug, 5, 'EXTRACTION_COMPLETE'), source: TERMINAL_AUDIT_SOURCE, source_session: `${TERMINAL_AUDIT_SOURCE}:${slug}:${versionToken}` }], { scope: 'full' });
        expect(published.facts_inserted).toBe(5);
        const [stats] = await tx.executeRaw<{ n: string }>("SELECT (seq_tup_read + idx_tup_fetch)::text AS n FROM pg_stat_xact_user_tables WHERE relname='facts'");
        return Number(stats!.n);
      }, TEST_WRITE_ATTRIBUTION));
      expect(read).toBeLessThan(others / 2);
    }
    expect((await engine.executeRaw(`SELECT fact FROM facts WHERE source_markdown_slug=$1 AND expired_at IS NULL ORDER BY row_num`, [slug])).map(f => f.fact))
      .toEqual([...Array.from({ length: 5 }, (_, i) => `The second plan fact ${i}`), 'EXTRACTION_COMPLETE']);
  }, { databaseUrl }), 180_000);

  test(`[${backend}] one batch carries at most 100 facts of several pages, and every page completes`, () => managedBrain(async brain => {
    const { engine } = brain, slugs = Array.from({ length: 5 }, (_, i) => `meetings/sync-${i}`);
    for (const slug of slugs) await put(brain, slug);
    let call = 0;
    const result = await runExtractConversationFactsCore(engine, { sourceId: 'default', slugs, overrideDisabled: true, workers: 1, sleepMs: 0,
      extractor: async () => { const n = call++; return Array.from({ length: 40 }, (_, i) => ({ fact: `Plan item ${n}-${i} was agreed`, kind: 'fact' as const, source: 'test', entity_slug: null, confidence: 1 })); } });
    expect(result.pages_processed).toBe(slugs.length);
    const batches = await engine.executeRaw<{ state: string; pages: number; facts: number }>(`SELECT state, jsonb_array_length(intent->'pages') AS pages,
      (SELECT sum(jsonb_array_length(p->'rows'))::int FROM jsonb_array_elements(intent->'pages') p) AS facts FROM persistence_requests WHERE intent->>'kind'=$1 ORDER BY sequence`, [CONVERSATION_FACTS_INTENT]);
    expect(new Set(batches.map(batch => batch.state))).toEqual(new Set(['committed']));
    expect(batches.filter(batch => batch.pages > 1 && batch.facts > 100)).toEqual([]);
    expect(batches.reduce((n, batch) => n + batch.pages, 0)).toBe(slugs.length);
  }, { databaseUrl }), 180_000);

  test(`[${backend}] a page's 250 facts with vectors fit a publication's time per statement on a slow database`, () => managedBrain(async ({ engine }) => {
    await engine.executeRaw('CREATE FUNCTION slow_fact() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN PERFORM pg_sleep(0.025); RETURN NEW; END $f$');
    await engine.executeRaw('CREATE TRIGGER slow_fact BEFORE INSERT ON facts FOR EACH ROW EXECUTE FUNCTION slow_fact()');
    const [{ dims }] = await engine.executeRaw<{ dims: number }>("SELECT atttypmod AS dims FROM pg_attribute WHERE attrelid='facts'::regclass AND attname='embedding'") as [{ dims: number }];
    const slug = 'meetings/vectors', facts = Array.from({ length: 250 }, (_, i) => ({ ...row(slug, i, `Vector fact ${i}`), embedding: new Float32Array(dims).fill(0.01 * (i + 1)), embedding_model: 'test:model' }));
    const { inserted, ids } = await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
      await tx.executeRaw("SELECT set_config('statement_timeout', '5s', true)");
      return tx.insertFacts(facts, { source_id: 'default' }); // gbrain-allow-direct-insert: the statement size under test
    }, TEST_WRITE_ATTRIBUTION));
    expect([inserted, new Set(ids).size]).toEqual([250, 250]);
  }, { databaseUrl }), 180_000);
}
