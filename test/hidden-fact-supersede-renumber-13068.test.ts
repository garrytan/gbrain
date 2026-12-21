/**
 * Issue #13068 (#2044 privacy boundary): rewrite incoming `superseded by #N` links
 * when `restoreHiddenFactRows` renumbers colliding incoming fact rows off privacy-hidden
 * row numbers, while preserving genuinely pre-existing stored links keyed by `(rowNum, claim)`.
 *
 * Authoring gate:
 * 1. Protects:
 *    - Incoming `superseded by #N` links targeting a colliding incoming row renumbered
 *      off a privacy-hidden (or held) row number are rewritten to the new row number
 *      consistently with `parseSupersededByFromContext`, leaving the restored hidden
 *      row untouched.
 *    - A replaced claim at an existing row number with a new colliding superseder
 *      rewrites cleanly because stored-link preservation matches `(rowNum, claim)`
 *      identity, not `rowNum` alone.
 *    - Genuinely pre-existing stored `superseded by #N` links on the same
 *      `(rowNum, claim)` stay intact when an unrelated colliding incoming row is
 *      renumbered.
 *    - Underlying stored DB state (`facts.superseded_by` and persisted `## Facts`
 *      fence on disk and in `pages`) stays accurate across remote `put_page`,
 *      `runExtractFacts`, and `prepareReconcileResult` on both PGLite and Postgres 16,
 *      with zero unauthorized disclosure of hidden private rows on remote reads.
 * 2. Fails when: `restoreHiddenFactRows` renumbers colliding incoming rows without
 *    rewriting incoming `superseded by #N` links, or guards stored links by `rowNum`
 *    alone instead of `(rowNum, claim)`, or mutates genuinely pre-existing links.
 * 3. Existing coverage did not test colliding incoming rows referenced by
 *    `superseded by #N` across `restoreHiddenFactRows`, managed remote `put_page`,
 *    `extract_facts`, or `prepareReconcileResult`.
 * 4. Needs no production seams beyond existing exported APIs.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import {
  FACTS_FENCE_BEGIN,
  FACTS_FENCE_END,
  parseFactsFence,
  renderFactsTable,
  restoreHiddenFactRows,
  type ParsedFact,
} from '../src/core/facts-fence.ts';
import { parseMarkdown } from '../src/core/markdown.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { reconcileCanonical } from '../src/core/persistence/reconcile-merge.ts';
import { prepareReconcileResult } from '../src/core/persistence/reconcile-prepare.ts';
import type { ReconcileState } from '../src/core/persistence/reconcile-state.ts';
import { managedBrain, type ManagedBrain } from './helpers/managed-brain.ts';
import { persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const fact = (rowNum: number, claim: string, overrides: Partial<ParsedFact> = {}): ParsedFact => ({
  rowNum,
  claim,
  kind: 'fact',
  confidence: 1,
  visibility: 'world',
  notability: 'medium',
  validFrom: '2026-01-01',
  source: 'notes',
  active: true,
  ...overrides,
});

const parseTable = (rows: ParsedFact[]) => parseFactsFence(renderFactsTable(rows));

const pageDoc = (title: string, rows: ParsedFact[], opts: { timelineFence?: boolean } = {}): string => {
  const table = renderFactsTable(rows);
  if (opts.timelineFence) {
    return `---
type: person
title: ${title}
---

# ${title}

Body prose.

<!-- timeline -->

## Facts

${table}
`;
  }
  return `---
type: person
title: ${title}
---

# ${title}

Body prose.

## Facts

${table}
`;
};

const putPage = operationsByName.put_page!;
const getPage = operationsByName.get_page!;

async function putWithRevision(ctx: OperationContext, slug: string, content: string): Promise<void> {
  const snap = await ctx.engine.readPageSnapshot(slug, { sourceId: 'default' });
  await putPage.handler(ctx, {
    slug,
    content,
    ...(snap ? { expected_revision: snap.revision } : {}),
  });
}

interface StoredFactRow {
  id: number | string;
  row_num: number | string;
  fact: string;
  visibility: string;
  context: string | null;
  expired_at: Date | string | null;
  superseded_by: number | string | null;
}

async function readPositionedFacts(brain: ManagedBrain, slug: string): Promise<Map<number, StoredFactRow>> {
  const rows = await brain.engine.executeRaw<StoredFactRow>(
    `SELECT id, row_num, fact, visibility, context, expired_at, superseded_by
       FROM facts
      WHERE source_id = 'default'
        AND source_markdown_slug = $1
        AND row_num IS NOT NULL
      ORDER BY row_num`,
    [slug],
  );
  return new Map(rows.map(r => [Number(r.row_num), r]));
}

// ─────────────────────────────────────────────────────────────────
// Pure unit tests on restoreHiddenFactRows
// ─────────────────────────────────────────────────────────────────

describe('restoreHiddenFactRows — colliding superseded-by rewrite (#13068)', () => {
  test('(a) renumbering colliding incoming #3 -> #4 rewrites incoming #1 superseded by #3 -> #4 without touching hidden #3', () => {
    const existing = parseTable([
      fact(1, 'Alice works at Acme Example'),
      fact(2, 'Alice lives in Austin'),
      fact(3, 'Private board note for Alice', { visibility: 'private' }),
    ]);
    const incoming = parseTable([
      fact(1, 'Alice works at Acme Example', { active: false, context: 'superseded by #3', supersededBy: 3 }),
      fact(2, 'Alice lives in Austin'),
      fact(3, 'Alice joined Beta Example'),
    ]);
    const incomingSnapshot = structuredClone(incoming.facts);
    const existingSnapshot = structuredClone(existing.facts);

    const result = restoreHiddenFactRows(incoming, existing);
    expect(result).not.toBeNull();
    expect(result!.renumbered).toEqual([{ from: 3, to: 4 }]);
    expect(result!.restored.map(f => [f.rowNum, f.claim, f.visibility])).toEqual([
      [3, 'Private board note for Alice', 'private'],
    ]);

    const byRow = new Map(result!.merged.map(f => [f.rowNum, f]));
    expect(byRow.get(1)).toMatchObject({
      rowNum: 1,
      claim: 'Alice works at Acme Example',
      active: false,
      supersededBy: 4,
      context: 'superseded by #4',
    });
    expect(byRow.get(3)).toMatchObject({
      rowNum: 3,
      claim: 'Private board note for Alice',
      visibility: 'private',
      active: true,
    });
    expect(byRow.get(4)).toMatchObject({
      rowNum: 4,
      claim: 'Alice joined Beta Example',
      visibility: 'world',
      active: true,
    });

    // Round-trip through renderFactsTable -> parseFactsFence preserves the rewritten link.
    const reparsed = parseFactsFence(renderFactsTable(result!.merged));
    expect(reparsed.warnings).toEqual([]);
    expect(reparsed.facts.find(f => f.rowNum === 1)).toMatchObject({
      active: false,
      supersededBy: 4,
      context: 'superseded by #4',
    });

    // Pure and side-effect-free: caller inputs are never mutated.
    expect(incoming.facts).toEqual(incomingSnapshot);
    expect(existing.facts).toEqual(existingSnapshot);
  });

  test('(b) replaced claim at existing row #1 with colliding superseder #3 rewrites to #4 under (rowNum, claim) guard', () => {
    const existing = parseTable([
      fact(1, 'Old public claim A', { active: false, context: 'superseded by #3', supersededBy: 3 }),
      fact(2, 'Unchanged world claim'),
      fact(3, 'Private superseder for A', { visibility: 'private' }),
    ]);
    const incoming = parseTable([
      fact(1, 'Replaced claim B', { active: false, context: 'superseded by #3', supersededBy: 3 }),
      fact(2, 'Unchanged world claim'),
      fact(3, 'New world superseder for B'),
    ]);

    const result = restoreHiddenFactRows(incoming, existing);
    expect(result).not.toBeNull();
    expect(result!.renumbered).toEqual([{ from: 3, to: 4 }]);
    const byRow = new Map(result!.merged.map(f => [f.rowNum, f]));
    expect(byRow.get(1)).toMatchObject({
      rowNum: 1,
      claim: 'Replaced claim B',
      active: false,
      supersededBy: 4,
      context: 'superseded by #4',
    });
    expect(byRow.get(3)).toMatchObject({
      rowNum: 3,
      claim: 'Private superseder for A',
      visibility: 'private',
    });
    expect(byRow.get(4)).toMatchObject({
      rowNum: 4,
      claim: 'New world superseder for B',
      visibility: 'world',
    });
  });

  test('(c) negative control: genuinely pre-existing stored superseded by #3 on same (rowNum, claim) stays intact', () => {
    const existing = parseTable([
      fact(1, 'Old public claim A', { active: false, context: 'superseded by #3', supersededBy: 3 }),
      fact(2, 'Unchanged world claim'),
      fact(3, 'Private superseder for A', { visibility: 'private' }),
    ]);
    const incoming = parseTable([
      fact(1, 'Old public claim A', { active: false, context: 'superseded by #3', supersededBy: 3 }),
      fact(2, 'Unchanged world claim'),
      fact(3, 'Unrelated newly added world fact'),
    ]);

    const result = restoreHiddenFactRows(incoming, existing);
    expect(result).not.toBeNull();
    expect(result!.renumbered).toEqual([{ from: 3, to: 4 }]);
    const byRow = new Map(result!.merged.map(f => [f.rowNum, f]));
    expect(byRow.get(1)).toMatchObject({
      rowNum: 1,
      claim: 'Old public claim A',
      active: false,
      supersededBy: 3,
      context: 'superseded by #3',
    });
    expect(byRow.get(3)).toMatchObject({
      rowNum: 3,
      claim: 'Private superseder for A',
      visibility: 'private',
    });
    expect(byRow.get(4)).toMatchObject({
      rowNum: 4,
      claim: 'Unrelated newly added world fact',
      visibility: 'world',
    });
  });

  test('changing an existing struck row from superseded by #2 to colliding #3 rewrites #3 -> #4', () => {
    const existing = parseTable([
      fact(1, 'Original claim', { active: false, context: 'superseded by #2', supersededBy: 2 }),
      fact(2, 'Intermediate claim'),
      fact(3, 'Private hidden row', { visibility: 'private' }),
    ]);
    const incoming = parseTable([
      fact(1, 'Original claim', { active: false, context: 'superseded by #3', supersededBy: 3 }),
      fact(2, 'Intermediate claim'),
      fact(3, 'Updated superseder claim'),
    ]);

    const result = restoreHiddenFactRows(incoming, existing);
    expect(result).not.toBeNull();
    expect(result!.merged.find(f => f.rowNum === 1)).toMatchObject({
      supersededBy: 4,
      context: 'superseded by #4',
    });
  });

  test('parseSupersededByFromContext parity: case-insensitive prefix, leading zeros, surrounding context, active prose, and #0/#30 safety', () => {
    const existing = parseTable([
      fact(1, 'Case and trailing note'),
      fact(2, 'Leading zero and surrounding note'),
      fact(3, 'Hidden secret row', { visibility: 'private' }),
      fact(4, 'Active row mentioning superseded phrase'),
      fact(5, 'Target 30 stays 30'),
      fact(6, 'First match wins over later mention'),
      fact(7, 'Zero target is ignored like parser'),
      fact(30, 'Row thirty'),
    ]);
    const incoming = parseTable([
      fact(1, 'Case and trailing note', { active: false, context: 'Superseded By #3 | from review call' }),
      fact(2, 'Leading zero and surrounding note', { active: false, context: 'call log | SUPERSEDED BY #03 | verified' }),
      fact(3, 'Colliding world replacement'),
      fact(4, 'Active row mentioning superseded phrase', { active: true, context: 'draft note: superseded by #3 in scratchpad' }),
      fact(5, 'Target 30 stays 30', { active: false, context: 'superseded by #30' }),
      fact(6, 'First match wins over later mention', { active: false, context: 'superseded by #30 | note: superseded by #3' }),
      fact(7, 'Zero target is ignored like parser', { active: false, context: 'superseded by #0 | superseded by #3' }),
      fact(30, 'Row thirty'),
    ]);

    const result = restoreHiddenFactRows(incoming, existing);
    expect(result).not.toBeNull();
    expect(result!.renumbered).toEqual([{ from: 3, to: 31 }]);
    const byRow = new Map(result!.merged.map(f => [f.rowNum, f]));

    expect(byRow.get(1)).toMatchObject({ supersededBy: 31, context: 'Superseded By #31 | from review call' });
    expect(byRow.get(2)).toMatchObject({ supersededBy: 31, context: 'call log | SUPERSEDED BY #31 | verified' });
    expect(byRow.get(4)).toMatchObject({ active: true, supersededBy: undefined, context: 'draft note: superseded by #3 in scratchpad' });
    expect(byRow.get(5)).toMatchObject({ supersededBy: 30, context: 'superseded by #30' });
    expect(byRow.get(6)).toMatchObject({ supersededBy: 30, context: 'superseded by #30 | note: superseded by #3' });
    expect(byRow.get(7)).toMatchObject({ supersededBy: undefined, context: 'superseded by #0 | superseded by #3' });
  });

  test('chained collisions and colliding self-reference rewrite cleanly without pointing at restored private rows', () => {
    const existing = parseTable([
      fact(1, 'Private old secret', { visibility: 'private', active: false, context: 'superseded by #3', supersededBy: 3 }),
      fact(2, 'Private middle secret', { visibility: 'private' }),
      fact(3, 'Private latest secret', { visibility: 'private' }),
      fact(4, 'Private row four', { visibility: 'private' }),
    ]);
    const incoming = parseTable([
      fact(1, 'World chain start', { active: false, context: 'superseded by #2', supersededBy: 2 }),
      fact(2, 'World chain mid', { active: false, context: 'superseded by #3', supersededBy: 3 }),
      fact(3, 'World chain end'),
      fact(4, 'World broken self-ref', { active: false, context: 'superseded by #4', supersededBy: 4 }),
    ]);

    const result = restoreHiddenFactRows(incoming, existing);
    expect(result).not.toBeNull();
    expect(result!.renumbered).toEqual([
      { from: 1, to: 5 },
      { from: 2, to: 6 },
      { from: 3, to: 7 },
      { from: 4, to: 8 },
    ]);
    const byRow = new Map(result!.merged.map(f => [f.rowNum, f]));
    // Restored private chain stays completely untouched.
    expect(byRow.get(1)).toMatchObject({ claim: 'Private old secret', visibility: 'private', supersededBy: 3, context: 'superseded by #3' });
    expect(byRow.get(2)).toMatchObject({ claim: 'Private middle secret', visibility: 'private' });
    expect(byRow.get(3)).toMatchObject({ claim: 'Private latest secret', visibility: 'private' });
    expect(byRow.get(4)).toMatchObject({ claim: 'Private row four', visibility: 'private' });
    // Incoming colliding chain rewrites 1->5->6->7 and colliding self-ref 4->8 stays self-ref #8->#8.
    expect(byRow.get(5)).toMatchObject({ claim: 'World chain start', supersededBy: 6, context: 'superseded by #6' });
    expect(byRow.get(6)).toMatchObject({ claim: 'World chain mid', supersededBy: 7, context: 'superseded by #7' });
    expect(byRow.get(7)).toMatchObject({ claim: 'World chain end', active: true });
    expect(byRow.get(8)).toMatchObject({ claim: 'World broken self-ref', supersededBy: 8, context: 'superseded by #8' });
  });

  test('held world rows: colliding held #3 rewrites incoming #1 link, while heldAsStored #1 preserves its stored link', () => {
    const existing = parseTable([
      fact(1, 'Held claim one', { visibility: 'world', active: false, context: 'superseded by #3', supersededBy: 3 }),
      fact(2, 'Visible world row'),
      fact(3, 'Held claim three', { visibility: 'world' }),
    ]);
    const incoming = parseTable([
      fact(1, 'Held claim one', { visibility: 'private', active: false, context: 'superseded by #3', supersededBy: 3 }),
      fact(2, 'Visible world row', { active: false, context: 'superseded by #3', supersededBy: 3 }),
      fact(3, 'New colliding world row'),
    ]);

    const result = restoreHiddenFactRows(incoming, existing, new Set([1, 3]));
    expect(result).not.toBeNull();
    expect(result!.renumbered).toEqual([{ from: 3, to: 4 }]);
    const byRow = new Map(result!.merged.map(f => [f.rowNum, f]));
    // Row 1 is heldAsStored (stored cells kept with narrowed visibility) -> stays pointing at held #3.
    expect(byRow.get(1)).toMatchObject({ claim: 'Held claim one', visibility: 'private', supersededBy: 3, context: 'superseded by #3' });
    // Row 2 newly superseded by colliding #3 -> rewritten to #4.
    expect(byRow.get(2)).toMatchObject({ claim: 'Visible world row', supersededBy: 4, context: 'superseded by #4' });
    expect(byRow.get(3)).toMatchObject({ claim: 'Held claim three', visibility: 'world' });
    expect(byRow.get(4)).toMatchObject({ claim: 'New colliding world row', visibility: 'world' });
  });

  test('manually constructed ParsedFact without pre-populated supersededBy still rewrites context and supersededBy', () => {
    const existing = {
      facts: [
        fact(1, 'Claim one'),
        fact(2, 'Private row two', { visibility: 'private' }),
      ],
      warnings: [],
    };
    const incoming = {
      facts: [
        fact(1, 'Claim one', { active: false, context: 'superseded by #2' }),
        fact(2, 'Replacement claim'),
      ],
      warnings: [],
    };

    const result = restoreHiddenFactRows(incoming, existing);
    expect(result).not.toBeNull();
    expect(result!.merged.find(f => f.rowNum === 1)).toMatchObject({
      supersededBy: 3,
      context: 'superseded by #3',
    });
  });
});

// ─────────────────────────────────────────────────────────────────
// Dual-engine managed brain + reconcile-prepare integration tests
// ─────────────────────────────────────────────────────────────────

for (const backend of testBackends()) {
  describe(`hidden-row supersession renumbering end to end (#13068, ${backend})`, () => {
    let pgTemplate: Awaited<ReturnType<typeof persistencePostgresTemplate>> | undefined;

    beforeAll(async () => {
      if (backend === 'postgres') {
        pgTemplate = await persistencePostgresTemplate(process.env.DATABASE_URL!);
      }
    }, 120_000);

    afterAll(async () => {
      await pgTemplate?.dispose();
    }, 60_000);

    const withManagedBrain = (run: (brain: ManagedBrain) => Promise<void>) =>
      managedBrain(run, pgTemplate ? { open: () => pgTemplate!.clone() } : {});

    test('(a) remote put_page rewrites incoming #1 superseded by #3 -> #4 in fence, canonical file, and facts.superseded_by without disclosing hidden #3', async () => {
      await withManagedBrain(async (brain) => {
        const slug = 'people/alice-supersede-13068-a';
        const initialRows = [
          fact(1, 'Alice works at Acme Example'),
          fact(2, 'Alice lives in Austin'),
          fact(3, 'SECRET_PRIVATE_NOTE_13068_A', { visibility: 'private' }),
        ];
        await putWithRevision(brain.ctx, slug, pageDoc('Alice Example', initialRows));
        await runExtractFacts(brain.engine, { sourceId: 'default', slugs: [slug] });

        const remoteCtx: OperationContext = { ...brain.ctx, remote: true };
        const remoteRead = await getPage.handler(remoteCtx, { slug, include_content: true }) as { content: string };
        expect(remoteRead.content).toContain('Alice works at Acme Example');
        expect(remoteRead.content).not.toContain('SECRET_PRIVATE_NOTE_13068_A');

        // Remote caller only sees rows #1 and #2, so it strikes #1 -> superseded by #3 and adds #3.
        const updatedFence = renderFactsTable([
          fact(1, 'Alice works at Acme Example', { active: false, context: 'superseded by #3', supersededBy: 3 }),
          fact(2, 'Alice lives in Austin'),
          fact(3, 'Alice joined Beta Example'),
        ]);
        const remoteEdited = remoteRead.content.replace(
          new RegExp(`${FACTS_FENCE_BEGIN}[\\s\\S]*?${FACTS_FENCE_END}`),
          updatedFence,
        );
        await putWithRevision(remoteCtx, slug, remoteEdited);

        // Verify persisted pages.compiled_truth and canonical file on disk.
        const storedPage = await brain.engine.getPage(slug, { sourceId: 'default' });
        const diskFile = parseMarkdown(readFileSync(join(brain.root, `${slug}.md`), 'utf8'), `${slug}.md`);
        expect(storedPage!.compiled_truth).toBe(diskFile.compiled_truth);

        const fenceFacts = parseFactsFence(storedPage!.compiled_truth).facts;
        expect(fenceFacts.map(f => [f.rowNum, f.claim, f.visibility, f.active, f.supersededBy, f.context])).toEqual([
          [1, 'Alice works at Acme Example', 'world', false, 4, 'superseded by #4'],
          [2, 'Alice lives in Austin', 'world', true, undefined, undefined],
          [3, 'SECRET_PRIVATE_NOTE_13068_A', 'private', true, undefined, undefined],
          [4, 'Alice joined Beta Example', 'world', true, undefined, undefined],
        ]);

        // Reconcile facts table and verify underlying facts.superseded_by graph.
        const ef = await runExtractFacts(brain.engine, { sourceId: 'default', slugs: [slug] });
        expect(ef.warnings).toEqual([]);

        const dbFacts = await readPositionedFacts(brain, slug);
        const row1 = dbFacts.get(1)!;
        const row3 = dbFacts.get(3)!;
        const row4 = dbFacts.get(4)!;
        expect(row1.fact).toBe('Alice works at Acme Example');
        expect(row1.context).toBe('superseded by #4');
        expect(row1.expired_at).not.toBeNull();
        expect(Number(row1.superseded_by)).toBe(Number(row4.id));
        expect(Number(row1.superseded_by)).not.toBe(Number(row3.id));
        expect(row3.fact).toBe('SECRET_PRIVATE_NOTE_13068_A');
        expect(row3.visibility).toBe('private');
        expect(row3.expired_at).toBeNull();
        expect(row3.superseded_by).toBeNull();
        expect(row4.fact).toBe('Alice joined Beta Example');
        expect(row4.visibility).toBe('world');
        expect(row4.expired_at).toBeNull();

        // Negative privacy check: subsequent remote read still never discloses private row #3.
        const afterRemoteRead = await getPage.handler(remoteCtx, { slug, include_content: true }) as { content: string };
        expect(afterRemoteRead.content).toContain('Alice joined Beta Example');
        expect(afterRemoteRead.content).toContain('superseded by #4');
        expect(afterRemoteRead.content).not.toContain('SECRET_PRIVATE_NOTE_13068_A');
      });
    }, 120_000);

    test('(a-timeline) remote put_page on a timeline-placed ## Facts fence also rewrites colliding superseded by #3 -> #4', async () => {
      await withManagedBrain(async (brain) => {
        const slug = 'people/alice-timeline-13068';
        const initialRows = [
          fact(1, 'Timeline old world claim'),
          fact(2, 'Timeline steady claim'),
          fact(3, 'SECRET_TIMELINE_PRIVATE_13068', { visibility: 'private' }),
        ];
        await putWithRevision(brain.ctx, slug, pageDoc('Alice Timeline', initialRows, { timelineFence: true }));
        await runExtractFacts(brain.engine, { sourceId: 'default', slugs: [slug] });

        const remoteCtx: OperationContext = { ...brain.ctx, remote: true };
        const remoteRead = await getPage.handler(remoteCtx, { slug, include_content: true }) as { content: string };
        expect(remoteRead.content).not.toContain('SECRET_TIMELINE_PRIVATE_13068');

        const updatedFence = renderFactsTable([
          fact(1, 'Timeline old world claim', { active: false, context: 'superseded by #3', supersededBy: 3 }),
          fact(2, 'Timeline steady claim'),
          fact(3, 'Timeline replacement claim'),
        ]);
        const remoteEdited = remoteRead.content.replace(
          new RegExp(`${FACTS_FENCE_BEGIN}[\\s\\S]*?${FACTS_FENCE_END}`),
          updatedFence,
        );
        await putWithRevision(remoteCtx, slug, remoteEdited);

        const storedPage = await brain.engine.getPage(slug, { sourceId: 'default' });
        const tlFacts = parseFactsFence(storedPage!.timeline ?? '').facts;
        expect(tlFacts.find(f => f.rowNum === 1)).toMatchObject({ supersededBy: 4, context: 'superseded by #4' });
        expect(tlFacts.find(f => f.rowNum === 3)).toMatchObject({ claim: 'SECRET_TIMELINE_PRIVATE_13068', visibility: 'private' });
        expect(tlFacts.find(f => f.rowNum === 4)).toMatchObject({ claim: 'Timeline replacement claim', visibility: 'world' });

        await runExtractFacts(brain.engine, { sourceId: 'default', slugs: [slug] });
        const dbFacts = await readPositionedFacts(brain, slug);
        expect(Number(dbFacts.get(1)!.superseded_by)).toBe(Number(dbFacts.get(4)!.id));
        expect(Number(dbFacts.get(1)!.superseded_by)).not.toBe(Number(dbFacts.get(3)!.id));
      });
    }, 120_000);

    test('(b) remote put_page replacing claim at existing row #1 with colliding superseder #3 rewrites link immediately and in DB', async () => {
      await withManagedBrain(async (brain) => {
        const slug = 'people/alice-supersede-13068-b';
        const initialRows = [
          fact(1, 'Old claim A', { active: false, context: 'superseded by #3', supersededBy: 3 }),
          fact(2, 'Steady world claim'),
          fact(3, 'SECRET_PRIVATE_SUPERSEDER_A', { visibility: 'private' }),
        ];
        await putWithRevision(brain.ctx, slug, pageDoc('Alice Replace', initialRows));
        await runExtractFacts(brain.engine, { sourceId: 'default', slugs: [slug] });

        const beforeFacts = await readPositionedFacts(brain, slug);
        expect(Number(beforeFacts.get(1)!.superseded_by)).toBe(Number(beforeFacts.get(3)!.id));

        const remoteCtx: OperationContext = { ...brain.ctx, remote: true };
        const remoteRead = await getPage.handler(remoteCtx, { slug, include_content: true }) as { content: string };
        expect(remoteRead.content).not.toContain('SECRET_PRIVATE_SUPERSEDER_A');

        const updatedFence = renderFactsTable([
          fact(1, 'Replaced claim B', { active: false, context: 'superseded by #3', supersededBy: 3 }),
          fact(2, 'Steady world claim'),
          fact(3, 'World superseder for B'),
        ]);
        const remoteEdited = remoteRead.content.replace(
          new RegExp(`${FACTS_FENCE_BEGIN}[\\s\\S]*?${FACTS_FENCE_END}`),
          updatedFence,
        );
        await putWithRevision(remoteCtx, slug, remoteEdited);

        // Immediately after managed put_page (projection inserts replaced #1 and new #4), DB link already points to #4.
        const immediateFacts = await readPositionedFacts(brain, slug);
        expect(immediateFacts.get(1)!.fact).toBe('Replaced claim B');
        expect(immediateFacts.get(1)!.context).toBe('superseded by #4');
        expect(Number(immediateFacts.get(1)!.superseded_by)).toBe(Number(immediateFacts.get(4)!.id));
        expect(Number(immediateFacts.get(1)!.superseded_by)).not.toBe(Number(immediateFacts.get(3)!.id));

        // Persisted fence and extract_facts agree.
        const storedPage = await brain.engine.getPage(slug, { sourceId: 'default' });
        const fenceFacts = parseFactsFence(storedPage!.compiled_truth).facts;
        expect(fenceFacts.find(f => f.rowNum === 1)).toMatchObject({
          claim: 'Replaced claim B',
          supersededBy: 4,
          context: 'superseded by #4',
        });
        expect(fenceFacts.find(f => f.rowNum === 3)).toMatchObject({
          claim: 'SECRET_PRIVATE_SUPERSEDER_A',
          visibility: 'private',
        });
        expect(fenceFacts.find(f => f.rowNum === 4)).toMatchObject({
          claim: 'World superseder for B',
          visibility: 'world',
        });

        await runExtractFacts(brain.engine, { sourceId: 'default', slugs: [slug] });
        const afterFacts = await readPositionedFacts(brain, slug);
        expect(Number(afterFacts.get(1)!.superseded_by)).toBe(Number(afterFacts.get(4)!.id));

        const afterRemoteRead = await getPage.handler(remoteCtx, { slug, include_content: true }) as { content: string };
        expect(afterRemoteRead.content).not.toContain('SECRET_PRIVATE_SUPERSEDER_A');
      });
    }, 120_000);

    test('(c) negative control: genuinely pre-existing stored superseded by #3 link stays intact in fence and DB on colliding remote add', async () => {
      await withManagedBrain(async (brain) => {
        const slug = 'people/alice-supersede-13068-c';
        const initialRows = [
          fact(1, 'Old claim A', { active: false, context: 'superseded by #3', supersededBy: 3 }),
          fact(2, 'Steady world claim'),
          fact(3, 'SECRET_PRIVATE_SUPERSEDER_A', { visibility: 'private' }),
        ];
        await putWithRevision(brain.ctx, slug, pageDoc('Alice Preserve', initialRows));
        await runExtractFacts(brain.engine, { sourceId: 'default', slugs: [slug] });

        const beforeFacts = await readPositionedFacts(brain, slug);
        expect(Number(beforeFacts.get(1)!.superseded_by)).toBe(Number(beforeFacts.get(3)!.id));

        const remoteCtx: OperationContext = { ...brain.ctx, remote: true };
        const remoteRead = await getPage.handler(remoteCtx, { slug, include_content: true }) as { content: string };
        expect(remoteRead.content).not.toContain('SECRET_PRIVATE_SUPERSEDER_A');

        // Remote caller keeps row #1 untouched and appends an unrelated colliding world fact at #3.
        const updatedFence = renderFactsTable([
          fact(1, 'Old claim A', { active: false, context: 'superseded by #3', supersededBy: 3 }),
          fact(2, 'Steady world claim'),
          fact(3, 'Unrelated new world fact'),
        ]);
        const remoteEdited = remoteRead.content.replace(
          new RegExp(`${FACTS_FENCE_BEGIN}[\\s\\S]*?${FACTS_FENCE_END}`),
          updatedFence,
        );
        await putWithRevision(remoteCtx, slug, remoteEdited);

        const storedPage = await brain.engine.getPage(slug, { sourceId: 'default' });
        const fenceFacts = parseFactsFence(storedPage!.compiled_truth).facts;
        expect(fenceFacts.find(f => f.rowNum === 1)).toMatchObject({
          claim: 'Old claim A',
          supersededBy: 3,
          context: 'superseded by #3',
        });
        expect(fenceFacts.find(f => f.rowNum === 3)).toMatchObject({
          claim: 'SECRET_PRIVATE_SUPERSEDER_A',
          visibility: 'private',
        });
        expect(fenceFacts.find(f => f.rowNum === 4)).toMatchObject({
          claim: 'Unrelated new world fact',
          visibility: 'world',
        });

        await runExtractFacts(brain.engine, { sourceId: 'default', slugs: [slug] });
        const afterFacts = await readPositionedFacts(brain, slug);
        expect(Number(afterFacts.get(1)!.superseded_by)).toBe(Number(afterFacts.get(3)!.id));
        expect(Number(afterFacts.get(1)!.superseded_by)).not.toBe(Number(afterFacts.get(4)!.id));

        const afterRemoteRead = await getPage.handler(remoteCtx, { slug, include_content: true }) as { content: string };
        expect(afterRemoteRead.content).toContain('Unrelated new world fact');
        expect(afterRemoteRead.content).not.toContain('SECRET_PRIVATE_SUPERSEDER_A');
      });
    }, 120_000);

    test('(d) prepareReconcileResult rewrites colliding incoming superseded by #3 -> #4 when preserving private rows', async () => {
      await withManagedBrain(async (brain) => {
        const slug = 'people/alice-reconcile-13068';
        const initialRows = [
          fact(1, 'Reconcile old world claim'),
          fact(2, 'Reconcile steady world claim'),
          fact(3, 'SECRET_RECONCILE_PRIVATE_13068', { visibility: 'private' }),
        ];
        await putWithRevision(brain.ctx, slug, pageDoc('Alice Reconcile', initialRows));
        const snapshot = (await brain.engine.readPageSnapshot(slug, { sourceId: 'default' }))!;

        const incomingBody = `# Alice Reconcile

Body prose.

## Facts

${renderFactsTable([
  fact(1, 'Reconcile old world claim', { active: false, context: 'superseded by #3', supersededBy: 3 }),
  fact(2, 'Reconcile steady world claim'),
  fact(3, 'Reconcile colliding world replacement'),
])}`;
        const fileCanonical = reconcileCanonical({ ...snapshot.page, compiled_truth: incomingBody }, snapshot.tags);
        const state = {
          path: join(brain.root, `${slug}.md`),
          snapshot,
          file: fileCanonical,
          originSourcePath: null,
          pins: { source_id: 'default', slug, assessment_at: new Date().toISOString() },
        } as unknown as ReconcileState;

        const prepared = await prepareReconcileResult(brain.engine, state, [{ path: '/compiled_truth', action: 'take_file' }]);
        expect(prepared.ready).toBeDefined();
        const mergedFacts = parseFactsFence(prepared.ready!.parsedPage.compiled_truth).facts;
        expect(mergedFacts.map(f => [f.rowNum, f.claim, f.visibility, f.supersededBy, f.context])).toEqual([
          [1, 'Reconcile old world claim', 'world', 4, 'superseded by #4'],
          [2, 'Reconcile steady world claim', 'world', undefined, undefined],
          [3, 'SECRET_RECONCILE_PRIVATE_13068', 'private', undefined, undefined],
          [4, 'Reconcile colliding world replacement', 'world', undefined, undefined],
        ]);
      });
    }, 120_000);
  });
}
