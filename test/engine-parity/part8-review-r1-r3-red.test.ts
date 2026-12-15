/**
 * Engine parity: review items R1-R3 of the part 8 RawValue round, read back on every arm as PGLite and Postgres
 * store them.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: (R1) a write origin the store accepts is stored, read back, snapshotted in a version and listed, also
 *     after a reopen; (R2) a managed write of a page whose frontmatter holds the reserved key `$serde_json::private::RawValue`
 *     is accepted, stored and read back as written; (R3) the eval harness text scan finds such a page by its title, and
 *     `activeOnly` leaves it out once it is deleted.
 *  2. Regression: (R1) the write origin check accepts JSON nested 127 deep, and the page, version and origin records
 *     that hold it add one level, past serde_json's recursion limit of 128 on read; (R2) the managed writer guard reads
 *     the page record with serde_json's generic `Value` visitor, which treats an object whose first key is the
 *     reserved name as a raw JSON value; (R3) the text scan reads each stored record the same way and, when that fails,
 *     reports the record as one raw `value` column with no slug and no deleted-page filtering.
 *  3. Why existing coverage misses it: the part 8 RawValue cases pin the page record, version snapshots, the seed and
 *     inline writes outside a managed brain; none writes through the managed guard, scans a page that holds the key, or
 *     nests a write origin at the decoder limit.
 *  4. Seam: none for R1 and R3. R2 lifts the Rust arm's `managed_persistence` capability on the disposable test engine,
 *     as writer-release-direct.test.ts does, so the managed writer guard runs; no other behavior changes.
 *
 * Red tests only: the fix waits for a ruling. Each case is meant to be red on the Rust arm and green on PGLite and
 * Postgres where the Rust store differs; the CHECKPOINT reports the observed result per arm and per case.
 */
