/**
 * Part 7b area 74 group b: strict parity of the conversation-labels and redacted-facts repair members. Every case seeds
 * through typed members, calls the member(s) on every arm (a refusal is a failure, setup and transactions included), asserts
 * a positive effect and a control inline, and returns arm-independent rows for the cross-arm comparison.
 */
import { afterAll, expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { publishSegmentedPage, segmentText } from '../helpers/page-body-fixtures.ts';
import type { BrainEngine, NewFact } from '../../src/core/engine.ts';
import { rejectionOf } from '../helpers/parity-rejections.ts';
import { LEGACY_TERMINAL_AUDIT_SOURCE, NON_EXTRACTABLE_AUDIT_SOURCE, TERMINAL_AUDIT_SOURCE, stampExtractorVersion } from '../../src/core/facts/audit-sources.ts';
import { EPOCH_SEGMENT_MARKER, LABEL_LINE_SQL, classifyLabelFacts, countLabelFacts } from '../../src/core/repair/conversation-labels.ts';
import { classifyRedactedFacts, restoreRedactedRows } from '../../src/core/repair/redacted-facts.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['countLabelFacts', 'expireFactWithNote', 'expirePageFactsBySource', 'hasActiveAuditMarker', 'listLabelFactCandidates', 'listSegmentedLabelPages',
  'listUnexpiredFactIds', 'readMaxFactRowNum', 'lockFactRows', 'listProjectedFenceRows', 'listRedactedFactCandidates', 'restoreRedactedFactTexts'] as const;

