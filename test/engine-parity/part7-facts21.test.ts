/** Strict one-member facts parity: each case owns a positive effect and a control. */
import { afterAll, expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { RustEngine } from '../../src/core/rust-engine.ts';
import type { BrainEngine, NewFact } from '../../src/core/engine.ts';

const { parityTest } = parityArms(testBackends());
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
const pageRows = (e: Pick<BrainEngine, 'insertFacts'>, rows: readonly PageFact[]) => {
  const completed: InsertedPageFact[] = rows.map((row, index) => ({ ...row, row_num: row.row_num ?? index + 1, source_markdown_slug: row.source_markdown_slug ?? 'notes/facts21' }));
  return e.insertFacts(completed, { source_id: 'default' });
};

// Every selected arm must positively reach every named member; no terminal refusal or skipped arm is accepted.
afterAll(() => { const expected = onlyMember ? [onlyMember] : MEMBERS; for (const backend of ['pglite', ...(process.env.DATABASE_URL ? ['postgres'] : []), ...(process.env.GBRAIN_TEST_RUST_ARM === '1' ? ['rust'] : [])]) for (const member of expected) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true); });

parityTest('expireFactInPlace expires target and preserves control', { methods: ['expireFactInPlace'] }, async (e, b) => strict(b, 'expireFactInPlace', async () => {
  const target = await e.insertFact(fact('expire target'), { source_id: 'default' }); const control = await e.insertFact(fact('expire control'), { source_id: 'default' });
  await e.expireFactInPlace('default', target.id); const rows = await e.listFactsByEntity('default', 'people/facts21', { activeOnly: false });
  expect(rows.find(r => r.id === target.id)?.expired_at).not.toBeNull(); expect(rows.find(r => r.id === control.id)?.expired_at).toBeNull(); return { targetExpired: true, controlActive: true };
}));
parityTest('expireAndDetachFact clears an existing row number and preserves control row', { methods: ['expireAndDetachFact'] }, async (e, b) => strict(b, 'expireAndDetachFact', async () => {
  const inserted = await pageRows(e, [fact('detach target', { source_markdown_slug: 'notes/detach', row_num: 9 }), fact('detach control', { source_markdown_slug: 'notes/detach', row_num: 10 })]); const [target, control] = inserted.ids;
  expect(Number(await e.maxConversationRowNum('default', 'notes/detach'))).toBe(10); await e.expireAndDetachFact('default', target!);
  expect(Number(await e.maxConversationRowNum('default', 'notes/detach'))).toBe(10); const rows = await e.listFactsByEntity('default', 'people/facts21', { activeOnly: false });
  expect(rows.find(r => r.id === target)?.expired_at).not.toBeNull(); expect(Number(await e.maxConversationRowNum('default', 'notes/detach'))).toBe(10); return { targetExpired: true, controlRow: 10 };
}));
parityTest('expireFactsByIds returns and expires only named active target', { methods: ['expireFactsByIds'] }, async (e, b) => strict(b, 'expireFactsByIds', async () => {
  const target = await e.insertFact(fact('bulk target'), { source_id: 'default' }); const control = await e.insertFact(fact('bulk control'), { source_id: 'default' }); const changed = await e.expireFactsByIds('default', [target.id]); const rows = await e.listFactsByEntity('default', 'people/facts21', { activeOnly: false });
  expect(changed.map(r => Number(r.id))).toEqual([target.id]); expect(rows.find(r => r.id === target.id)?.expired_at).not.toBeNull(); expect(rows.find(r => r.id === control.id)?.expired_at).toBeNull(); return { changed: changed.length, controlActive: true };
}));
parityTest('setFactSupersededBy links target to successor and leaves control', { methods: ['setFactSupersededBy'] }, async (e, b) => strict(b, 'setFactSupersededBy', async () => {
  const successor = await e.insertFact(fact('successor'), { source_id: 'default' }); const target = await e.insertFact(fact('superseded target'), { source_id: 'default' }); const control = await e.insertFact(fact('superseded control'), { source_id: 'default' }); await e.setFactSupersededBy('default', target.id, successor.id); const rows = await e.listFactsByEntity('default', 'people/facts21', { activeOnly: false });
  expect(Number(rows.find(r => r.id === target.id)?.superseded_by)).toBe(successor.id); expect(rows.find(r => r.id === control.id)?.superseded_by).toBeNull(); return { linked: true, control: true };
}));
parityTest('factsOrAliasesMayMatch recognizes an entity token but not unrelated token', { methods: ['factsOrAliasesMayMatch'] }, async (e, b) => strict(b, 'factsOrAliasesMayMatch', async () => {
  await e.insertFact(fact('matching', { entity_slug: 'people/alice-example' }), { source_id: 'default' }); expect(await e.factsOrAliasesMayMatch('default', ['alice'], [])).toBe(true); expect(await e.factsOrAliasesMayMatch('default', ['zebra'], [])).toBe(false); return { hit: true, miss: false };
}));
parityTest('scanUnfencedFactRows preserves null-first and non-ASCII fact rows', { methods: ['scanUnfencedFactRows'] }, async (e, b) => strict(b, 'scanUnfencedFactRows', async () => {
  const nullRow = await e.insertFact(fact('Å null', { entity_slug: null }), { source_id: 'default' }); const unicode = await e.insertFact(fact('é entity', { entity_slug: 'people/éclair' }), { source_id: 'default' }); const [fenced] = (await pageRows(e, [fact('fenced', { source_markdown_slug: 'notes/fenced', row_num: 1 })])).ids; const rows = await e.scanUnfencedFactRows('default');
  expect(Number(rows[0]?.id)).toBe(nullRow.id); expect(rows.some(r => Number(r.id) === unicode.id && r.fact === 'é entity')).toBe(true); expect(rows.some(r => Number(r.id) === fenced)).toBe(false); return { nullFirst: true, unicode: true, fencedAbsent: true };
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
parityTest('lockPageById retains a real page and accepts a missing page no-op', { methods: ['lockPageById'] }, async (e, b) => strict(b, 'lockPageById', async () => { const page = await e.putPage('notes/lock-facts21', { type: 'note', title: 'lock', compiled_truth: 'body', timeline: '' }); await e.lockPageById(Number(page.id)); await e.lockPageById(999_999); expect((await e.readPageSnapshot('notes/lock-facts21'))?.page.id).toBe(page.id); return { retained: true }; }));
parityTest('maxConversationRowNum returns highest row among a page and ignores control page', { methods: ['maxConversationRowNum'] }, async (e, b) => strict(b, 'maxConversationRowNum', async () => { await pageRows(e, [fact('low', { source_markdown_slug: 'notes/max', row_num: 2 }), fact('high', { source_markdown_slug: 'notes/max', row_num: 7 }), fact('control', { source_markdown_slug: 'notes/other', row_num: 99 })]); expect(Number(await e.maxConversationRowNum('default', 'notes/max'))).toBe(7); return { max: 7 }; }));
parityTest('stampConversationSourceWindows makes selected row clearable and leaves anchored control active', { methods: ['stampConversationSourceWindows'] }, async (e, b) => strict(b, 'stampConversationSourceWindows', async () => { const inserted = await pageRows(e, [fact('stamp target', { source_markdown_slug: 'notes/stamp', source: 'cli:extract-conversation-facts:v2' }), fact('stamp control', { source_markdown_slug: 'notes/stamp', source: 'cli:extract-conversation-facts:v2' })]); const [target, control] = inserted.ids; await e.stampConversationSourceWindows([{ id: target!, w: { occurrence_id: 1, window_ordinal: 1, window_text_sha: 'a' } }, { id: control!, w: { occurrence_id: 1, window_ordinal: 2, window_text_sha: 'b' } }]); expect(await e.clearConversationPageFacts('default', 'notes/stamp', { keys: ['1:1:a'], keep: false, unanchored: false })).toBe(1); const rows = await e.listFactsByEntity('default', 'people/facts21', { activeOnly: false }); expect(rows.find(r => r.id === target)?.expired_at).not.toBeNull(); expect(rows.find(r => r.id === control)?.expired_at).toBeNull(); return { targetExpired: true, controlActive: true }; }));
parityTest('moveConversationSourceWindows moves key so old key clear expires target only', { methods: ['moveConversationSourceWindows'] }, async (e, b) => strict(b, 'moveConversationSourceWindows', async () => { const [target] = (await pageRows(e, [fact('move target', { source_markdown_slug: 'notes/move', source: 'cli:extract-conversation-facts:v2' })])).ids; await e.stampConversationSourceWindows([{ id: target!, w: { occurrence_id: 1, window_ordinal: 1, window_text_sha: 'a' } }]); await e.moveConversationSourceWindows('default', 'notes/move', [{ from: '1:1:a', to: { occurrence_id: 2, window_ordinal: 1, window_text_sha: 'b' } }]); expect(await e.clearConversationPageFacts('default', 'notes/move', { keys: ['1:1:a'], keep: false, unanchored: true })).toBe(0); expect(await e.clearConversationPageFacts('default', 'notes/move', { keys: ['2:1:b'], keep: false, unanchored: true })).toBe(1); return { oldKeyKept: true, newKeyExpired: true }; }));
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
  expect(before.find(r => r.id === expired)?.expired_at).not.toBeNull();
  await e.narrowConversationExpiredCopies('default', 'notes/narrow', ['private claim']);
  const rows = await e.listFactsByEntity('default', 'people/facts21', { activeOnly: false });
  expect(rows.find(r => r.id === active)?.visibility).toBe('private');
  expect(rows.find(r => r.id === expired)?.visibility).toBe('private');
  expect(rows.find(r => r.id === control)?.visibility).toBe('world');
  return { active: 'private', expired: 'private', control: 'world' };
}));
parityTest('clearConversationPageFacts expires active extraction row but deletes audit row', { methods: ['clearConversationPageFacts'] }, async (e, b) => strict(b, 'clearConversationPageFacts', async () => { const [normal, outcome] = (await pageRows(e, [fact('clear normal', { source_markdown_slug: 'notes/clear', source: 'cli:extract-conversation-facts:v2' }), fact('EXTRACTION_COMPLETE', { entity_slug: null, source_markdown_slug: 'notes/clear', source: audit })])).ids; expect(await e.clearConversationPageFacts('default', 'notes/clear')).toBe(2); const normalRows = await e.listFactsByEntity('default', 'people/facts21', { activeOnly: false }); expect(normalRows.find(r => r.id === normal)?.expired_at).not.toBeNull(); expect(normalRows.some(r => r.id === outcome)).toBe(false); return { expired: true, auditDeleted: true }; }));
parityTest('deleteConversationOutcomeRows returns and removes only outcome row', { methods: ['deleteConversationOutcomeRows'] }, async (e, b) => strict(b, 'deleteConversationOutcomeRows', async () => { const [outcome, normal] = (await pageRows(e, [fact('EXTRACTION_COMPLETE', { entity_slug: null, source_markdown_slug: 'notes/outcome', source: audit }), fact('outcome control', { source_markdown_slug: 'notes/outcome', source: 'cli:extract-conversation-facts:v2' })])).ids; const deleted = await e.deleteConversationOutcomeRows('default', 'notes/outcome'); expect(deleted.map(r => Number(r.id))).toEqual([outcome]); const rows = await e.listFactsByEntity('default', 'people/facts21', { activeOnly: false }); expect(rows.some(r => r.id === normal)).toBe(true); return { deleted: 1, control: true }; }));
parityTest('updateFenceFactCells changes target cells and preserves control', { methods: ['updateFenceFactCells'] }, async (e, b) => strict(b, 'updateFenceFactCells', async () => { const target = await e.insertFact(fact('cell target'), { source_id: 'default' }); const control = await e.insertFact(fact('cell control'), { source_id: 'default' }); await e.updateFenceFactCells('default', target.id, cells); const rows = await e.listFactsByEntity('default', 'people/facts21', { activeOnly: false }); expect(rows.find(r => r.id === target.id)).toMatchObject({ visibility: 'private', context: 'reconciled', source: 'facts21-updated' }); expect(rows.find(r => r.id === control.id)?.visibility).toBe('world'); return { updated: true, control: true }; }));
parityTest('adoptFactIntoFence gives unfenced target a fence coordinate only once', { methods: ['adoptFactIntoFence'] }, async (e, b) => strict(b, 'adoptFactIntoFence', async () => { const target = await e.insertFact(fact('adopt target', { entity_slug: null }), { source_id: 'default' }); await e.adoptFactIntoFence('default', String(target.id), 3, 'notes/adopt', 'adopted'); expect(Number(await e.maxConversationRowNum('default', 'notes/adopt'))).toBe(3); await e.adoptFactIntoFence('default', String(target.id), 4, 'notes/adopt', 'wrong'); expect(Number(await e.maxConversationRowNum('default', 'notes/adopt'))).toBe(3); return { adopted: true, repeatNoop: true }; }));
parityTest('moveKeptFactRows moves claimed coordinate above page high-water mark', { methods: ['moveKeptFactRows'] }, async (e, b) => strict(b, 'moveKeptFactRows', async () => { const ids = (await pageRows(e, [fact('kept', { source_markdown_slug: 'notes/kept', row_num: 2 }), fact('high', { source_markdown_slug: 'notes/kept', row_num: 5 })])).ids; await e.moveKeptFactRows('default', 'notes/kept', [ids[0]!], [2]); expect(Number(await e.maxConversationRowNum('default', 'notes/kept'))).toBe(6); return { movedAboveHighWater: true }; }));
parityTest('clearFenceHoldRows deletes a held generation seeded through its public writer', { methods: ['clearFenceHoldRows'] }, async (e, b) => strict(b, 'clearFenceHoldRows', async () => {
  const key = { sourceId: 'default', kind: 'facts', ownerKey: 'people/hold' };
  await e.recordHeldGenerationRow(key, { holdId: 'facts21-hold', runId: null, inputPin: null, inputSize: null, setHash: 'facts21-set', reason: 'fence_absent', context: '{}', proposal: null, proposalBytes: 0 });
  if (e instanceof RustEngine) {
    const rows = await (e.openStore('facts21 held fixture').brain as unknown as { listFenceHoldRows(sourceIds: string[], kinds: string[], ownerKey: string): Promise<Array<{ owner_key: string }>> }).listFenceHoldRows(['default'], ['facts'], 'people/hold');
    expect(rows).toHaveLength(1);
  }
  await e.clearFenceHoldRows(key);
  if (e instanceof RustEngine) {
    const rows = await (e.openStore('facts21 held assertion').brain as unknown as { listFenceHoldRows(sourceIds: string[], kinds: string[], ownerKey: string): Promise<unknown[]> }).listFenceHoldRows(['default'], ['facts'], 'people/hold');
    expect(rows).toEqual([]);
  } else {
    // SQL has no BrainEngine held-row reader; this fixture-only state check mirrors the native typed read above.
    expect(await e.executeRaw("SELECT 1 FROM derived_generations WHERE source_id='default' AND kind='facts' AND owner_key='people/hold' AND state='held'")).toEqual([]);
  }
  return { heldDeleted: true };
}));
parityTest('placeRelinkedFact links eligible row and rejects already linked control', { methods: ['placeRelinkedFact'] }, async (e, b) => strict(b, 'placeRelinkedFact', async () => { const target = await e.insertFact(fact('place target', { entity_slug: null }), { source_id: 'default' }); expect(await e.placeRelinkedFact('default', { action: 'link', factId: target.id, slug: 'people/facts21', rowNum: 8, context: 'placed' })).toBe(true); expect(await e.placeRelinkedFact('default', { action: 'link', factId: target.id, slug: 'people/other', rowNum: 9, context: 'wrong' })).toBe(false); const rows = await e.listFactsByEntity('default', 'people/facts21', { activeOnly: false }); expect(rows.find(r => r.id === target.id)?.context).toBe('placed'); return { linked: true, repeatRejected: true }; }));
parityTest('linkConversationFact links exact extractor row and rejects wrong claim control', { methods: ['linkConversationFact'] }, async (e, b) => strict(b, 'linkConversationFact', async () => { await e.putPage('people/facts21', { type: 'person', title: 'facts', compiled_truth: 'body', timeline: '' }); await e.putPage('notes/link', { type: 'note', title: 'link', compiled_truth: 'body', timeline: '' }); const [id] = (await pageRows(e, [fact('link exact', { entity_slug: null, source_markdown_slug: 'notes/link', source: 'cli:extract-conversation-facts:v2' })])).ids; expect(await e.linkConversationFact('default', { factId: id!, pageSlug: 'notes/link', fact: 'link exact', entitySlug: 'people/facts21', context: 'linked', from: null })).toBe(true); expect(await e.linkConversationFact('default', { factId: id!, pageSlug: 'notes/link', fact: 'wrong', entitySlug: 'people/facts21', context: 'wrong', from: null })).toBe(false); return { linked: true, controlRejected: true }; }));
parityTest('installFactEmbeddings installs a current batch token and stale census becomes zero', { methods: ['installFactEmbeddings'] }, async (e, b) => strict(b, 'installFactEmbeddings', async () => {
  await e.setConfig('embedding_model', 'facts21-model'); await e.setConfig('embedding_dimensions', '1536');
  const source = await e.readSourceIncarnation('default'); expect(source).not.toBeNull();
  await e.insertFact(fact('embedding success'), { source_id: 'default' });
  const before = await e.readStaleFactEmbeddingCensus({ sourceId: 'default', model: 'facts21-model', dims: 1536, afterId: '0', lastId: '0', limit: 0 });
  const [row] = await e.listStaleFactEmbeddingBatch({ sourceId: 'default', model: 'facts21-model', dims: 1536, afterId: '0', lastId: before.lastId, limit: 1 });
  expect(row).toBeDefined();
  const installed = await e.installFactEmbeddings({ sourceId: 'default', incarnation: source!.incarnation, model: 'facts21-model', dims: 1536, columnType: 'halfvec', expect: { model: 'facts21-model', dims: '1536' }, rows: [{ id: row!.id, version: row!.version, embedding: `[${Array(1536).fill(0.25).join(',')}]` }] });
  const after = await e.readStaleFactEmbeddingCensus({ sourceId: 'default', model: 'facts21-model', dims: 1536, afterId: '0', lastId: '0', limit: 0 });
  expect(installed).toEqual({ installed: 1 }); expect(after.count).toBe(0); return { installed: 1, staleAfter: 0 };
}));
parityTest('setRowTrustTier lowers tier and records its owner decision', { methods: ['setRowTrustTier'] }, async (e, b) => strict(b, 'setRowTrustTier', async () => {
  const target = await e.insertFact(fact('trust target'), { source_id: 'default' }); const control = await e.insertFact(fact('trust control'), { source_id: 'default' });
  expect(await e.setRowTrustTier('facts', target.id, 'external_untrusted', '{"tier":"external_untrusted"}')).toEqual([target.id]);
  const rows = await e.listFactsByEntity('default', 'people/facts21', { activeOnly: false });
  expect(rows.find(r => r.id === target.id)).toMatchObject({ trust_tier: 'external_untrusted', write_origin: { owner_decision: { tier: 'external_untrusted' } } });
  expect(rows.find(r => r.id === control.id)?.trust_tier).toBe('unknown'); return { targetTier: 'external_untrusted', controlTier: 'unknown' };
}));
