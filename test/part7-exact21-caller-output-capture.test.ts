/**
 * Caller-output capture for the Exact-21 members: the 7.1 reconcile trio's callers in
 * facts/reconcile-watermark.ts, then the 7.2+7.3 callers (facts/write-single.ts's supersede link,
 * facts/withdrawal.ts's expiry, facts/purge-reasons.ts's two Git-effect redactions,
 * repair/purged-page-facts.ts's apply pair and repair/purged-change-reasons.ts's replacement). Each
 * must reach the typed member with the exact master argument vector and return its result unchanged.
 * Cross-engine byte identity of the members themselves is proven by test/engine-parity/part7-exact21.test.ts.
 */
import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as reconcile from '../src/core/facts/reconcile-watermark.ts';
import * as gonePageFacts from '../src/core/facts/gone-page-facts.ts';
import * as heldMove from '../src/core/facts/held-fact-move.ts';
import * as writeback from '../src/core/facts/writeback-settings.ts';
import { runFactsPipeline } from '../src/core/facts/backstop.ts';
import { expireSuperseded } from '../src/core/facts/write-single.ts';
import { recordFactWithdrawal } from '../src/core/facts/withdrawal.ts';
import { redactGitEffectReasons, stripPageGitNotes } from '../src/core/facts/purge-reasons.ts';
import { classifyPurgedPageFacts, expireBatch } from '../src/core/repair/purged-page-facts.ts';
import { clearBatch } from '../src/core/repair/purged-change-reasons.ts';

const hash = (value: unknown) => createHash('sha256').update(Buffer.from(JSON.stringify(value))).digest('hex');

test('settleFactsReconcile delegates to the typed member with the master argument vector', async () => {
  const typed: unknown[][] = [];
  const engine = { settleFactsReconcile: async (...args: unknown[]) => { typed.push(args); } } as never;
  await reconcile.settleFactsReconcile(engine, 'synthetic-source', 'notes/caller-output', 'complete', 'r1');
  await reconcile.settleFactsReconcile(engine, 'synthetic-source', 'notes/caller-output', 'deferred');
  expect(typed).toEqual([['synthetic-source', 'notes/caller-output', 'complete', 'r1'], ['synthetic-source', 'notes/caller-output', 'deferred', undefined]]);
});

test('lockReconcileRevision passes the typed boolean through unchanged', async () => {
  const typed: unknown[][] = [];
  const engine = { lockReconcileRevision: async (...args: unknown[]) => { typed.push(args); return true; } } as never;
  expect(await reconcile.lockReconcileRevision(engine, 'synthetic-source', 'notes/caller-output', 'r1')).toBe(true);
  expect(typed).toEqual([['synthetic-source', 'notes/caller-output', 'r1']]);
});

test('selectFactsReconcileDrain passes the typed slugs through unchanged', async () => {
  const typed: unknown[][] = [];
  const slugs = ['notes/caller-output-a', 'notes/caller-output-b'];
  const engine = { selectFactsReconcileDrain: async (...args: unknown[]) => { typed.push(args); return slugs; } } as never;
  const output = await reconcile.selectFactsReconcileDrain(engine, 'synthetic-source', { pageLimit: 2, budgetMs: 1_000 });
  expect(output).toBe(slugs);
  expect(hash(output)).toBe(hash(slugs));
  expect(typed).toEqual([['synthetic-source', { pageLimit: 2, budgetMs: 1_000 }]]);
});

test('selectFactsReconcileDrain forwards the empty default options object', async () => {
  const typed: unknown[][] = [];
  const engine = { selectFactsReconcileDrain: async (...args: unknown[]) => { typed.push(args); return []; } } as never;
  expect(await reconcile.selectFactsReconcileDrain(engine, 'synthetic-source', {})).toEqual([]);
  expect(typed).toEqual([['synthetic-source', {}]]);
});

<<<<<<< HEAD
// --- 7.1b: the purge expire, held-move reads and lock members ---

