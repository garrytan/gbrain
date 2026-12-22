/**
 * #13271: forgetting a fact saved without an entity searched every chunk of the source for the claim, three times, the
 * last time inside a publication whose statements end after 5 s. Discovery now reads the chunks that can carry the claim
 * through idx_content_chunks_claim_key, and the pages that hold a facts fence through idx_pages_facts_fence.
 *
 * Protects: the indexed read finds exactly the pages a read of every chunk finds, it reads few chunks, and a search that
 * runs out of time says so and names a way that works.
 * Existing coverage: withdrawal-discovery-literal and withdrawal-bounded-safety (matching rules, the target bound).
 * PGLite always, Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { discoverWithdrawalTargets, withdrawalDiscoveryFailure } from '../src/core/facts/withdrawal-discovery.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { frozenVerbWriteError } from '../src/core/persistence/verb-errors.ts';
import type { WriteReceipt } from '../src/core/persistence/types.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const SOURCE = 'forget-13271';
const CHUNKS = 4_000;
interface PlanNode { 'Relation Name'?: string; 'Index Name'?: string; 'Actual Rows'?: number; 'Actual Loops'?: number; 'Rows Removed by Filter'?: number; Plans?: PlanNode[] }
const nodesOf = (n: PlanNode): PlanNode[] => [n, ...(n.Plans ?? []).flatMap(nodesOf)];

/** Every shape a chunk or a claim can take that decides which chunks are read. */
const CLAIMS = [
  'The green example lamp hums at noon.',
  'Plan A | Plan B',
  '| 7 | The boxed example claim | fact |',
  'First line of the example\nsecond line of it',
  'C++ and C# use Node.js, not C; 50% alpha_beta \\ paths.',
  'Ärger über Straße №5 — “quoted” example…',
  'v1.2.3. ends with a dot.',
  '...',
  '«A» — ·b· 7',
  `${'- '.repeat(60)}opens with a long rule`,
];
const carriers = (claim: string): string[] => [
  claim, claim.toUpperCase(), `  ${claim}\r\n`, claim.replaceAll(' ', '\n'), `${claim} and more`, `Before | ${claim}`,
  `| 1 | ${claim.replaceAll('|', '\\|').replaceAll('\n', '<br>')} | fact | 1.0 | world |`,
  `Heading\n\n| # | claim | kind |\n|---|---|---|\n| 1 | ${claim.replaceAll('|', '\\|').replaceAll('\n', '<br>')} | fact |\ntail`,
  `${'\u2014 '.repeat(48)}${claim}`, `${'* \u00a0'.repeat(80)}${claim}`, claim.replaceAll(' ', ' \u00b7 '), `note: 1 | x | ${claim}`, `note | 1 | ${claim.replaceAll('\n', ' ')}`, `| 1 | ~~${claim.replaceAll('|', '\\|')}~~ | fact |`,
];

test('a search that runs out of time says that, and not that a fence is broken', () => {
  const refusal = (run: () => void) => { try { run(); } catch (e) { return e as { code: string; message: string; suggestion: string }; } throw new Error('expected a refusal'); };
  const error = refusal(() => withdrawalDiscoveryFailure(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })));
  expect(error.code).toBe('withdrawal_capacity');
  expect(error.message).toContain('time limit');
  expect(error.message).toContain('still active');
  expect(error.suggestion).toContain('--entity <an existing page>');
  expect(`${error.message} ${error.suggestion}`).not.toMatch(/fence|quiesce/i);
  // The same refusal inside the publication reaches the caller through its write receipt.
  const receipt = { request_id: 'r', state: 'failed', operation: 'forget', source_id: SOURCE, slug: 'memory/unattributed' } as unknown as WriteReceipt;
  const late = frozenVerbWriteError(receipt, undefined, error.message);
  expect(late.message).toBe(error.message);
  expect(late.suggestion).toContain('--entity <an existing page>');
});

