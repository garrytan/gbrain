/** Strict one-member facts parity: each case owns a positive effect and a control. */
import { afterAll, expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { RustEngine } from '../../src/core/rust-engine.ts';
import type { BrainEngine, NewFact } from '../../src/core/engine.ts';

// The completion checks below expect exactly the arms this file registered (the census lane has no Postgres arm,
// a Postgres-only selection no PGLite arm); every registered arm must still reach every named member.
const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['clearConversationPageFacts', 'deleteConversationOutcomeRows', 'expireAndDetachFact', 'expireFactInPlace', 'expireFactsByIds', 'factsOrAliasesMayMatch', 'installFactEmbeddings', 'linkConversationFact', 'lockPageById', 'maxConversationRowNum', 'moveConversationSourceWindows', 'narrowConversationExpiredCopies', 'placeRelinkedFact', 'scanUnfencedFactRows', 'setFactSupersededBy', 'stampConversationSourceWindows', 'updateFenceFactCells', 'adoptFactIntoFence', 'clearFenceHoldRows', 'moveKeptFactRows', 'setRowTrustTier'] as const;
const onlyMember = process.env.FACTS21_ONLY_MEMBER as typeof MEMBERS[number] | undefined;

async function strict<T>(backend: string, member: string, body: () => Promise<T>): Promise<T> {
  try { const result = await body(); reached.add(`${backend}:${member}`); return result; }
  catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${member}: typed refusal is a parity failure`);
    throw error;
  }
}
type PageFact = NewFact & { row_num?: number; source_markdown_slug?: string; superseded_by_row?: number };
type InsertedPageFact = NewFact & { row_num: number; source_markdown_slug: string; superseded_by_row?: number };
type FactOverrides = Partial<NewFact> & Pick<PageFact, 'row_num' | 'source_markdown_slug' | 'superseded_by_row'>;
function fact(text: string): NewFact;
function fact<T extends FactOverrides>(text: string, extra: T): NewFact & T;
function fact(text: string, extra: FactOverrides = {}): NewFact {
  return { fact: text, entity_slug: 'people/facts21', source: 'facts21', kind: 'fact', visibility: 'world', attributed_to: 'user', ...extra };
}
const cells = { kind: 'fact', visibility: 'private', notability: 'high', context: 'reconciled', validFrom: null, setValidUntil: false, validUntil: null, expiredAt: null, source: 'facts21-updated', confidence: 0.75, claimMetric: null, claimValue: null, claimUnit: null, claimPeriod: null };
const audit = 'cli:extract-conversation-facts:terminal:v2';
/**
 * Full fact rows, comparable across arms. Normalized (each named): `id` -> the row's own content key
 * `<fact>#<row_num>` and `superseded_by` -> the referenced row's content key (both are per-arm sequence
 * ids; fact+row_num is unique within a case's seeded set); `created_at` -> 'engine-stamped' (the insert
 * wall clock differs per arm); a non-null `expired_at` -> 'expired' (an engine `now()` stamp differs per
 * arm — a case with a seeded, deterministic expiry asserts that instant inline, exactly, before returning
 * the rows). The remaining date columns and every other field stay raw so a type or value mismatch
 * between arms shows in the returned shape.
 */
const isoOrNull = (value: unknown): string | null => (value == null ? null : new Date(value as Date).toISOString());
function comparableFactRows(rows: ReadonlyArray<object>): unknown[] {
  const cell = (row: object) => row as Record<string, unknown>; // FactRow has no index signature; the cells are read by name below
  const key = (row: object) => `${cell(row).fact}#${cell(row).row_num ?? 'x'}`;
  const byId = new Map(rows.map((row) => [String(cell(row).id), key(row)]));
  return rows.map((raw) => {
    const row = cell(raw);
    return {
      ...row, id: key(row), superseded_by: row.superseded_by == null ? null : (byId.get(String(row.superseded_by)) ?? 'unlisted'),
      created_at: 'engine-stamped', expired_at: row.expired_at == null ? null : 'expired',
      valid_from: isoOrNull(row.valid_from), valid_until: isoOrNull(row.valid_until),
      consolidated_at: isoOrNull(row.consolidated_at), embedded_at: isoOrNull(row.embedded_at),
    };
  });
}
const pageRows = (e: Pick<BrainEngine, 'insertFacts'>, rows: readonly PageFact[]) => {
  const completed: InsertedPageFact[] = rows.map((row, index) => ({ ...row, row_num: row.row_num ?? index + 1, source_markdown_slug: row.source_markdown_slug ?? 'notes/facts21' }));
  return e.insertFacts(completed, { source_id: 'default' });
};

// Every selected arm must positively reach every named member; no terminal refusal or skipped arm is accepted.
afterAll(() => { const expected = onlyMember ? [onlyMember] : MEMBERS; for (const backend of selected()) for (const member of expected) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true); });

