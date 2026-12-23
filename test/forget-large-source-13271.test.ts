/**
 * #13271: forgetting a fact saved without an entity searched every chunk of the source for the claim, three times, the
 * last time inside a publication whose statements end after 5 s. Discovery now reads the chunks that can carry the claim
 * through idx_content_chunks_claim_key, and the pages that hold a facts fence through idx_pages_facts_fence.
 *
 * Protects: the indexed read finds exactly the pages a read of every chunk finds, it reads few chunks, and a search that
 * runs out of time says so and names a way that works. A small source is read whole, next to a large one too.
 * Existing coverage: withdrawal-discovery-literal and withdrawal-bounded-safety (matching rules, the target bound).
 * PGLite always, Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { discoverWithdrawalTargets, forgetDiscoveryFailure, withdrawalDiscoveryFailure } from '../src/core/facts/withdrawal-discovery.ts';
import { claimChunkKeySql, claimKeySql } from '../src/core/facts/withdrawal-schema.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { frozenVerbWriteError } from '../src/core/persistence/verb-errors.ts';
import { isWriteErrorCode, type WriteReceipt } from '../src/core/persistence/types.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const SOURCE = 'forget-13271';
/** Holds the same carriers, few enough that every chunk is read. */
const SMALL = 'forget-13271-small';
/** Over WITHDRAWAL_LIMITS.smallSourceChunks, so the claim is looked up by key. */
const CHUNKS = 21_000;
/** More than one read of WITHDRAWAL_LIMITS.batch. */
const COMMON = 5_000;
const COMMON_OPENING = 'The example harbour report says that both cranes are idle';
interface PlanNode { 'Node Type'?: string; 'Relation Name'?: string; 'Index Name'?: string; 'Actual Rows'?: number; 'Actual Loops'?: number; 'Rows Removed by Filter'?: number; Plans?: PlanNode[] }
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
  const timeout = () => Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
  const purge = refusal(() => withdrawalDiscoveryFailure(timeout()));
  const forget = refusal(() => forgetDiscoveryFailure(timeout()));
  for (const error of [purge, forget]) {
    expect(error.code).toBe('withdrawal_capacity');
    expect(error.message).toContain('time limit');
    expect(`${error.message} ${error.suggestion}`).not.toMatch(/fence|quiesce/i);
  }
  expect(forget.message).toContain('the fact is still active');
  expect(forget.suggestion).toContain('--entity <a private page> --replaces <the fact\'s id>');
  expect(forget.suggestion).toContain('--json');
  // A purge is not a forget: saving the text again is no way out of it.
  expect(purge.suggestion).not.toContain('gbrain remember');
  expect(refusal(() => forgetDiscoveryFailure(purge)).message).toBe(forget.message);
  // The same refusal inside the publication reaches the caller through its write receipt, at once or when it polls.
  expect(isWriteErrorCode(forget.code)).toBe(true);
  const receipt = { request_id: 'r', state: 'failed', operation: 'forget', source_id: SOURCE, slug: 'memory/unattributed' } as unknown as WriteReceipt;
  const late = frozenVerbWriteError(receipt, undefined, forget.message);
  expect(late.message).toBe(forget.message);
  expect(late.suggestion).toContain(forget.suggestion);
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
    await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source)
      SELECT (SELECT min(id) FROM pages WHERE source_id = $1), 1000 + i, $3 || ', note ' || i, 'compiled_truth' FROM generate_series(1, $2::int) i`, [SOURCE, COMMON, COMMON_OPENING]);
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [SMALL]);
    await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth) VALUES ($1, 'notes/small', 'note', 'Small', 'body')`, [SMALL]);
    await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source) SELECT id, 0, $2, 'compiled_truth' FROM pages WHERE source_id = $1`, [SMALL, COMMON_OPENING.toUpperCase()]);
    for (const source of [SOURCE, SMALL]) {
      let n = 0;
      for (const claim of CLAIMS) for (const text of carriers(claim)) {
        const slug = `notes/carrier-${n++}`;
        await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth) VALUES ($1, $2, 'note', $2, 'body')`, [source, slug]);
        await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source) SELECT id, 0, $3, 'compiled_truth' FROM pages WHERE source_id = $1 AND slug = $2`, [source, slug, text]);
      }
      await engine.putPage('notes/fenced', { type: 'note', title: 'Fenced', compiled_truth: renderFactsTable([{ rowNum: 1, claim: CLAIMS[0]!, visibility: 'world', kind: 'fact', confidence: 1, notability: 'medium', active: true }]), timeline: '' }, { sourceId: source });
    }
    for (const t of ['pages', 'content_chunks']) await engine.executeRaw(`VACUUM (ANALYZE) ${t}`);
  }, 180_000);
  afterAll(async () => { await close?.(); }, 60_000);

  test('it finds exactly the pages that a read of every chunk finds', async () => {
    let found = 0;
    for (const claim of CLAIMS) {
      const fact_hash = await hashOf(claim);
      const slugs = async (sourceId: string, text: string | null) => (await discoverWithdrawalTargets(engine, sourceId, [{ visibility: 'world', fact_hash, subject: '*', claim: text }])).map(p => p.slug);
      // Without the claim's text there is nothing to look up, so every chunk is read and matched by its fingerprint.
      const every = await slugs(SMALL, null);
      expect(await slugs(SOURCE, claim), claim).toEqual(every);
      found += every.length;
    }
    expect(found).toBeGreaterThan(CLAIMS.length * 4);
  }, 120_000);

  const readsOf = async (sourceId: string, claim: string) => {
    const statements: Array<{ sql: string; params: unknown[] }> = [];
    const watched = new Proxy(engine, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key !== 'executeRaw') return typeof value === 'function' ? value.bind(target) : value;
      return (sql: string, params: unknown[], ...rest: unknown[]) => {
        if (/FROM content_chunks|gbrain:facts:/.test(sql)) statements.push({ sql, params });
        return (value as (...a: unknown[]) => unknown).call(target, sql, params, ...rest);
      };
    } });
    const found = await discoverWithdrawalTargets(watched, sourceId, [{ visibility: 'world', fact_hash: await hashOf(claim), subject: '*', claim }]);
    const read = { content_chunks: 0, pages: 0 };
    const indexes = new Set<string>();
    for (const { sql, params } of statements) {
      const [row] = await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
      const raw = row!['QUERY PLAN'];
      for (const n of nodesOf(((typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>)[0]!.Plan)) {
        if (n['Index Name']) indexes.add(n['Index Name']);
        const table = n['Relation Name'] as keyof typeof read;
        // An index-only scan reads no row: it is how the source's size is checked.
        if (n['Node Type'] !== 'Index Only Scan' && table in read && (table !== 'pages' || sql.includes('gbrain:facts:'))) read[table] += ((n['Actual Rows'] ?? 0) + (n['Rows Removed by Filter'] ?? 0)) * (n['Actual Loops'] ?? 1);
      }
    }
    return { read, indexes: [...indexes], found: found.map(p => p.slug) };
  };

  test('it reads the chunks and pages that can carry the claim, not the source', async () => {
    const { read, indexes } = await readsOf(SOURCE, CLAIMS[0]!);
    expect(indexes).toContain('idx_content_chunks_claim_key');
    expect(read.content_chunks).toBeLessThan(500);
    expect(read.pages).toBeLessThan(10);
  }, 60_000);

  test('when many chunks open like the claim, each is read once, not once per batch', async () => {
    const { read, found } = await readsOf(SOURCE, `${COMMON_OPENING}.`);
    expect(found).toEqual([]);
    // Once to name it, once for its text.
    expect(read.content_chunks).toBeGreaterThanOrEqual(COMMON);
    expect(read.content_chunks).toBeLessThan(2 * COMMON + 1_000);
  }, 60_000);

  test('a small source next to a large one reads its own chunks', async () => {
    const { read, found } = await readsOf(SMALL, `${COMMON_OPENING}.`);
    expect(found).toEqual(['notes/small']);
    expect(read.content_chunks).toBeLessThan(300);
  }, 60_000);

  test('without a finished index a large source is read whole, as before the index existed', async () => {
    const claim = CLAIMS[0]!;
    const { found } = await readsOf(SOURCE, claim);
    const [built] = await engine.executeRaw<{ def: string }>("SELECT pg_get_indexdef('idx_content_chunks_claim_key'::regclass) AS def");
    const unfinished = [["UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'idx_content_chunks_claim_key'::regclass", 'half built'], ['DROP INDEX idx_content_chunks_claim_key', 'missing']];
    try {
      for (const [sql, state] of unfinished) {
        await engine.executeRaw(sql!);
        const { read, indexes, found: whole } = await readsOf(SOURCE, claim);
        expect(whole, state).toEqual(found);
        expect(indexes, state).not.toContain('idx_content_chunks_claim_key');
        // Each chunk once, not once per key.
        expect(read.content_chunks, state).toBeLessThan(2 * (CHUNKS + COMMON));
      }
    } finally {
      await engine.executeRaw('DROP INDEX IF EXISTS idx_content_chunks_claim_key');
      await engine.executeRaw(built!.def);
    }
  }, 120_000);

  if (backend === 'postgres') test('a locale whose lowercasing depends on the whole text still keys a chunk like its claim', async () => {
    const icu = (text: string) => `(${text} COLLATE "en-US-x-icu")`;
    const pairs = [
      ['A\u03a3Alpha probe', `${'-'.repeat(148)}A\u03a3Alpha probe`],
      ['\u0391\u0392\u0393\u0394\u03a3\u0391', `${' '.repeat(145)}\u0391\u0392\u0393\u0394\u03a3\u0391`],
      [`\u0130${'+'.repeat(148)}bc`, `\u0130${'+'.repeat(148)}bc`],
      [`${'\u0130'.repeat(10)}${'+'.repeat(135)}secret`, `${'\u0130'.repeat(10)}${'+'.repeat(135)}secret`],
    ];
    for (const [claim, chunk] of pairs) {
      const [row] = await engine.executeRaw<{ same: boolean; key: string; claim_key: string }>(`SELECT gbrain_fact_normalize(${icu('$1::text')}) = gbrain_fact_normalize(${icu('$2::text')}) AS same,
        ${claimChunkKeySql(icu('$2::text'))} AS key, ${claimKeySql(`gbrain_fact_normalize(${icu('$1::text')})`)} AS claim_key`, [claim, chunk]);
      expect(row!.same).toBe(true);
      expect(row!.key).not.toBe('');
      expect(row!.claim_key.startsWith(row!.key), JSON.stringify(row)).toBe(true);
    }
  }, 60_000);

  test('the way out the refusal names ends the old fact and the new one, or is refused and says so', async () => {
    const ctx = { engine, config: {}, logger: { info() {}, warn() {}, error() {}, debug() {} }, dryRun: false, remote: false, sourceId: SOURCE, emitNotice() {} } as unknown as OperationContext;
    const active = async (text: string) => (await engine.executeRaw<{ id: string; entity_slug: string | null }>('SELECT id::text AS id, entity_slug FROM facts WHERE source_id = $1 AND fact = $2 AND expired_at IS NULL', [SOURCE, text]));
    await engine.putPage('memory/unattributed', { type: 'note', title: 'Unattributed', compiled_truth: 'Saved without an entity.', timeline: '', frontmatter: { visibility: 'private' } }, { sourceId: SOURCE });
    await engine.putPage('notes/closed', { type: 'note', title: 'Closed', compiled_truth: 'Only the owner reads this.', timeline: '', frontmatter: { visibility: 'private' } }, { sourceId: SOURCE });
    const reader = { ...ctx, remote: true, transport: 'http', auth: { token: 't', clientId: 'reader', clientName: 'reader', scopes: ['read'], expiresAt: Date.now() / 1000 + 3600, privateFacts: { mode: 'granted_sources', sources: [SOURCE] } } } as unknown as OperationContext;
    const readable = async (text: string, page: string) => JSON.stringify([
      await withCallerAccess({ privateFactSources: [SOURCE] }, async () => operationsByName.recall!.handler(reader, { grep: text, entity: page })),
      await withCallerAccess({ privateFactSources: [SOURCE] }, async () => operationsByName.recall!.handler(reader, { grep: text })),
    ]).includes(text);
    for (const visibility of ['world', 'private']) for (const [page, seen] of [['notes/closed', false], ['notes/filler-1', true]] as const) {
      const text = `The round example table seats four, ${visibility} on ${page}.`;
      await operationsByName.remember!.handler(ctx, { fact: text, visibility, provenance: 'test' });
      const [old] = await active(text);
      expect(old!.entity_slug).toBeNull();
      expect(await readable(text, page), `${text} before`).toBe(false);
      const saved = await operationsByName.remember!.handler(ctx, { fact: text, entity: page, replaces: old!.id, visibility, provenance: 'test' }) as { status: string };
      expect(saved.status).toBe('superseded');
      const [replaced, ...others] = await active(text);
      expect(others).toEqual([]);
      expect(replaced!.entity_slug).toBe(page);
      // An ordinary page would show the fact to a reader its holding page kept out, which is why the refusal asks for a private one.
      expect(await readable(text, page), text).toBe(seen);
      await operationsByName.forget!.handler(ctx, { id: replaced!.id });
      expect(await active(text)).toEqual([]);
      // The old page keeps the text crossed out until the old fact is forgotten too; a private one is not indexed.
      const searchable = async () => JSON.stringify(await operationsByName.search!.handler(ctx, { query: text })).includes('~~The round');
      expect(await searchable(), text).toBe(visibility === 'world');
      await operationsByName.forget!.handler(ctx, { id: old!.id });
      expect(await searchable(), text).toBe(false);
    }
    // Naming the fact makes a save that cannot replace it fail, instead of adding a second copy.
    const text = 'The square example table seats two.';
    await operationsByName.remember!.handler(ctx, { fact: text, visibility: 'private', provenance: 'test' });
    const [old] = await active(text);
    await expect(operationsByName.remember!.handler(ctx, { fact: text, entity: 'notes/filler-1', replaces: old!.id, visibility: 'world', provenance: 'test' })).rejects.toThrow(/visibility/);
    expect((await active(text)).map(f => f.id)).toEqual([old!.id]);
  }, 60_000);
});
