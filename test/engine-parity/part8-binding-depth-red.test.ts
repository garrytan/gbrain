/**
 * Engine parity: a write origin nested 128 deep comes back out of every Rust store read that carries it, as PGLite and
 * Postgres return it.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: a write origin the store accepted (JSON up to 128 containers deep, set with
 *     `applyTransactionSettings(['gbrain.write_trust_tier', 'gbrain.write_origin'], ...)`) is stored, and every read that
 *     returns it hands the caller the same object (never text) PGLite and Postgres hand back: createVersion,
 *     readPageTrustRows, readRowTrustRows (fact, take and timeline rows), the fact rows listFactsByEntity returns, and the
 *     three store reads with no BrainEngine member yet (readReferrerPageDetails, readBriefEditPage, readBriefWorldFacts).
 *     A write runs once and leaves exactly one record, also after a close and reopen. A conversion error that has
 *     nothing to do with depth still rejects.
 *  2. Regression: every Rust read result is a serde_json Value that napi 3.16.2 converts with a private depth budget of
 *     128 containers (`MAX_JSON_DEPTH`, napi-3.16.2/src/bindgen_runtime/js_values/serde.rs). A returned row adds one
 *     level and an array of rows adds two, so a 128-deep origin inside a result fails with `Exceeded maximum JSON
 *     nesting depth` while the write (which accepts 128) has already committed. A fix that converts through JSON text
 *     on that error must neither re-run the write nor turn the unrelated node-count limit into a success.
 *  3. Why existing coverage misses it: part8-review-r1-r3-red.test.ts reads the origin back through createVersion at
 *     128 but compares only its depth, and no case reads a 128-deep origin through the trust reads, the fact rows or
 *     the three store-only reads.
 *  4. Seam: on this commit the Rust engine refuses BrainEngine.readPageTrustRows and readRowTrustRows (member table
 *     'pages'; the store serves them through the napi members of the same name, held from TypeScript), and
 *     readReferrerPageDetails, readBriefEditPage and readBriefWorldFacts have no BrainEngine member at all
 *     (their TypeScript callers, mentions/referrers.ts `hydrate` and context/proactive-brief.ts `editItem` and
 *     `worldProjections`, still run `executeRaw`, which the Rust arm refuses). On the SQL arms the case runs the
 *     caller's own SELECT through executeRaw (harness-only SQL, as createSource does, with the same eligibility helpers
 *     and no caller-specific privacy filter); on the Rust arm it calls the store member through the open store, as
 *     mention-reads.test.ts does; the two trust reads run through BrainEngine on the SQL arms and through the store on Rust. Everything else goes through typed BrainEngine members.
 *
 * Red tests first. The cases that read a 128-deep (and, for array results, 127-deep) page or version origin are red on
 * the Rust arm and green on PGLite and Postgres; the write-count and unrelated-error cases are guards that pass today.
 * Two named known differences are pinned per arm instead of being skipped or stripped: DEEP-STORE-127 (the Rust store
 * refuses a 127- or 128-deep origin on a fact, timeline row or take) and PREC-NULL-1 (Rust answers `precedence: null`
 * on a timeline or take trust row where the SQL engines leave the field out).
 */
import { createHash } from 'node:crypto';
import { describe, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { activationSuppressedSql, projectionEligibleSql, rederiveHiddenSql } from '../../src/core/eligibility/sql.ts';
import { boundedBodyPrefixSql } from '../../src/core/page-window/bounded-lead.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms, type EngineMethod, type ParityBackend, type ParityContext, type ParityScenario } from './harness.ts';

const { parityTest } = parityArms(testBackends());

const TIER = 'gbrain.write_trust_tier';
const ORIGIN = 'gbrain.write_origin';
const RESERVED = '$serde_json::private::RawValue';
const SLUG = 'people/alice-example';
const KEYS = { plain: 'origin', reserved: RESERVED } as const;
type KeyName = keyof typeof KEYS;

/** The bytes and sha256 of the stored 128-deep origin on PGLite and Postgres (measured on the Rust store's stored record too). */
const STORED_128 = {
  plain: { bytes: 266, sha256: 'a1a590b0e5f3dca302fb9a7aae5ea874a0bbb7a795f5b20dd8e9c2db5de1d7da' },
  reserved: { bytes: 290, sha256: 'aa194a5f67bd2bf534032fd1cfcbe7c4fe14eecf6ebc6682f0957ed148599f2a' },
} as const;

/** The origin text whose JSON nests `depth` containers deep: `key` holds `depth - 1` arrays around a 0. */
function originText(depth: number, key: string): string {
  let inner: unknown = 0;
  for (let i = 1; i < depth; i++) inner = [inner];
  return JSON.stringify({ [key]: inner });
}

/** File-backed PGLite is essential: reconnect on the harness's in-memory arm is a no-op. */
async function withReopenStore<T>(backend: ParityBackend, ctx: ParityContext, run: (engine: BrainEngine) => Promise<T>): Promise<T> {
  const opened = ctx.unconnectedEngine();
  const dir = backend === 'pglite' ? mkdtempSync(join('/var/tmp/', 'p8-binding-depth-')) : null;
  const config = dir ? { ...opened.config, database_path: dir } : opened.config;
  try {
    await opened.engine.connect(config);
    // Postgres shares the already initialized arm schema; its per-case reset removes config rows.
    if (backend !== 'postgres') await opened.engine.initSchema();
    return await run(opened.engine);
  } finally {
    await opened.engine.disconnect();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

/** `engine` with every member call (also on the handles its transactions pass in) added to `calls`. */
function tracked(engine: BrainEngine, calls: Set<string>): BrainEngine {
  return new Proxy(engine, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof prop !== 'string' || typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        calls.add(prop);
        const [first, ...rest] = args;
        const passed = prop === 'transaction' && typeof first === 'function'
          ? [(tx: BrainEngine) => (first as (tx: BrainEngine) => unknown)(tracked(tx, calls)), ...rest]
          : args;
        return (value as (...a: unknown[]) => unknown).apply(target, passed);
      };
    },
  });
}