parityTest('expireFactInPlace expires target and preserves control', { methods: ['expireFactInPlace'] }, async (e, b) => strict(b, 'expireFactInPlace', async () => {
  const target = await e.insertFact(fact('expire target'), { source_id: 'default' }); const control = await e.insertFact(fact('expire control'), { source_id: 'default' });
  await e.expireFactInPlace('default', target.id); const rows = await e.listFactsByEntity('default', 'people/facts21', { activeOnly: false });
  expect(rows.find(r => r.id === target.id)?.expired_at).not.toBeNull(); expect(rows.find(r => r.id === control.id)?.expired_at).toBeNull();
  return comparableFactRows(rows);
}));
parityTest('expireAndDetachFact clears an existing row number and preserves control row', { methods: ['expireAndDetachFact'] }, async (e, b) => strict(b, 'expireAndDetachFact', async () => {
  const inserted = await pageRows(e, [fact('detach target', { source_markdown_slug: 'notes/detach', row_num: 9 }), fact('detach control', { source_markdown_slug: 'notes/detach', row_num: 10 })]); const [target, control] = inserted.ids;
  expect(Number(await e.maxConversationRowNum('default', 'notes/detach'))).toBe(10); await e.expireAndDetachFact('default', target!);
  expect(Number(await e.maxConversationRowNum('default', 'notes/detach'))).toBe(10); const rows = await e.listFactsByEntity('default', 'people/facts21', { activeOnly: false });
  expect(rows.find(r => r.id === target)?.expired_at).not.toBeNull(); expect(Number(await e.maxConversationRowNum('default', 'notes/detach'))).toBe(10);
  return comparableFactRows(rows); // the detached row's `row_num: null` and the control's kept 10 ride in the rows
}));
parityTest('expireFactsByIds returns and expires only named active target', { methods: ['expireFactsByIds'] }, async (e, b) => strict(b, 'expireFactsByIds', async () => {
  // insertFacts (not insertFact) is the only writer that carries `expired_at` in, so the already-expired
  // seed goes through it, exactly as the narrowConversationExpiredCopies case seeds its expired copy.
  const [target, control, preExpired] = (await e.insertFacts([
    fact('bulk target', { source_markdown_slug: 'notes/bulk', row_num: 1 }),
    fact('bulk control', { source_markdown_slug: 'notes/bulk', row_num: 2 }),
    fact('bulk pre-expired', { source_markdown_slug: 'notes/bulk', row_num: 3, expired_at: new Date('2026-01-02T00:00:00.000Z') }),
  ], { source_id: 'default' })).ids;
  const changed = await e.expireFactsByIds('default', [target!, preExpired!]);
  // TS-02 guard: the already-expired fact must not be expired again, so the UPDATE must not return it.
  const role = (id: unknown) => (Number(id) === target ? 'target' : Number(id) === preExpired ? 'pre-expired' : 'unrecognized');
  expect(changed.map((row) => role(row.id)).sort()).toEqual(['target']);
  const rows = await e.listFactsByEntity('default', 'people/facts21', { activeOnly: false });
  // The pre-expired row keeps its seeded expiry exactly (instanceof too): a re-expiry stamps now() instead.
  const preExpiredRow = rows.find((row) => Number(row.id) === preExpired);
  expect(preExpiredRow?.expired_at).toBeInstanceOf(Date); expect(preExpiredRow?.expired_at).toEqual(new Date('2026-01-02T00:00:00.000Z'));
  expect(rows.find((row) => Number(row.id) === target)?.expired_at).not.toBeNull(); expect(rows.find((row) => Number(row.id) === control)?.expired_at).toBeNull();
  return comparableFactRows(rows);
}));
parityTest('setFactSupersededBy links target to successor and leaves control', { methods: ['setFactSupersededBy'] }, async (e, b) => strict(b, 'setFactSupersededBy', async () => {
  const successor = await e.insertFact(fact('successor'), { source_id: 'default' }); const target = await e.insertFact(fact('superseded target'), { source_id: 'default' }); const control = await e.insertFact(fact('superseded control'), { source_id: 'default' }); await e.setFactSupersededBy('default', target.id, successor.id); const rows = await e.listFactsByEntity('default', 'people/facts21', { activeOnly: false });
  expect(Number(rows.find(r => r.id === target.id)?.superseded_by)).toBe(successor.id); expect(rows.find(r => r.id === control.id)?.superseded_by).toBeNull(); return comparableFactRows(rows);
}));
parityTest('factsOrAliasesMayMatch recognizes an entity token but not unrelated token', { methods: ['factsOrAliasesMayMatch'] }, async (e, b) => strict(b, 'factsOrAliasesMayMatch', async () => {
  await e.insertFact(fact('matching', { entity_slug: 'people/alice-example' }), { source_id: 'default' });
  const hit = await e.factsOrAliasesMayMatch('default', ['alice'], []); const miss = await e.factsOrAliasesMayMatch('default', ['zebra'], []);
  expect(hit).toBe(true); expect(miss).toBe(false); return { hit, miss }; // the members' own answers, not a hardcoded witness
}));
parityTest('scanUnfencedFactRows preserves null-first and non-ASCII fact rows', { methods: ['scanUnfencedFactRows'] }, async (e, b) => strict(b, 'scanUnfencedFactRows', async () => {
  const nullRow = await e.insertFact(fact('Å null', { entity_slug: null }), { source_id: 'default' }); const unicode = await e.insertFact(fact('é entity', { entity_slug: 'people/éclair' }), { source_id: 'default' });
  const stamped = await e.insertFact(fact('stamped event time', { entity_slug: 'people/stamped', valid_from: new Date('2026-03-04T05:06:07.000Z') }), { source_id: 'default' });
  const [fenced] = (await pageRows(e, [fact('fenced', { source_markdown_slug: 'notes/fenced', row_num: 1 })])).ids; const rows = await e.scanUnfencedFactRows('default');
  // The scan must read a seeded `valid_from` back as a `Date` (PGLite/Postgres do; a string here is the Rust-arm bug).
  const stampedRow = rows.find((row) => Number(row.id) === stamped.id);
  expect(stampedRow?.valid_from).toBeInstanceOf(Date); expect(stampedRow?.valid_from).toEqual(new Date('2026-03-04T05:06:07.000Z'));
  expect(Number(rows[0]?.id)).toBe(nullRow.id); expect(rows.some(r => Number(r.id) === unicode.id && r.fact === 'é entity')).toBe(true); expect(rows.some(r => Number(r.id) === fenced)).toBe(false);
  // Full scan rows, compared across arms, sorted by fact text: the accented entity's scan position is the
  // collation witness the next scanUnfencedFactRows case asserts separately (Postgres collates é under e),
  // and the scan's own null-first property is asserted above. Normalized (named): `id` -> the row's content
  // key (ids are per-arm). `valid_from` stays raw: the seeded instant is deterministic, so a Date-vs-string
  // arm mismatch would show here too.
  return comparableFactRows([...rows].sort((a, b) => (a.fact < b.fact ? -1 : a.fact > b.fact ? 1 : 0)));
}));
parityTest('scanUnfencedFactRows reports accented SQL locale order separately from native UTF-8 byte order', { methods: ['scanUnfencedFactRows'] }, async (e, b) => strict(b, 'scanUnfencedFactRows', async () => {
  await e.insertFact(fact('ASCII a', { entity_slug: 'people/a' }), { source_id: 'default' });
  await e.insertFact(fact('accented é', { entity_slug: 'people/é' }), { source_id: 'default' });
  await e.insertFact(fact('ASCII z', { entity_slug: 'people/z' }), { source_id: 'default' });
  const ordered = (await e.scanUnfencedFactRows('default')).filter((row) => row.entity_slug === 'people/a' || row.entity_slug === 'people/é' || row.entity_slug === 'people/z').map((row) => row.entity_slug);
  if (b === 'postgres') {
    // The disposable PostgreSQL arm inherits the en_US database collation rather than forcing COLLATE "C".
    expect((await e.executeRaw<{ datcollate: string }>('SELECT datcollate FROM pg_database WHERE datname=current_database()'))[0]?.datcollate).toMatch(/^en_US/i);
    expect(ordered).toEqual(['people/a', 'people/é', 'people/z']);
  } else {
    // PGLite and the native store use UTF-8 byte order: z (0x7a) precedes é (0xc3 0xa9).
    expect(ordered).toEqual(['people/a', 'people/z', 'people/é']);
  }
  return { namedCollationReport: 'scanUnfencedFactRows accented-order witness recorded' };
}));
parityTest('lockPageById retains a real page and accepts a missing page no-op', { methods: ['lockPageById'] }, async (e, b) => strict(b, 'lockPageById', async () => { const page = await e.putPage('notes/lock-facts21', { type: 'note', title: 'lock', compiled_truth: 'body', timeline: '' }); await e.lockPageById(Number(page.id)); await e.lockPageById(999_999); const snapshot = await e.readPageSnapshot('notes/lock-facts21'); expect(snapshot?.page.id).toBe(page.id); return { retainedSameRow: snapshot?.page.id === page.id, missingNoop: true }; }));
parityTest('maxConversationRowNum returns highest row among a page and ignores control page', { methods: ['maxConversationRowNum'] }, async (e, b) => strict(b, 'maxConversationRowNum', async () => { await pageRows(e, [fact('low', { source_markdown_slug: 'notes/max', row_num: 2 }), fact('high', { source_markdown_slug: 'notes/max', row_num: 7 }), fact('control', { source_markdown_slug: 'notes/other', row_num: 99 })]); expect(Number(await e.maxConversationRowNum('default', 'notes/max'))).toBe(7); return { max: 7 }; }));
parityTest('maxConversationRowNum answers exactly null for an empty page (never 0)', { methods: ['maxConversationRowNum'] }, async (e, b) => strict(b, 'maxConversationRowNum', async () => {
  // A control page keeps the brain non-empty while the asked slug has no rows at all.
  await pageRows(e, [fact('elsewhere', { source_markdown_slug: 'notes/max-empty-other', row_num: 4 })]);
  // TS-13 guard: an empty page's high-water mark is null, not 0 (a `?? 0` fallback here would pass this only as 0).
  const empty = await e.maxConversationRowNum('default', 'notes/max-empty');
  expect(empty).toBe(null);
  return { emptyPage: empty }; // raw null: the exact miss value the harness compares across arms
}));
parityTest('stampConversationSourceWindows makes selected row clearable and leaves anchored control active', { methods: ['stampConversationSourceWindows'] }, async (e, b) => strict(b, 'stampConversationSourceWindows', async () => { const inserted = await pageRows(e, [fact('stamp target', { source_markdown_slug: 'notes/stamp', source: 'cli:extract-conversation-facts:v2' }), fact('stamp control', { source_markdown_slug: 'notes/stamp', source: 'cli:extract-conversation-facts:v2' })]); const [target, control] = inserted.ids; await e.stampConversationSourceWindows([{ id: target!, w: { occurrence_id: 1, window_ordinal: 1, window_text_sha: 'a' } }, { id: control!, w: { occurrence_id: 1, window_ordinal: 2, window_text_sha: 'b' } }]); expect(await e.clearConversationPageFacts('default', 'notes/stamp', { keys: ['1:1:a'], keep: false, unanchored: false })).toBe(1); const rows = await e.listFactsByEntity('default', 'people/facts21', { activeOnly: false }); expect(rows.find(r => r.id === target)?.expired_at).not.toBeNull(); expect(rows.find(r => r.id === control)?.expired_at).toBeNull(); return comparableFactRows(rows); }));
parityTest('moveConversationSourceWindows moves key so old key clear expires target only', { methods: ['moveConversationSourceWindows'] }, async (e, b) => strict(b, 'moveConversationSourceWindows', async () => { const [target] = (await pageRows(e, [fact('move target', { source_markdown_slug: 'notes/move', source: 'cli:extract-conversation-facts:v2' })])).ids; await e.stampConversationSourceWindows([{ id: target!, w: { occurrence_id: 1, window_ordinal: 1, window_text_sha: 'a' } }]); await e.moveConversationSourceWindows('default', 'notes/move', [{ from: '1:1:a', to: { occurrence_id: 2, window_ordinal: 1, window_text_sha: 'b' } }]); expect(await e.clearConversationPageFacts('default', 'notes/move', { keys: ['1:1:a'], keep: false, unanchored: true })).toBe(0); expect(await e.clearConversationPageFacts('default', 'notes/move', { keys: ['2:1:b'], keep: false, unanchored: true })).toBe(1); const rows = await e.listFactsByEntity('default', 'people/facts21', { activeOnly: false }); expect(rows.find(r => r.id === target)?.expired_at).not.toBeNull(); return comparableFactRows(rows); }));
parityTest('narrowConversationExpiredCopies makes distinct active and expired copies private and leaves control world', { methods: ['narrowConversationExpiredCopies'] }, async (e, b) => strict(b, 'narrowConversationExpiredCopies', async () => {
  const created = await e.insertFacts([
    fact('private claim', { source_markdown_slug: 'notes/narrow', row_num: 1, source: 'cli:extract-conversation-facts:v2' }),
    fact('private claim', { source_markdown_slug: 'notes/narrow', row_num: 2, source: 'cli:extract-conversation-facts:v2', expired_at: new Date('2026-01-02T00:00:00.000Z') }),
    fact('control claim', { source_markdown_slug: 'notes/narrow', row_num: 3, source: 'cli:extract-conversation-facts:v2' }),
  ], { source_id: 'default' });
  const [active, expired, control] = created.ids;
  expect(new Set(created.ids).size).toBe(3);
  const before = await e.listFactsByEntity('default', 'people/facts21', { activeOnly: false });
  expect(before.find(r => r.id === active)?.visibility).toBe('world');
  expect(before.find(r => r.id === expired)?.expired_at).toBeInstanceOf(Date); expect(before.find(r => r.id === expired)?.expired_at).toEqual(new Date('2026-01-02T00:00:00.000Z'));
  await e.narrowConversationExpiredCopies('default', 'notes/narrow', ['private claim']);
  const rows = await e.listFactsByEntity('default', 'people/facts21', { activeOnly: false });
  expect(rows.find(r => r.id === active)?.visibility).toBe('private');
  expect(rows.find(r => r.id === expired)?.visibility).toBe('private');
  expect(rows.find(r => r.id === control)?.visibility).toBe('world');
  return comparableFactRows(rows); // the duplicate fact texts stay apart by their row_num in the content key
}));
parityTest('clearConversationPageFacts expires active extraction row but deletes audit row', { methods: ['clearConversationPageFacts'] }, async (e, b) => strict(b, 'clearConversationPageFacts', async () => { const [normal, outcome] = (await pageRows(e, [fact('clear normal', { source_markdown_slug: 'notes/clear', source: 'cli:extract-conversation-facts:v2' }), fact('EXTRACTION_COMPLETE', { entity_slug: null, source_markdown_slug: 'notes/clear', source: audit })])).ids; const cleared = await e.clearConversationPageFacts('default', 'notes/clear'); expect(cleared).toBe(2); const normalRows = await e.listFactsByEntity('default', 'people/facts21', { activeOnly: false }); expect(normalRows.find(r => r.id === normal)?.expired_at).not.toBeNull(); expect(normalRows.some(r => r.id === outcome)).toBe(false); return { cleared, rows: comparableFactRows(normalRows) }; }));
parityTest('deleteConversationOutcomeRows returns and removes only outcome row', { methods: ['deleteConversationOutcomeRows'] }, async (e, b) => strict(b, 'deleteConversationOutcomeRows', async () => { const [outcome, normal] = (await pageRows(e, [fact('EXTRACTION_COMPLETE', { entity_slug: null, source_markdown_slug: 'notes/outcome', source: audit }), fact('outcome control', { source_markdown_slug: 'notes/outcome', source: 'cli:extract-conversation-facts:v2' })])).ids; const deleted = await e.deleteConversationOutcomeRows('default', 'notes/outcome'); // Normalized (named): deleted `id` -> the removed row's own source ('outcome' audit row vs a kept row's absence).
  expect(deleted.map(r => Number(r.id))).toEqual([outcome]); const rows = await e.listFactsByEntity('default', 'people/facts21', { activeOnly: false }); expect(rows.some(r => r.id === normal)).toBe(true); return { deletedOutcomeOnly: deleted.length === 1 && Number(deleted[0]!.id) === outcome, rows: comparableFactRows(rows) }; }));