test('expireGonePageFacts delegates to the typed member with the paired source id and slug vectors', async () => {
  const typed: unknown[][] = [];
  const engine = { expireFactsOfGonePages: async (...args: unknown[]) => { typed.push(args); } } as never;
  await gonePageFacts.expireGonePageFacts(engine, [{ source_id: 's1', slug: 'notes/a' }, { source_id: 's2', slug: 'notes/b' }]);
  await gonePageFacts.expireGonePageFacts(engine, []); // no gone pages: the caller sends nothing
  expect(typed).toEqual([[['s1', 's2'], ['notes/a', 'notes/b']]]);
});

test('holdingHome reaches heldEntityPageDeleted with the master argument vector', async () => {
  const engine = {
    kind: 'pglite',
    getWorktreeBinding: async () => ({ canonical_git: true }),
    getConfig: async () => 'true', // write-through on
    heldEntityPageDeleted: async (...args: unknown[]) => { typed.push(args); return true; },
  } as never;
  expect(await heldMove.holdingHome(engine, 'synthetic-source', 'people/example')).toBeNull(); // deleted page: its facts are not held
  expect(typed).toEqual([['synthetic-source', 'people/example']]);

test('heldFactTarget reaches heldTargetPageLive with the master argument vector', async () => {
  const engine = { heldTargetPageLive: async (...args: unknown[]) => { typed.push(args); return true; } } as never;
  expect(await heldMove.heldFactTarget(engine, 'synthetic-source', 'people/example')).toEqual({ slug: 'people/example' });

test('moveRuledSharedHeld reaches heldMoveDue with the master argument vector and moves nothing when not due', async () => {
  const engine = { kind: 'pglite', getConfig: async () => undefined, heldMoveDue: async (...args: unknown[]) => { typed.push(args); return false; } } as never;
  expect(await heldMove.moveRuledSharedHeld(engine, 'synthetic-source')).toBeNull();
  expect(typed).toEqual([['synthetic-source']]);

test('writeAgentWriteback takes the typed advisory lock with the master key and writes through one transaction', async () => {
  const locked: unknown[][] = [];
  const written: Array<{ key: unknown; value: unknown }> = [];
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(engine),
    lockAgentWritebackSetting: async (...args: unknown[]) => { locked.push(args); },
    getConfig: async () => null,
    setConfig: async (key: unknown, value: unknown) => { written.push({ key, value }); },
    executeRaw: async () => [], // the audit row's insert
  const { previous } = await writeback.writeAgentWriteback(engine, 'off', { actor: 'owner', client_id: null, transport: 'http' });
  expect(previous).toBeNull();
  expect(locked).toEqual([['memory.agent_writeback']]);
  expect(written).toEqual([{ key: 'memory.agent_writeback', value: 'off' }]);

test("the facts backstop's DB-only insert reaches lockSourceShared with the master source id", async () => {
  const { PGLiteEngine } = await import('../src/core/pglite-engine.ts');
  const { __setChatTransportForTests, resetGateway } = await import('../src/core/ai/gateway.ts');
  const { _resetWriteThroughCacheForTest } = await import('../src/core/write-through.ts');
  const { __resetFactsQueueForTests } = await import('../src/core/facts/queue.ts');
  const engine = new PGLiteEngine();
  await engine.connect({});
  try {
    await engine.initSchema();
    __setChatTransportForTests(async () => ({
      text: JSON.stringify({ facts: [{ fact: 'A subjectless exact-21 probe fact', kind: 'fact', entity: null, confidence: 1, notability: 'high' }] }),
      blocks: [], stopReason: 'end', model: 'test:stub', providerId: 'test',
      usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
    }));
    const typed: unknown[][] = [];
    const proto = PGLiteEngine.prototype as unknown as { lockSourceShared: (...args: unknown[]) => Promise<unknown> };
    const originalLock = proto.lockSourceShared;
    proto.lockSourceShared = async (...args: unknown[]) => { typed.push(args); return []; };
    _resetWriteThroughCacheForTest();
    try {
      const result = await runFactsPipeline('turn text', { engine, sourceId: 'default', sessionId: null, source: 'sync:import', mode: 'inline', visibility: 'world' } as never);
      expect(result.inserted).toBe(1); // the DB-only fallback inserted through the gated writer
      expect(typed).toEqual([['default']]); // the shared row lock on the source, as master's executeRaw bound it
    } finally { proto.lockSourceShared = originalLock; }
  } finally {
    __setChatTransportForTests(null); resetGateway(); __resetFactsQueueForTests(); _resetWriteThroughCacheForTest();
    await engine.disconnect();
  }
//
// The 7.2+7.3 callers' captures.

const silence = (text: string) => /to_regclass|fact_withdrawals|fact_hash|FOR UPDATE|DISTINCT COALESCE|INSERT INTO fact_withdrawals/.test(text);

/** An attributed maintenance transaction over a fake tx: the writer probe refuses, the settings no-op. */
function maintenanceFake(members: Record<string, (...args: never[]) => Promise<unknown>>) {
  const tx = {
    readTransactionSettings: async () => ['', '', '', '', ''],
    applyTransactionSettings: async () => {},
    executeRaw: async () => { throw new Error('no raw reads on the typed branch'); },
    ...members,
  };
  return { transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx) } as never;
}

test('expireSuperseded reaches linkSupersededFact with the master argument vector inside its maintenance transaction', async () => {
  const engine = maintenanceFake({ linkSupersededFact: (async (...args: unknown[]) => { typed.push(args); }) as never });
  await expireSuperseded(engine, 5, 7);
  expect(typed).toEqual([[5, 7]]); // (oldId, newId); the member's own SQL binds [newId, oldId] (pinned)

test('recordFactWithdrawal reaches expireFactsByWithdrawal with the master argument vector', async () => {
  const row = { visibility: 'world', fact: 'the claim', fact_hash: 'fh', subject: 'people/alice', expired: false };
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({
      readTransactionSettings: async () => ['', '', '', '', ''],
      applyTransactionSettings: async () => {},
      executeRaw: async (text: string) => {
        if (!silence(text)) throw new Error(`unexpected raw read: ${text.slice(0, 60)}`);
        if (text.includes('AS fact_hash')) return [row];
        if (text.includes('FOR UPDATE')) return [row];
        if (text.includes('FROM fact_withdrawals')) return [{ '?column?': 1 }];
        return [];
      },
      expireFactsByWithdrawal: async (...args: unknown[]) => { typed.push(args); return []; },
    }),
  await recordFactWithdrawal(engine, 1, 'src', false, { publication: { withdrawnAt: '2026-01-01T00:00:00.000Z', expectedSlugs: [] }, semanticReview: false });
  expect(typed).toEqual([['src', 'world', 'the claim', 'people/alice']]);

test('redactGitEffectReasons and stripPageGitNotes reach setPurgeEffectData with the effect id and the redacted data', async () => {
    executeRaw: async () => [{
      id: '11', state: 'queued', request_id: 'r1',
      data: { slug: 'notes/a', commit_line: 'gbrain-reason: leaked claim', commit_trailers: ['gbrain-reason: leaked claim'] },
    }],
    setPurgeEffectData: async (...args: unknown[]) => { typed.push(args); },
  expect(await redactGitEffectReasons(tx, 'src', 'leaked claim')).toBe(1);
  // A carrying trailer is dropped, not rewritten: the redacted data keeps only what survives.
  expect(typed).toEqual([['11', { slug: 'notes/a', commit_line: '[purged]' }]]);

  const stripped: unknown[][] = [];
  const stripTx = {
    executeRaw: async () => [{ id: '13', state: 'queued', request_id: 'r2', data: { slug: 'notes/a', commit_line: 'c', commit_trailers: ['t'] } }],
    setPurgeEffectData: async (...args: unknown[]) => { stripped.push(args); },
  expect(await stripPageGitNotes(stripTx, 'src', 'notes/a')).toBe(1);
  expect(stripped).toEqual([['13', { slug: 'notes/a' }]]);

test('expireBatch reaches lockApprovedFacts then expireApprovedFacts with the master argument vectors', async () => {
  const lock: unknown[][] = [];
  const expire: unknown[][] = [];
    // classifyPurgedPageFacts' candidate read: one evidenced row (a recorded page purge, no exclusions).
    executeRaw: async () => [{ id: 5, source_id: 'src', slug: 'notes/a', fact: 'x', context: null, entity_slug: 'e', visibility: 'world', source: 's', withdrawn: false, superseded: false, referenced: false, open_loop: false, purged: true }],
    lockApprovedFacts: async (...args: unknown[]) => { lock.push(args); },
    expireApprovedFacts: async (...args: unknown[]) => { expire.push(args); return [5]; },
  const [classified] = await classifyPurgedPageFacts(tx, ['src'], { ids: [5] });
  const batch = { source_id: 'src', include_ambiguous: false, scope: ['src'], facts: [classified] };
  const result = await expireBatch(tx, batch);
  expect(lock).toEqual([['src', [5]]]);
  expect(expire).toEqual([['src', [5]]]);
  expect(result).toEqual({ expired: [5], changed: [] });

test('clearBatch reaches replaceVersionChangeReasons with the master argument vector and keeps the unapproved ids changed', async () => {
  const batch = { source_id: 'src', include_ambiguous: false, scope: ['src'], rows: [{ id: 9, source_id: 'src', slug: 'notes/a', class: 'evidenced' as const }, { id: 10, source_id: 'src', slug: 'notes/a', class: 'evidenced' as const }] };
    executeRaw: async () => [],
    replaceVersionChangeReasons: async (...args: unknown[]) => { typed.push(args); return [9]; },
  const result = await clearBatch(tx, batch, [{ id: 9, text: 'leak' }]);
  expect(typed).toEqual([['src', [{ id: 9, text: 'leak' }].map(({ id, text }) => ({ id, reason: text })), '[purged]']]);
  expect(result).toEqual({ cleared: [9], changed: [10] });
=======
// The 7.4/7.5 master callers are repair handlers without thin exported wrappers (the
// part7-repair33-caller-bytes precedent), so their captures pin the caller source on the
// typed branch with the exact master argument vector, and pin the converted raw SQL gone.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const source = (path: string) => readFileSync(resolve(import.meta.dir, '..', 'src', 'core', path), 'utf8');

test('the 7.4/7.5 master callers reach their typed members with the master argument vectors', () => {
  const expected: Array<[string, string]> = [
    ['repair/duplicate-facts.ts', 'tx.supersedeDuplicateFacts(group.source_id, dbOnly.map(r => r.id), group.kept.id, group.visibility, group.fingerprint)'],
    ['repair/duplicate-facts.ts', 'tx.linkStruckDuplicateFacts(group.source_id, struck.map(r => r.id), group.kept.id)'],
    ['repair/extractor-facts.ts', 'tx.restoreExtractorFact(page.source_id, approved.id, next, approved.expired_at)'],
    ['repair/fact-claim-dates.ts', 'tx.moveFactClaimDates(plan.source_id, plan.rows)'],
    ['repair/url-clone-fences.ts', 'tx.detachFenceRowFacts(file.source_id, file.slug, row.rowNum)'],
    ['repair/take-supersession.ts', 'tx.setTakeSupersededBy(plan.page.id, row.row_num, row.to)'],
  ];
  for (const [path, call] of expected) expect(source(path), `${path}: ${call}`).toContain(call);
});

test('the 7.4/7.5 master callers no longer hold their converted raw statements', () => {
  expect(source('repair/duplicate-facts.ts')).not.toContain('UPDATE facts SET expired_at = now(), superseded_by = $3');
  expect(source('repair/duplicate-facts.ts')).not.toContain('UPDATE facts SET superseded_by = $3 WHERE source_id = $1 AND id = ANY($2::bigint[])');
  expect(source('repair/extractor-facts.ts')).not.toContain('UPDATE facts SET expired_at=NULL, row_num=$3');
  expect(source('repair/fact-claim-dates.ts')).not.toContain('jsonb_to_recordset($2::text::jsonb)');
  expect(source('repair/url-clone-fences.ts')).not.toContain('UPDATE facts SET row_num = NULL, source_markdown_slug = NULL WHERE source_id = $1');
  expect(source('repair/take-supersession.ts')).not.toContain('UPDATE takes SET superseded_by = $3 WHERE page_id = $1 AND row_num = $2');
>>>>>>> vorflux/part7a-c
});
