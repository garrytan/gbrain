/**
 * A remote write's "superseded by #N" link follows the caller's row when the hidden-row merge renumbers it.
 *
 * 1. Protects: a remote put_page sees only a page's world fact rows, so the next number it picks for a new row can be
 *    a privacy-hidden row's number. restoreHiddenFactRows keeps the hidden row at that number and moves the caller's
 *    row to a fresh one; a caller row struck as `superseded by #N` (N being the caller's moved row) must now name the
 *    new number, in both `supersededBy` and the context cell, so the stored fence links the old claim to its
 *    replacement and not to the hidden row. Links to rows that did not move, and the hidden rows' own links, stay.
 * 2. Fails when: the merge renumbers a colliding row and leaves the links that name its old number, so the stored
 *    page reads "Lives in Tokyo — superseded by #3" with #3 the private row the caller never saw.
 * 3. Existing coverage: import-hidden-rows-gst3170 and import-hidden-fact-restore-6545 pin the restore and the
 *    renumber counts; nothing reads the links of a renumbered row.
 * 4. Real seams: the pure merge, and a remote put_page on a managed brain (no provider calls).
 */
import { describe, expect, test } from 'bun:test';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END, parseFactsFence, restoreHiddenFactRows } from '../src/core/facts-fence.ts';
import { operations } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { managedBrain } from './helpers/managed-brain.ts';

const SLUG = 'people/alice-example';
const HEAD = '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|';
const row = (n: number, claim: string, visibility: string, context = '') => `| ${n} | ${claim} | fact | 1.0 | ${visibility} | medium | | | test | ${context} |`;
const fence = (rows: string[]) => `${FACTS_FENCE_BEGIN}\n${HEAD}\n${rows.join('\n')}\n${FACTS_FENCE_END}`;
const page = (rows: string[]) => `---\ntype: person\ntitle: Alice Example\n---\n\n# Alice Example\n\nBody.\n\n## Facts\n\n${fence(rows)}\n`;
const links = (facts: ReturnType<typeof parseFactsFence>['facts']) =>
  facts.map(f => ({ row: f.rowNum, claim: f.claim, supersededBy: f.supersededBy ?? null, context: f.context ?? '' }));

const STORED = [row(1, 'Lives in Tokyo', 'world'), row(2, 'Likes tea', 'world'), row(3, 'Secret example', 'private'), row(4, 'Old secret', 'private', '')];
// The caller sees rows 1 and 2, adds two rows at 3 and 4 (both hidden numbers), and strikes row 1 and its own row 3.
const WRITE = [row(1, '~~Lives in Tokyo~~', 'world', 'superseded by #3'), row(2, '~~Likes tea~~', 'world', 'moved on; superseded by #4'),
  row(3, '~~Lives in Paris~~', 'world', 'superseded by #4'), row(4, 'Lives in Rome', 'world')];

describe('a renumbered caller row keeps its supersede links', () => {
  test('restoreHiddenFactRows moves "superseded by #N" with the renumbered row', () => {
    const merge = restoreHiddenFactRows(parseFactsFence(fence(WRITE)), parseFactsFence(fence(STORED)))!;
    expect(merge.renumbered).toEqual([{ from: 3, to: 5 }, { from: 4, to: 6 }]);
    expect(links(merge.merged)).toEqual([
      { row: 1, claim: 'Lives in Tokyo', supersededBy: 5, context: 'superseded by #5' },
      { row: 2, claim: 'Likes tea', supersededBy: 6, context: 'moved on; superseded by #6' },
      { row: 3, claim: 'Secret example', supersededBy: null, context: '' },
      { row: 4, claim: 'Old secret', supersededBy: null, context: '' },
      { row: 5, claim: 'Lives in Paris', supersededBy: 6, context: 'superseded by #6' },
      { row: 6, claim: 'Lives in Rome', supersededBy: null, context: '' },
    ]);
  });

  test('a link to a row that did not move is unchanged', () => {
    const merge = restoreHiddenFactRows(
      parseFactsFence(fence([row(1, '~~Lives in Tokyo~~', 'world', 'superseded by #2'), row(2, 'Lives in Paris', 'world'), row(3, 'New example', 'world')])),
      parseFactsFence(fence([row(1, 'Lives in Tokyo', 'world'), row(2, 'Lives in Paris', 'world'), row(3, 'Secret example', 'private')])))!;
    expect(merge.renumbered).toEqual([{ from: 3, to: 4 }]);
    expect(links(merge.merged).find(f => f.row === 1)).toEqual({ row: 1, claim: 'Lives in Tokyo', supersededBy: 2, context: 'superseded by #2' });
  });

  test('a link already stored keeps naming the hidden row it was written against', () => {
    const merge = restoreHiddenFactRows(
      parseFactsFence(fence([row(1, '~~Lives in Tokyo~~', 'world', 'superseded by #2'), row(2, 'Likes tea', 'world')])),
      parseFactsFence(fence([row(1, '~~Lives in Tokyo~~', 'world', 'superseded by #2'), row(2, 'Lives in Paris', 'private')])))!;
    expect(merge.renumbered).toEqual([{ from: 2, to: 3 }]);
    expect(links(merge.merged)).toEqual([
      { row: 1, claim: 'Lives in Tokyo', supersededBy: 2, context: 'superseded by #2' },
      { row: 2, claim: 'Lives in Paris', supersededBy: null, context: '' },
      { row: 3, claim: 'Likes tea', supersededBy: null, context: '' },
    ]);
  });

  test('a remote put_page stores the struck row linked to the caller\'s renumbered row, not the hidden one', async () => {
    const op = (name: string) => operations.find(o => o.name === name)!;
    await managedBrain(async ({ engine, ctx }) => {
      const put = async (c: OperationContext, content: string) => {
        const current = await engine.readPageSnapshot(SLUG, { sourceId: 'default' });
        return op('put_page').handler(c, { slug: SLUG, content, ...(current ? { expected_revision: current.revision } : {}) });
      };
      await put(ctx, page([row(1, 'Lives in Tokyo', 'world'), row(2, 'Likes tea', 'world'), row(3, 'Secret example', 'private')]));
      await put({ ...ctx, remote: true } as OperationContext,
        page([row(1, '~~Lives in Tokyo~~', 'world', 'superseded by #3'), row(2, 'Likes tea', 'world'), row(3, 'Lives in Paris', 'world')]));
      const stored = links(parseFactsFence((await engine.getPage(SLUG, { sourceId: 'default' }))!.compiled_truth).facts);
      expect(stored).toEqual([
        { row: 1, claim: 'Lives in Tokyo', supersededBy: 4, context: 'superseded by #4' },
        { row: 2, claim: 'Likes tea', supersededBy: null, context: '' },
        { row: 3, claim: 'Secret example', supersededBy: null, context: '' },
        { row: 4, claim: 'Lives in Paris', supersededBy: null, context: '' },
      ]);
    });
  }, 120_000);
});