/**
 * A case built for each read path. coverage.ts reads a case's `methods` only as an inline literal, so these cases declare
 * the members every path calls there, and this wrapper fails the case when its path's own members (`members`) were not
 * called, on the case's engine or on the engine `ctx` opens, the same check the harness makes for `methods`.
 */
function perPath<T>(members: readonly EngineMethod[], scenario: ParityScenario<T>): ParityScenario<T> {
  return async (engine, backend, ctx) => {
    const calls = new Set<string>();
    const opened: ParityContext = { unconnectedEngine: () => { const out = ctx.unconnectedEngine(); return { ...out, engine: tracked(out.engine, calls) }; } };
    const value = await scenario(tracked(engine, calls), backend, opened);
    expect({ backend, pathMembersNotCalled: members.filter((m) => !calls.has(m)) }).toEqual({ backend, pathMembersNotCalled: [] });
    return value;
  };
}

/** One write inside a transaction whose trust context carries `origin`. */
const withOrigin = <T>(engine: BrainEngine, origin: string, write: (tx: BrainEngine) => Promise<T>): Promise<T> =>
  engine.transaction(async (tx) => {
    await tx.applyTransactionSettings([TIER, ORIGIN], ['operator_curated', origin]);
    return write(tx);
  });

const NOTE = { type: 'note' as const, title: 'Binding depth', compiled_truth: 'origin body', timeline: '' };
const PERSON = { type: 'person' as const, title: 'Alice Example', compiled_truth: 'alice-example', timeline: '' };

/** What a case seeded: the page id, the record ids a read looks up, and the slug the record sits on. */
interface Seeded { pageId: number; ids: number[] }

/** The Rust store the arm opened, for the reads that have no BrainEngine member on this commit. */
const rustStore = (engine: BrainEngine, member: string) => (engine as unknown as RustEngine).openStore(member).brain;

/** One read path: how a 128-deep origin is stored, the one call that returns it, and how many records exist. */
interface OutputPath {
  label: string;
  /** Rows come back in an array (two levels around the origin) or as one object (one level). */
  shape: 'array' | 'object';
  /** BrainEngine methods the read case calls on every arm. */
  methods: readonly EngineMethod[];
  /** The member `count` calls (the survivor case declares it too). */
  countMethod: EngineMethod;
  /**
   * The deepest origin the Rust store accepts on this record. A page and a page version keep an origin 128 deep; every
   * other record is refused past a record-wide limit of 127 levels (lib.rs `put_json`), so a fact holds 126, a
   * timeline row 125 and a take 125 (measured on 08d3c97413; PGLite and Postgres accept 128 on all of them).
   */
  maxStored: number;
  seed(engine: BrainEngine, origin: string): Promise<Seeded>;
  /** The single call whose result carries the origin; resolves the one record it returned. */
  read(engine: BrainEngine, backend: ParityBackend, seeded: Seeded): Promise<Record<string, unknown>>;
  /** How many records of this kind exist, read without returning any origin. */
  count(engine: BrainEngine): Promise<number>;
}

const only = <T>(rows: readonly T[] | null | undefined): T => {
  expect(rows?.length).toBe(1);
  return rows![0]!;
};

const seedPage = async (engine: BrainEngine, origin: string): Promise<Seeded> => {
  const page = await withOrigin(engine, origin, (tx) => tx.putPage(SLUG, NOTE));
  return { pageId: page.id, ids: [page.id] };
};
const countPages = async (engine: BrainEngine) => (await engine.listPages({ limit: 100 })).length;

const seedFact = async (engine: BrainEngine, origin: string): Promise<Seeded> => {
  const page = await engine.putPage(SLUG, PERSON);
  const fact = await withOrigin(engine, origin, (tx) =>
    tx.insertFact({ fact: 'alice-example works at acme-example', entity_slug: SLUG, visibility: 'world', source: 'test', embedding: null }, { source_id: 'default' }));
  return { pageId: page.id, ids: [fact.id] };
};
const countFacts = (engine: BrainEngine) => engine.countUnconsolidatedFacts('default');

