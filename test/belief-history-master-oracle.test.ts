/**
 * Master history SQL output oracle.
 *
 * This test materializes the full, byte-checked raw reader from ab2604 at
 * runtime. It compares that reader's final local-history projection with the
 * projection of the typed `readBeliefHistoryRows` provider over the same
 * seeded SQL database. The fixture deliberately includes page, fact and take
 * rows marked `needs_rederive`, plus a derived-hidden marker and clean reopen.
 *
 * `recorded_at` is fixed through fixture-only SQL on the SQL engines because
 * the typed event append intentionally stamps it at insert time. The Rust
 * store has no SQL fixture channel, so its semantic check fixes event ids and
 * source timestamps instead; it never executes the master SQL reader.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BrainEngine } from '../src/core/engine.ts';
import type { BeliefEventInsertRow } from '../src/core/engine-sql/belief-ledger.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { openRustBrain, rustArmRequested } from './engine-parity/rust-arm.ts';

const MASTER = 'ab2604d4c9f0b34b55b244a2d790a66db1de04df';
const MASTER_HISTORY = 'src/core/belief/history.ts';
const MASTER_HISTORY_SHA256 = '312a5fdc7608bdd77b7e069e19732ec018aa0c35c4019c02d2867a2f5e730a3f';
const SOURCE_ID = 'default';
const CONTROL_SLUG = 'notes/history-oracle-control';
const PAGE_SLUG = 'notes/history-oracle-page';
const FACT_SLUG = 'notes/history-oracle-fact';
const TAKE_SLUG = 'notes/history-oracle-take';
const CONTROL_LIFETIME = '00000000-0000-4000-8000-000000000101';
const PAGE_LIFETIME = '00000000-0000-4000-8000-000000000102';
const FACT_LIFETIME = '00000000-0000-4000-8000-000000000103';
const TAKE_LIFETIME = '00000000-0000-4000-8000-000000000104';
const FACT = 'History oracle fact needs rederive';
const TAKE = 'History oracle take needs rederive';
const oracleModulePath = join('/var/tmp', `gbrain-history-master-oracle-${process.pid}.ts`);

type HistoryQuery = {
  sourceId: string; slug?: string; subjectKey?: string; remote: boolean; afterId?: number; limit?: number;
  recordedAfter?: string; recordedUntil?: string; subjectKeys?: readonly string[]; beforeId?: number; descending?: boolean;
};
type MasterHistoryModule = { readBeliefHistoryPage(engine: BrainEngine, q: HistoryQuery): Promise<{ rows: Array<Record<string, unknown>> }> };

/** Stable JSON is the byte-level comparison format. Date is the only driver representation normalized. */
function canonical(value: unknown): string {
  const normalize = (v: unknown): unknown => {
    if (v instanceof Date) return v.toISOString();
    if (Array.isArray(v)) return v.map(normalize);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, normalize(item)]));
    return v;
  };
  return JSON.stringify(normalize(value));
}