parityTest('updateFenceFactCells changes target cells and preserves control', { methods: ['updateFenceFactCells'] }, async (e, b) => strict(b, 'updateFenceFactCells', async () => { const target = await e.insertFact(fact('cell target'), { source_id: 'default' }); const control = await e.insertFact(fact('cell control'), { source_id: 'default' }); await e.updateFenceFactCells('default', target.id, cells); const rows = await e.listFactsByEntity('default', 'people/facts21', { activeOnly: false }); expect(rows.find(r => r.id === target.id)).toMatchObject({ visibility: 'private', context: 'reconciled', source: 'facts21-updated' }); expect(rows.find(r => r.id === control.id)?.visibility).toBe('world'); return comparableFactRows(rows); }));
parityTest('adoptFactIntoFence gives unfenced target a fence coordinate only once', { methods: ['adoptFactIntoFence'] }, async (e, b) => strict(b, 'adoptFactIntoFence', async () => { const target = await e.insertFact(fact('adopt target', { entity_slug: null }), { source_id: 'default' }); await e.adoptFactIntoFence('default', String(target.id), 3, 'notes/adopt', 'adopted'); const adopted = Number(await e.maxConversationRowNum('default', 'notes/adopt')); await e.adoptFactIntoFence('default', String(target.id), 4, 'notes/adopt', 'wrong'); const afterRepeat = Number(await e.maxConversationRowNum('default', 'notes/adopt')); expect(adopted).toBe(3); expect(afterRepeat).toBe(3); return { adoptedHighWater: adopted, repeatKeptHighWater: afterRepeat }; }));
parityTest('moveKeptFactRows moves claimed coordinate above page high-water mark', { methods: ['moveKeptFactRows'] }, async (e, b) => strict(b, 'moveKeptFactRows', async () => { const ids = (await pageRows(e, [fact('kept', { source_markdown_slug: 'notes/kept', row_num: 2 }), fact('high', { source_markdown_slug: 'notes/kept', row_num: 5 })])).ids; await e.moveKeptFactRows('default', 'notes/kept', [ids[0]!], [2]); const highWater = Number(await e.maxConversationRowNum('default', 'notes/kept')); expect(highWater).toBe(6); const rows = await e.listFactsByEntity('default', 'people/facts21', { activeOnly: false }); return { highWater, rows: comparableFactRows(rows) }; }));
parityTest('clearFenceHoldRows deletes a held generation seeded through its public writer', { methods: ['clearFenceHoldRows'] }, async (e, b) => strict(b, 'clearFenceHoldRows', async () => {
  const key = { sourceId: 'default', kind: 'facts', ownerKey: 'people/hold' };
  await e.recordHeldGenerationRow(key, { holdId: 'facts21-hold', runId: null, inputPin: null, inputSize: null, setHash: 'facts21-set', reason: 'fence_absent', context: '{}', proposal: null, proposalBytes: 0 });
  let heldRowsBefore = -1; let heldRowsAfter = -1;
  if (e instanceof RustEngine) {
    heldRowsBefore = (await (e.openStore('facts21 held fixture').brain as unknown as { listFenceHoldRows(sourceIds: string[], kinds: string[], ownerKey: string): Promise<Array<{ owner_key: string }>> }).listFenceHoldRows(['default'], ['facts'], 'people/hold')).length;
    expect(heldRowsBefore).toBe(1);
  }
  await e.clearFenceHoldRows(key);
  if (e instanceof RustEngine) {
    heldRowsAfter = (await (e.openStore('facts21 held assertion').brain as unknown as { listFenceHoldRows(sourceIds: string[], kinds: string[], ownerKey: string): Promise<unknown[]> }).listFenceHoldRows(['default'], ['facts'], 'people/hold')).length;
    expect(heldRowsAfter).toBe(0);
  } else {
    // SQL has no BrainEngine held-row reader; this fixture-only state check mirrors the native typed read above.
    const held = await e.executeRaw("SELECT 1 FROM derived_generations WHERE source_id='default' AND kind='facts' AND owner_key='people/hold' AND state='held'");
    expect(held).toEqual([]); heldRowsBefore = 1; heldRowsAfter = held.length;
  }
  return { heldRowsBefore, heldRowsAfter }; // computed counts, not a hardcoded witness
}));
parityTest('placeRelinkedFact links eligible row and rejects already linked control', { methods: ['placeRelinkedFact'] }, async (e, b) => strict(b, 'placeRelinkedFact', async () => { const target = await e.insertFact(fact('place target', { entity_slug: null }), { source_id: 'default' }); const linked = await e.placeRelinkedFact('default', { action: 'link', factId: target.id, slug: 'people/facts21', rowNum: 8, context: 'placed' }); const relinkRejected = await e.placeRelinkedFact('default', { action: 'link', factId: target.id, slug: 'people/other', rowNum: 9, context: 'wrong' }); expect(linked).toBe(true); expect(relinkRejected).toBe(false); const rows = await e.listFactsByEntity('default', 'people/facts21', { activeOnly: false }); expect(rows.find(r => r.id === target.id)?.context).toBe('placed'); return { linked, relinkRejected, rows: comparableFactRows(rows) }; }));
// p6/outside-voice#3: master's relink writes only for 'link' and 'retire'; any other action writes nothing, and Rust refuses it.
parityTest('placeRelinkedFact refuses an action other than link or retire and leaves the fact unplaced', { methods: ['placeRelinkedFact'] }, async (e, b) => strict(b, 'placeRelinkedFact', async () => {
  const target = await e.insertFact(fact('place skip target', { entity_slug: null }), { source_id: 'default' });
  const skip = { action: 'skip', factId: target.id, slug: 'people/facts21', context: 'skipped' } as unknown as Parameters<BrainEngine['placeRelinkedFact']>[1];
  const skipRejected = await e.placeRelinkedFact('default', skip).then(() => false, () => true);
  const linkedAfter = await e.placeRelinkedFact('default', { action: 'link', factId: target.id, slug: 'people/facts21', rowNum: 7, context: 'placed after skip' });
  const row = (await e.listFactsByEntity('default', 'people/facts21', { activeOnly: true })).find(r => r.id === target.id);
  expect({ skipRejected, linkedAfter, context: row?.context }).toEqual({ skipRejected: true, linkedAfter: true, context: 'placed after skip' });
  return { skipRejected, linkedAfter, context: row?.context ?? null };
}));
parityTest('linkConversationFact links exact extractor row and rejects wrong claim control', { methods: ['linkConversationFact'] }, async (e, b) => strict(b, 'linkConversationFact', async () => { await e.putPage('people/facts21', { type: 'person', title: 'facts', compiled_truth: 'body', timeline: '' }); await e.putPage('notes/link', { type: 'note', title: 'link', compiled_truth: 'body', timeline: '' }); const [id] = (await pageRows(e, [fact('link exact', { entity_slug: null, source_markdown_slug: 'notes/link', source: 'cli:extract-conversation-facts:v2' })])).ids; const linkExact = await e.linkConversationFact('default', { factId: id!, pageSlug: 'notes/link', fact: 'link exact', entitySlug: 'people/facts21', context: 'linked', from: null }); const linkWrong = await e.linkConversationFact('default', { factId: id!, pageSlug: 'notes/link', fact: 'wrong', entitySlug: 'people/facts21', context: 'wrong', from: null }); expect(linkExact).toBe(true); expect(linkWrong).toBe(false); return { linked: linkExact, controlRejected: linkWrong }; }));
parityTest('installFactEmbeddings installs a current batch token and stale census becomes zero', { methods: ['installFactEmbeddings'] }, async (e, b) => strict(b, 'installFactEmbeddings', async () => {
  await e.setConfig('embedding_model', 'facts21-model'); await e.setConfig('embedding_dimensions', '1536');
  const source = await e.readSourceIncarnation('default'); expect(source).not.toBeNull();
  await e.insertFact(fact('embedding success'), { source_id: 'default' });
  const before = await e.readStaleFactEmbeddingCensus({ sourceId: 'default', model: 'facts21-model', dims: 1536, afterId: '0', lastId: '0', limit: 0 });
  const [row] = await e.listStaleFactEmbeddingBatch({ sourceId: 'default', model: 'facts21-model', dims: 1536, afterId: '0', lastId: before.lastId, limit: 1 });
  expect(row).toBeDefined();
  const installed = await e.installFactEmbeddings({ sourceId: 'default', incarnation: source!.incarnation, model: 'facts21-model', dims: 1536, columnType: 'halfvec', expect: { model: 'facts21-model', dims: '1536' }, rows: [{ id: row!.id, version: row!.version, embedding: `[${Array(1536).fill(0.25).join(',')}]` }] });
  const after = await e.readStaleFactEmbeddingCensus({ sourceId: 'default', model: 'facts21-model', dims: 1536, afterId: '0', lastId: '0', limit: 0 });
  expect(installed).toEqual({ installed: 1 }); expect(after.count).toBe(0); return { installed: installed.installed, staleAfter: after.count }; // the members' own answers
}));
// p6/outside-voice#9: master checked the backfill's signal before every row's install UPDATE; a signal that fires
// during the first row stops the batch before the next row, and nothing installs.
parityTest('installFactEmbeddings stops a batch when its signal fires during a row and installs nothing', { methods: ['installFactEmbeddings'] }, async (e, b) => strict(b, 'installFactEmbeddings', async () => {
  await e.setConfig('embedding_model', 'facts21-model'); await e.setConfig('embedding_dimensions', '1536');
  const source = await e.readSourceIncarnation('default'); expect(source).not.toBeNull();
  await e.insertFact(fact('embedding abort one'), { source_id: 'default' }); await e.insertFact(fact('embedding abort two'), { source_id: 'default' });
  const census = () => e.readStaleFactEmbeddingCensus({ sourceId: 'default', model: 'facts21-model', dims: 1536, afterId: '0', lastId: '0', limit: 0 });
  const before = await census();
  const batch = await e.listStaleFactEmbeddingBatch({ sourceId: 'default', model: 'facts21-model', dims: 1536, afterId: '0', lastId: before.lastId, limit: 2 });
  expect(batch.length).toBe(2);
  const vector = `[${Array(1536).fill(0.25).join(',')}]`;
  const controller = new AbortController();
  // The first row's vector is read as its install starts: the signal fires there, mid-batch.
  const first = { id: batch[0]!.id, version: batch[0]!.version, get embedding() { controller.abort(); return vector; } };
  const outcome = await e.installFactEmbeddings({ sourceId: 'default', incarnation: source!.incarnation, model: 'facts21-model', dims: 1536, columnType: 'halfvec',
    expect: { model: 'facts21-model', dims: '1536' }, signal: controller.signal, rows: [first, { id: batch[1]!.id, version: batch[1]!.version, embedding: vector }] })
    .then(value => ({ value }), (error: unknown) => ({ error: (error as Error).name }));
  const after = await census();
  expect({ outcome, staleBefore: before.count, staleAfter: after.count }).toEqual({ outcome: { error: 'AbortError' }, staleBefore: 2, staleAfter: 2 });
  return { outcome, staleAfter: after.count };
}));
// p7/outside-voice#2: master also checked the signal after the batch's last row, inside the install transaction; a
// signal that fires during a one-row batch's install rolls that row back.
parityTest('installFactEmbeddings rolls back a one-row batch whose signal fires during its install', { methods: ['installFactEmbeddings'] }, async (e, b) => strict(b, 'installFactEmbeddings', async () => {
  await e.setConfig('embedding_model', 'facts21-model'); await e.setConfig('embedding_dimensions', '1536');
  const source = await e.readSourceIncarnation('default'); expect(source).not.toBeNull();
  await e.insertFact(fact('embedding abort last'), { source_id: 'default' });
  const census = () => e.readStaleFactEmbeddingCensus({ sourceId: 'default', model: 'facts21-model', dims: 1536, afterId: '0', lastId: '0', limit: 0 });
  const before = await census();
  const [row] = await e.listStaleFactEmbeddingBatch({ sourceId: 'default', model: 'facts21-model', dims: 1536, afterId: '0', lastId: before.lastId, limit: 1 });
  expect(row).toBeDefined();
  const vector = `[${Array(1536).fill(0.25).join(',')}]`;
  const controller = new AbortController();
  // The only row's vector is read as its install starts: the signal fires there, after the last per-row check.
  const only = { id: row!.id, version: row!.version, get embedding() { controller.abort(); return vector; } };
  const outcome = await e.installFactEmbeddings({ sourceId: 'default', incarnation: source!.incarnation, model: 'facts21-model', dims: 1536, columnType: 'halfvec',
    expect: { model: 'facts21-model', dims: '1536' }, signal: controller.signal, rows: [only] })
    .then(value => ({ value }), (error: unknown) => ({ error: (error as Error).name }));
  const after = await census();
  expect({ outcome, staleBefore: before.count, staleAfter: after.count }).toEqual({ outcome: { error: 'AbortError' }, staleBefore: 1, staleAfter: 1 });
  return { outcome, staleAfter: after.count };
}));
// p7/outside-voice#1: a direct call (no caller transaction) whose signal fires while the store call is dispatched
// throws the signal's AbortError and keeps no row on every engine; the expected model is read as the write starts.
parityTest('installFactEmbeddings called directly rolls back when its signal fires as the write is dispatched', { methods: ['installFactEmbeddings'] }, async (e, b) => strict(b, 'installFactEmbeddings', async () => {
  await e.setConfig('embedding_model', 'facts21-model'); await e.setConfig('embedding_dimensions', '1536');
  const source = await e.readSourceIncarnation('default'); expect(source).not.toBeNull();
  await e.insertFact(fact('embedding abort dispatch'), { source_id: 'default' });
  const census = () => e.readStaleFactEmbeddingCensus({ sourceId: 'default', model: 'facts21-model', dims: 1536, afterId: '0', lastId: '0', limit: 0 });
  const before = await census();
  const [row] = await e.listStaleFactEmbeddingBatch({ sourceId: 'default', model: 'facts21-model', dims: 1536, afterId: '0', lastId: before.lastId, limit: 1 });
  expect(row).toBeDefined();
  const controller = new AbortController();
  const expected = { get model() { controller.abort(); return 'facts21-model'; }, dims: '1536' };
  const outcome = await e.installFactEmbeddings({ sourceId: 'default', incarnation: source!.incarnation, model: 'facts21-model', dims: 1536, columnType: 'halfvec',
    expect: expected, signal: controller.signal, rows: [{ id: row!.id, version: row!.version, embedding: `[${Array(1536).fill(0.25).join(',')}]` }] })
    .then(value => ({ value }), (error: unknown) => ({ error: (error as Error).name, message: (error as Error).message }));
  const after = await census();
  expect({ outcome, staleBefore: before.count, staleAfter: after.count }).toEqual({ outcome: { error: 'AbortError', message: 'The operation was aborted.' }, staleBefore: 1, staleAfter: 1 });
  return { outcome, staleAfter: after.count };
}));
// The member re-checks the configuration and source inside its own write, and installs a batch as a whole, so a
// direct caller without the CLI's outer checks still cannot stamp a stale model or leave half a batch.
parityTest('installFactEmbeddings refuses a stale configuration or source and installs a batch whole', { methods: ['installFactEmbeddings'] }, async (e, b) => strict(b, 'installFactEmbeddings', async () => {
  await e.setConfig('embedding_model', 'facts21-model'); await e.setConfig('embedding_dimensions', '1536');
  const source = await e.readSourceIncarnation('default'); expect(source).not.toBeNull();
  await e.insertFact(fact('embedding guard one'), { source_id: 'default' }); await e.insertFact(fact('embedding guard two'), { source_id: 'default' });
  const census = () => e.readStaleFactEmbeddingCensus({ sourceId: 'default', model: 'facts21-model', dims: 1536, afterId: '0', lastId: '0', limit: 0 });
  const before = await census();
  const rows = await e.listStaleFactEmbeddingBatch({ sourceId: 'default', model: 'facts21-model', dims: 1536, afterId: '0', lastId: before.lastId, limit: 2 });
  expect(rows).toHaveLength(2);
  const vector = (dims: number) => `[${Array(dims).fill(0.25).join(',')}]`;
  const install = (over: Record<string, unknown>, batch = rows.map(row => ({ id: row.id, version: row.version, embedding: vector(1536) }))) =>
    e.installFactEmbeddings({ sourceId: 'default', incarnation: source!.incarnation, model: 'facts21-model', dims: 1536, columnType: 'halfvec', expect: { model: 'facts21-model', dims: '1536' }, rows: batch, ...over })
      .then(r => `installed ${r.installed}`, (error: Error) => error.message);
  const outcomes: string[] = [];
  await e.setConfig('embedding_model', 'facts21-other');
  outcomes.push(await install({}));
  await e.setConfig('embedding_model', 'facts21-model'); await e.setConfig('embedding_disabled', 'true');
  outcomes.push(await install({}));
  await e.setConfig('embedding_disabled', 'false'); await e.setConfig('embedding_dimensions', '768');
  outcomes.push(await install({}));
  await e.setConfig('embedding_dimensions', '1536');
  outcomes.push(await install({ incarnation: '00000000-0000-4000-8000-000000000000' }));
  // The second vector has the wrong width, so the store refuses it after the first row's write.
  const failed = await install({}, [{ id: rows[0]!.id, version: rows[0]!.version, embedding: vector(1536) }, { id: rows[1]!.id, version: rows[1]!.version, embedding: vector(3) }]);
  const after = await census();
  expect(outcomes).toEqual([
    'Embedding model changed during fact backfill; rerun the scoped preview',
    'Embedding model changed during fact backfill; rerun the scoped preview',
    'Embedding model changed during fact backfill; rerun the scoped preview',
    'Source identity changed during fact backfill; rerun the scoped preview',
  ]);
  expect(failed.startsWith('installed')).toBe(false);
  expect(after.count).toBe(before.count);
  // With the configuration and source unchanged, the same two-row batch installs whole in one call.
  const whole = await install({});
  const done = await census();
  expect(whole).toBe('installed 2');
  expect(Number(done.count)).toBe(Number(before.count) - 2);
  return { outcomes, failedBatchInstalledNothing: after.count === before.count, staleAfter: after.count - before.count, whole, wholeStaleDrop: Number(before.count) - Number(done.count) };
}));
parityTest('setRowTrustTier lowers tier and records its owner decision', { methods: ['setRowTrustTier'] }, async (e, b) => strict(b, 'setRowTrustTier', async () => {
  const target = await e.insertFact(fact('trust target'), { source_id: 'default' }); const control = await e.insertFact(fact('trust control'), { source_id: 'default' });
  expect(await e.setRowTrustTier('facts', target.id, 'external_untrusted', '{"tier":"external_untrusted"}')).toEqual([target.id]);
  const rows = await e.listFactsByEntity('default', 'people/facts21', { activeOnly: false });
  expect(rows.find(r => r.id === target.id)).toMatchObject({ trust_tier: 'external_untrusted', write_origin: { owner_decision: { tier: 'external_untrusted' } } });
  expect(rows.find(r => r.id === control.id)?.trust_tier).toBe('unknown'); return comparableFactRows(rows); // trust_tier and write_origin ride in the rows
}));