const PATHS: readonly OutputPath[] = [
  {
    label: 'createVersion',
    countMethod: 'getVersions',
    maxStored: 128,
    shape: 'object',
    methods: ['transaction', 'applyTransactionSettings', 'putPage', 'createVersion'],
    seed: seedPage,
    read: async (engine) => (await engine.createVersion(SLUG)) as unknown as Record<string, unknown>,
    count: async (engine) => (await engine.getVersions(SLUG, { includeBody: false })).length,
  },
  {
    label: 'readReferrerPageDetails',
    countMethod: 'listPages',
    maxStored: 128,
    shape: 'array',
    methods: ['transaction', 'applyTransactionSettings', 'putPage'],
    seed: seedPage,
    read: async (engine, backend, seeded) => {
      if (backend === 'rust') return only(await rustStore(engine, 'readReferrerPageDetails').readReferrerPageDetails({ ids: seeded.ids }) as Record<string, unknown>[]);
      // The statement mentions/referrers.ts `hydrate` runs for the card details.
      const rows = await engine.executeRaw<Record<string, unknown>>(
        `SELECT id, title, left(${boundedBodyPrefixSql('pages')}, 4000) AS body,
                CASE WHEN effective_date IS NULL THEN 'updated_at' ELSE COALESCE(effective_date_source, 'effective_date') END AS date_source,
                trust_tier, write_origin, ${activationSuppressedSql('pages', 'pages')} AS flagged, frontmatter
           FROM pages WHERE id = ANY($1::int[]) AND ${rederiveHiddenSql('pages', 'pages')}`, [seeded.ids]);
      return only(rows);
    },
    count: countPages,
  },
  {
    label: 'readPageTrustRows',
    countMethod: 'listPages',
    maxStored: 128,
    shape: 'array',
    methods: ['transaction', 'applyTransactionSettings', 'putPage'],
    seed: seedPage,
    read: async (engine, backend, seeded) => only(backend === 'rust'
      ? await rustStore(engine, 'readPageTrustRows').readPageTrustRows({ ids: seeded.ids }) as Record<string, unknown>[]
      : await engine.readPageTrustRows({ ids: seeded.ids }) as unknown as Record<string, unknown>[]),
    count: countPages,
  },
  {
    label: 'readBriefEditPage',
    countMethod: 'listPages',
    maxStored: 128,
    shape: 'object',
    methods: ['transaction', 'applyTransactionSettings', 'putPage'],
    seed: seedPage,
    read: async (engine, backend) => {
      if (backend === 'rust') {
        const row = await rustStore(engine, 'readBriefEditPage').readBriefEditPage('default', SLUG, 100_000, null, {});
        expect(row).not.toBeNull();
        return row as Record<string, unknown>;
      }
      // The statement context/proactive-brief.ts `editItem` runs for the page, without the caller's privacy filter.
      const rows = await engine.executeRaw<Record<string, unknown>>(
        `SELECT p.id, CASE WHEN octet_length(p.compiled_truth) + octet_length(COALESCE(p.timeline, '')) <= $3 THEN p.compiled_truth END AS compiled_truth,
                p.timeline, p.trust_tier, p.write_origin
           FROM pages p WHERE p.source_id = $1 AND p.slug = $2 AND p.deleted_at IS NULL AND ${rederiveHiddenSql('pages', 'p')}`,
        ['default', SLUG, 100_000]);
      return only(rows);
    },
    count: countPages,
  },
  {
    label: 'listFactsByEntity (fact rows)',
    countMethod: 'countUnconsolidatedFacts',
    maxStored: 126,
    shape: 'array',
    methods: ['transaction', 'applyTransactionSettings', 'putPage', 'insertFact', 'listFactsByEntity'],
    seed: seedFact,
    read: async (engine) => only(await engine.listFactsByEntity('default', SLUG)) as unknown as Record<string, unknown>,
    count: countFacts,
  },
  {
    label: 'readBriefWorldFacts',
    countMethod: 'countUnconsolidatedFacts',
    maxStored: 126,
    shape: 'array',
    methods: ['transaction', 'applyTransactionSettings', 'putPage', 'insertFact'],
    seed: seedFact,
    read: async (engine, backend, seeded) => {
      if (backend === 'rust') return only(await rustStore(engine, 'readBriefWorldFacts').readBriefWorldFacts(seeded.ids, null, {}) as Record<string, unknown>[]);
      // The statement context/proactive-brief.ts `worldProjections` runs, without the caller's privacy filter.
      const rows = await engine.executeRaw<Record<string, unknown>>(
        `SELECT facts.id, facts.fact, facts.trust_tier, facts.write_origin FROM facts
          WHERE facts.id = ANY($1::bigint[]) AND facts.expired_at IS NULL AND facts.visibility = 'world'
            AND ${projectionEligibleSql('facts', 'facts', undefined)}`, [seeded.ids]);
      return only(rows);
    },
    count: countFacts,
  },
  {
    label: 'readRowTrustRows (fact row)',
    countMethod: 'countUnconsolidatedFacts',
    maxStored: 126,
    shape: 'array',
    methods: ['transaction', 'applyTransactionSettings', 'putPage', 'insertFact'],
    seed: seedFact,
    read: async (engine, backend, seeded) => only(backend === 'rust'
      ? await rustStore(engine, 'readRowTrustRows').readRowTrustRows({ table: 'facts', ids: seeded.ids }) as Record<string, unknown>[]
      : await engine.readRowTrustRows({ table: 'facts', ids: seeded.ids }) as unknown as Record<string, unknown>[]),
    count: countFacts,
  },
  {
    label: 'readRowTrustRows (timeline row)',
    countMethod: 'getTimeline',
    maxStored: 125,
    shape: 'array',
    methods: ['transaction', 'applyTransactionSettings', 'putPage', 'addTimelineEntry', 'getTimeline'],
    seed: async (engine, origin) => {
      const page = await engine.putPage(SLUG, PERSON);
      await withOrigin(engine, origin, (tx) => tx.addTimelineEntry(SLUG, { date: '2026-07-01', summary: 'alice-example joined acme-example' }));
      return { pageId: page.id, ids: (await engine.getTimeline(SLUG)).map((row) => Number(row.id)) };
    },
    read: async (engine, backend, seeded) => only(backend === 'rust'
      ? await rustStore(engine, 'readRowTrustRows').readRowTrustRows({ table: 'timeline_entries', ids: seeded.ids }) as Record<string, unknown>[]
      : await engine.readRowTrustRows({ table: 'timeline_entries', ids: seeded.ids }) as unknown as Record<string, unknown>[]),
    count: async (engine) => (await engine.getTimeline(SLUG)).length,
  },
  {
    label: 'readRowTrustRows (take row)',
    countMethod: 'listTakes',
    maxStored: 125,
    shape: 'array',
    methods: ['transaction', 'applyTransactionSettings', 'putPage', 'addTakesBatch', 'listTakes'],
    seed: async (engine, origin) => {
      const page = await engine.putPage(SLUG, PERSON);
      await withOrigin(engine, origin, (tx) => tx.addTakesBatch([{ page_id: page.id, row_num: 1, claim: 'alice-example leads acme-example', kind: 'fact', holder: 'alice-example' }]));
      return { pageId: page.id, ids: (await engine.listTakes({ page_id: page.id })).map((row) => row.id) };
    },
    read: async (engine, backend, seeded) => only(backend === 'rust'
      ? await rustStore(engine, 'readRowTrustRows').readRowTrustRows({ table: 'takes', ids: seeded.ids }) as Record<string, unknown>[]
      : await engine.readRowTrustRows({ table: 'takes', ids: seeded.ids }) as unknown as Record<string, unknown>[]),
    count: async (engine) => (await engine.listTakes({})).length,
  },
];

