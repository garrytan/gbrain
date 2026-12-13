/**
 * BrainEngine parity — the typed members of a page purge's sweep and segment storage (engine-sql/page-purge-sweep.ts), called directly.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: deletePurgedPageGateReceipts, deletePurgedPageFiles, listPageTimelineReceipts, listPageSegmentShas,
 *    countPageManifestRows, deletePageStagings and sweepPageTextsForClaims answer the same on every engine arm (PGLite
 *    always; Postgres with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1).
 *  - Regression: an engine that answers one of these differently changes which receipts, file records, stagings and claim
 *    texts a page purge removes, and which journal receipts it redacts.
 *  - Seam: the engine members, called with the arm's engine (or its transaction). Rows are seeded through typed members,
 *    the page-body fixtures and the write journal. Generated values (ids, sequences) are compared by label or shape.
 *  - Not covered: deletePageSegmentTexts (not in this part's inventory) and the persistence/page-purge.ts callers, which
 *    still run their own statements.
 */
import { describe, expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { settleRejectionExact } from '../helpers/parity-rejections.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { hexOf, publishSegmentedPage, segmentText } from '../helpers/page-body-fixtures.ts';

const { parityTest } = parityArms(testBackends());

const SRC = 'default';
const OTHER = 'other';
const SLUG = 'notes/doomed';
const PRINCIPAL = { kind: 'local_cli', id: 'parity-writer' };
const KEYS = ['principal:local_cli:parity-writer', 'brain'];
const TOKEN = 'c0000000-0000-4000-8000-0000000000c1';

const note = (title: string, body: string) => ({ type: 'note' as const, title, compiled_truth: body, frontmatter: {} });

async function journal(engine: BrainEngine, backend: string, requestId: string, operation: string, slug: string, opts: { intent?: unknown; outcome?: unknown; sourceId?: string } = {}): Promise<string> {
  const sourceId = opts.sourceId ?? SRC;
  const native = backend === 'rust' ? (engine as RustEngine).openStore('listPageTimelineReceipts').brain : engine;
  const source = native === engine ? await engine.readSourceMembership(sourceId) : await native.readSourceState(sourceId);
  await native.lockPersistenceCounters(KEYS);
  const row = await native.insertWriteRequest({
    principalKind: PRINCIPAL.kind, principalId: PRINCIPAL.id, requestId, operation, sourceId, sourceIncarnation: source!.incarnation, pageId: null, slug,
    worktreeId: null, topologyGeneration: null, digest: 'd'.repeat(64), intent: opts.intent ?? { kind: operation, slug }, authority: { scopes: ['write'] },
    intentBytes: 100, terminalReservation: 4096, targetKind: 'page', protocolVersion: 1, admitterVersion: 'parity', admitterHostId: null, counterKeys: KEYS,
    clientRequestId: null, state: 'queued', deferredRefreshId: null,
  });
  if (opts.outcome !== undefined) {
    if (backend === 'rust') await native.stampWriteClaim({ id: row.id, token: TOKEN, leaseMs: 60_000, phaseJson: JSON.stringify({ phase: 'parity' }) });
    else await native.stampWriteClaim(row.id, TOKEN, 60_000, JSON.stringify({ phase: 'parity' }));
    await native.completeWriteRow({
      id: row.id, state: 'committed', outcome: opts.outcome, errorCode: null, errorMessage: null, consumerVersion: 'parity', consumerHostId: null, errorDetail: null,
      resultBytes: 1200, counterKeys: KEYS, intentBytes: 100, retainedBytes: 1500, terminalReservation: 4096, probePurges: false,
    });
  }
  return row.id;
}

async function seedJournal(engine: BrainEngine, backend: string): Promise<Record<string, string>> {
  const ids: Record<string, string> = {};
  const rec = async (label: string, requestId: string, operation: string, slug: string, outcome: unknown, opts: { sourceId?: string; intent?: unknown } = {}) => {
    ids[label] = await journal(engine, backend, requestId, operation, slug, { outcome, ...opts });
  };
  await rec('timelineA', 'b0000000-0000-4000-8000-0000000000b1', 'add_timeline_entry', SLUG, { entry: { summary: 'Harbor ledger audited', source: 'audit log' }, bullet: '- 2026-01-02 Harbor ledger audited' });
  await rec('timelineB', 'b0000000-0000-4000-8000-0000000000b2', 'add_timeline_entry', SLUG, { entry: { summary: 'Keys rotated' }, bullet: '- 2026-01-03 Keys rotated' });
  await rec('timelineNoEntry', 'b0000000-0000-4000-8000-0000000000b3', 'add_timeline_entry', SLUG, { status: 'noop' });
  await rec('edit', 'b0000000-0000-4000-8000-0000000000b4', 'edit_page', SLUG, { diff: '--- a\n+++ b\n-The harbor ledger starts here.\n+The harbor ledger, second draft.\n' });
  await rec('editNoDiff', 'b0000000-0000-4000-8000-0000000000b5', 'edit_page', SLUG, { status: 'noop' });
  await rec('putPage', 'b0000000-0000-4000-8000-0000000000b6', 'put_page', SLUG, { slug: SLUG }, { intent: { kind: 'put_page', slug: SLUG, content: 'The harbor ledger starts here.' } });
  await rec('timelineKeeper', 'b0000000-0000-4000-8000-0000000000b7', 'add_timeline_entry', 'notes/keeper', { entry: { summary: 'Keeper visited' }, bullet: '- 2026-01-04 Keeper visited' });
  await rec('timelineOtherSource', 'b0000000-0000-4000-8000-0000000000b8', 'add_timeline_entry', SLUG, { entry: { summary: 'Other source entry' }, bullet: '- other' }, { sourceId: OTHER });
  await rec('timelineC', 'b0000000-0000-4000-8000-0000000000b9', 'add_timeline_entry', SLUG, { entry: { summary: 'Third entry', source: 'memo' }, bullet: null });
  return ids;
}

describe('engine parity: page purge sweep members, called directly', () => {
  // The two cases below seed gate receipts and the write journal, which the Rust store does not keep yet, so on the Rust
  // arm they stop on a typed refusal; this one seeds only what it keeps, so the members are compared on every arm.
  parityTest('deletePurgedPageFiles removes the file records of the page in its source, and the gate receipt and timeline members answer for a brain with none', {
    methods: ['putPage', 'upsertFile', 'transaction', 'listFilesForPage', 'deletePurgedPageGateReceipts', 'deletePurgedPageFiles', 'listPageTimelineReceipts'],
  }, async (engine, backend) => {
    await createSource(engine, backend, OTHER);
    const doomed = (await engine.putPage(SLUG, note('Doomed', 'The harbor ledger starts here.'))).id;
    const keeper = (await engine.putPage('notes/keeper', note('Keeper', 'Keeper notes.'))).id;
    await engine.upsertFile({ page_slug: SLUG, page_id: doomed, filename: 'a.png', storage_path: 'doomed/a.png', content_hash: 'ha', size_bytes: 1 });
    await engine.upsertFile({ page_slug: 'notes/keeper', page_id: keeper, filename: 'k.png', storage_path: 'keeper/k.png', content_hash: 'hk', size_bytes: 3 });
    const files = async () => ({ doomed: (await engine.listFilesForPage(doomed)).map(f => f.storage_path).sort(), keeper: (await engine.listFilesForPage(keeper)).map(f => f.storage_path) });
    const before = await files();
    const out = await engine.transaction(async tx => ({
      receipts: [await tx.deletePurgedPageGateReceipts(doomed, [], [], []), await tx.deletePurgedPageGateReceipts(doomed, [9001], [9101], ['9201'])],
      none: await tx.deletePurgedPageFiles('nobody', SLUG, doomed),
      removed: await tx.deletePurgedPageFiles(SRC, SLUG, doomed),
      again: await tx.deletePurgedPageFiles(SRC, SLUG, doomed),
      timeline: [await tx.listPageTimelineReceipts(SRC, [SLUG], 10, '0', true), await tx.listPageTimelineReceipts(SRC, [], 10, '0', false)],
    }));
    const after = await files();
    expect(before.doomed).toEqual(['doomed/a.png']);
    expect(after).toEqual({ doomed: [], keeper: ['keeper/k.png'] });
    return { before, out, after };
  });

  parityTest('deletePurgedPageGateReceipts and deletePurgedPageFiles remove what names the page, in its source only, and answer zero for ids that name nothing', {
    methods: ['putPage', 'upsertFile', 'transaction', 'listWriteGateReceiptsFor', 'listFilesForPage', 'deletePurgedPageGateReceipts', 'deletePurgedPageFiles'],
  }, async (engine, backend) => {
    await createSource(engine, backend, OTHER);
    const doomed = (await engine.putPage(SLUG, note('Doomed', 'The harbor ledger starts here.'))).id;
    const keeper = (await engine.putPage('notes/keeper', note('Keeper', 'Keeper notes.'))).id;
    const native = backend === 'rust' ? (engine as RustEngine).openStore('deletePurgedPageGateReceipts').brain : engine;
    const receipt = (table: string, id: string) => native.upsertWriteGateReceipt({ target_table: table as never, target_id: id, source_id: SRC, content_hash: `h-${table}-${id}`,
      tier: 'agent_written', detector_version: 1, verdict: 'flag', reason_families: ['standing_instruction'], reasons: ['r'], detector_error: false, request_id: null });
    const targets: Array<[string, string]> = [['pages', String(doomed)], ['pages', String(keeper)], ['facts', '9001'], ['facts', '9002'], ['takes', '9101'], ['takes', '9102'], ['write_gate_holds', '9201'], ['write_gate_holds', '9202']];
    for (const [table, id] of targets) await receipt(table, id);
    await engine.upsertFile({ page_slug: SLUG, page_id: doomed, filename: 'a.png', storage_path: 'doomed/a.png', content_hash: 'ha', size_bytes: 1 });
    await engine.upsertFile({ page_slug: SLUG, page_id: null, filename: 'b.png', storage_path: 'doomed/b.png', content_hash: 'hb', size_bytes: 2 });
    await engine.upsertFile({ page_slug: 'notes/keeper', page_id: keeper, filename: 'k.png', storage_path: 'keeper/k.png', content_hash: 'hk', size_bytes: 3 });
    await engine.upsertFile({ source_id: OTHER, page_slug: SLUG, page_id: null, filename: 'o.png', storage_path: 'other/o.png', content_hash: 'ho', size_bytes: 4 });
    const state = async () => ({
      receipts: await Promise.all(targets.map(async ([table, id]) => [table === 'pages' ? (id === String(doomed) ? 'page:doomed' : 'page:keeper') : `${table}:${id}`, (await engine.listWriteGateReceiptsFor(table, id, 10)).length])),
      files: (await engine.listFilesForPage(doomed)).map(f => f.storage_path).sort(),
      filesKeeper: (await engine.listFilesForPage(keeper)).map(f => f.storage_path),
    });
    const before = await state();
    const nothing = await engine.transaction(async tx => ({
      receipts: [await tx.deletePurgedPageGateReceipts(987654, [], [], []), await tx.deletePurgedPageGateReceipts(987654, [8001], [8101], ['8201'])],
      files: [await tx.deletePurgedPageFiles(SRC, 'notes/never', 987654), await tx.deletePurgedPageFiles('nobody', 'notes/never', 987654)],
    }));
    const untouched = await state();
    const removed = await engine.transaction(async tx => ({
      receipts: await tx.deletePurgedPageGateReceipts(doomed, [9001], [9101], ['9201']),
      files: await tx.deletePurgedPageFiles(SRC, SLUG, doomed),
      again: [await tx.deletePurgedPageGateReceipts(doomed, [9001], [9101], ['9201']), await tx.deletePurgedPageFiles(SRC, SLUG, doomed)],
    }));
    const after = await state();
    expect(untouched).toEqual(before);
    expect(nothing).toEqual({ receipts: [0, 0], files: [[], []] });
    expect(removed).toEqual({ receipts: 4, files: ['doomed/a.png', 'doomed/b.png'], again: [0, []] });
    expect(after.receipts.filter(([, n]) => n === 1).map(([label]) => label)).toEqual(['page:keeper', 'facts:9002', 'takes:9102', 'write_gate_holds:9202']);
    expect(after.filesKeeper).toEqual(['keeper/k.png']);
    return { before, nothing, removed, after };
  });

  parityTest('listPageTimelineReceipts lists a slug\'s add_timeline_entry receipts, and its edit_page diffs when asked, in sequence order after a cursor, up to a limit, in its source only', {
    methods: ['putPage', 'transaction', 'listPageTimelineReceipts'],
  }, async (engine, backend) => {
    await createSource(engine, backend, OTHER);
    await engine.putPage(SLUG, note('Doomed', 'The harbor ledger starts here.'));
    const ids = await seedJournal(engine, backend);
    const label = (id: string) => Object.entries(ids).find(([, v]) => v === id)?.[0] ?? `unknown:${id}`;
    const view = (rows: Awaited<ReturnType<BrainEngine['listPageTimelineReceipts']>>) => rows.map(r => ({ id: label(r.id), principal: `${r.principal_kind}:${r.principal_id}`, sequenceIsText: /^\d+$/.test(String(r.sequence)),
      summary: r.summary, source: r.source, bullet: r.bullet, diff: r.diff }));
    const out = await engine.transaction(async tx => {
      const all = await tx.listPageTimelineReceipts(SRC, [SLUG], 100, '0', false);
      const withDiffs = await tx.listPageTimelineReceipts(SRC, [SLUG], 100, '0', true);
      const afterFirst = await tx.listPageTimelineReceipts(SRC, [SLUG], 100, all[0]!.sequence, true);
      return {
        all: view(all), withDiffs: view(withDiffs), afterFirst: view(afterFirst), limited: view(await tx.listPageTimelineReceipts(SRC, [SLUG], 2, '0', true)),
        zero: view(await tx.listPageTimelineReceipts(SRC, [SLUG], 0, '0', true)),
        twoSlugs: view(await tx.listPageTimelineReceipts(SRC, [SLUG, 'notes/keeper'], 100, '0', false)),
        noSlugs: view(await tx.listPageTimelineReceipts(SRC, [], 100, '0', false)),
        otherSource: view(await tx.listPageTimelineReceipts(OTHER, [SLUG], 100, '0', false)),
        unknown: view(await tx.listPageTimelineReceipts(SRC, ['notes/never'], 100, '0', true)),
      };
    });
    expect(out.all.map(r => r.id)).toEqual(['timelineA', 'timelineB', 'timelineC']);
    expect(out.withDiffs.map(r => r.id)).toEqual(['timelineA', 'timelineB', 'edit', 'timelineC']);
    expect(out.otherSource.map(r => r.id)).toEqual(['timelineOtherSource']);
    expect(out.limited).toHaveLength(2);
    return out;
  });

  parityTest('the segment members answer a page\'s shas, manifest rows and stagings, and sweep claim texts a chunk at a time', {
    methods: ['readSegmentTexts', 'stageSegmentTexts', 'transaction', 'listPageSegmentShas', 'countPageManifestRows', 'deletePageStagings',
      'sweepPageTextsForClaims', 'listPageTimelineReceipts'],
    timeout: 120_000,
  }, async (engine, backend) => {
    await createSource(engine, backend, OTHER);
    const kept = segmentText('Kept by the manifest alice likes tea\n');
    const doomed = await publishSegmentedPage(engine, 'notes/seg', [kept, segmentText('Second text\n')]);
    const loose = segmentText('A loose text: Alice likes tea\n');
    const clean = segmentText('A clean loose text\n');
    await engine.stageSegmentTexts(SRC, [loose, clean]);
    await engine.stageSegmentTexts(OTHER, [loose]);
    const names = new Map([[hexOf(kept.sha256), 'kept'], [hexOf(loose.sha256), 'loose'], [hexOf(clean.sha256), 'clean']]);
    const label = (h: string) => names.get(h) ?? 'second';
    const stored = async (sourceId: string) => (await engine.readSegmentTexts(sourceId, [kept.sha256, loose.sha256, clean.sha256])).size;
    const forms = ['alice likes tea'];
    const out = await engine.transaction(async tx => {
      const shas = (await tx.listPageSegmentShas(SRC, 'notes/seg', doomed.pageId)).map(label);
      const none = await tx.listPageSegmentShas(OTHER, 'notes/never', 987654);
      const manifest = [await tx.countPageManifestRows(doomed.pageId), await tx.countPageManifestRows(987654)];
      const zeroBudget = await tx.sweepPageTextsForClaims(SRC, '', forms, 0);
      const swept = await tx.sweepPageTextsForClaims(SRC, '', forms, 4 * 1024 * 1024);
      const stagings = [await tx.deletePageStagings(SRC, 'notes/seg', doomed.pageId), await tx.deletePageStagings(SRC, 'notes/seg', doomed.pageId)];
      return { shas, none, manifest, zeroBudget: { last: zeroBudget.last === null, deleted: zeroBudget.deleted }, swept: { hasLast: swept.last !== null, deleted: swept.deleted.map(label) }, stagings,
        timeline: await tx.listPageTimelineReceipts(SRC, [SLUG], 10, '0', true) };
    });
    const after = { source: await stored(SRC), other: await stored(OTHER) };
    expect(out.swept.deleted).toEqual(['loose']);
    expect(after.other).toBe(1);
    return { out, after };
  });
});

// A NUL byte in a bound text parameter: Postgres refuses it with 22021 and its own message, with no member name in front.
const N = '\u0000';
const NUL_REFUSAL = { code: '22021', message: 'invalid byte sequence for encoding "UTF8": 0x00' };
const outcome = async (run: () => Promise<unknown>) => {
  const out = await settleRejectionExact(run);
  return 'value' in out ? { value: out.value } : { code: out.code, message: out.message };
};

describe('engine parity: a NUL byte in a page purge sweep text parameter', () => {
  parityTest('listPageSegmentShas and deletePageStagings refuse a NUL source or slug with 22021', { methods: ['listPageSegmentShas', 'deletePageStagings'] }, async (engine) => {
    const view = {
      listSource: await outcome(() => engine.listPageSegmentShas(SRC + N, 's', 1)),
      listSlug: await outcome(() => engine.listPageSegmentShas(SRC, 's' + N, 1)),
      deleteSource: await outcome(() => engine.deletePageStagings(SRC + N, 's', 1)),
      deleteSlug: await outcome(() => engine.deletePageStagings(SRC, 's' + N, 1)),
    };
    expect(view).toEqual({ listSource: NUL_REFUSAL, listSlug: NUL_REFUSAL, deleteSource: NUL_REFUSAL, deleteSlug: NUL_REFUSAL });
    return view;
  });

  parityTest('sweepPageTextsForClaims refuses a NUL source, cursor or form with 22021, and binds no form of an empty list', { methods: ['sweepPageTextsForClaims'] }, async (engine) => {
    const view = {
      source: await outcome(() => engine.sweepPageTextsForClaims(SRC + N, '', ['x'], 100)),
      cursor: await outcome(() => engine.sweepPageTextsForClaims(SRC, '0' + N, ['x'], 100)),
      form: await outcome(() => engine.sweepPageTextsForClaims(SRC, '', ['x' + N], 100)),
      laterForm: await outcome(() => engine.sweepPageTextsForClaims(SRC, '', ['x', 'y' + N], 100)),
      sourceAndCursor: await outcome(() => engine.sweepPageTextsForClaims(SRC + N, '0' + N, ['x'], 100)),
      noForms: await outcome(() => engine.sweepPageTextsForClaims(SRC, '', [], 100)),
    };
    expect(view).toEqual({
      source: NUL_REFUSAL, cursor: NUL_REFUSAL, form: NUL_REFUSAL, laterForm: NUL_REFUSAL, sourceAndCursor: NUL_REFUSAL,
      noForms: { value: { last: null, deleted: [] } },
    });
    return view;
  });
});