import { describe, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { settleRejectionExact } from '../helpers/parity-rejections.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms, type ParityBackend, type ParityContext } from './harness.ts';

const { parityTest } = parityArms(testBackends());

const RESERVED = '$serde_json::private::RawValue';
const LONG_KEY = 'a-key-that-is-longer-than-the-reserved-name';
const TIER = 'gbrain.write_trust_tier';
const ORIGIN = 'gbrain.write_origin';

/** File-backed PGLite is essential: reconnect on the harness's in-memory arm is a no-op. */
async function withReopenStore<T>(backend: ParityBackend, ctx: ParityContext, run: (engine: BrainEngine) => Promise<T>): Promise<T> {
  const opened = ctx.unconnectedEngine();
  const dir = backend === 'pglite' ? mkdtempSync(join('/var/tmp/', 'p8-review-r1-r3-')) : null;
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

/** A call's outcome: `ok`, or the typed refusal it raised. */
const outcome = async (run: () => Promise<unknown>) => {
  const out = await settleRejectionExact(run);
  return 'value' in out ? 'ok' : { code: out.code, message: out.message };
};
/** A call's value, or the typed refusal it raised. */
const valueOf = async <T>(run: () => Promise<T>): Promise<T | { code: unknown; message: unknown }> => {
  const out = await settleRejectionExact(run);
  return 'value' in out ? (out.value as T) : { code: out.code, message: out.message };
};

/** How many JSON containers deep `value` nests (a scalar is 0). */
function depthOf(value: unknown): number {
  if (typeof value === 'string') { try { return depthOf(JSON.parse(value)); } catch { return -1; } }
  if (value === null || typeof value !== 'object') return 0;
  let deepest = 0;
  for (const child of Array.isArray(value) ? value : Object.values(value)) deepest = Math.max(deepest, depthOf(child));
  return 1 + deepest;
}

// ---------------------------------------------------------------------------------------------------------------
// R1: a write origin nested at the decoder limit.
// ---------------------------------------------------------------------------------------------------------------

/** The origin text whose JSON nests `depth` containers deep: `key` holds `depth - 1` arrays around a 0. */
function originText(depth: number, key: string): string {
  let inner: unknown = 0;
  for (let i = 1; i < depth; i++) inner = [inner];
  return JSON.stringify({ [key]: inner });
}

/** What the page and the version list say about it, read now (the page record itself exposes no origin). */
async function readPage(engine: BrainEngine, slug: string) {
  const page = await valueOf(async () => (await engine.getPage(slug))?.title ?? null);
  const versions = await valueOf(async () => (await engine.getVersions(slug, { includeBody: false })).length);
  return { page, versions };
}

/**
 * The write origin bytes the page and its one version hold now, read without writing (no second createVersion): the
 * page's trust row and the stored version row. The Rust arm reads them through the store members of the same name.
 */
async function storedOrigins(engine: BrainEngine, backend: ParityBackend, slug: string) {
  const page = await engine.getPage(slug);
  const pageId = Number(page?.id);
  const [versionMeta] = await engine.getVersions(slug, { includeBody: false });
  const versionId = Number((versionMeta as { id: unknown }).id);
  const store = backend === 'rust' ? (engine as unknown as RustEngine).openStore('readPageTrustRows').brain as unknown as OriginReads : null;
  const [pageRow] = store
    ? await store.readPageTrustRows({ ids: [pageId] }) as Record<string, unknown>[]
    : await engine.readPageTrustRows({ ids: [pageId] }) as unknown as Record<string, unknown>[];
  const versionRow = store
    ? await store.readPageVersionRow(versionId, pageId) as Record<string, unknown> | null
    // The row createVersion returned (`SELECT * FROM page_versions WHERE id = $1 AND page_id = $2`), harness-only SQL.
    : (await engine.executeRaw<Record<string, unknown>>('SELECT * FROM page_versions WHERE id = $1 AND page_id = $2', [versionId, pageId]))[0] ?? null;
  return { page: JSON.stringify(pageRow?.write_origin), version: JSON.stringify(versionRow?.write_origin) };
}

interface OriginReads {
  readPageTrustRows(lookup: { ids: number[] }): Promise<unknown>;
  readPageVersionRow(versionId: number, pageId: number): Promise<unknown>;
}

async function writeWithOrigin(engine: BrainEngine, text: string) {
  return outcome(() => engine.transaction(async (tx) => {
    await tx.applyTransactionSettings([TIER, ORIGIN], ['operator_curated', text]);
    await tx.putPage('notes/r1', { type: 'note', title: 'R1 origin', compiled_truth: 'origin body', timeline: '' });
  }));
}

/** Lift the Rust arm's managed capability on this disposable engine (writer-release-direct.test.ts). */
function liftManaged(engine: BrainEngine, backend: ParityBackend): void {
  if (backend !== 'rust') return;
  const rust = engine as unknown as RustEngine;
  Object.defineProperty(rust, 'capabilities', { value: new Set([...rust.capabilities, 'managed_persistence']), configurable: true });
}

describe('engine parity: part 8 review items R1-R3 (red)', () => {
  // The reserved key as the review named it, and a plain key, so the depth boundary shows apart from the reserved key.
  const KEYS = [['the reserved key', RESERVED], ['a plain key', 'origin']] as const;
  for (const [label, key] of KEYS) for (const depth of [126, 127, 128]) {
    parityTest(`R1 case ${depth} with ${label}: a write origin nested ${depth} deep is stored, versioned and listed, also after a reopen`,
      { methods: ['transaction', 'applyTransactionSettings', 'putPage', 'getPage', 'createVersion', 'getVersions', 'reconnect'] }, async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
        const set = await writeWithOrigin(engine, originText(depth, key));
        const written = await readPage(engine, 'notes/r1');
        const version = await valueOf(async () => depthOf(((await engine.createVersion('notes/r1')) as { write_origin?: unknown }).write_origin));
        const listed = await readPage(engine, 'notes/r1');
        await engine.reconnect();
        const reopened = await readPage(engine, 'notes/r1');
        const reopenedOrigin = await storedOrigins(engine, backend, 'notes/r1');
        const view = { set, written, version, listed, reopened, reopenedOrigin };
        const origin = originText(depth, key);
        expect(view).toEqual({
          set: 'ok',
          written: { page: 'R1 origin', versions: 0 },
          version: depth,
          listed: { page: 'R1 origin', versions: 1 },
          reopened: { page: 'R1 origin', versions: 1 },
          reopenedOrigin: { page: origin, version: origin },
        });
        return view;
      }));
  }
});

// ---------------------------------------------------------------------------------------------------------------
// R2 and R3: a page whose frontmatter holds the reserved key, written through the managed guard and scanned.
// ---------------------------------------------------------------------------------------------------------------

/** The frontmatter shapes: the key first, first only after the jsonb reorder (beside a longer key), nested, a string "0". */
const SHAPES: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
  ['first', { [RESERVED]: { inner: 1 } }],
  ['after the jsonb reorder', { [LONG_KEY]: 1, [RESERVED]: { inner: 1 } }],
  ['nested', { data: { [RESERVED]: { inner: 1 } } }],
  ['a string "0"', { [RESERVED]: '0' }],
];

const NOTE = (title: string, frontmatter: Record<string, unknown>) => ({ type: 'note' as const, title, compiled_truth: 'body', timeline: '', frontmatter });

/** One write inside its scope: the write context a coordinated writer holds names the source (`gbrain.write_sources`). */
const inScope = (engine: BrainEngine, write: (tx: BrainEngine) => Promise<unknown>) => outcome(() => engine.transaction(async (tx) => {
  await tx.applyTransactionSettings(['gbrain.write_sources'], ['["default"]']);
  await write(tx);
}));

