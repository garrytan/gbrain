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
});