for (const backend of testBackends()) describe(`forget on a large source #13271 (${backend})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  const hashOf = async (claim: string) => (await engine.executeRaw<{ h: string }>('SELECT gbrain_fact_fingerprint($1) AS h', [claim]))[0]!.h;

  beforeAll(async () => {
    ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [SOURCE]);
    await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth) SELECT $1, 'notes/filler-' || g, 'note', 'Filler ' || g, 'body' FROM generate_series(1, 400) g`, [SOURCE]);
    await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source)
      SELECT p.id, i, 'The green example lamp hums at noon, says filler ' || p.id || ' line ' || i, 'compiled_truth' FROM pages p CROSS JOIN generate_series(1, $2::int / 400) i WHERE p.source_id = $1`, [SOURCE, CHUNKS]);
    let n = 0;
    for (const claim of CLAIMS) for (const text of carriers(claim)) {
      const slug = `notes/carrier-${n++}`;
      await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth) VALUES ($1, $2, 'note', $2, 'body')`, [SOURCE, slug]);
      await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source) SELECT id, 0, $3, 'compiled_truth' FROM pages WHERE source_id = $1 AND slug = $2`, [SOURCE, slug, text]);
    }
    await engine.putPage('notes/fenced', { type: 'note', title: 'Fenced', compiled_truth: renderFactsTable([{ rowNum: 1, claim: CLAIMS[0]!, visibility: 'world', kind: 'fact', confidence: 1, notability: 'medium', active: true }]), timeline: '' }, { sourceId: SOURCE });
    for (const t of ['pages', 'content_chunks']) await engine.executeRaw(`ANALYZE ${t}`);
  }, 180_000);
  afterAll(async () => { await close?.(); }, 60_000);

  test('it finds exactly the pages that a read of every chunk finds', async () => {
    let found = 0;
    for (const claim of CLAIMS) {
      const fact_hash = await hashOf(claim);
      const slugs = async (text: string | null) => (await discoverWithdrawalTargets(engine, SOURCE, [{ visibility: 'world', fact_hash, subject: '*', claim: text }])).map(p => p.slug);
      // Without the claim's text there is nothing to look up, so every chunk is read and matched by its fingerprint.
      const every = await slugs(null);
      expect(await slugs(claim), claim).toEqual(every);
      found += every.length;
    }
    expect(found).toBeGreaterThan(CLAIMS.length * 4);
  }, 120_000);

  test('it reads the chunks and pages that can carry the claim, not the source', async () => {
    const statements: Array<{ sql: string; params: unknown[] }> = [];
    const watched = new Proxy(engine, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key !== 'executeRaw') return typeof value === 'function' ? value.bind(target) : value;
      return (sql: string, params: unknown[], ...rest: unknown[]) => {
        if (/FROM content_chunks|gbrain:facts:/.test(sql)) statements.push({ sql, params });
        return (value as (...a: unknown[]) => unknown).call(target, sql, params, ...rest);
      };
    } });
    await discoverWithdrawalTargets(watched, SOURCE, [{ visibility: 'world', fact_hash: await hashOf(CLAIMS[0]!), subject: '*', claim: CLAIMS[0]! }]);
    const read = { content_chunks: 0, pages: 0 };
    const indexes = new Set<string>();
    for (const { sql, params } of statements) {
      const [row] = await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
      const raw = row!['QUERY PLAN'];
      for (const n of nodesOf(((typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>)[0]!.Plan)) {
        if (n['Index Name']) indexes.add(n['Index Name']);
        const table = n['Relation Name'] as keyof typeof read;
        if (table in read && (table !== 'pages' || sql.includes('gbrain:facts:'))) read[table] += ((n['Actual Rows'] ?? 0) + (n['Rows Removed by Filter'] ?? 0)) * (n['Actual Loops'] ?? 1);
      }
    }
    expect([...indexes]).toContain('idx_content_chunks_claim_key');
    expect(read.content_chunks).toBeLessThan(200);
    expect(read.pages).toBeLessThan(10);
  }, 60_000);

  test('the way out the refusal names ends the old fact and the new one', async () => {
    const ctx = { engine, config: {}, logger: { info() {}, warn() {}, error() {}, debug() {} }, dryRun: false, remote: false, sourceId: SOURCE, emitNotice() {} } as unknown as OperationContext;
    const text = 'The round example table seats four.';
    const active = async () => (await engine.executeRaw<{ id: string; entity_slug: string | null }>('SELECT id::text AS id, entity_slug FROM facts WHERE source_id = $1 AND fact = $2 AND expired_at IS NULL', [SOURCE, text]));
    await operationsByName.remember!.handler(ctx, { fact: text, provenance: 'test' });
    expect((await active()).map(f => f.entity_slug)).toEqual([null]);
    await operationsByName.remember!.handler(ctx, { fact: text, entity: 'notes/filler-1', provenance: 'test' });
    const [replaced, ...others] = await active();
    expect(others).toEqual([]);
    expect(replaced!.entity_slug).toBe('notes/filler-1');
    await operationsByName.forget!.handler(ctx, { id: replaced!.id });
    expect(await active()).toEqual([]);
  }, 60_000);
});
