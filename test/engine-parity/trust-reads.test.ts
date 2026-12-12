/**
 * BrainEngine parity — the trust reads and sweeps of the 8.5 cut that `gbrain trust`, `gbrain doctor`, the search feedback
 * stage and the forget rebuild send: readTakeTrustRef, readPageFeedbackWeights, countPageTrustTiers, countRowTrustTiers,
 * countClaimLiftedRows, listTrustColumns, listTrustClaimTargets, listWithdrawalChunks, deleteChunksForPages,
 * deleteStalePageWriteGateReceipts and expireSupersededFact.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: each member returns the same observable result on every engine arm (PGLite always; Postgres with
 *    DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1) over rows written at declared tiers and write origins.
 *    The tier counts group stored tiers (a null tier is its own group); the claim-lift count takes rows written by a
 *    trust claim, backfill or relower that no owner decision settled; the claim targets leave connector sources out and
 *    mark the claimed ones; the withdrawal-chunk read matches every pattern of a subject's key on lowered chunk text,
 *    by id after a cursor; the chunk delete takes only the named pages' chunks; the page receipt sweep drops the
 *    receipts of a page whose hash differs; the supersede closes an active fact once and answers how many it closed.
 *  - Regression: each read was raw SQL inside doctor, trust explain, the feedback stage or the forget rebuild, so a Rust
 *    brain refused `gbrain trust explain` of a take, the doctor's tier counts, and the rebuild's chunk reads.
 *  - Why existing coverage misses it: the doctor and chunk tests seed no tiers, no write origins and no receipts, and
 *    ran on the SQL engines only.
 *  - Seam: none. Rows are written through typed members, tiers and origins declared through applyTransactionSettings.
 *    Ids and times differ between arms: rows are named by text or slug, and a time is compared as a type.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine, TakeBatchInput } from '../../src/core/engine.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { chunk, installChunks } from './chunk-fixtures.ts';

const { parityTest } = parityArms(testBackends());

const SRC = 'default';

/** Run `fn` in a transaction whose write trust context declares `tier` and `origin`. */
function declared<T>(engine: BrainEngine, tier: string, origin: Record<string, unknown>, fn: (tx: BrainEngine) => Promise<T>): Promise<T> {
  return engine.transaction(async (tx) => {
    await tx.applyTransactionSettings(['gbrain.write_trust_tier', 'gbrain.write_trust_promotion', 'gbrain.write_origin'],
      [tier, tier, JSON.stringify(origin)]);
    return fn(tx);
  });
}

const take = (page_id: number, row_num: number, claim: string): TakeBatchInput => ({
  page_id, row_num, claim, kind: 'take', holder: 'world', weight: 0.5,
});

const byTier = (rows: Array<{ tier: string | null; n: number }>) =>
  [...rows].map(r => ({ tier: r.tier, n: Number(r.n) })).sort((a, b) => String(a.tier).localeCompare(String(b.tier)));

