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
  const typed: unknown[][] = [];
  const engine = maintenanceFake({ linkSupersededFact: (async (...args: unknown[]) => { typed.push(args); }) as never });
  await expireSuperseded(engine, 5, 7);
  expect(typed).toEqual([[5, 7]]); // (oldId, newId); the member's own SQL binds [newId, oldId] (pinned)
});

test('recordFactWithdrawal reaches expireFactsByWithdrawal with the master argument vector', async () => {
  const typed: unknown[][] = [];
  const row = { visibility: 'world', fact: 'the claim', fact_hash: 'fh', subject: 'people/alice', expired: false };
  const engine = {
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
  const tx = {
    readTransactionSettings: async () => ['', '', '', '', ''],
    applyTransactionSettings: async () => {},
    // classifyPurgedPageFacts' candidate read: one evidenced row (a recorded page purge, no exclusions).
    executeRaw: async () => [{ id: 5, source_id: 'src', slug: 'notes/a', fact: 'x', context: null, entity_slug: 'e', visibility: 'world', source: 's', withdrawn: false, superseded: false, referenced: false, open_loop: false, purged: true }],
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
    replaceVersionChangeReasons: async (...args: unknown[]) => { typed.push(args); return [9]; },
  } as never;
  const result = await clearBatch(tx, batch, [{ id: 9, text: 'leak' }]);
  expect(typed).toEqual([['src', [{ id: 9, text: 'leak' }].map(({ id, text }) => ({ id, reason: text })), '[purged]']]);
  expect(result).toEqual({ cleared: [9], changed: [10] });
});