/** Fields whose value is generated per run (ids, timestamps, revisions): the case compares that they exist, not what they hold. */
const VOLATILE = /^(id|page_id|.*_revision|valid_from|created_at_iso|.*_at)$/;

/** The row with generated fields masked and keys sorted, as text: the write origin is held apart, in its own bytes. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value instanceof Date) return '<date>';
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, child]) => [key, VOLATILE.test(key) && child != null ? '<generated>' : canonical(child)]));
  }
  return value;
}

/**
 * PREC-NULL-1, a named known difference unrelated to depth: on a timeline or take trust row the Rust store answers
 * `precedence: null` (cli_reads/import.rs `RowTrustRow.precedence`, an `Option` serialized as null) where PGLite and
 * Postgres leave the field out. The difference is pinned exactly, per arm, so the case fails if either side changes;
 * only after that pin is the field set aside for the row comparison.
 */
const PREC_NULL_1 = new Set(['readRowTrustRows (timeline row)', 'readRowTrustRows (take row)']);

function pinPrecNull1(rest: Record<string, unknown>, backend: ParityBackend, label: string): void {
  if (!PREC_NULL_1.has(label)) return;
  const shape = { present: 'precedence' in rest, value: rest.precedence };
  if (backend === 'rust') expect(shape).toEqual({ present: true, value: null });
  else expect(shape).toEqual({ present: false, value: undefined });
  delete rest.precedence;
}

/** What a caller sees of one returned record: the origin's type and exact bytes, and the rest of the row as text. */
function observed(row: Record<string, unknown>, backend: ParityBackend, label: string) {
  const { write_origin: origin, ...rest } = row;
  pinPrecNull1(rest, backend, label);
  const bytes = JSON.stringify(origin);
  return {
    originType: origin === null ? 'null' : Array.isArray(origin) ? 'array' : typeof origin,
    origin: bytes,
    originBytes: Buffer.byteLength(bytes),
    originSha256: createHash('sha256').update(bytes).digest('hex'),
    row: JSON.stringify(canonical(rest)),
  };
}

/**
 * The write origin bytes the record holds now, read without writing: the page version row for createVersion (whose own
 * call is the write, so it is not made again), the path's read for every other record.
 */
async function storedOriginBytes(path: OutputPath, engine: BrainEngine, backend: ParityBackend, seeded: Seeded): Promise<string> {
  if (path.label !== 'createVersion') return JSON.stringify((await path.read(engine, backend, seeded)).write_origin);
  const version = only(await engine.getVersions(SLUG, { includeBody: false }));
  const versionId = Number((version as { id: unknown }).id);
  const row = backend === 'rust'
    ? await (rustStore(engine, 'readPageVersionRow') as unknown as VersionRowBrain).readPageVersionRow(versionId, seeded.pageId)
    // The row createVersion returned (`SELECT * FROM page_versions WHERE id = $1 AND page_id = $2`), harness-only SQL.
    : only(await engine.executeRaw<Record<string, unknown>>('SELECT * FROM page_versions WHERE id = $1 AND page_id = $2', [versionId, seeded.pageId]));
  expect(row).not.toBeNull();
  return JSON.stringify((row as Record<string, unknown>).write_origin);
}

interface VersionRowBrain { readPageVersionRow(versionId: number, pageId: number): Promise<unknown> }

/** A call's failure as a value, so the case that only counts survivors does not depend on the call's own result. */
const settled = async (run: () => Promise<unknown>): Promise<'ok' | 'failed'> => run().then(() => 'ok' as const, () => 'failed' as const);

describe('engine parity: a 128-deep write origin read back out of every Rust store path that can hold one (red)', () => {
  // (a) The returned record equals PGLite's and Postgres's, byte for byte, from one call.
  for (const path of PATHS.filter((p) => p.maxStored >= 128)) {
    // 126 fits every result shape; 127 fits only a single-object result; 128 fits none.
    const depths: Array<[number, KeyName]> = [[126, 'plain'], [127, 'plain'], [128, 'plain'], [128, 'reserved']];
    for (const [depth, keyName] of depths) {
      const origin = originText(depth, KEYS[keyName]);
      const fits = depth <= (path.shape === 'object' ? 127 : 126);
      parityTest(`${path.label}: a write origin nested ${depth} deep under ${keyName === 'plain' ? 'a plain key' : 'the reserved key'} comes back as the same object${fits ? ' (control: fits the Rust limit)' : ''}`,
        { methods: ['transaction', 'applyTransactionSettings', 'putPage'] }, perPath(path.methods, async (engine, backend) => {
          const seeded = await path.seed(engine, origin);
          const view = observed(await path.read(engine, backend, seeded), backend, path.label);
          expect(view.originType).toBe('object');
          expect(view.origin).toBe(origin);
          if (depth === 128) expect({ bytes: view.originBytes, sha256: view.originSha256 }).toEqual(STORED_128[keyName]);
          return view;
        }));
    }
  }

  // The records the Rust store holds a shallower origin on: the deepest origin it accepts still comes back out whole.
  for (const path of PATHS.filter((p) => p.maxStored < 128)) {
    const origin = originText(path.maxStored, KEYS.plain);
    parityTest(`${path.label}: the deepest write origin the Rust store keeps on this record (${path.maxStored}) comes back as the same object (control)`,
      { methods: ['transaction', 'applyTransactionSettings', 'putPage'] }, perPath(path.methods, async (engine, backend) => {
        const seeded = await path.seed(engine, origin);
        const view = observed(await path.read(engine, backend, seeded), backend, path.label);
        expect(view.originType).toBe('object');
        expect(view.origin).toBe(origin);
        return view;
      }));
  }

  // (b) The write ran once: exactly one record survives a full close and reopen, whatever the read returned, and that
  // record still holds the write origin's exact bytes after the reopen.
  for (const path of PATHS) {
    const depth = path.maxStored;
    const origin = originText(depth, KEYS.plain);
    parityTest(`${path.label}: a ${depth}-deep write origin leaves exactly one record, also after the store is closed and reopened, and the record keeps the same origin bytes`,
      { methods: ['transaction', 'applyTransactionSettings', 'putPage', 'reconnect'] }, perPath([...path.methods, path.countMethod], async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
        const seeded = await path.seed(engine, origin);
        // One call, no retry; its own result is the (a) case's concern. For createVersion the call is the write itself.
        await settled(() => path.read(engine, backend, seeded));
        const afterCall = await path.count(engine);
        await engine.reconnect();
        const afterReopen = await path.count(engine);
        const originAfterReopen = await storedOriginBytes(path, engine, backend, seeded);
        const view = { afterCall, afterReopen, originAfterReopen };
        expect(view).toEqual({ afterCall: 1, afterReopen: 1, originAfterReopen: origin });
        return view;
      })));
  }
});

