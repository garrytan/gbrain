/**
 * PR11252 typed-reader contract: derived.hidden cuts off a lifetime until a clean publication;
 * current page/fact/take marks hide history and raw state preserves direct needs_rederive flags.
 * Regression: these four SQL members retained pre-PR11252 copies although the operation helpers were fixed.
 * Existing operation tests never call these members. Fixtures use SQL only to install ledger/mark states;
 * observations call BrainEngine directly. Rust is a separate, exact-member refusal assertion, never a
 * parity-harness pass caused by a setup refusal. It does not claim native privacy execution.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import type { BeliefEventInsertRow } from '../src/core/engine-sql/belief-ledger.ts';
import type { BeliefHistoryRowQuery } from '../src/core/engine-sql/trust-tier-reads.ts';
import type { BeliefStateRowsInput } from '../src/core/engine-sql/belief-state.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { factKey, heldKey, lifetimeRef, ontologyKey, pageKey, takeKey } from '../src/core/belief/keys.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { testBackends } from './helpers/test-backends.ts';
import { openRustBrain, removeBrainDir, rustArmRequested } from './engine-parity/rust-arm.ts';

const query = (extra: Partial<BeliefHistoryRowQuery> = {}): BeliefHistoryRowQuery => ({
  sourceId: 'default', slug: null, subjectKey: null, afterId: 0, limit: 100,
  recordedAfter: null, recordedUntil: null, subjectKeys: null, beforeId: null, descending: false, ...extra,
});
const stateInput = (extra: Partial<BeliefStateRowsInput> = {}): BeliefStateRowsInput => ({
  sourceId: 'default', slugs: ['notes/derived', 'notes/control'], pageIds: [], knownFp: {}, knownCounts: null,
  knownPages: [], knownEntitySlugs: [], suppressed: false, planModePrev: null, ...extra,
});
const labels = (rows: Array<Record<string, unknown>>) => rows.map(r => (r.value as { label: string } | null)?.label ?? r.event_type);

async function mark(engine: BrainEngine, table: string, id: number) {
  // A purge originating in another source marks the owning row, not merely its originating source.
  await engine.executeRaw(`INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason, marked_at)
    VALUES ($1, $2, 'upstream', 'fixture purge', '2026-01-01')`, [table, String(id)]);
}
async function page(engine: BrainEngine, slug = 'notes/derived') {
  const [row] = await engine.executeRaw<{ id: number }>(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline)
    VALUES ('default', $1, 'note', 'Fixture', 'body', '') RETURNING id`, [slug]);
  return Number(row!.id);
}
async function lifetime(engine: BrainEngine, slug = 'notes/derived', pageId: number | null = null) {
  const life = randomUUID();
  await engine.executeRaw(`INSERT INTO belief_page_lifetimes (page_lifetime, source_id, source_incarnation, slug, page_id)
    SELECT $1::uuid, id, incarnation, $2, $3 FROM sources WHERE id = 'default'`, [life, slug, pageId]);
  return life;
}
async function events(engine: BrainEngine, life: string, specs: Array<Partial<BeliefEventInsertRow> & { label?: string }>) {
  const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text FROM sources WHERE id = 'default'`);
  await engine.insertBeliefEvents(specs.map(({ label, ...over }, i) => ({
    event_key: randomUUID().replaceAll('-', ''), source_id: 'default', source_incarnation: incarnation,
    page_lifetime: life, slug: 'notes/derived', subject_kind: 'page', subject_key: pageKey(life),
    event_type: 'page.published', origin: 'live', trust_tier: 'operator_curated', writer_tier: null,
    tier_basis: 'row', visibility: 'world', publication_id: randomUUID(), ord: i,
    source_time: null, valid_from: null, valid_until: null, value: JSON.stringify({ label, deleted: false }),
    value_hash: 'fixture', prior_hash: null, state_hash: 'fixture', cause: '{}', claim_fp: null,
    purged: false, redacted_fields: null, ...over,
  })));
}
async function fact(engine: BrainEngine, visibility = 'world', extra: { dimension?: string; valueHash?: string } = {}) {
  const [row] = await engine.executeRaw<{ id: number }>(`INSERT INTO facts
    (source_id, source_markdown_slug, entity_slug, fact, source, visibility, dimension, value_hash)
    VALUES ('default', 'notes/derived', 'notes/derived', 'Shared fixture claim', 'fixture', $1, $2, $3) RETURNING id`,
  [visibility, extra.dimension ?? null, extra.valueHash ?? null]);
  return Number(row!.id);
}
async function take(engine: BrainEngine, pageId: number, holder: string, rowNum: number) {
  const [row] = await engine.executeRaw<{ id: number }>(`INSERT INTO takes (page_id, row_num, claim, kind, holder)
    VALUES ($1, $2, 'Shared fixture claim', 'take', $3) RETURNING id`, [pageId, rowNum, holder]);
  return Number(row!.id);
}

const arms = [...testBackends(), ...(rustArmRequested() ? ['rust' as const] : [])];
for (const backend of arms) describe(`typed belief privacy [${backend}]`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    if (backend === 'rust') {
      const opened = await openRustBrain();
      engine = opened.engine;
      close = async () => { await engine.disconnect(); removeBrainDir(opened.dir); };
    } else if (backend === 'postgres') {
      const opened = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
      engine = opened.engine; close = opened.close;
    } else {
      const pglite = new PGLiteEngine();
      engine = pglite;
      await pglite.connect({}); await pglite.initSchema();
      close = () => pglite.disconnect();
    }
  });
  afterAll(async () => { await close?.(); });
  beforeEach(async () => {
    if (backend === 'rust') return;
    await resetPgliteState(engine as PGLiteEngine);
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('upstream', 'Fixture upstream')`);
  });
  async function refuses(member: string, run: () => Promise<unknown>) {
    await expect(run()).rejects.toMatchObject({ code: 'engine_capability_missing', reason: 'belief_ledger',
      detail: `member=${member} capability=belief_ledger outcome=none written=nothing` });
  }

  test('readBeliefHistoryRows applies page cutoffs before ordering and limit, and only clean rederivation reopens', async () => {
    if (backend === 'rust') return refuses('readBeliefHistoryRows', () => engine.readBeliefHistoryRows(query()));
    const life = await lifetime(engine);
    await events(engine, life, [
      { label: 'old-page' },
      ...(['fact', 'take', 'link', 'link_transition'] as const).map(subject_kind => ({ subject_kind,
        subject_key: JSON.stringify([subject_kind, 'fixture']), event_type: `${subject_kind}.asserted`, label: `old-${subject_kind}` })),
      { event_type: 'derived.hidden', value: null },
      { origin: 'baseline', label: 'baseline' }, { origin: 'reconcile', label: 'reconcile' },
      { origin: 'backfill', label: 'backfill' }, { event_type: 'page.deleted', label: 'legacy-delete' },
      { event_type: 'page.restored', cause: '{"op":"restore_page"}', label: 'plain-restore' },
      { cause: '{"needs_rederive":true}', label: 'still-marked' },
    ]);
    expect(labels(await engine.readBeliefHistoryRows(query()))).toEqual(['derived.hidden']);
    await events(engine, life, [{ origin: 'unmanaged', label: 'clean' },
      { subject_kind: 'fact', subject_key: '["f","fixture",2,"fp","world"]', event_type: 'fact.asserted', label: 'new-fact' },
      { origin: 'backfill', label: 'late-backfill' }]);
    expect(labels(await engine.readBeliefHistoryRows(query()))).toEqual(['derived.hidden', 'clean', 'new-fact']);
    expect(labels(await engine.readBeliefHistoryRows(query({ descending: true, limit: 1 })))).toEqual(['new-fact']);
    const [first] = await engine.readBeliefHistoryRows(query({ limit: 1 }));
    expect(first!.event_type).toBe('derived.hidden');
    expect(labels(await engine.readBeliefHistoryRows(query({ afterId: Number(first!.id), limit: 1 })))).toEqual(['clean']);
    const [last] = await engine.readBeliefHistoryRows(query({ descending: true, limit: 1 }));
    expect(labels(await engine.readBeliefHistoryRows(query({ beforeId: Number(last!.id), descending: true, limit: 1 })))).toEqual(['clean']);
  });

  test('readBeliefHistoryRows isolates reused lifetimes and source incarnations, including stamped events', async () => {
    if (backend === 'rust') return refuses('readBeliefHistoryRows', () => engine.readBeliefHistoryRows(query()));
    const life = await lifetime(engine);
    await events(engine, life, [{ event_type: 'derived.hidden', value: null }]);
    await engine.executeRaw(`UPDATE belief_page_lifetimes SET ended_at = clock_timestamp() WHERE page_lifetime = $1::uuid`, [life]);
    const next = await lifetime(engine);
    await events(engine, next, [{ label: 'stamped', cause: '{"needs_rederive":true}' }, { label: 'new-lifetime' },
      { event_type: 'derived.hidden', source_incarnation: randomUUID(), value: null }]);
    expect(labels(await engine.readBeliefHistoryRows(query()))).toEqual(['derived.hidden', 'new-lifetime']);
    expect(await engine.readBeliefHistoryRows(query({ sourceId: 'upstream' }))).toEqual([]);
  });

  test('readBeliefHistoryRows suppresses current marked pages even without a derived.hidden event', async () => {
    if (backend === 'rust') return refuses('readBeliefHistoryRows', () => engine.readBeliefHistoryRows(query()));
    const id = await page(engine), life = await lifetime(engine, 'notes/derived', id);
    const controlId = await page(engine, 'notes/control'), control = await lifetime(engine, 'notes/control', controlId);
    await events(engine, life, [{ label: 'hidden' }]);
    await events(engine, control, [{ label: 'control', slug: 'notes/control' }]);
    await mark(engine, 'pages', id);
    expect(labels(await engine.readBeliefHistoryRows(query()))).toEqual(['control']);
    await events(engine, life, [{ event_type: 'derived.hidden', value: null }]);
    expect(labels(await engine.readBeliefHistoryRows(query()))).toEqual(['control', 'derived.hidden']);
  });

  test('listVisibleBeliefLifetimes rejects a live cross-source marked page but keeps its unmarked sibling', async () => {
    const probe = 'e0000000-0000-4000-8000-000000000001';
    if (backend === 'rust') return refuses('listVisibleBeliefLifetimes', () => engine.listVisibleBeliefLifetimes([probe]));
    const id = await page(engine), life = await lifetime(engine, 'notes/derived', id);
    const controlId = await page(engine, 'notes/control'), control = await lifetime(engine, 'notes/control', controlId);
    expect((await engine.listVisibleBeliefLifetimes([life, control])).sort()).toEqual([life, control].sort());
    await mark(engine, 'pages', id);
    expect(await engine.listVisibleBeliefLifetimes([life, control])).toEqual([control]);
    expect(await engine.listVisibleBeliefLifetimes([])).toEqual([]);
  });

  test('readBeliefHistoryRows matches fact visibility, dimension/value, and historical held keys, not just text', async () => {
    if (backend === 'rust') return refuses('readBeliefHistoryRows', () => engine.readBeliefHistoryRows(query()));
    const id = await page(engine), life = await lifetime(engine, 'notes/derived', id);
    const hidden = await fact(engine, 'private'); await fact(engine);
    const dimensioned = await fact(engine, 'world', { dimension: 'status', valueHash: 'hidden-value' });
    await fact(engine, 'world', { dimension: 'status', valueHash: 'clean-value' });
    const [{ fp }] = await engine.executeRaw<{ fp: string }>(`SELECT gbrain_fact_fingerprint('Shared fixture claim') AS fp`);
    const ref = lifetimeRef(life);
    await events(engine, life, [
      { subject_key: factKey(ref, fp, 'private'), visibility: 'private', label: 'private' },
      { subject_key: factKey(ref, fp, 'world'), label: 'world' },
      { subject_key: ontologyKey(ref, 'status', 'hidden-value', null, null), label: 'dimension-hidden' },
      { subject_key: ontologyKey(ref, 'status', 'clean-value', null, null), label: 'dimension-clean' },
      { subject_key: heldKey(ref, 'fact', fp), label: 'historical-held' },
    ].map(over => ({ subject_kind: 'fact', event_type: 'fact.revised', claim_fp: fp, ...over })));
    await mark(engine, 'facts', hidden); await mark(engine, 'facts', dimensioned);
    expect(labels(await engine.readBeliefHistoryRows(query()))).toEqual(['world', 'dimension-clean']);
    // A later clean assertion can reopen this identity even while the old row remains marked.
    await engine.executeRaw(`UPDATE needs_rederive SET marked_at = '2000-01-01'`);
    await events(engine, life, [{ subject_kind: 'fact', subject_key: factKey(ref, fp, 'private'), visibility: 'private',
      event_type: 'fact.asserted', claim_fp: fp, label: 'clean-fact' }]);
    expect(labels(await engine.readBeliefHistoryRows(query()))).toEqual(['world', 'dimension-clean', 'clean-fact']);
  });

  test('readBeliefHistoryRows scopes take marks to holder and kind, with historical identity fallback', async () => {
    if (backend === 'rust') return refuses('readBeliefHistoryRows', () => engine.readBeliefHistoryRows(query()));
    const id = await page(engine), life = await lifetime(engine, 'notes/derived', id);
    const hidden = await take(engine, id, 'alice-example', 1); await take(engine, id, 'world', 2);
    const [{ fp }] = await engine.executeRaw<{ fp: string }>(`SELECT gbrain_fact_fingerprint('Shared fixture claim') AS fp`);
    const hiddenKey = takeKey(life, 'fixture', 0);
    await events(engine, life, [
      { subject_key: hiddenKey, value: '{"holder":"alice-example","kind":"take","label":"hidden"}' },
      { subject_key: hiddenKey, value: '{"label":"fallback-hidden"}' },
      { subject_key: takeKey(life, 'fixture', 1), value: '{"holder":"world","kind":"take","label":"world"}' },
      { subject_key: takeKey(life, 'fixture', 2), value: '{"holder":"alice-example","kind":"bet","label":"other-kind"}' },
      { subject_key: heldKey(lifetimeRef(life), 'take', fp), value: '{"label":"historical-hidden"}' },
    ].map(over => ({ subject_kind: 'take', event_type: 'take.revised', claim_fp: fp, ...over })));
    await mark(engine, 'takes', hidden);
    expect(labels(await engine.readBeliefHistoryRows(query()))).toEqual(['world', 'other-kind']);
    await engine.executeRaw(`UPDATE needs_rederive SET marked_at = '2000-01-01'`);
    await events(engine, life, [{ subject_kind: 'take', subject_key: hiddenKey, event_type: 'take.asserted', claim_fp: fp,
      value: '{"holder":"alice-example","kind":"take","label":"clean-take"}' }]);
    expect(labels(await engine.readBeliefHistoryRows(query()))).toEqual(['world', 'other-kind', 'clean-take']);
  });

  test('readBeliefStateRows retains marked rows and projects direct flags without inheriting page flags', async () => {
    if (backend === 'rust') return refuses('readBeliefStateRows', () => engine.readBeliefStateRows(stateInput()));
    const id = await page(engine), controlId = await page(engine, 'notes/control');
    const marked = await fact(engine, 'private'), clean = await fact(engine);
    const markedTake = await take(engine, id, 'alice-example', 1), cleanTake = await take(engine, id, 'world', 2);
    await mark(engine, 'pages', id); await mark(engine, 'facts', marked); await mark(engine, 'takes', markedTake);
    const rows = await engine.readBeliefStateRows(stateInput());
    const flags = (rs: Array<Record<string, unknown>> | null) => Object.fromEntries(rs!.map(r => [Number(r.id), r.needs_rederive]));
    expect(flags(rows.pages)).toEqual({ [id]: true, [controlId]: false });
    expect(flags(rows.facts)).toEqual({ [marked]: true, [clean]: false });
    expect(flags(rows.takes)).toEqual({ [markedTake]: true, [cleanTake]: false });
    const byId = await engine.readBeliefStateRows(stateInput({ slugs: [], pageIds: [id] }));
    expect(byId.pages.map(r => Number(r.id))).toEqual([id]);
    expect((await engine.readBeliefStateRows(stateInput({ sourceId: 'upstream' }))).pages).toEqual([]);
  });

  test('readBeliefFactsById retains marked rows and projects only their own mark', async () => {
    if (backend === 'rust') return refuses('readBeliefFactsById', () => engine.readBeliefFactsById([1]));
    const id = await page(engine), marked = await fact(engine, 'private'), clean = await fact(engine);
    await mark(engine, 'pages', id); await mark(engine, 'facts', marked);
    const rows = await engine.readBeliefFactsById([marked, clean]);
    expect(Object.fromEntries(rows.map(r => [Number(r.id), r.needs_rederive]))).toEqual({ [marked]: true, [clean]: false });
    expect(await engine.readBeliefFactsById([])).toEqual([]);
    expect((await engine.readBeliefFactsById([clean])).map(r => Number(r.id))).toEqual([clean]);
  });
});