function json(value: unknown): unknown {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

/** Match the public row shaping the master raw reader performs after its SQL SELECT. */
function typedProjection(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return rows.map(({ stream_visible: _streamVisible, later_private: _laterPrivate, take_holder: _takeHolder, ...row }) => ({
    ...row,
    id: Number(row.id),
    value: json(row.value),
    cause: json(row.cause),
  }));
}

function historyQuery(): Parameters<BrainEngine['readBeliefHistoryRows']>[0] {
  return {
    sourceId: SOURCE_ID, slug: null, subjectKey: null, afterId: 0, limit: 100,
    recordedAfter: null, recordedUntil: null, subjectKeys: null, beforeId: null, descending: false,
  };
}

function event(incarnation: string, ordinal: number, values: Partial<BeliefEventInsertRow>): BeliefEventInsertRow {
  return {
    event_key: `a0b1c2d3e4f5${ordinal.toString(16).padStart(4, '0')}`,
    source_id: SOURCE_ID,
    source_incarnation: incarnation,
    page_lifetime: CONTROL_LIFETIME,
    slug: CONTROL_SLUG,
    subject_kind: 'page',
    subject_key: '["page"]',
    event_type: 'page.published',
    origin: 'live',
    trust_tier: 'owner',
    writer_tier: null,
    tier_basis: 'row',
    visibility: 'world',
    publication_id: `00000000-0000-4000-8000-${ordinal.toString().padStart(12, '0')}`,
    ord: ordinal,
    source_time: `2026-04-01T00:00:0${ordinal}.000Z`,
    valid_from: null,
    valid_until: null,
    value: JSON.stringify({ deleted: false }),
    value_hash: `value-${ordinal}`,
    prior_hash: null,
    state_hash: `state-${ordinal}`,
    cause: '{}',
    claim_fp: null,
    purged: false,
    redacted_fields: null,
    ...values,
  };
}

async function seed(engine: BrainEngine, setRecordedAt: boolean): Promise<void> {
  const control = await engine.putPage(CONTROL_SLUG, { type: 'note', title: 'Control', compiled_truth: 'control', timeline: '' });
  const markedPage = await engine.putPage(PAGE_SLUG, { type: 'note', title: 'Marked page', compiled_truth: 'marked', timeline: '' });
  const factPage = await engine.putPage(FACT_SLUG, { type: 'note', title: 'Fact page', compiled_truth: 'fact', timeline: '' });
  const takePage = await engine.putPage(TAKE_SLUG, { type: 'note', title: 'Take page', compiled_truth: 'take', timeline: '' });
  const incarnation = (await engine.readLedgerSource(SOURCE_ID))!.incarnation;
  await Promise.all([
    engine.mintBeliefLifetime({ lifetime: CONTROL_LIFETIME, sourceId: SOURCE_ID, incarnation, slug: CONTROL_SLUG, pageId: control.id }),
    engine.mintBeliefLifetime({ lifetime: PAGE_LIFETIME, sourceId: SOURCE_ID, incarnation, slug: PAGE_SLUG, pageId: markedPage.id }),
    engine.mintBeliefLifetime({ lifetime: FACT_LIFETIME, sourceId: SOURCE_ID, incarnation, slug: FACT_SLUG, pageId: factPage.id }),
    engine.mintBeliefLifetime({ lifetime: TAKE_LIFETIME, sourceId: SOURCE_ID, incarnation, slug: TAKE_SLUG, pageId: takePage.id }),
  ]);
  const fact = await engine.insertFacts([{ fact: FACT, source: 'history-oracle', visibility: 'world', row_num: 1, source_markdown_slug: FACT_SLUG }], { source_id: SOURCE_ID });
  await engine.addTakesBatch([{ page_id: takePage.id, row_num: 1, claim: TAKE, kind: 'forecast', holder: 'world', source: 'history-oracle' }]);
  const take = (await engine.listTakes({ page_id: takePage.id }))[0]!;
  const [factFp, takeFp] = await engine.computeFactFingerprints([FACT, TAKE]);
  const hiddenKey = JSON.stringify(['h', 'world', 'history-oracle', 'hidden-fingerprint']);
  const events = [
    event(incarnation, 1, { value: JSON.stringify({ deleted: false }) }),
    event(incarnation, 2, { page_lifetime: PAGE_LIFETIME, slug: PAGE_SLUG, value: JSON.stringify({ deleted: false }) }),
    event(incarnation, 3, {
      page_lifetime: FACT_LIFETIME, slug: FACT_SLUG, subject_kind: 'fact', subject_key: JSON.stringify(['f', 'world', 'history-oracle', factFp]),
      event_type: 'fact.asserted', value: JSON.stringify({ fact: FACT }), claim_fp: factFp,
    }),
    event(incarnation, 4, {
      page_lifetime: TAKE_LIFETIME, slug: TAKE_SLUG, subject_kind: 'take', subject_key: JSON.stringify(['t', 'world', 'history-oracle', takeFp]),
      event_type: 'take.asserted', value: JSON.stringify({ claim: TAKE, holder: 'world', kind: 'forecast' }), claim_fp: takeFp,
    }),
    event(incarnation, 5, { subject_kind: 'fact', subject_key: hiddenKey, event_type: 'derived.hidden', value: null, claim_fp: 'hidden-fingerprint' }),
    event(incarnation, 6, { subject_kind: 'fact', subject_key: hiddenKey, event_type: 'baseline', origin: 'backfill', value: JSON.stringify({ fact: 'hidden baseline' }), claim_fp: 'hidden-fingerprint' }),
    event(incarnation, 7, { subject_kind: 'fact', subject_key: hiddenKey, event_type: 'fact.asserted', value: JSON.stringify({ fact: 'clean reopen' }), claim_fp: 'hidden-fingerprint' }),
  ];
  await engine.insertBeliefEvents(events);
  await engine.markNeedsRederive('pages', [String(markedPage.id)], SOURCE_ID, null, 'history oracle page', []);
  await engine.markNeedsRederive('facts', [String(fact.ids[0]!)], SOURCE_ID, null, 'history oracle fact', []);
  await engine.markNeedsRederive('takes', [String(take.id)], SOURCE_ID, null, 'history oracle take', []);
  if (setRecordedAt) {
    for (const row of events) {
      await engine.executeRaw('UPDATE belief_events SET recorded_at=$1::timestamptz WHERE event_key=decode($2, \'hex\')', [
        `2026-04-02T00:00:${row.ord.toString().padStart(2, '0')}.000Z`, row.event_key,
      ]);
    }
  }
}

async function masterHistory(): Promise<MasterHistoryModule> {
  const shown = Bun.spawnSync(['git', 'show', `${MASTER}:${MASTER_HISTORY}`], { cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe' });
  if (shown.exitCode !== 0) throw new Error(`cannot read ${MASTER}:${MASTER_HISTORY}: ${shown.stderr.toString()}`);
  const source = shown.stdout.toString();
  expect(createHash('sha256').update(source).digest('hex')).toBe(MASTER_HISTORY_SHA256);
  const root = process.cwd();
  const rewritten = source
    .replace("from '../engine.ts'", `from '${root}/src/core/engine.ts'`)
    .replace("from '../search/private-visibility.ts'", `from '${root}/src/core/search/private-visibility.ts'`)
    .replace("from '../quarantine.ts'", `from '${root}/src/core/quarantine.ts'`)
    .replace("from '../eligibility/sql.ts'", `from '${root}/src/core/eligibility/sql.ts'`);
  await Bun.write(oracleModulePath, rewritten);
  return await import(`${pathToFileURL(oracleModulePath).href}?master=${MASTER}`) as MasterHistoryModule;
}

function semantic(rows: Array<Record<string, unknown>>) {
  return rows.map(row => ({ id: Number(row.id), event_type: String(row.event_type), source_time: row.source_time instanceof Date ? row.source_time.toISOString() : row.source_time }));
}

const expectedSemantics = [
  { id: 1, event_type: 'page.published', source_time: '2026-04-01T00:00:01.000Z' },
  { id: 5, event_type: 'derived.hidden', source_time: '2026-04-01T00:00:05.000Z' },
  { id: 7, event_type: 'fact.asserted', source_time: '2026-04-01T00:00:07.000Z' },
];

describe('belief history master output oracle', () => {
  afterAll(() => {
    if (existsSync(oracleModulePath)) rmSync(oracleModulePath, { force: true });
  });

  test('the byte-checked ab2604 raw reader and typed SQL provider emit byte-identical canonical rows', async () => {
    const master = await masterHistory();
    const pglite = new PGLiteEngine();
    await pglite.connect({ engine: 'pglite' } as never);
    await pglite.initSchema();
    const sqlArms: Array<{ name: string; engine: BrainEngine; close: () => Promise<void> }> = [{ name: 'pglite', engine: pglite, close: () => pglite.disconnect() }];
    let postgres: Awaited<ReturnType<typeof isolatedPersistencePostgres>> | null = null;
    if (process.env.DATABASE_URL) {
      postgres = await isolatedPersistencePostgres(process.env.DATABASE_URL, 'instance', 4, { collation: 'en_US' });
      sqlArms.push({ name: 'postgres', engine: postgres.engine, close: postgres.close });
    }
    try {
      for (const arm of sqlArms) {
        await seed(arm.engine, true);
        const raw = await master.readBeliefHistoryPage(arm.engine, { sourceId: SOURCE_ID, remote: false, limit: 100 });
        const typed = typedProjection(await arm.engine.readBeliefHistoryRows(historyQuery()) as Array<Record<string, unknown>>);
        expect(canonical(typed), `${arm.name}: typed projection must be byte-identical to the preserved master raw path`).toBe(canonical(raw.rows));
        expect(semantic(typed)).toEqual(expectedSemantics);
      }
    } finally {
      for (const arm of sqlArms.reverse()) await arm.close();
    }
  }, 120_000);

  test.skipIf(!rustArmRequested())('the Rust typed provider matches the fixed master semantic projection', async () => {
    const rust = await openRustBrain();
    try {
      await seed(rust.engine as unknown as BrainEngine, false);
      const typed = await (rust.engine as unknown as BrainEngine).readBeliefHistoryRows(historyQuery()) as Array<Record<string, unknown>>;
      expect(semantic(typed)).toEqual(expectedSemantics);
    } finally {
      await rust.engine.disconnect();
      rmSync(rust.dir, { recursive: true, force: true });
    }
  }, 120_000);
});