// ---------------------------------------------------------------------------------------------------------------
// DEEP-STORE-127, a named finding outside this fix: PGLite and Postgres keep a 127- or 128-deep origin on a fact, a
// timeline row and a take; the Rust store refuses the write (`invalid_argument`, lib.rs `put_json`, a record-wide limit
// of 127 levels). The end-to-end cases demand parity, so they stay red until the store changes. A second group pins
// that the refusal is typed and leaves nothing behind, also after a close and reopen.
// ---------------------------------------------------------------------------------------------------------------

const DEEP_STORE_127_REFUSAL = 'a value nested more than 127 levels deep (with the record around it) cannot be stored';

describe('engine parity: DEEP-STORE-127, a 127- or 128-deep write origin on a fact, timeline row or take (red: the Rust write is refused)', () => {
  for (const path of PATHS.filter((p) => p.maxStored < 128)) {
    for (const depth of [127, 128]) {
      parityTest(`DEEP-STORE-127 ${path.label}: a write origin nested ${depth} deep is accepted and comes back as the same object`,
        { methods: ['transaction', 'applyTransactionSettings', 'putPage'] }, perPath(path.methods, async (engine, backend) => {
          const origin = originText(depth, KEYS.plain);
          const seeded = await path.seed(engine, origin);
          const view = observed(await path.read(engine, backend, seeded), backend, path.label);
          expect({ type: view.originType, origin: view.origin }).toEqual({ type: 'object', origin });
          return view;
        }));
    }
  }
});