/** Enable the managed brain on this engine (the arm's own: a fresh store has no persistence identity on Postgres; the in-memory PGLite arm's reconnect is a no-op); the harness reset puts the brain back to unmanaged before the next case. */
async function enableManaged(engine: BrainEngine, backend: ParityBackend) {
  liftManaged(engine, backend);
  // Fixture only: the harness reset empties the git-canonical counter row the SQL guard reads (a fresh brain has it);
  // the Rust store keeps no such row.
  if (backend !== 'rust') await engine.executeRaw('INSERT INTO git_canonical_brain(singleton, strict_sources) VALUES (1, 0) ON CONFLICT (singleton) DO NOTHING');
  await (await engine.writerReleaseStore()).setBrainEnabled(true);
}

describe('engine parity: part 8 review item R2 (red): the managed writer guard', () => {
  for (const [shape, frontmatter] of SHAPES) {
    parityTest(`R2 case putPage, ${shape}: a managed write inside its scope is accepted, stored and read back as written`,
      { methods: ['writerReleaseStore', 'transaction', 'applyTransactionSettings', 'putPage', 'getPage', 'reconnect'] }, async (engine, backend) => {
        await enableManaged(engine, backend);
        const slug = 'notes/r2-put';
        const call = await inScope(engine, (tx) => tx.putPage(slug, NOTE('R2 put', frontmatter)));
        const stored = await valueOf(async () => (await engine.getPage(slug))?.frontmatter ?? null);
        await engine.reconnect();
        const reopened = await valueOf(async () => (await engine.getPage(slug))?.frontmatter ?? null);
        const view = { call, stored, reopened };
        expect(view).toEqual({ call: 'ok', stored: frontmatter, reopened: frontmatter });
        return view;
      });
  }

  for (const [shape, frontmatter] of SHAPES.slice(0, 3)) {
    parityTest(`R2 case addTag, ${shape}: a tag added in scope to a page that holds the key is accepted and the page reads back as written`,
      { methods: ['writerReleaseStore', 'transaction', 'applyTransactionSettings', 'putPage', 'getPage', 'reconnect', 'addTag', 'getTags'] }, async (engine, backend) => {
        const slug = 'notes/r2-tag';
        // The page is written before the brain is managed, so only the tag write meets the guard.
        const seeded = await outcome(() => engine.putPage(slug, NOTE('R2 tag', frontmatter)));
        await enableManaged(engine, backend);
        const call = await inScope(engine, (tx) => tx.addTag(slug, 'r2-tag'));
        const read = async () => valueOf(async () => { const page = await engine.getPage(slug); return { frontmatter: page?.frontmatter ?? null, tags: await engine.getTags(slug) }; });
        const stored = await read();
        await engine.reconnect();
        const reopened = await read();
        const view = { seeded, call, stored, reopened };
        expect(view).toEqual({ seeded: 'ok', call: 'ok', stored: { frontmatter, tags: ['r2-tag'] }, reopened: { frontmatter, tags: ['r2-tag'] } });
        return view;
      });
  }
});

describe('engine parity: part 8 review item R3 (red): the eval harness text scan', () => {
  const hits = async (engine: BrainEngine, token: string, activeOnly: boolean) =>
    valueOf(async () => (await engine.scanTextColumns({ pattern: token, activeOnly, tables: ['pages'] })).map((h) => [h.table, h.column, h.slug]));
  SHAPES.forEach(([shape, frontmatter], index) => {
    const token = `r3token${index}`;
    const slug = `notes/r3-${index}`;
    parityTest(`R3 case ${shape}: the scan finds the page by its title, and activeOnly leaves it out once it is deleted`,
      { methods: ['putPage', 'getPage', 'scanTextColumns', 'softDeletePages', 'reconnect'] }, async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
        const put = await outcome(() => engine.putPage(slug, NOTE(`Title ${token}`, frontmatter)));
        const stored = await valueOf(async () => (await engine.getPage(slug))?.frontmatter ?? null);
        const found = await hits(engine, token, true);
        await engine.reconnect();
        const foundAfterReopen = await hits(engine, token, true);
        const deleted = await outcome(() => engine.softDeletePages([slug], { sourceId: 'default' }));
        const activeAfterDelete = await hits(engine, token, true);
        const allAfterDelete = await hits(engine, token, false);
        await engine.reconnect();
        const activeAfterReopen = await hits(engine, token, true);
        const view = { put, stored, found, foundAfterReopen, deleted, activeAfterDelete, allAfterDelete, activeAfterReopen };
        expect(view).toEqual({
          put: 'ok', stored: frontmatter, found: [['pages', 'title', slug]], foundAfterReopen: [['pages', 'title', slug]], deleted: 'ok',
          activeAfterDelete: [], allAfterDelete: [['pages', 'title', slug]], activeAfterReopen: [],
        });
        return view;
      }));
  });
});
