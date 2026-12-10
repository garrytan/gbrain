/**
 * Caller-output capture for the Exact-21 7.1 reconcile trio: the callers in
 * facts/reconcile-watermark.ts must reach the typed member with the exact
 * master argument vector and return its result unchanged. Cross-engine byte
 * identity of the members themselves is proven by test/engine-parity/part7-exact21.test.ts.
 */
import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as reconcile from '../src/core/facts/reconcile-watermark.ts';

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