describe('engine parity: DEEP-STORE-127 refusal is typed and leaves no record, also after a close and reopen (guard)', () => {
  for (const path of PATHS.filter((p) => p.maxStored < 128)) {
    for (const depth of [127, 128]) {
      parityTest(`DEEP-STORE-127 refusal ${path.label}: a ${depth}-deep write origin is refused on Rust with invalid_argument and leaves 0 records after a reopen; PGLite and Postgres keep 1`,
        { methods: ['transaction', 'applyTransactionSettings', 'putPage', 'reconnect'] },
        perPath([...path.methods.filter((m) => m !== 'listFactsByEntity'), path.countMethod], async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
          const out = await path.seed(engine, originText(depth, KEYS.plain)).then(() => ({ kept: true as const }), (error: unknown) => ({ error }));
          const afterCall = await path.count(engine);
          await engine.reconnect();
          const afterReopen = await path.count(engine);
          if (backend === 'rust') {
            expect('error' in out).toBe(true);
            const error = (out as { error: { message?: unknown; code?: unknown } }).error;
            expect({ code: error?.code, message: String(error?.message), afterCall, afterReopen })
              .toEqual({ code: 'invalid_argument', message: DEEP_STORE_127_REFUSAL, afterCall: 0, afterReopen: 0 });
          } else {
            expect({ kept: 'kept' in out, afterCall, afterReopen }).toEqual({ kept: true, afterCall: 1, afterReopen: 1 });
          }
          // The arms differ on purpose and each is pinned above: one verdict is compared.
          return `DEEP-STORE-127 at ${depth}: refused and nothing kept on Rust, kept once on PGLite and Postgres`;
        })));
    }
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Conversion-only evidence for the records DEEP-STORE-127 keeps out of the Rust store (paths 5-7). No member can return
// a 128-deep origin on them, so a row of each shape (taken from the Rust store's own answer at a shallow origin) is sent
// through the binding's result conversion by the test-only probe `probeResultConversion` (gbrain-napi feature
// `binding-probes`, never in the release addon), with no store write. This is conversion-only: it says nothing about
// storing such a record. It runs only on an addon built with the probe (GBRAIN_TEST_BINDING_PROBES=1).
// ---------------------------------------------------------------------------------------------------------------

const PROBES = process.env.GBRAIN_TEST_BINDING_PROBES === '1';

interface ProbeBrain { probeResultConversion(rowJson: string, originKey: string, depth: number, asList: boolean): Promise<unknown> }

describe.skipIf(!PROBES)('conversion-only: a 128-deep write origin in a row of each shape the Rust store refuses to keep (red until the binding converts deep results)', () => {
  for (const path of PATHS.filter((p) => p.maxStored < 128)) {
    // 126 under a plain key is the control: it fits napi's budget in a one-row list, so the probe itself is shown to work.
    const cases: Array<[number, KeyName]> = [[126, 'plain'], [128, 'plain'], [128, 'reserved']];
    for (const [depth, keyName] of cases) {
      parityTest(`conversion-only ${path.label}: a row of this shape with a ${depth}-deep origin under ${keyName === 'plain' ? 'a plain key' : 'the reserved key'} converts to the same object${depth < 128 ? ' (control)' : ''}`,
        { methods: ['transaction', 'applyTransactionSettings', 'putPage'] }, perPath(path.methods, async (engine, backend) => {
          // The row shape, from the engine's own answer at a shallow origin (every arm makes the same calls).
          const template = { ...(await path.read(engine, backend, await path.seed(engine, originText(1, KEYS.plain)))) };
          delete template.write_origin;
          if (backend !== 'rust') return 'conversion-only: the Rust binding';
          const probe = rustStore(engine, 'probeResultConversion') as unknown as ProbeBrain;
          const result = await probe.probeResultConversion(JSON.stringify(template), KEYS[keyName], depth, path.shape === 'array');
          const row = path.shape === 'array' ? only(result as Record<string, unknown>[]) : result as Record<string, unknown>;
          const origin = originText(depth, KEYS[keyName]);
          const view = observed(row, backend, '');
          expect({ type: view.originType, origin: view.origin }).toEqual({ type: 'object', origin });
          if (depth === 128) expect({ bytes: view.originBytes, sha256: view.originSha256 }).toEqual(STORED_128[keyName]);
          const { write_origin: _origin, ...rest } = row;
          expect(JSON.stringify(rest)).toBe(JSON.stringify(template));
          return 'conversion-only: the Rust binding';
        }));
    }
  }
});

// ---------------------------------------------------------------------------------------------------------------
// PREC-NULL-1, a named finding outside this fix, for the reader owner (cli_reads/import.rs `RowTrustRow.precedence`,
// commit 5c655c0417): on a timeline or take trust row the Rust store answers `precedence: null` where PGLite and
// Postgres leave the field out. The shallow rows below compare the whole row, the field included, so they stay red
// until the reader changes.
// ---------------------------------------------------------------------------------------------------------------

describe('engine parity: PREC-NULL-1, a shallow timeline or take trust row (red: Rust answers precedence null, SQL leaves it out)', () => {
  for (const path of PATHS.filter((p) => PREC_NULL_1.has(p.label))) {
    parityTest(`PREC-NULL-1 ${path.label}: a shallow trust row is the same row on every engine, precedence included`,
      { methods: ['transaction', 'applyTransactionSettings', 'putPage'] }, perPath(path.methods, async (engine, backend) => {
        const seeded = await path.seed(engine, originText(1, KEYS.plain));
        const row = await path.read(engine, backend, seeded);
        const { write_origin: origin, ...rest } = row;
        return { origin: JSON.stringify(origin), row: JSON.stringify(canonical(rest)), hasPrecedence: 'precedence' in rest, precedence: rest.precedence ?? 'absent' };
      }));
  }
});

// ---------------------------------------------------------------------------------------------------------------
// (c) A conversion error that is not about depth still rejects on Rust.
// ---------------------------------------------------------------------------------------------------------------

/** Three pages whose frontmatter holds 400,000 numbers each: one list of them is past napi's 1,000,000 JSON value budget at normal depth. */
const BIG_PAGES = 3;
const BIG_NUMBERS = 400_000;

async function seedBigPages(engine: BrainEngine): Promise<number[]> {
  const big = Array.from({ length: BIG_NUMBERS }, (_, i) => i % 10);
  const ids: number[] = [];
  for (let i = 0; i < BIG_PAGES; i++) {
    const page = await engine.putPage(`notes/big-${i}`, { ...NOTE, title: `Big ${i}`, frontmatter: { numbers: big } });
    ids.push(page.id);
  }
  return ids;
}

/** A write origin one level deep that holds more than napi's 1,000,000 JSON values: wide, not deep. */
const WIDE_ORIGIN = JSON.stringify({ origin: Array.from({ length: 1_000_001 }, () => 0) });

describe('engine parity: a result too large to convert still rejects on Rust (guard)', () => {
  // Per read path that returns the origin: a too-wide origin is stored on every arm, and the one call that returns it
  // rejects on Rust as too many values (not too deep) while PGLite and Postgres return it whole.
  for (const path of PATHS.filter((p) => p.maxStored >= 128)) {
    parityTest(`${path.label}: a write origin holding over 1,000,000 JSON values is returned by PGLite and Postgres and rejected by Rust as too many values, not too deep`,
      { methods: ['transaction', 'applyTransactionSettings', 'putPage'] }, perPath(path.methods, async (engine, backend) => {
        const seeded = await path.seed(engine, WIDE_ORIGIN);
        const out = await path.read(engine, backend, seeded).then((row) => ({ row }), (error: unknown) => ({ error }));
        if (backend === 'rust') {
          expect('error' in out).toBe(true);
          const message = String((out as { error: Error }).error?.message ?? (out as { error: unknown }).error);
          expect(message).toContain('Exceeded maximum JSON value count');
          expect(message).not.toContain('nesting depth');
        } else {
          expect('row' in out).toBe(true);
          expect(JSON.stringify((out as { row: Record<string, unknown> }).row.write_origin)).toBe(WIDE_ORIGIN);
        }
        // The arms differ on purpose (Rust refuses the size, the SQL engines have no such limit): one verdict is compared.
        return 'too many values: a rejection on Rust only';
      }));
  }

  parityTest('listPages: a list of pages holding over 1,000,000 JSON values is served by PGLite and Postgres and rejected by Rust as too many values, not too deep',
    { methods: ['putPage', 'listPages'] }, async (engine, backend) => {
      await seedBigPages(engine);
      const out = await engine.listPages({ limit: 100 }).then((pages) => ({ pages }), (error: unknown) => ({ error }));
      if (backend === 'rust') {
        expect('error' in out).toBe(true);
        expect(String((out as { error: Error }).error?.message ?? (out as { error: unknown }).error)).toContain('Exceeded maximum JSON value count');
      } else {
        expect('pages' in out).toBe(true);
        expect((out as { pages: unknown[] }).pages.length).toBe(BIG_PAGES);
      }
      // The arms differ on purpose (Rust refuses the size, the SQL engines have no such limit): one verdict is compared.
      return 'too many values: a rejection on Rust only';
    });

  parityTest('readReferrerPageDetails: card details of pages holding over 1,000,000 JSON values reject on Rust as too many values, not too deep',
    { methods: ['putPage', 'listPages'] }, async (engine, backend) => {
      const ids = await seedBigPages(engine);
      const call = backend === 'rust'
        ? () => rustStore(engine, 'readReferrerPageDetails').readReferrerPageDetails({ ids })
        : () => engine.executeRaw('SELECT id, title, frontmatter FROM pages WHERE id = ANY($1::int[])', [ids]);
      const out = await call().then((rows: unknown[]) => ({ rows }), (error: unknown) => ({ error }));
      if (backend === 'rust') {
        expect('error' in out).toBe(true);
        expect(String((out as { error: Error }).error?.message ?? (out as { error: unknown }).error)).toContain('Exceeded maximum JSON value count');
      } else {
        expect((out as { rows: unknown[] }).rows.length).toBe(BIG_PAGES);
      }
      expect((await engine.listPages({ limit: 1 })).length).toBe(1);
      return 'too many values: a rejection on Rust only';
    });
});

// VALCOUNT-1, a named finding outside this fix: napi converts a result of at most 1,000,000 JSON values
// (`MAX_JSON_NODES`, napi-3.16.2/src/bindgen_runtime/js_values/serde.rs), so a large result rejects on Rust while PGLite
// and Postgres return it. This case demands parity and stays red; the guards above pin that the rejection survives.
describe('engine parity: VALCOUNT-1, a result over 1,000,000 JSON values (red: Rust rejects it)', () => {
  parityTest('VALCOUNT-1 listPages: a list of pages holding over 1,000,000 JSON values comes back whole on every engine',
    { methods: ['putPage', 'listPages'] }, async (engine) => {
      await seedBigPages(engine);
      const pages = await engine.listPages({ limit: 100 });
      return { pages: pages.length, values: pages.map((p) => (p.frontmatter as { numbers?: unknown[] }).numbers?.length ?? 0) };
    });
});

// ---------------------------------------------------------------------------------------------------------------
// Round 2 of the binding depth fix: more origin shapes at the depth limit (F7), a result that is both too deep and too
// wide in either key order (F2), a throwing JSON.parse during the fallback (F1), and the record depth refusal with and
// without an origin (F3).
// ---------------------------------------------------------------------------------------------------------------

/** `levels` arrays around `leaf`. */
function chain(levels: number, leaf: unknown): unknown {
  let value = leaf;
  for (let i = 0; i < levels; i++) value = [value];
  return value;
}

/** `levels` containers around `leaf`, alternating arrays and objects (`{ v: ... }`), an array outermost. */
function mixed(levels: number, leaf: unknown): unknown {
  let value = leaf;
  for (let i = levels - 1; i >= 0; i--) value = i % 2 === 0 ? [value] : { v: value };
  return value;
}

/** How many JSON containers deep `value` nests (a scalar is 0). */
function depthOf(value: unknown): number {
  if (value === null || typeof value !== 'object') return 0;
  let deepest = 0;
  for (const child of Array.isArray(value) ? value : Object.values(value)) deepest = Math.max(deepest, depthOf(child));
  return 1 + deepest;
}

/**
 * Write origins nested exactly 128 deep in shapes beyond one key around arrays of 0. Keys are written in jsonb order
 * (shorter first, then by bytes), the order every engine stores them in, so the stored bytes are the same on every arm.
 */
const DEEP_SHAPES: ReadonlyArray<readonly [string, unknown]> = [
  ['sibling keys before the deep branch', { a: 1, b: 'x', c: chain(127, 0) }],
  ['siblings after the deep branch', { a: chain(127, 0), b: { c: [1, 2.5, 'x'] }, c: 'tail', d: [true, null] }],
  ['objects inside arrays', { o: mixed(127, 0) }],
  ['the reserved key deeper down', { x: [{ [RESERVED]: chain(125, 0) }] }],
  ['Unicode and escapes', { s: 'quote " back \\ newline \n tab \t \u00e9 \u65e5\u672c \u{1F600} \u2028', t: chain(127, '\u00e9"\\\u{1F600}') }],
  ['booleans, nulls and floats', { f: -0.25, n: null, t: true, u: false, z: chain(126, [1.5, null, false, 3.14159, -2e-7]) }],
];

describe('engine parity: 128-deep write origins of more shapes read back out of every Rust store path that can hold one', () => {
  for (const path of PATHS.filter((p) => p.maxStored >= 128)) {
    for (const [shape, value] of DEEP_SHAPES) {
      const origin = JSON.stringify(value);
      parityTest(`${path.label}: a 128-deep write origin with ${shape} comes back as the same object`,
        { methods: ['transaction', 'applyTransactionSettings', 'putPage'] }, perPath(path.methods, async (engine, backend) => {
          expect(depthOf(value)).toBe(128);
          const seeded = await path.seed(engine, origin);
          const view = observed(await path.read(engine, backend, seeded), backend, path.label);
          expect({ type: view.originType, origin: view.origin }).toEqual({ type: 'object', origin });
          return view;
        }));
    }
  }
});

/**
 * A 128-deep origin that also holds over 1,000,000 JSON values, with the deep branch first or the wide branch first
 * (the shorter key sorts first in jsonb order, so each text is stored in the order written). napi walks a result depth
 * first in key order and fails on whichever limit it meets first; the binding must reject both as too many values.
 */
const DEEP_AND_WIDE: ReadonlyArray<readonly [string, string]> = [
  ['the deep branch first', `{"d":${JSON.stringify(chain(127, 0))},"ww":${JSON.stringify(Array.from({ length: 1_000_001 }, () => 0))}}`],
  ['the wide branch first', `{"w":${JSON.stringify(Array.from({ length: 1_000_001 }, () => 0))},"dd":${JSON.stringify(chain(127, 0))}}`],
];

describe('engine parity: a result both too deep and too wide rejects on Rust as too many values in either key order (guard)', () => {
  for (const path of PATHS.filter((p) => p.maxStored >= 128)) {
    for (const [order, origin] of DEEP_AND_WIDE) {
      parityTest(`${path.label}: a 128-deep write origin holding over 1,000,000 JSON values, ${order}, is returned by PGLite and Postgres and rejected by Rust as too many values`,
        { methods: ['transaction', 'applyTransactionSettings', 'putPage'] }, perPath(path.methods, async (engine, backend) => {
          const seeded = await path.seed(engine, origin);
          const out = await path.read(engine, backend, seeded).then((row) => ({ row }), (error: unknown) => ({ error }));
          if (backend === 'rust') {
            expect('error' in out).toBe(true);
            const error = (out as { error: Error }).error;
            expect({ message: String(error?.message ?? error), code: (error as { code?: unknown })?.code })
              .toEqual({ message: 'Exceeded maximum JSON value count', code: 'InvalidArg' });
          } else {
            expect('row' in out).toBe(true);
            expect(JSON.stringify((out as { row: Record<string, unknown> }).row.write_origin)).toBe(origin);
          }
          // The arms differ on purpose (Rust refuses the size, the SQL engines have no such limit): one verdict is compared.
          return `too many values in either key order (${order}): a rejection on Rust only`;
        }));
    }
  }
});

/** The values a replaced `JSON.parse` throws: an Error, and a plain object (not an Error, so it must not be coerced). */
const THROWN: ReadonlyArray<readonly [string, () => unknown]> = [
  ['an Error', () => new Error('replaced JSON.parse refused')],
  ['a plain object', () => ({ refusedBy: 'replaced JSON.parse' })],
];

describe('engine parity: when the deep result fallback\'s JSON.parse throws, Rust rejects with the thrown value itself', () => {
  for (const [label, make] of THROWN) {
    parityTest(`readPageTrustRows: a 128-deep write origin read while JSON.parse throws ${label} rejects on Rust with that same value, and reads whole once JSON.parse is back`,
      { methods: ['transaction', 'applyTransactionSettings', 'putPage'] }, async (engine, backend) => {
        const origin = originText(128, KEYS.plain);
        const seeded = await seedPage(engine, origin);
        if (backend !== 'rust') {
          // JSON.parse is replaced on the Rust arm only: the SQL engines read the row as usual.
          const row = only(await engine.readPageTrustRows({ ids: seeded.ids }) as unknown as Record<string, unknown>[]);
          expect(JSON.stringify(row.write_origin)).toBe(origin);
          return 'the thrown value on Rust, the row on PGLite and Postgres';
        }
        const brain = rustStore(engine, 'readPageTrustRows');
        const thrown = make();
        const parse = JSON.parse;
        let out: { rows: unknown } | { error: unknown };
        JSON.parse = (() => { throw thrown; }) as typeof JSON.parse;
        try {
          out = await brain.readPageTrustRows({ ids: seeded.ids }).then((rows: unknown) => ({ rows }), (error: unknown) => ({ error }));
        } finally {
          JSON.parse = parse;
        }
        expect('error' in out).toBe(true);
        expect((out as { error: unknown }).error).toBe(thrown);
        const row = only(await brain.readPageTrustRows({ ids: seeded.ids }) as Record<string, unknown>[]);
        expect(JSON.stringify(row.write_origin)).toBe(origin);
        return 'the thrown value on Rust, the row on PGLite and Postgres';
      });
  }
});

/** Frontmatter nested 127 deep: the page record around it is 128 deep, past the store's record limit of 127. */
const DEEP_FRONTMATTER = { deep: chain(126, 0) };
const SHALLOW_ORIGIN = JSON.stringify({ source: 'test' });

describe('engine parity: a page record too deep to store is refused with one text, with or without a write origin (guard)', () => {
  for (const origin of [null, SHALLOW_ORIGIN]) {
    const how = origin ? 'with a shallow write origin' : 'with no write origin';
    parityTest(`putPage ${how}: frontmatter nested 127 deep is refused on Rust with invalid_argument and the depth text, and leaves 0 pages after a reopen; PGLite and Postgres keep 1`,
      { methods: ['putPage', 'listPages', 'reconnect'] },
      perPath(origin ? ['transaction', 'applyTransactionSettings'] as const : [], async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
        const page = { ...NOTE, frontmatter: DEEP_FRONTMATTER };
        const write = origin ? () => withOrigin(engine, origin, (tx) => tx.putPage(SLUG, page)) : () => engine.putPage(SLUG, page);
        const out = await write().then(() => ({ kept: true as const }), (error: unknown) => ({ error }));
        const afterCall = await countPages(engine);
        await engine.reconnect();
        const afterReopen = await countPages(engine);
        if (backend === 'rust') {
          expect('error' in out).toBe(true);
          const error = (out as { error: { message?: unknown; code?: unknown } }).error;
          expect({ code: error?.code, message: String(error?.message), afterCall, afterReopen })
            .toEqual({ code: 'invalid_argument', message: DEEP_STORE_127_REFUSAL, afterCall: 0, afterReopen: 0 });
        } else {
          expect({ kept: 'kept' in out, afterCall, afterReopen }).toEqual({ kept: true, afterCall: 1, afterReopen: 1 });
        }
        // The arms differ on purpose and each is pinned above: one verdict is compared.
        return `record too deep ${how}: refused with the depth text on Rust, kept once on PGLite and Postgres`;
      })));
  }
});