async function strict<T>(backend: string, members: readonly (typeof MEMBERS[number])[], body: () => Promise<T>): Promise<T> {
  try { const result = await body(); for (const member of members) reached.add(`${backend}:${member}`); return result; }
  catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${members.join('+')}: typed refusal is a parity failure (${(error as Error).message})`);
    throw error;
  }
}
afterAll(() => { for (const backend of selected()) for (const member of MEMBERS) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true); });

const SEGMENT = 'cli:extract-conversation-facts';
const epoch = (slug: string) => `from ${slug} ${EPOCH_SEGMENT_MARKER}T00:00:00Z..1970-01-01T00:00:00Z`;
const LABELLED = '**Date:** 2026-09-28\n**Attendees:** Alice Example\n\nNotes.';
type Row = Partial<NewFact> & { fact: string; row_num?: number; source_markdown_slug?: string; superseded_by_row?: number };

/** Inserts `rows` on `slug` (row numbers from `start`), as the segment extractor wrote them unless a row says otherwise; ids in row order. */
async function put(e: BrainEngine, slug: string, rows: Row[], start = 1): Promise<number[]> {
  const { ids } = await e.insertFacts(rows.map((row, i) => ({ kind: 'fact' as const, entity_slug: null, visibility: 'private' as const, notability: 'medium' as const, confidence: 1,
    source: SEGMENT, source_session: `${SEGMENT}:${slug}`, context: null, row_num: start + i, source_markdown_slug: slug, ...row })) as never, { source_id: 'default' });
  return ids.map(Number);
}
const page = (e: BrainEngine, slug: string, compiled_truth: string, timeline = '') => e.putPage(slug, { type: 'meeting', title: slug, compiled_truth, timeline });
/** Row ids mapped to their (unique) fact text, so the arms' per-engine ids compare. */
const byText = (rows: ReadonlyArray<{ id: number | string; fact: string }>) => new Map(rows.map(r => [Number(r.id), r.fact]));

/** The label-page seed every classification case reads: one page per kind of evidence, each with a control. */
async function seedLabels(e: BrainEngine) {
  await page(e, 'meetings/lbl-a', LABELLED);
  await page(e, 'meetings/lbl-stamped', LABELLED);
  await page(e, 'meetings/lbl-plain', 'No label line here. A **Date:** mid-line is not a label line.\n');
  await page(e, 'meetings/lbl-timeline', 'Body without a label.', '**TIME:** 10:00\n');
  await page(e, 'meetings/lbl-gone', LABELLED);
  const [evidenced, ambiguous, superseded, referenced, looped, withdrawn, otherSource, expired] = await put(e, 'meetings/lbl-a', [
    { fact: 'ev epoch fact', context: epoch('meetings/lbl-a') }, { fact: 'amb plain fact', context: 'from the notes' },
    { fact: 'sup superseded fact', context: epoch('meetings/lbl-a'), superseded_by_row: 4 }, { fact: 'ref referenced fact', context: epoch('meetings/lbl-a') },
    { fact: 'loop open loop fact', context: epoch('meetings/lbl-a') }, { fact: 'wd withdrawn fact', context: epoch('meetings/lbl-a') },
    { fact: 'other source fact', source: 'mcp:remember', context: epoch('meetings/lbl-a') },
    { fact: 'expired fact', context: epoch('meetings/lbl-a'), expired_at: new Date('2026-01-02T00:00:00.000Z') },
  ]);
  const stamped = await put(e, 'meetings/lbl-stamped', [{ fact: 'stamped epoch fact', context: epoch('meetings/lbl-stamped') },
    { fact: 'EXTRACTION_NOT_APPLICABLE', source: NON_EXTRACTABLE_AUDIT_SOURCE, context: stampExtractorVersion('scanned, not extractable: prose') }]);
  await put(e, 'meetings/lbl-plain', [{ fact: 'plain page epoch fact', context: epoch('meetings/lbl-plain') }]);
  const [timelineFact] = await put(e, 'meetings/lbl-timeline', [{ fact: 'timeline label epoch fact', context: epoch('meetings/lbl-timeline') }]);
  await put(e, 'meetings/lbl-gone', [{ fact: 'deleted page epoch fact', context: epoch('meetings/lbl-gone') }]);
  await e.softDeletePage('meetings/lbl-gone');
  await e.upsertOpenLoop({ sourceId: 'default', dedupKey: 'lbl-loop', loopType: 'decision_pending', summary: 'loop', evidence: [], detector: 'manual', factId: looped!,
    openedAt: '2026-01-01T00:00:00.000Z', lastActivityAt: '2026-01-01T00:00:00.000Z' });
  await e.insertFactWithdrawal('default', 'private', 'wd withdrawn fact', '*', null);
  return { evidenced, ambiguous, superseded, referenced, looped, withdrawn, otherSource, expired, stamped, timelineFact };
}
const ARGS = { segmentSource: SEGMENT, labelLine: LABEL_LINE_SQL, terminalSource: TERMINAL_AUDIT_SOURCE, nonExtractableSource: NON_EXTRACTABLE_AUDIT_SOURCE };

parityTest('listLabelFactCandidates lists each label-page segment fact with its evidence and leaves every control out', { methods: ['listLabelFactCandidates', 'putPage', 'insertFacts', 'upsertOpenLoop', 'insertFactWithdrawal', 'softDeletePage'] }, async (e, b) =>
  strict(b, ['listLabelFactCandidates'], async () => {
    await seedLabels(e);
    const rows = await e.listLabelFactCandidates(['default'], null, ARGS);
    const name = byText(rows);
    const flags = (row: (typeof rows)[number]) => `${row.slug}|${row.fact}|sup=${row.superseded}|wd=${row.withdrawn}|ref=${row.referenced}|loop=${row.open_loop}|stamped=${row.outcome_stamped}|${row.visibility}|${row.context}`;
    // Positive: the evidence flags; every id is a number (the SQL arms read bigint as strings, the member normalizes).
    expect(rows.every(r => typeof r.id === 'number')).toBe(true);
    const find = (fact: string) => rows.find(r => r.fact === fact);
    expect(find('ev epoch fact')).toMatchObject({ superseded: false, withdrawn: false, referenced: false, open_loop: false, outcome_stamped: false });
    expect(find('sup superseded fact')?.superseded).toBe(true);
    expect(find('ref referenced fact')?.referenced).toBe(true);
    expect(find('loop open loop fact')?.open_loop).toBe(true);
    expect(find('wd withdrawn fact')?.withdrawn).toBe(true);
    expect(find('stamped epoch fact')?.outcome_stamped).toBe(true);
    expect(find('timeline label epoch fact')).toBeDefined();
    // Controls: other source, expired, label mid-line, deleted page, audit row (not the segment source).
    for (const absent of ['other source fact', 'expired fact', 'plain page epoch fact', 'deleted page epoch fact', 'EXTRACTION_NOT_APPLICABLE']) expect(find(absent), absent).toBeUndefined();
    // The slug filter narrows to one page; an empty source list reads nothing.
    const one = await e.listLabelFactCandidates(['default'], 'meetings/lbl-stamped', ARGS);
    expect(one.map(r => r.fact)).toEqual(['stamped epoch fact']);
    expect(await e.listLabelFactCandidates([], null, ARGS)).toEqual([]);
    expect(await e.listLabelFactCandidates(['no-such-source'], null, ARGS)).toEqual([]);
    expect(name.size).toBe(rows.length);
    // The caller's own classification of the same rows (digest included) must agree on every arm.
    const classified = await classifyLabelFacts(e, ['default']);
    return { rows: rows.map(flags), classified: classified.map(c => `${c.slug}|${name.get(c.id)}|${c.class}|${c.reason}|${c.fact_hash}`) };
  }));

parityTest('listLabelFactCandidates orders each page facts by id, keeps each page together, and matches the label line with ASCII case folding only', { methods: ['listLabelFactCandidates', 'putPage', 'insertFacts'] }, async (e, b) =>
  strict(b, ['listLabelFactCandidates'], async () => {
    const slugs = ['meetings/z-late', 'meetings/a-c', 'meetings/ab', 'meetings/a-a'];
    for (const slug of slugs) await page(e, slug, '**ORGANIZER:** A\n**Action Items:** x\n');
    await page(e, 'meetings/n-wide', '**Ｄate:** fullwidth letters are not an ASCII label\n');
    await page(e, 'meetings/n-space', '**Dated:** a longer word is not a label\n');
    await page(e, 'meetings/n-gap', '**Date :** blanks before the colon are inside the label line\n');
    for (const slug of slugs) await put(e, slug, [{ fact: `${slug} first` }, { fact: `${slug} second` }]);
    await put(e, 'meetings/n-wide', [{ fact: 'fullwidth control' }]);
    await put(e, 'meetings/n-space', [{ fact: 'longer word control' }]);
    await put(e, 'meetings/n-gap', [{ fact: 'gap fact' }]);
    const rows = await e.listLabelFactCandidates(['default'], null, ARGS);
    const order = rows.map(r => r.fact);
    expect(order.filter(f => f.endsWith('first')).length).toBe(4);
    expect(order.some(f => f.includes('control'))).toBe(false);
    expect(order).toContain('gap fact');
    for (const slug of slugs) expect(order.indexOf(`${slug} first`)).toBeLessThan(order.indexOf(`${slug} second`));
    for (const slug of slugs) { const at = order.map((f, i) => (f.startsWith(slug) ? i : -1)).filter(i => i >= 0); expect(at[1]! - at[0]!).toBe(1); }
    // The whole sequence against master's ORDER BY f.source_id, f.source_markdown_slug, f.id (engine-sql/part7b-74-b.ts): pages in
    // slug order, each page's facts by id. PGLite and the Rust store order slugs by bytes ('-' sorts before 'b'), which is the reference.
    const listed = [...slugs, 'meetings/n-gap'];
    const sequence = (pageOrder: readonly string[]) => pageOrder.flatMap(slug => (slug === 'meetings/n-gap' ? ['gap fact'] : [`${slug} first`, `${slug} second`]));
    const reference = sequence([...listed].sort((x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y))));
    if (b === 'postgres') {
      // The one documented provider difference: a Postgres server orders the slugs by its own collation (en_US puts 'a-c' after 'ab'), the
      // same known SQL-arm difference as scanUnfencedFactRows. That arm's reference is the server's own ORDER BY of the same slugs; once its
      // sequence matches that exactly, it reports the byte-order reference so the arms still compare one value.
      const server = await e.executeRaw<{ slug: string }>('SELECT s AS slug FROM unnest($1::text[]) s ORDER BY s', [listed]);
      expect(order).toEqual(sequence(server.map(r => r.slug)));
      return { order: reference };
    }
    expect(order).toEqual(reference);
    return { order };
  }));

parityTest('countLabelFacts counts only the evidenced, unexcluded epoch rows and caps like the SQL', { methods: ['countLabelFacts', 'putPage', 'insertFacts', 'upsertOpenLoop', 'insertFactWithdrawal', 'softDeletePage'] }, async (e, b) =>
  strict(b, ['countLabelFacts'], async () => {
    await seedLabels(e);
    // ev epoch fact + timeline label epoch fact; every other epoch row is excluded by its own evidence (or is a control).
    const args = { segmentSource: SEGMENT, contextLike: `%${EPOCH_SEGMENT_MARKER}%`, labelLine: LABEL_LINE_SQL, terminalSource: TERMINAL_AUDIT_SOURCE, nonExtractableSource: NON_EXTRACTABLE_AUDIT_SOURCE };
    const open = await e.countLabelFacts(['default'], 100, args);
    expect(open).toEqual({ count: 2, capped: false });
    expect(await e.countLabelFacts(['default'], 1, args)).toEqual({ count: 1, capped: true });
    expect(await e.countLabelFacts(['default'], 2, args)).toEqual({ count: 2, capped: false });
    expect(await e.countLabelFacts(['default'], 0, args)).toEqual({ count: 0, capped: true });
    expect(await e.countLabelFacts([], 100, args)).toEqual({ count: 0, capped: false });
    expect(await e.countLabelFacts(['default'], 100, { ...args, contextLike: '%no such marker%' })).toEqual({ count: 0, capped: false });
    expect(await countLabelFacts(e, ['default'], 100)).toEqual(open);
    return open;
  }));

parityTest('listSegmentedLabelPages lists live segmented pages with undecided segment facts, in page order', { methods: ['listSegmentedLabelPages', 'putPage', 'insertFacts', 'createSegmentedPageShell', 'allocateBodyOccurrenceIds', 'openBodyStaging', 'stageSegmentTexts', 'stageManifestRows', 'flipBodyGeneration', 'setBodyStagingState', 'transaction'] }, async (e, b) =>
  strict(b, ['listSegmentedLabelPages'], async () => {
    const texts = [segmentText('# Intro\nfirst\n'), segmentText('## Rest\nsecond\n')];
    for (const slug of ['meetings/seg-one', 'meetings/seg-decided', 'meetings/seg-two']) await publishSegmentedPage(e, slug, texts);
    await page(e, 'meetings/seg-inline', LABELLED);
    await put(e, 'meetings/seg-one', [{ fact: 'seg one a' }, { fact: 'seg one b' }, { fact: 'seg one other source', source: 'mcp:remember' }]);
    await put(e, 'meetings/seg-decided', [{ fact: 'seg decided a' }, { fact: 'EXTRACTION_NOT_APPLICABLE', source: NON_EXTRACTABLE_AUDIT_SOURCE, context: stampExtractorVersion('scanned') }]);
    await put(e, 'meetings/seg-two', [{ fact: 'seg two a' }]);
    await put(e, 'meetings/seg-inline', [{ fact: 'inline page fact' }]);
    const rows = await e.listSegmentedLabelPages(['default'], { segmentSource: SEGMENT, terminalSource: TERMINAL_AUDIT_SOURCE, nonExtractableSource: NON_EXTRACTABLE_AUDIT_SOURCE });
    expect(rows).toEqual([{ source_id: 'default', slug: 'meetings/seg-one', n: 2 }, { source_id: 'default', slug: 'meetings/seg-two', n: 1 }]);
    expect(rows.every(r => typeof r.n === 'number')).toBe(true);
    expect(await e.listSegmentedLabelPages(['no-such-source'], { segmentSource: SEGMENT, terminalSource: TERMINAL_AUDIT_SOURCE, nonExtractableSource: NON_EXTRACTABLE_AUDIT_SOURCE })).toEqual([]);
    return rows;
  }));

parityTest('hasActiveAuditMarker is true for an active marker of either source and false for an expired, other-page or other-source one', { methods: ['hasActiveAuditMarker', 'insertFacts'] }, async (e, b) =>
  strict(b, ['hasActiveAuditMarker'], async () => {
    await put(e, 'meetings/marker-current', [{ fact: 'EXTRACTION_COMPLETE', source: TERMINAL_AUDIT_SOURCE }]);
    await put(e, 'meetings/marker-legacy', [{ fact: 'EXTRACTION_COMPLETE', source: LEGACY_TERMINAL_AUDIT_SOURCE }]);
    await put(e, 'meetings/marker-expired', [{ fact: 'EXTRACTION_COMPLETE', source: TERMINAL_AUDIT_SOURCE, expired_at: new Date('2026-01-02T00:00:00.000Z') }]);
    await put(e, 'meetings/marker-wrong-source', [{ fact: 'a segment fact' }]);
    const sources = [TERMINAL_AUDIT_SOURCE, LEGACY_TERMINAL_AUDIT_SOURCE];
    const answers = {
      current: await e.hasActiveAuditMarker('default', 'meetings/marker-current', sources), legacy: await e.hasActiveAuditMarker('default', 'meetings/marker-legacy', sources),
      expired: await e.hasActiveAuditMarker('default', 'meetings/marker-expired', sources), wrongSource: await e.hasActiveAuditMarker('default', 'meetings/marker-wrong-source', sources),
      noPage: await e.hasActiveAuditMarker('default', 'meetings/marker-none', sources), otherSource: await e.hasActiveAuditMarker('other-source', 'meetings/marker-current', sources),
    };
    expect(answers).toEqual({ current: true, legacy: true, expired: false, wrongSource: false, noPage: false, otherSource: false });
    return answers;
  }));

const REDACTED = (n: string) => `The ${n} number is [redacted:phone]`;
parityTest('listRedactedFactCandidates lists active unsuperseded rows holding the marker, by id filter or source, and nothing else', { methods: ['listRedactedFactCandidates', 'insertFacts'] }, async (e, b) =>
  strict(b, ['listRedactedFactCandidates'], async () => {
    const [target, second, superseded, , expired] = await put(e, 'notes/redacted-list', [
      { fact: REDACTED('first'), entity_slug: 'people/red-x' }, { fact: REDACTED('second'), entity_slug: null, context: 'ctx' }, { fact: REDACTED('superseded'), superseded_by_row: 4 },
      { fact: 'a successor without the marker' }, { fact: REDACTED('expired'), expired_at: new Date('2026-01-02T00:00:00.000Z') }, { fact: 'a plain fact' },
    ]);
    const all = await e.listRedactedFactCandidates(['default'], null);
    const view = (rows: typeof all) => rows.map(r => ({ fact: r.fact, source_id: r.source_id, visibility: r.visibility, entity_slug: r.entity_slug, row_num: r.row_num, slug: r.source_markdown_slug, context: r.context, source: r.source }));
    expect(all.map(r => r.fact)).toEqual([REDACTED('first'), REDACTED('second')]);
    expect(all.every(r => typeof r.id === 'number' && typeof r.row_num === 'number')).toBe(true);
    const some = await e.listRedactedFactCandidates(['default'], [second!, superseded!, expired!]);
    expect(some.map(r => r.id)).toEqual([second!]);
    expect(target).toBeDefined();
    expect(await e.listRedactedFactCandidates(['default'], [])).toEqual([]);
    expect(await e.listRedactedFactCandidates(['other-source'], null)).toEqual([]);
    const classified = await classifyRedactedFacts(e, ['default']);
    return { all: view(all), some: view(some), classified: classified.map(c => `${c.fact}|${c.class}|${c.reason}`) };
  }));

parityTest('restoreRedactedFactTexts rewrites only the rows still exactly as previewed and appends the marker once', { methods: ['restoreRedactedFactTexts', 'insertFacts', 'listFactsByEntity', 'transaction'] }, async (e, b) =>
  strict(b, ['restoreRedactedFactTexts'], async () => {
    const SLUG = 'notes/redacted-restore';
    const ENTITY = 'people/red-r';
    const dbOnly = async (fact: string, context: string) => Number((await e.insertFact({ fact, kind: 'fact', entity_slug: ENTITY, visibility: 'private', notability: 'medium', source: 'mcp:remember', context }, { source_id: 'default' })).id);
    const plain = await dbOnly(REDACTED('plain'), 'kept ctx');
    const emptyCtx = await dbOnly(REDACTED('empty'), '');
    const [changed, fenced, extractor, superseded] = await put(e, SLUG, [
      { fact: REDACTED('changed'), entity_slug: ENTITY, source: 'mcp:remember', context: 'ctx' },
      { fact: REDACTED('fenced'), entity_slug: ENTITY, source: 'mcp:remember', context: 'ctx' },
      { fact: REDACTED('extractor'), entity_slug: ENTITY, context: 'ctx' },
      { fact: REDACTED('superseded'), entity_slug: ENTITY, context: 'ctx', superseded_by_row: 2 },
    ], 2);
    const restore = (id: number, from: string, to: string, row_num: number | null) =>
      ({ id, from_text: from, to_text: to, visibility: 'private', entity_slug: ENTITY, source_markdown_slug: row_num === null ? null : SLUG, row_num });
    const approved = [
      restore(plain, REDACTED('plain'), 'The plain number is 555', null),
      restore(changed!, 'the text it had at preview', 'changed must not apply', 2),
      restore(fenced!, REDACTED('fenced'), 'fenced must not apply', 3),
      restore(extractor!, REDACTED('extractor'), 'The extractor number is 777', 4),
      restore(superseded!, REDACTED('superseded'), 'superseded must not apply', 5),
      restore(emptyCtx, REDACTED('empty'), 'The empty number is 111', null),
    ];
    const done = await e.transaction(tx => tx.restoreRedactedFactTexts('default', approved, 'restored: test'));
    // Positive: the database-only rows and the extractor row restore; controls: a changed row, a fenced row of another source, a superseded row.
    expect(done.every(id => typeof id === 'number')).toBe(true);
    expect(done).toEqual([plain, extractor!, emptyCtx].sort((x, y) => x - y));
    const after = await e.listFactsByEntity('default', ENTITY, { activeOnly: false });
    const row = (id: number) => after.find(r => Number(r.id) === id)!;
    expect(row(plain)).toMatchObject({ fact: 'The plain number is 555', context: 'kept ctx | restored: test' });
    expect(row(emptyCtx)).toMatchObject({ fact: 'The empty number is 111', context: 'restored: test' });
    expect(row(extractor!)).toMatchObject({ fact: 'The extractor number is 777', context: 'ctx | restored: test' });
    for (const [id, text] of [[changed!, 'changed'], [fenced!, 'fenced'], [superseded!, 'superseded']] as const) expect(row(id)).toMatchObject({ fact: REDACTED(text), context: 'ctx' });
    // A second apply finds nothing still as previewed; the caller's wrapper answers rows of the same ids.
    expect(await e.restoreRedactedFactTexts('default', approved, 'restored: again')).toEqual([]);
    expect(await e.transaction(tx => restoreRedactedRows(tx, 'default', []))).toEqual([]);
    const view = after.map(r => ({ fact: r.fact, context: r.context, row_num: (r as { row_num?: number | null }).row_num })).sort((x, y) => (x.fact < y.fact ? -1 : x.fact > y.fact ? 1 : 0));
    return { restored: done.map(id => row(id).fact), view };
  }));

parityTest('listProjectedFenceRows answers the ascending row numbers of the page\'s active facts that hold the given text', { methods: ['listProjectedFenceRows', 'insertFacts'] }, async (e, b) =>
  strict(b, ['listProjectedFenceRows'], async () => {
    await put(e, 'notes/fence-a', [{ fact: 'claim three' }, { fact: 'claim one' }, { fact: 'claim two', expired_at: new Date('2026-01-02T00:00:00.000Z') }, { fact: 'other text' }], 1);
    await put(e, 'notes/fence-b', [{ fact: 'claim one' }], 1);
    const rows = await e.listProjectedFenceRows('default', 'notes/fence-a', [1, 2, 3, 4], ['claim one', 'claim two', 'claim three']);
    expect(rows).toEqual([1, 2]);
    expect(rows.every(n => typeof n === 'number')).toBe(true);
    expect(await e.listProjectedFenceRows('default', 'notes/fence-a', [4], ['claim one'])).toEqual([]);
    expect(await e.listProjectedFenceRows('default', 'notes/fence-a', [], ['claim one'])).toEqual([]);
    expect(await e.listProjectedFenceRows('default', 'notes/fence-b', [1], ['claim one'])).toEqual([1]);
    expect(await e.listProjectedFenceRows('other-source', 'notes/fence-a', [1], ['claim one'])).toEqual([]);
    return rows;
  }));

parityTest('listUnexpiredFactIds answers the named active facts, ascending, and leaves out expired and unnamed ones', { methods: ['listUnexpiredFactIds', 'insertFacts'] }, async (e, b) =>
  strict(b, ['listUnexpiredFactIds'], async () => {
    const [first, expired, third, unnamed] = await put(e, 'notes/unexpired', [{ fact: 'u one' }, { fact: 'u two', expired_at: new Date('2026-01-02T00:00:00.000Z') }, { fact: 'u three' }, { fact: 'u four' }]);
    const rows = await e.listUnexpiredFactIds([third!, expired!, first!]);
    expect(rows).toEqual([first!, third!]);
    expect(rows.every(id => typeof id === 'number')).toBe(true);
    expect(rows.includes(unnamed!)).toBe(false);
    expect(await e.listUnexpiredFactIds([])).toEqual([]);
    return { roles: rows.map(id => id === first ? 'first' : id === third ? 'third' : 'unexpected') };
  }));

parityTest('readMaxFactRowNum answers the page\'s largest row number, expired rows included, and null for a page with none', { methods: ['readMaxFactRowNum', 'insertFacts'] }, async (e, b) =>
  strict(b, ['readMaxFactRowNum'], async () => {
    await put(e, 'notes/maxrow-a', [{ fact: 'm one' }, { fact: 'm two', expired_at: new Date('2026-01-02T00:00:00.000Z'), row_num: 9 }]);
    await put(e, 'notes/maxrow-b', [{ fact: 'm other' }], 3);
    const answers = { a: await e.readMaxFactRowNum('default', 'notes/maxrow-a'), b: await e.readMaxFactRowNum('default', 'notes/maxrow-b'),
      empty: await e.readMaxFactRowNum('default', 'notes/maxrow-none'), otherSource: await e.readMaxFactRowNum('other-source', 'notes/maxrow-a') };
    expect(answers).toEqual({ a: 9, b: 3, empty: null, otherSource: null });
    return answers;
  }));

parityTest('expireFactWithNote expires an active fact and appends its note once, and leaves expired and other-source facts alone', { methods: ['expireFactWithNote', 'insertFacts', 'listFactsByEntity', 'transaction'] }, async (e, b) =>
  strict(b, ['expireFactWithNote'], async () => {
    const [withCtx, noCtx, already, control] = await put(e, 'notes/expire-note', [{ fact: 'e with ctx', entity_slug: 'people/exp-n', context: 'old' }, { fact: 'e no ctx', entity_slug: 'people/exp-n', context: '' },
      { fact: 'e already', entity_slug: 'people/exp-n', context: 'keep', expired_at: new Date('2026-01-02T00:00:00.000Z') }, { fact: 'e control', entity_slug: 'people/exp-n', context: 'ctl' }]);
    const answers = await e.transaction(async tx => ({ withCtx: await tx.expireFactWithNote('default', withCtx!, 'retired: a'), noCtx: await tx.expireFactWithNote('default', noCtx!, 'retired: b'),
      already: await tx.expireFactWithNote('default', already!, 'retired: c'), wrongSource: await tx.expireFactWithNote('other-source', control!, 'retired: d') }));
    expect(answers).toEqual({ withCtx: true, noCtx: true, already: false, wrongSource: false });
    const rows = await e.listFactsByEntity('default', 'people/exp-n', { activeOnly: false });
    const cell = (id: number) => { const r = rows.find(x => Number(x.id) === id)!; return { context: r.context, expired: r.expired_at !== null, instant: id === already ? new Date(r.expired_at as Date).toISOString() : 'now' }; };
    expect(cell(withCtx!)).toEqual({ context: 'old | retired: a', expired: true, instant: 'now' });
    expect(cell(noCtx!)).toEqual({ context: 'retired: b', expired: true, instant: 'now' });
    expect(cell(already!)).toEqual({ context: 'keep', expired: true, instant: '2026-01-02T00:00:00.000Z' });
    expect(cell(control!)).toEqual({ context: 'ctl', expired: false, instant: 'now' });
    return { answers, view: [withCtx!, noCtx!, already!, control!].map(cell) };
  }));

parityTest('expirePageFactsBySource expires the page\'s active facts of the named sources and counts them, one source or two', { methods: ['expirePageFactsBySource', 'insertFacts', 'listFactsByEntity', 'transaction'] }, async (e, b) =>
  strict(b, ['expirePageFactsBySource'], async () => {
    const ent = { entity_slug: 'people/exp-s' };
    const [terminal, legacy, outcome, segment, alreadyDone, otherPage] = [
      ...await put(e, 'notes/expire-src', [{ fact: 's terminal', source: TERMINAL_AUDIT_SOURCE, ...ent }, { fact: 's legacy', source: LEGACY_TERMINAL_AUDIT_SOURCE, ...ent },
        { fact: 's outcome', source: NON_EXTRACTABLE_AUDIT_SOURCE, ...ent }, { fact: 's segment', ...ent },
        { fact: 's already', source: TERMINAL_AUDIT_SOURCE, expired_at: new Date('2026-01-02T00:00:00.000Z'), ...ent }]),
      ...await put(e, 'notes/expire-other', [{ fact: 's other page', source: TERMINAL_AUDIT_SOURCE, ...ent }]),
    ];
    const counts = await e.transaction(async tx => ({
      two: await tx.expirePageFactsBySource('default', 'notes/expire-src', [TERMINAL_AUDIT_SOURCE, LEGACY_TERMINAL_AUDIT_SOURCE]),
      two2: await tx.expirePageFactsBySource('default', 'notes/expire-src', [TERMINAL_AUDIT_SOURCE, LEGACY_TERMINAL_AUDIT_SOURCE]),
      one: await tx.expirePageFactsBySource('default', 'notes/expire-src', [NON_EXTRACTABLE_AUDIT_SOURCE]),
      otherSource: await tx.expirePageFactsBySource('other-source', 'notes/expire-src', [SEGMENT]),
    }));
    expect(counts).toEqual({ two: 2, two2: 0, one: 1, otherSource: 0 });
    const rows = await e.listFactsByEntity('default', 'people/exp-s', { activeOnly: false });
    const expired = (id: number) => rows.find(x => Number(x.id) === id)!.expired_at !== null;
    expect([terminal, legacy, outcome].map(id => expired(id!))).toEqual([true, true, true]);
    expect([segment, otherPage].map(id => expired(id!))).toEqual([false, false]);
    expect(expired(alreadyDone!)).toBe(true);
    return { counts, view: [terminal, legacy, outcome, segment, alreadyDone, otherPage].map(id => expired(id!)) };
  }));

parityTest('lockFactRows runs on the transaction engine, changes no row, and accepts an empty or unknown id list', { methods: ['lockFactRows', 'insertFacts', 'listFactsByEntity', 'transaction'] }, async (e, b) =>
  strict(b, ['lockFactRows'], async () => {
    const [one, two] = await put(e, 'notes/lock-rows', [{ fact: 'l one', entity_slug: 'people/lock-r' }, { fact: 'l two', entity_slug: 'people/lock-r' }]);
    const before = (await e.listFactsByEntity('default', 'people/lock-r', { activeOnly: false })).map(r => `${r.fact}|${r.context}|${r.expired_at}`);
    const inTx = await e.transaction(async tx => {
      const locked = await tx.lockFactRows('default', [one!, two!]);
      await tx.lockFactRows('default', []);
      await tx.lockFactRows('other-source', [one!]);
      await tx.lockFactRows('default', [999_999_999]);
      return locked;
    });
    expect(inTx).toBeUndefined();
    const after = (await e.listFactsByEntity('default', 'people/lock-r', { activeOnly: false })).map(r => `${r.fact}|${r.context}|${r.expired_at}`);
    expect(after).toEqual(before);
    // The conversation-labels writes the lock guards, in one transaction: the lock, then the expiry of the locked row.
    const retired = await e.transaction(async tx => { await tx.lockFactRows('default', [one!]); return tx.expireFactWithNote('default', one!, 'retired: lock'); });
    expect(retired).toBe(true);
    return { before, after };
  }));

/** A value, or the rejection as `{ code, message }`: the SQL arms bind `String(n)` and Postgres reads those digits with the column's own input function. */
async function settled<T>(run: () => Promise<T>): Promise<{ value: T } | { code: string | null; message: string }> {
  try { return { value: await run() }; }
  catch (error) { return { ...rejectionOf(error), message: error instanceof Error ? error.message : String(error) }; }
}

const RANGE = (text: string, type: string) => ({ code: '22003', message: `value "${text}" is out of range for type ${type}` });
const SYNTAX = (text: string, type: string) => ({ code: '22P02', message: `invalid input syntax for type ${type}: "${text}"` });

parityTest('a fact id binds as bigint: 2**53 and 2**62 read as ids that match nothing, a fraction and a value past int8 fail as the SQL cast does',
  { methods: ['listRedactedFactCandidates', 'listUnexpiredFactIds', 'lockFactRows', 'expireFactWithNote', 'restoreRedactedFactTexts', 'transaction'] },
  async (e, b) => strict(b, ['listRedactedFactCandidates', 'listUnexpiredFactIds', 'lockFactRows', 'expireFactWithNote', 'restoreRedactedFactTexts'], async () => {
    const restore = (id: number) => [{ id, from_text: REDACTED('x'), to_text: 'y', visibility: 'private', entity_slug: null, source_markdown_slug: null, row_num: null }];
    const reads = (id: number): Record<string, () => Promise<unknown>> => ({
      redacted: () => e.listRedactedFactCandidates(['default'], [id]),
      unexpired: () => e.listUnexpiredFactIds([id]),
      lock: () => e.transaction(tx => tx.lockFactRows('default', [id])),
      expire: () => e.transaction(tx => tx.expireFactWithNote('default', id, 'retired: big')),
      restore: () => e.transaction(tx => tx.restoreRedactedFactTexts('default', restore(id), 'restored: big')),
    });
    const names = Object.keys(reads(0));
    const answers = async (id: number): Promise<Record<string, unknown>> => Object.fromEntries(await Promise.all(Object.entries(reads(id)).map(async ([name, run]) => [name, await settled(run)] as const)));
    const out = { edge: await answers(2 ** 53), large: await answers(2 ** 62), fraction: await answers(1.5), past: await answers(2 ** 64) };
    const all = (answer: unknown) => Object.fromEntries(names.map(name => [name, answer]));
    expect(out.edge).toEqual({ redacted: { value: [] }, unexpired: { value: [] }, lock: { value: undefined }, expire: { value: false }, restore: { value: [] } });
    expect(out.large).toEqual(out.edge);
    expect(out.fraction).toEqual(all(SYNTAX('1.5', 'bigint')));
    expect(out.past).toEqual(all(RANGE('18446744073709552000', 'bigint')));
    return out;
  }));

parityTest('a fence row number binds as int: 2**53 and 2**31 are out of range, a fraction is not an integer, as the SQL cast says',
  { methods: ['listProjectedFenceRows'] },
  async (e, b) => strict(b, ['listProjectedFenceRows'], async () => {
    const rows = (rowNum: number) => settled(() => e.listProjectedFenceRows('default', 'notes/fence-a', [rowNum], ['claim one']));
    const out = { edge: await rows(2 ** 53), past: await rows(2 ** 31), top: await rows(2 ** 31 - 1), fraction: await rows(1.5) };
    expect(out).toEqual({ edge: RANGE('9007199254740992', 'integer'), past: RANGE('2147483648', 'integer'), top: { value: [] }, fraction: SYNTAX('1.5', 'integer') });
    return out;
  }));
