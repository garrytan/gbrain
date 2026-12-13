import { expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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
import { listWithdrawalSlugs } from '../src/core/engine-sql/facts-purge.ts';
import { listPurgedPageFactCandidates } from '../src/core/engine-sql/part7b-7375-p.ts';
import { lockSourceRow } from '../src/core/engine-sql/sources.ts';
/**
 * Caller-output capture for the Exact-21 7.1 reconcile trio: the callers in
 * facts/reconcile-watermark.ts must reach the typed member with the exact
 * master argument vector and return its result unchanged. Cross-engine byte
 * identity of the members themselves is proven by test/engine-parity/part7-exact21.test.ts.
 */

const hash = (value: unknown) => createHash('sha256').update(Buffer.from(JSON.stringify(value))).digest('hex');

/**
 * Caller-output capture for the Exact-21 7.1 reconcile trio: the callers in
 * facts/reconcile-watermark.ts must reach the typed member with the exact
 * master argument vector and return its result unchanged. Cross-engine byte
 * identity of the members themselves is proven by test/engine-parity/part7-exact21.test.ts.
 */


/**
 * Caller-output capture for the Exact-21 members: the 7.1 reconcile trio's callers in
 * facts/reconcile-watermark.ts, then the 7.2+7.3 callers (facts/write-single.ts's supersede link,
 * facts/withdrawal.ts's expiry, facts/purge-reasons.ts's two Git-effect redactions,
 * repair/purged-page-facts.ts's apply pair and repair/purged-change-reasons.ts's replacement). Each
 * must reach the typed member with the exact master argument vector and return its result unchanged.
 * Cross-engine byte identity of the members themselves is proven by test/engine-parity/part7-exact21.test.ts.
 */


/**
 * Caller-output capture for the Exact-21 7.1 reconcile trio: the callers in
 * facts/reconcile-watermark.ts must reach the typed member with the exact
 * master argument vector and return its result unchanged. Cross-engine byte
 * identity of the members themselves is proven by test/engine-parity/part7-exact21.test.ts.
 */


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
test('expireGonePageFacts delegates to the typed member with the paired source id and slug vectors', async () => {
  const typed: unknown[][] = [];
  const engine = { expireFactsOfGonePages: async (...args: unknown[]) => { typed.push(args); } } as never;
  await gonePageFacts.expireGonePageFacts(engine, [{ source_id: 's1', slug: 'notes/a' }, { source_id: 's2', slug: 'notes/b' }]);
  await gonePageFacts.expireGonePageFacts(engine, []); // no gone pages: the caller sends nothing
  expect(typed).toEqual([[['s1', 's2'], ['notes/a', 'notes/b']]]);
});
test('holdingHome reaches heldEntityPageDeleted with the master argument vector', async () => {
  const typed: unknown[][] = [];
  const engine = {
    kind: 'pglite',
    getWorktreeBinding: async () => ({ canonical_git: true }),
    getConfig: async () => 'true', // write-through on
    heldEntityPageDeleted: async (...args: unknown[]) => { typed.push(args); return true; },
  } as never;
  expect(await heldMove.holdingHome(engine, 'synthetic-source', 'people/example')).toBeNull(); // deleted page: its facts are not held
  expect(typed).toEqual([['synthetic-source', 'people/example']]);
});
test('heldFactTarget reaches heldTargetPageLive with the master argument vector', async () => {
  const typed: unknown[][] = [];
  const engine = { heldTargetPageLive: async (...args: unknown[]) => { typed.push(args); return true; } } as never;
  expect(await heldMove.heldFactTarget(engine, 'synthetic-source', 'people/example')).toEqual({ slug: 'people/example' });
  expect(typed).toEqual([['synthetic-source', 'people/example']]);
});
test('moveRuledSharedHeld reaches heldMoveDue with the master argument vector and moves nothing when not due', async () => {
  const typed: unknown[][] = [];
  const engine = { kind: 'pglite', getConfig: async () => undefined, heldMoveDue: async (...args: unknown[]) => { typed.push(args); return false; } } as never;
  expect(await heldMove.moveRuledSharedHeld(engine, 'synthetic-source')).toBeNull();
  expect(typed).toEqual([['synthetic-source']]);
});
test('writeAgentWriteback takes the typed advisory lock with the master key and writes through one transaction', async () => {
  const locked: unknown[][] = [];
  const written: Array<{ key: unknown; value: unknown }> = [];
  const engine = {
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(engine),
    lockAgentWritebackSetting: async (...args: unknown[]) => { locked.push(args); },
    getConfig: async () => null,
    setConfig: async (key: unknown, value: unknown) => { written.push({ key, value }); },
    executeRaw: async () => [], // the audit row's insert
  } as never;
  const { previous } = await writeback.writeAgentWriteback(engine, 'off', { actor: 'owner', client_id: null, transport: 'http' });
  expect(previous).toBeNull();
  expect(locked).toEqual([['memory.agent_writeback']]);
  expect(written).toEqual([{ key: 'memory.agent_writeback', value: 'off' }]);
});
test('expireSuperseded reaches linkSupersededFact with the master argument vector inside its maintenance transaction', async () => {
  const typed: unknown[][] = [];
  const replacementReads: unknown[][] = [];
  const factReads: unknown[][] = [];
  const factRow = { id: '5', source_id: 'default', entity_slug: 'people/alice', row_num: null, source_markdown_slug: null, expired_at: null, visibility: 'world' };
  const tx = {
    readTransactionSettings: async () => ['', '', '', '', ''],
    applyTransactionSettings: async () => {},
    executeRaw: async (sql: string) => (sql.includes('UPDATE facts SET valid_until') ? [{ id: '5' }] : []),
    linkSupersededFact: (async (...args: unknown[]) => { typed.push(args); }) as never,
  };
  const engine = {
    // The fence strike's replacement read is the typed member readSupersessionReplacement now; master ran it as a raw read binding [newId, oldId].
    readSupersessionReplacement: async (...args: unknown[]) => { replacementReads.push(args); return null; },
    // forgetFactInFence's own raw read of the old fact, plus the coordinated-write brain check; any other raw read fails the test.
    executeRaw: async (sql: string, params?: unknown[]) => {
      if (sql.includes('persistence_brain')) return [{ brain_id: 'synthetic', enabled: false }];
      if (!sql.includes('FROM facts WHERE id = $1')) throw new Error(`unexpected raw read: ${sql.slice(0, 60)}`);
      factReads.push(params ?? []);
      return [factRow];
    },
    transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
  } as never;
  // Both bookkeeping steps are best-effort and only log a failure, so the test fails on any such log.
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(await expireSuperseded(engine, 5, 7)).toBe(true);
    expect(warn.mock.calls.map(call => String(call[0])).filter(line => line.includes('FACTS_SUPERSEDE_BOOKKEEPING_FAILED'))).toEqual([]);
  } finally {
    warn.mockRestore();
  }
  expect(typed).toEqual([[5, 7]]); // (oldId, newId); the member's own SQL binds [newId, oldId] (pinned)
  expect(replacementReads).toEqual([[7, 5]]); // master's raw replacement read bound [newId, oldId]
  expect(factReads).toEqual([[5]]);
});
test('recordFactWithdrawal reaches expireFactsByWithdrawal with the master argument vector', async () => {
  const typed: unknown[][] = [];
  const row = { visibility: 'world', fact: 'the claim', fact_hash: 'fh', subject: 'people/alice', expired: false };
  const engine = {
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      const executeRaw = async (text: string) => {
        if (!silence(text)) throw new Error(`unexpected raw read: ${text.slice(0, 60)}`);
        if (text.includes('AS fact_hash')) return [row];
        if (text.includes('FOR UPDATE')) return [row];
        if (text.includes('FROM fact_withdrawals')) return [{ '?column?': 1 }];
        return [];
      };
      return fn({
        readTransactionSettings: async () => ['', '', '', '', ''],
        applyTransactionSettings: async () => {},
        executeRaw,
        // The withdrawal stream read is a member now; it runs its engine-sql statement over this executeRaw.
        listWithdrawalSlugs: (sourceId: string, visibility: string, factHash: string, subject: string) =>
          listWithdrawalSlugs(executeRaw as never, sourceId, visibility, factHash, subject),
        expireFactsByWithdrawal: async (...args: unknown[]) => { typed.push(args); return []; },
      });
    },
  } as never;
  await recordFactWithdrawal(engine, 1, 'src', false, { publication: { withdrawnAt: '2026-01-01T00:00:00.000Z', expectedSlugs: [] }, semanticReview: false });
  expect(typed).toEqual([['src', 'world', 'the claim', 'people/alice']]);
});
test('redactGitEffectReasons and stripPageGitNotes reach setPurgeEffectData with the effect id and the redacted data', async () => {
  const typed: unknown[][] = [];
  const tx = {
    executeRaw: async () => [{
      id: '11', state: 'queued', request_id: 'r1',
      data: { slug: 'notes/a', commit_line: 'gbrain-reason: leaked claim', commit_trailers: ['gbrain-reason: leaked claim'] },
    }],
    setPurgeEffectData: async (...args: unknown[]) => { typed.push(args); },
  } as never;
  expect(await redactGitEffectReasons(tx, 'src', 'leaked claim')).toBe(1);
  // A carrying trailer is dropped, not rewritten: the redacted data keeps only what survives.
  expect(typed).toEqual([['11', { slug: 'notes/a', commit_line: '[purged]' }]]);

  const stripped: unknown[][] = [];
  const stripTx = {
    executeRaw: async () => [{ id: '13', state: 'queued', request_id: 'r2', data: { slug: 'notes/a', commit_line: 'c', commit_trailers: ['t'] } }],
    setPurgeEffectData: async (...args: unknown[]) => { stripped.push(args); },
  } as never;
  expect(await stripPageGitNotes(stripTx, 'src', 'notes/a')).toBe(1);
  expect(stripped).toEqual([['13', { slug: 'notes/a' }]]);
});
test('expireBatch reaches lockApprovedFacts then expireApprovedFacts with the master argument vectors', async () => {
  const lock: unknown[][] = [];
  const expire: unknown[][] = [];
  // classifyPurgedPageFacts' candidate read: one evidenced row (a recorded page purge, no exclusions).
  const executeRaw = async () => [{ id: 5, source_id: 'src', slug: 'notes/a', fact: 'x', context: null, entity_slug: 'e', visibility: 'world', source: 's', withdrawn: false, superseded: false, referenced: false, open_loop: false, purged: true }];
  const tx = {
    readTransactionSettings: async () => ['', '', '', '', ''],
    applyTransactionSettings: async () => {},
    executeRaw,
    // That candidate read is a member now; it runs its engine-sql statement over this executeRaw.
    listPurgedPageFactCandidates: (sourceIds: string[], ids: number[] | null) => listPurgedPageFactCandidates(executeRaw as never, sourceIds, ids),
    lockApprovedFacts: async (...args: unknown[]) => { lock.push(args); },
    expireApprovedFacts: async (...args: unknown[]) => { expire.push(args); return [5]; },
  } as never;
  const [classified] = await classifyPurgedPageFacts(tx, ['src'], { ids: [5] });
  const batch = { source_id: 'src', include_ambiguous: false, scope: ['src'], facts: [classified] };
  const result = await expireBatch(tx, batch);
  expect(lock).toEqual([['src', [5]]]);
  expect(expire).toEqual([['src', [5]]]);
  expect(result).toEqual({ expired: [5], changed: [] });
});
test('clearBatch reaches replaceVersionChangeReasons with the master argument vector and keeps the unapproved ids changed', async () => {
  const typed: unknown[][] = [];
  const batch = { source_id: 'src', include_ambiguous: false, scope: ['src'], rows: [{ id: 9, source_id: 'src', slug: 'notes/a', class: 'evidenced' as const }, { id: 10, source_id: 'src', slug: 'notes/a', class: 'evidenced' as const }] };
  const tx = {
    readTransactionSettings: async () => ['', '', '', '', ''],
    applyTransactionSettings: async () => {},
    executeRaw: async () => [],
    // The source row lock is a member now; it runs its engine-sql statement over this executeRaw.
    lockSourceRow(sourceId: string) { return lockSourceRow(this as never, sourceId); },
    replaceVersionChangeReasons: async (...args: unknown[]) => { typed.push(args); return [9]; },
  } as never;
  const result = await clearBatch(tx, batch, [{ id: 9, text: 'leak' }]);
  expect(typed).toEqual([['src', [{ id: 9, text: 'leak' }].map(({ id, text }) => ({ id, reason: text })), '[purged]']]);
  expect(result).toEqual({ cleared: [9], changed: [10] });
});

// test-reads-source-ok[structural]: the 7.4/7.5 master callers' argument vectors are pinned as source text; the pin fails if a caller stops reaching its typed member with the exact vector.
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
});