describe('engine parity: the trust reads and sweeps', () => {
  parityTest('readTakeTrustRef reads a take with its source, tier, origin and quarantine, and null for an unknown take', {
    methods: ['transaction', 'applyTransactionSettings', 'putPage', 'addTakesBatch', 'listTakes', 'readTakeTrustRef'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'other');
    const plain = await engine.putPage('notes/take-plain', { type: 'note', title: 'plain', compiled_truth: 'body', timeline: '' });
    const tiered = await declared(engine, 'tool_observed', { channel: 'tool' }, tx =>
      tx.putPage('notes/take-tiered', { type: 'note', title: 'tiered', compiled_truth: 'body', timeline: '' }, { sourceId: 'other' }));
    const held = await engine.putPage('notes/take-quarantined', {
      type: 'note', title: 'held', compiled_truth: 'body', timeline: '', frontmatter: { quarantine: { reason: 'parity' } },
    });
    await engine.addTakesBatch([take(plain.id, 1, 'A plain take')]);
    await declared(engine, 'tool_observed', { channel: 'tool' }, tx => tx.addTakesBatch([take(tiered.id, 1, 'A tiered take')]));
    await engine.addTakesBatch([take(held.id, 1, 'A quarantined take')]);
    const idOf = async (pageId: number) => Number(((await engine.listTakes({ page_id: pageId })) as Array<{ id: number | string }>)[0]!.id);
    const read = async (pageId: number) => {
      const ref = await engine.readTakeTrustRef(await idOf(pageId));
      return ref && { ...ref, id: 'take' };
    };
    const out = { plain: await read(plain.id), tiered: await read(tiered.id), held: await read(held.id), missing: await engine.readTakeTrustRef(987654321) };
    expect(out.plain).toEqual({ id: 'take', source_id: SRC, claim: 'A plain take', trust_tier: 'unknown', write_origin: null, active: true, quarantined: false, needs_rederive: false });
    expect(out.tiered).toMatchObject({ source_id: 'other', trust_tier: 'tool_observed', write_origin: { channel: 'tool' }, quarantined: false });
    expect(out.held).toMatchObject({ quarantined: true, needs_rederive: false });
    expect(out.missing).toBeNull();
    return out;
  });

  parityTest('readPageFeedbackWeights answers a learned weight, halved toward neutral after an edit, null when unrated', {
    methods: ['putPage', 'getPage', 'insertRetrievalEvents', 'applyRetrievalRatings', 'readPageFeedbackWeights'],
    timeout: 120_000,
  }, async (engine) => {
    const page = async (slug: string) => {
      await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `${slug} body`, timeline: '' });
      const p = await engine.getPage(slug, { sourceId: SRC });
      return { id: Number(p!.id), hash: (p as { content_hash?: string | null }).content_hash ?? null };
    };
    const liked = await page('notes/liked');
    const edited = await page('notes/edited');
    const plain = await page('notes/plain');
    await engine.insertRetrievalEvents([{ id: 'ev-1', client_id: 'cli', op: 'query', links: [], pages: [
      { source_id: SRC, slug: 'notes/liked', content_hash: liked.hash, rank: 1, cited: false },
      { source_id: SRC, slug: 'notes/edited', content_hash: 'an-older-hash', rank: 2, cited: false },
    ] }]);
    await engine.applyRetrievalRatings({ eventId: 'ev-1', clientId: 'cli', signal: 'explicit', alpha: 0.3, targets: [
      { kind: 'page', source_id: SRC, key: 'notes/liked', rating: 5, content_hash: liked.hash },
      { kind: 'page', source_id: SRC, key: 'notes/edited', rating: 5, content_hash: 'an-older-hash' },
    ] });
    const name = (id: number) => id === liked.id ? 'liked' : id === edited.id ? 'edited' : id === plain.id ? 'plain' : 'other';
    const weights = (await engine.readPageFeedbackWeights([plain.id, edited.id, liked.id, 999_999]))
      .map(r => ({ page: name(r.id), weight: r.weight === null ? null : Math.round(r.weight * 1e6) / 1e6,
        hashMatches: r.content_hash === (r.id === liked.id ? liked.hash : r.id === edited.id ? edited.hash : plain.hash) }))
      .sort((a, b) => (a.page < b.page ? -1 : 1));
    const none = await engine.readPageFeedbackWeights([]);
    expect(weights).toEqual([{ page: 'edited', weight: 0.575, hashMatches: true }, { page: 'liked', weight: 0.65, hashMatches: true },
      { page: 'plain', weight: null, hashMatches: true }]);
    expect(none).toEqual([]);
    return { weights, none };
  });

  parityTest('countPageTrustTiers, countRowTrustTiers and countClaimLiftedRows count stored tiers and claim-lifted rows', {
    methods: ['transaction', 'applyTransactionSettings', 'putPage', 'softDeletePage', 'insertFact', 'addTakesBatch', 'addTimelineEntry',
      'countPageTrustTiers', 'countRowTrustTiers', 'countClaimLiftedRows'],
  }, async (engine) => {
    const emptyPages = await engine.countPageTrustTiers();
    const emptyFacts = await engine.countRowTrustTiers('facts');
    const body = (title: string) => ({ type: 'note' as const, title, compiled_truth: title, timeline: '' });
    const a = await declared(engine, 'tool_observed', { channel: 'tool' }, tx => tx.putPage('tier/a', body('a')));
    await declared(engine, 'agent_written', { channel: 'trust_claim' }, tx => tx.putPage('tier/b', body('b')));
    await declared(engine, 'agent_written', { channel: 'trust_backfill', owner_decision: 'kept' }, tx => tx.putPage('tier/c', body('c')));
    await engine.putPage('tier/d', body('d'));
    await engine.softDeletePage('tier/d');
    for (const [i, [tier, origin]] of ([['tool_observed', { channel: 'tool' }], ['agent_written', { channel: 'trust_relower' }],
      ['agent_written', { channel: 'trust_claim', owner_decision: 'kept' }]] as const).entries()) {
      await declared(engine, tier, origin, tx => tx.insertFact({ fact: `Tier fact ${i}`, entity_slug: null, visibility: 'world', source: 'test', embedding: null } as never, { source_id: SRC }));
    }
    await engine.insertFact({ fact: 'Untiered fact', entity_slug: null, visibility: 'world', source: 'test', embedding: null } as never, { source_id: SRC });
    await declared(engine, 'agent_written', { channel: 'trust_claim' }, tx => tx.addTakesBatch([take(a.id, 1, 'A claimed take')]));
    await engine.addTakesBatch([take(a.id, 2, 'An untiered take')]);
    await declared(engine, 'agent_written', { channel: 'trust_backfill' }, tx => tx.addTimelineEntry('tier/a', { date: '2026-01-01', summary: 'Backfilled entry', detail: '' }));
    await engine.addTimelineEntry('tier/a', { date: '2026-01-02', summary: 'Plain entry', detail: '' });
    const out = {
      emptyPages, emptyFacts,
      pages: byTier(await engine.countPageTrustTiers()),
      facts: byTier(await engine.countRowTrustTiers('facts')),
      takes: byTier(await engine.countRowTrustTiers('takes')),
      timeline: byTier(await engine.countRowTrustTiers('timeline_entries')),
      lifted: {
        pages: await engine.countClaimLiftedRows('pages'), facts: await engine.countClaimLiftedRows('facts'),
        takes: await engine.countClaimLiftedRows('takes'), timeline_entries: await engine.countClaimLiftedRows('timeline_entries'),
      },
    };
    expect(out.emptyPages).toEqual([]);
    expect(out.emptyFacts).toEqual([]);
    expect(out.lifted).toEqual({ pages: 1, facts: 1, takes: 1, timeline_entries: 1 });
    return out;
  });

  parityTest('listTrustColumns lists the trust columns of the classified tables', { methods: ['listTrustColumns'] }, async (engine) => {
    const rows = await engine.listTrustColumns();
    const key = (r: { table_name: string; column_name: string }) => `${r.table_name}.${r.column_name}`;
    const named = rows.map(key).sort();
    for (const want of ['pages.trust_tier', 'pages.write_origin', 'facts.trust_tier', 'takes.trust_tier', 'timeline_entries.trust_tier', 'sources.config'])
      expect(named).toContain(want);
    expect(named).toEqual([...new Set(named)]);
    return named;
  });

  parityTest('listTrustClaimTargets lists non-connector sources, the named ones, or the claimed ones, with their claim state', {
    methods: ['listTrustClaimTargets'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'claimed', { trust_tier: 'operator_curated', trust_claimed_at: '2026-01-01T00:00:00Z' });
    await createSource(engine, backend, 'half', { trust_claimed_at: '2026-01-01T00:00:00Z' });
    await createSource(engine, backend, 'connector', { kind: 'imessage', trust_tier: 'operator_curated', trust_claimed_at: '2026-01-01T00:00:00Z' });
    await createSource(engine, backend, 'plain-two');
    const ordered = (rows: Array<{ id: string; claimed: boolean }>) => [...rows].sort((a, b) => (a.id < b.id ? -1 : 1));
    const out = {
      owned: ordered(await engine.listTrustClaimTargets('owned')),
      named: await engine.listTrustClaimTargets('named', ['plain-two', 'claimed', 'connector', 'absent']),
      namedNone: await engine.listTrustClaimTargets('named', []),
      claimed: await engine.listTrustClaimTargets('claimed'),
    };
    expect(out.named).toEqual([{ id: 'claimed', claimed: true }, { id: 'plain-two', claimed: false }]);
    expect(out.claimed).toEqual([{ id: 'claimed', claimed: true }]);
    // A source with a claim stamp and no tier is not claimed: the answer is false, never null.
    expect(out.owned.find(r => r.id === 'half')).toEqual({ id: 'half', claimed: false });
    expect(out.owned.map(r => r.id)).toEqual(['claimed', 'default', 'half', 'plain-two']);
    return out;
  });

  parityTest('listWithdrawalChunks lists a source\'s chunks matching every pattern of a key, by id after a cursor', {
    methods: ['putPage', 'sealChunks', 'getChunks', 'listWithdrawalChunks'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'other');
    const note = (slug: string, sourceId?: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: slug, timeline: '' }, sourceId ? { sourceId } : undefined);
    await note('people/alice-example');
    await installChunks(engine, 'people/alice-example', [chunk(0, 'Alice likes TEA and cake'), chunk(1, 'alice likes coffee'), chunk(2, 'tea_time 100%')]);
    await note('people/bob-example');
    await installChunks(engine, 'people/bob-example', [chunk(0, 'Bob likes tea'), chunk(1, 'nothing')]);
    await note('people/alice-example', 'other');
    await installChunks(engine, 'people/alice-example', [chunk(0, 'alice likes tea')], { sourceId: 'other' });
    const labels = new Map<number, string>();
    for (const [slug, sourceId] of [['people/alice-example'], ['people/bob-example'], ['people/alice-example', 'other']] as Array<[string, string?]>) {
      for (const c of await engine.getChunks(slug, { sourceId, includeUnsealed: true })) labels.set(c.id, `${sourceId ?? 'default'}:${slug}#${c.chunk_index}`);
    }
    const view = (rows: Awaited<ReturnType<BrainEngine['listWithdrawalChunks']>>) => rows.map(r => ({ label: labels.get(r.id), slug: r.slug, text: r.chunk_text }));
    const tea = [{ subject: '*', patterns: ['%likes%', '%tea%'] }];
    const all = await engine.listWithdrawalChunks(SRC, tea, { after: 0, limit: 100, subjects: null });
    const firstPage = await engine.listWithdrawalChunks(SRC, tea, { after: 0, limit: 1, subjects: null });
    const rest = await engine.listWithdrawalChunks(SRC, tea, { after: firstPage[0]!.id, limit: 100, subjects: null });
    const scoped = await engine.listWithdrawalChunks(SRC, [{ subject: 'people/bob-example', patterns: ['%tea%'] }], { after: 0, limit: 100, subjects: ['people/bob-example'] });
    const subjectMismatch = await engine.listWithdrawalChunks(SRC, [{ subject: 'people/bob-example', patterns: ['%alice%'] }], { after: 0, limit: 100, subjects: null });
    const escaped = await engine.listWithdrawalChunks(SRC, [{ subject: '*', patterns: ['%tea\\_time%', '%100\\%%'] }], { after: 0, limit: 100, subjects: null });
    const noPatterns = await engine.listWithdrawalChunks(SRC, [{ subject: 'people/bob-example', patterns: [] }], { after: 0, limit: 100, subjects: null });
    const other = await engine.listWithdrawalChunks('other', tea, { after: 0, limit: 100, subjects: null });
    expect(view(all).map(r => r.label)).toEqual(['default:people/alice-example#0', 'default:people/bob-example#0']);
    expect(view(noPatterns).map(r => r.label)).toEqual(['default:people/bob-example#0', 'default:people/bob-example#1']);
    return {
      all: view(all), firstPage: view(firstPage), rest: view(rest), scoped: view(scoped), subjectMismatch: view(subjectMismatch),
      escaped: view(escaped), noPatterns: view(noPatterns), other: view(other),
    };
  });

  parityTest('deleteChunksForPages removes every chunk of the named pages and no other', {
    methods: ['putPage', 'sealChunks', 'getPage', 'getChunks', 'deleteChunksForPages'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'other');
    const note = (slug: string, sourceId?: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: slug, timeline: '' }, sourceId ? { sourceId } : undefined);
    const three = [chunk(0, 'zero'), chunk(1, 'one'), chunk(2, 'two')];
    for (const slug of ['notes/a', 'notes/b', 'notes/c']) {
      await note(slug);
      await installChunks(engine, slug, three);
    }
    await note('notes/a', 'other');
    await installChunks(engine, 'notes/a', three, { sourceId: 'other' });
    const indexes = async (slug: string, sourceId?: string) => (await engine.getChunks(slug, { sourceId })).map(c => c.chunk_index);
    const pageA = (await engine.getPage('notes/a'))!.id;
    const pageB = (await engine.getPage('notes/b'))!.id;
    await engine.deleteChunksForPages([pageB, 999_999]);
    await engine.deleteChunksForPages([]);
    const out = { b: await indexes('notes/b'), a: await indexes('notes/a'), c: await indexes('notes/c'), otherA: await indexes('notes/a', 'other') };
    expect(out).toEqual({ b: [], a: [0, 1, 2], c: [0, 1, 2], otherA: [0, 1, 2] });
    await engine.deleteChunksForPages([pageA]);
    const after = { a: await indexes('notes/a'), otherA: await indexes('notes/a', 'other') };
    expect(after).toEqual({ a: [], otherA: [0, 1, 2] });
    return { out, after };
  });

  parityTest('deleteStalePageWriteGateReceipts drops the receipts of a page whose hash differs and keeps the same hash', {
    methods: ['putPage', 'getPage', 'upsertWriteGateReceipt', 'deleteStalePageWriteGateReceipts', 'listWriteGateReceiptsFor'],
  }, async (engine) => {
    const receipt = (hash: string, id: number) => ({
      target_table: 'pages' as const, target_id: String(id), source_id: SRC, content_hash: hash, tier: 'agent_written', detector_version: 1, verdict: 'flag' as const,
      reason_families: ['override'], reasons: ['override found'], detector_error: false, request_id: null,
    });
    const idOf = async (slug: string) => {
      await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: slug, timeline: '' });
      return Number((await engine.getPage(slug, { sourceId: SRC }))!.id);
    };
    const same = await idOf('gate/same'), stale = await idOf('gate/stale'), nulled = await idOf('gate/nulled'), elsewhere = await idOf('gate/elsewhere');
    for (const id of [same, stale, nulled, elsewhere]) await engine.upsertWriteGateReceipt(receipt('h-old', id));
    await engine.deleteStalePageWriteGateReceipts(SRC, 'gate/same', 'h-old');
    await engine.deleteStalePageWriteGateReceipts(SRC, 'gate/stale', 'h-new');
    await engine.deleteStalePageWriteGateReceipts(SRC, 'gate/nulled', null);
    await engine.deleteStalePageWriteGateReceipts('other', 'gate/elsewhere', 'h-new');
    const left = async (id: number) => (await engine.listWriteGateReceiptsFor('pages', String(id), 10)).length;
    const out = { same: await left(same), stale: await left(stale), nulled: await left(nulled), elsewhere: await left(elsewhere) };
    expect(out).toEqual({ same: 1, stale: 0, nulled: 0, elsewhere: 1 });
    return out;
  });

  parityTest('expireSupersededFact closes an active fact once, to the given end or the clamp, and answers how many it closed', {
    methods: ['insertFact', 'expireSupersededFact', 'listFactsByEntity'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'other');
    const mk = (fact: string, valid_from: string, source_id = SRC) =>
      engine.insertFact({ fact, entity_slug: 'people/e-example', visibility: 'world', source: 'test', embedding: null, valid_from: new Date(valid_from) } as never, { source_id });
    const oldA = await mk('Office in Boston', '2026-01-01T00:00:00Z');
    const oldB = await mk('Office in Austin', '2026-01-02T00:00:00Z');
    const fresh = await mk('Office in Denver', '2026-02-01T00:00:00Z');
    const wrongSource = await mk('Office in Dallas', '2026-01-03T00:00:00Z', 'other');
    const until = '2026-02-01T00:00:00.000Z';
    const out = {
      given: await engine.expireSupersededFact({ oldId: oldA.id, sourceId: SRC, newId: fresh.id, until }),
      clamped: await engine.expireSupersededFact({ oldId: oldB.id, sourceId: SRC, newId: fresh.id, until: null }),
      again: await engine.expireSupersededFact({ oldId: oldA.id, sourceId: SRC, newId: fresh.id, until }),
      otherSource: await engine.expireSupersededFact({ oldId: wrongSource.id, sourceId: SRC, newId: fresh.id, until }),
      missing: await engine.expireSupersededFact({ oldId: 987654321, sourceId: SRC, newId: fresh.id, until }),
    };
    expect(out).toEqual({ given: 1, clamped: 1, again: 0, otherSource: 0, missing: 0 });
    const rows = (await engine.listFactsByEntity(SRC, 'people/e-example', { activeOnly: false })) as unknown as Array<Record<string, unknown>>;
    const state = rows.map(f => ({
      fact: f.fact, closed: f.expired_at != null, supersededByNew: f.superseded_by != null && Number(f.superseded_by) === fresh.id,
      until: f.valid_until == null ? null : new Date(f.valid_until as string).toISOString(),
    })).map(f => (f.fact === 'Office in Austin' ? { ...f, until: Date.now() - Date.parse(f.until as string) < 60_000 ? 'now' : f.until } : f))
      .sort((x, y) => (String(x.fact) < String(y.fact) ? -1 : 1));
    expect(state.find(s => s.fact === 'Office in Boston')).toMatchObject({ closed: true, supersededByNew: true, until });
    // With no end given the close clamps to now (the fact started before it).
    expect(state.find(s => s.fact === 'Office in Austin')).toMatchObject({ closed: true, supersededByNew: true, until: 'now' });
    return { out, state };
  });
});
