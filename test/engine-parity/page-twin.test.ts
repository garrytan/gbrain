/**
 * BrainEngine parity: the two same-slug "twin" reads behind an unscoped get_page and behind search, query and recall
 * collapse (engine-sql/search-reads.ts readPageTwinCandidates, readPageTwinMeta).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on a brain with two federated sources, an unscoped get_page of a slug held by an unsynced default copy and
 *    an actively synced source copy that are proven copies (the default copy's import file is the synced copy's file)
 *    answers the fresher twin; a same-slug pair with nothing proving it is one file stays on the primary copy; a private
 *    synced twin is never shown to a remote caller, and the public copy answers instead. Search, hybrid search and keyless
 *    recall over the same brain collapse the proven copies to the fresher one, and leave unrelated same-slug pages apart.
 *    Every arm answers the same.
 *  - Regression: an engine that cannot answer the twin reads (the Rust store refused them as raw SQL, so an unscoped get
 *    on a two-source brain exited 1 with engine_capability_missing) or that filters private copies differently from the
 *    SQL engines shows the wrong copy, a leaked private page, or an error.
 *  - Why existing coverage misses it: test/duplicate-import-and-search-source-gst4957.test.ts runs on the SQL engines only
 *    and sets up its brain through executeRaw.
 *  - Seam: none. Typed methods and the twin-resolving code only. Page ids are engine-dependent, so every case maps to slugs
 *    and source ids; the sync stamp is `markSourceSynced`; sources come from the harness fixtures; the private-twin pair's
 *    `updated_at` comes from the harness fixture `stampUpdatedAt` (the SQL arms; the Rust arm keeps its write order).
 *    The get_page operation
 *    itself stops on a Rust brain at its first snapshot read (option resolveAlias, a refusal this file does not own), so the
 *    get_page cases run `resolvePreferredPageSnapshot` (the operation's twin step) on a snapshot read without that option.
 *    A Rust twin switch then meets later refusals the pages and trust lanes own (a snapshot read with `resolveAlias: false`,
 *    the trust check's raw SQL); those end the case on their typed refusal, but a refusal of the TWIN read itself is a failure
 *    (`twinReadsAreTyped`). The search operation refuses up front on a Rust brain (raw SQL for its coverage reads), before
 *    any twin read, so its case ends there on the Rust arm.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { PageInput } from '../../src/core/types.ts';
import { operationsByName, type OperationContext } from '../../src/core/operations.ts';
import { federatedSearchScope } from '../../src/core/ops/context.ts';
import { resolvePreferredPageSnapshot } from '../../src/core/ops/get-page-twin.ts';
import { recallKeylessKeywordRows } from '../../src/core/ops/recall-collapse.ts';
import { isCapabilityRefusal } from './arm-capabilities.ts';
import { capabilityMissing } from '../../src/core/rust-engine/errors.ts';
import { hybridSearch } from '../../src/core/search/hybrid.ts';
import { archiveSource, createSource, parityArms, stampUpdatedAt, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { chunk, seedPage } from './chunk-fixtures.ts';

const { parityTest } = parityArms(testBackends());

const SYNC_ROOT = '/var/tmp/gbrain-page-twin-notes';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function ctx(engine: BrainEngine, remote = false): OperationContext {
  return {
    engine, config: { engine: engine.kind, embedding_disabled: true } as never, remote, sourceId: 'default',
    localFederatedSourceIds: ['default', 'notes'], dryRun: false, logger: { info() {}, warn() {}, error() {} },
  } as OperationContext;
}

const note = (title: string, body: string, extra: Partial<PageInput> = {}): PageInput =>
  ({ type: 'note', title, compiled_truth: body, timeline: '', ...extra }) as PageInput;

/** `notes` is a synced, federated source rooted at SYNC_ROOT. */
async function syncedNotes(engine: BrainEngine, backend: ParityBackend): Promise<void> {
  await createSource(engine, backend, 'notes', { federated: true }, SYNC_ROOT);
  await engine.markSourceSynced('notes');
}

/**
 * An unsynced default copy imported from `${SYNC_ROOT}/<file>`, then (later, so it is the fresher) the synced copy of the
 * same file in `notes`.
 */
async function importedTwin(engine: BrainEngine, slug: string, file: string, stale: string, fresh: string, extra: Partial<PageInput> = {}): Promise<void> {
  await engine.putPage(slug, note(slug, stale, { source_uri: `file://${SYNC_ROOT}/${file}`, source_kind: 'file-watcher' } as never));
  await sleep(40);
  await engine.putPage(slug, note(slug, fresh, { source_path: file, ...extra } as never), { sourceId: 'notes' });
}

/**
 * A twin read the engine cannot answer must not surface as a raw-SQL refusal. On an engine without raw SQL the twin steps
 * stopped on `engine_capability_missing` (raw_sql); that is the failure this file proves fixed, so it fails the case.
 * `answered` says the twin read itself already returned: a raw-SQL refusal after that comes from a later step this file does
 * not own (get_page's trust check, `pageTrustForRead`), and ends the Rust arm on its typed refusal. `op` names an operation
 * whose own up-front raw-SQL refusal (ops/search.ts, before any read) is not a twin read and ends the Rust arm the same way.
 */
async function twinReadsAreTyped<T>(run: () => Promise<T>, answered: () => boolean = () => false, op?: 'search'): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (op && (error as Error).message === capabilityMissing('raw_sql', op).message) throw error;
    if (!answered() && isCapabilityRefusal(error, 'raw_sql')) {
      throw new Error(`a twin read still runs as raw SQL: engine_capability_missing (raw_sql): ${(error as Error).message}`);
    }
    throw error;
  }
}

type Stamped = { source_id: string; updated_at: Date | string | null };

/**
 * The source of the freshest row, by source id on a tie. Timestamps are Date (milliseconds) on a SQL engine and
 * microsecond ISO text on the Rust store, so the stamps compare in microseconds: two Rust writes in one millisecond keep
 * their order instead of tying.
 */
function freshestSource(rows: readonly Stamped[]): string | null {
  const stamp = (r: Stamped): number => {
    if (r.updated_at instanceof Date) return r.updated_at.getTime() * 1000;
    const text = r.updated_at ?? '';
    const ms = Date.parse(text);
    if (!Number.isFinite(ms)) return 0;
    const micros = /\.\d{3}(\d{1,3})/.exec(text)?.[1]?.padEnd(3, '0') ?? '000';
    return ms * 1000 + Number(micros);
  };
  return rows.length === 0 ? null : rows.reduce((a, b) => (stamp(b) > stamp(a) ? b : a)).source_id;
}

type Got = { source_id: string; compiled_truth: string } | null;

/** The operation's twin step: the primary snapshot under the caller's scope, then the fresher proven copy if any. */
async function getTwin(engine: BrainEngine, slug: string, remote: boolean, sourceIdParam?: string): Promise<Got> {
  let answered = false;
  const watched = new Proxy(engine, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop !== 'readPageTwinCandidates' || typeof value !== 'function') return typeof value === 'function' ? value.bind(target) : value;
      return async (...args: unknown[]) => { const rows = await value.apply(target, args); answered = true; return rows; };
    },
  });
  const c = ctx(watched, remote);
  const sourceOpts = federatedSearchScope(c, sourceIdParam);
  const excludePrivate = remote;
  const primary = await engine.readPageSnapshot(slug, { includeDeleted: false, ...(excludePrivate ? { excludePrivate } : {}), ...sourceOpts });
  const snapshot = await twinReadsAreTyped(() =>
    resolvePreferredPageSnapshot(c, slug, { snapshot: primary, sourceIdParam, sourceOpts, includeDeleted: false, excludePrivate, minTrust: undefined }), () => answered);
  return snapshot?.page ? { source_id: snapshot.page.source_id ?? 'default', compiled_truth: snapshot.page.compiled_truth } : null;
}

describe('page twin freshest helper', () => {
  test('two Rust stamps in one millisecond: the later microsecond is the freshest', () => {
    // The Rust store answers microsecond ISO text; two writes can land in one millisecond (CI run 47372633023, shard 2).
    expect(freshestSource([
      { source_id: 'default', updated_at: '2026-03-01T12:00:00.000200Z' },
      { source_id: 'notes', updated_at: '2026-03-01T12:00:00.000700Z' },
    ])).toBe('notes');
  });
  test('an exact tie keeps the first row by source id, on Date and ISO stamps alike', () => {
    const at = '2026-03-01T12:00:00.000200Z';
    expect(freshestSource([{ source_id: 'default', updated_at: at }, { source_id: 'notes', updated_at: at }])).toBe('default');
    const d = new Date('2026-03-01T12:00:00.000Z');
    expect(freshestSource([{ source_id: 'default', updated_at: d }, { source_id: 'notes', updated_at: new Date(d) }])).toBe('default');
  });
});

describe('engine parity: page twin reads', () => {
  parityTest(
    'readPageTwinCandidates and readPageTwinMeta: live pages of a slug in live sources with their source facts, scoped by source and by caller policy',
    { methods: ['putPage', 'softDeletePage', 'markSourceSynced', 'readPageTwinCandidates', 'readPageTwinMeta'] },
    async (engine, backend) => {
      await syncedNotes(engine, backend);
      await createSource(engine, backend, 'old', { federated: true }, '/var/tmp/gbrain-page-twin-old');
      await createSource(engine, backend, 'plain');
      await importedTwin(engine, 'people/alice', 'people/alice.md', 'Alice, the earlier text.', 'Alice, the later text.');
      await engine.putPage('people/alice', note('Alice', 'Alice in the old source.'), { sourceId: 'old' });
      await engine.putPage('people/alice', note('Alice', 'Alice in a plain source.'), { sourceId: 'plain' });
      await engine.putPage('people/ghost', note('Ghost', 'A page that will be deleted.'));
      await engine.putPage('people/ghost', note('Ghost', 'Its live twin.'), { sourceId: 'notes' });
      await engine.softDeletePage('people/ghost', { sourceId: 'default' });
      await engine.putPage('people/hush', note('Hush', 'A public page.'));
      await engine.putPage('people/hush', note('Hush', 'A private twin.', { frontmatter: { visibility: 'private' } } as never), { sourceId: 'notes' });
      // The private twin is the fresher. The SQL arms take exact times; the Rust arm keeps its microsecond write times, in this order.
      await stampUpdatedAt(engine, backend, 'default', 'people/hush', '2026-03-01T12:00:00.000200Z');
      await stampUpdatedAt(engine, backend, 'notes', 'people/hush', '2026-03-01T12:00:00.005700Z');
      await archiveSource(engine, backend, 'old');

      // One slug at a time: ids never leave the arm, so each case answers by source id and the facts the twin logic reads.
      const view = async (slug: string, opts?: { sourceIds?: string[]; excludePrivate?: boolean }) => {
        const rows = await engine.readPageTwinCandidates(slug, opts);
        const bySource = [...rows].sort((a, b) => a.source_id.localeCompare(b.source_id));
        const meta = await engine.readPageTwinMeta(bySource.map((r) => r.id));
        const shown = bySource.map((r) => ({
          source_id: r.source_id, source_path: r.source_path ?? null, source_uri: r.source_uri ?? null, local_path: r.local_path ?? null,
          synced: r.last_sync_at != null || r.last_commit != null,
        }));
        const freshest = freshestSource(bySource);
        expect(meta.map((m) => m.id).sort()).toEqual(bySource.map((r) => r.id).sort());
        return { shown, freshest };
      };
      const open = await view('people/alice');
      const scoped = await view('people/alice', { sourceIds: ['default', 'notes'] });
      const oneSource = await view('people/alice', { sourceIds: ['notes'] });
      const none = await view('people/alice', { sourceIds: [] });
      const deleted = await view('people/ghost');
      const hushOpen = await view('people/hush');
      const hushRemote = await view('people/hush', { excludePrivate: true });
      const absent = await view('people/missing');
      const noMeta = await engine.readPageTwinMeta([]);
      const unknownMeta = await engine.readPageTwinMeta([2_000_000_000]);
      expect(open.shown.map((r) => r.source_id)).toEqual(['default', 'notes', 'plain']); // archived `old` is left out
      expect(scoped.shown.map((r) => r.source_id)).toEqual(['default', 'notes']);
      expect(oneSource.shown.map((r) => r.source_id)).toEqual(['notes']);
      expect(none.shown).toEqual([]);
      expect(deleted.shown.map((r) => r.source_id)).toEqual(['notes']);
      expect(hushOpen.shown.map((r) => r.source_id)).toEqual(['default', 'notes']);
      expect(hushOpen.freshest).toBe('notes');
      expect(hushRemote.shown.map((r) => r.source_id)).toEqual(['default']);
      expect(noMeta).toEqual([]);
      expect(unknownMeta).toEqual([]);
      return { open, scoped, oneSource, none, deleted, hushOpen, hushRemote, absent: absent.shown };
    },
  );

  parityTest(
    'get_page twin step: an unscoped read of a proven copy pair answers the fresher synced twin; an unrelated same-slug pair stays on the primary; an explicit source is never switched',
    { methods: ['putPage', 'markSourceSynced', 'readPageSnapshot', 'readPageTwinCandidates', 'pageCollapseFacts'] },
    async (engine, backend) => {
      await syncedNotes(engine, backend);
      await importedTwin(engine, 'people/alice', 'people/alice.md', 'Alice handles pricing tier1-alpha.', 'Alice handles pricing tier2-beta-edited.');
      // Same slug, nothing says these are one file.
      await engine.putPage('people/bob', note('Bob', 'Bob runs the Berlin office and its hiring plan for the autumn.'));
      await sleep(40);
      await engine.putPage('people/bob', note('Bob', 'Completely different text about a rowing club in Lisbon.'), { sourceId: 'notes' });

      const twin = await getTwin(engine, 'people/alice', false);
      const pinned = await getTwin(engine, 'people/alice', false, 'default');
      const unrelated = await getTwin(engine, 'people/bob', false);
      expect(twin).toMatchObject({ source_id: 'notes' });
      expect(pinned).toMatchObject({ source_id: 'default' });
      expect(unrelated).toMatchObject({ source_id: 'default' });
      return { twin, pinned, unrelated };
    },
  );

  parityTest(
    'get_page twin step: a private synced twin is never shown to a remote caller (the public copy answers), and a trusted local caller gets the fresher twin',
    { methods: ['putPage', 'markSourceSynced', 'readPageSnapshot', 'readPageTwinCandidates', 'pageCollapseFacts'] },
    async (engine, backend) => {
      await syncedNotes(engine, backend);
      await importedTwin(engine, 'people/dave', 'people/dave.md', 'Dave owns the renewal plan.', 'Dave owns the renewal plan, edited.', { frontmatter: { visibility: 'private' } });
      const remote = await getTwin(engine, 'people/dave', true);
      const local = await getTwin(engine, 'people/dave', false);
      expect(remote).toMatchObject({ source_id: 'default' });
      expect(local).toMatchObject({ source_id: 'notes' });
      return { remote, local };
    },
  );

  const CHUNK = (text: string) => [chunk(0, text)];
  const ALICE_STALE = 'Alice handles the zorbleword pricing tier for acme example account renewal planning.';
  const ALICE_FRESH = 'Alice handles the zorbleword pricing tier for acme example account renewal planning edited recently.';

  async function seedTwins(engine: BrainEngine, backend: ParityBackend): Promise<void> {
    await syncedNotes(engine, backend);
    await seedPage(engine, { slug: 'people/alice', input: note('Alice', ALICE_STALE), chunks: CHUNK(ALICE_STALE) });
    await sleep(40);
    await seedPage(engine, { slug: 'people/alice', input: note('Alice', ALICE_FRESH), chunks: CHUNK(ALICE_FRESH) }, { sourceId: 'notes' });
    const bobDefault = 'Bob keeps the zorbleword hiring plan for the Berlin office in the autumn quarter.';
    const bobNotes = 'A rowing club in Lisbon met on Sunday, zorbleword banners were hung along the pier.';
    await seedPage(engine, { slug: 'people/bob', input: note('Bob', bobDefault), chunks: CHUNK(bobDefault) });
    await seedPage(engine, { slug: 'people/bob', input: note('Bob', bobNotes), chunks: CHUNK(bobNotes) }, { sourceId: 'notes' });
  }

  type Row = { slug: string; source_id?: string; collapsed?: Array<{ slug: string; source_id?: string; reason: string }> };
  const rows = (list: Row[]) =>
    list.map((r) => `${r.slug}@${r.source_id ?? 'default'}${r.collapsed ? ` +[${r.collapsed.map((c) => `${c.slug}@${c.source_id ?? 'default'}:${c.reason}`).join(',')}]` : ''}`).sort();
  const expectCollapsed = (list: string[]) => {
    expect(list.filter((r) => r.startsWith('people/alice@'))).toHaveLength(1);
    expect(list.filter((r) => r.startsWith('people/alice@'))[0]).toContain('@notes');
    expect(list.filter((r) => r.startsWith('people/bob@'))).toHaveLength(2);
  };

  parityTest(
    'hybrid search collapses a proven copy pair to the fresher twin and keeps unrelated same-slug pages apart',
    { methods: ['putPage', 'sealChunks', 'markSourceSynced', 'searchKeyword', 'readPageTwinMeta', 'pageCollapseFacts'] },
    async (engine, backend) => {
      await seedTwins(engine, backend);
      const hybrid = rows(await twinReadsAreTyped(() => hybridSearch(engine, 'zorbleword', { limit: 10, useCache: false, sourceIds: ['default', 'notes'] })) as Row[]);
      expectCollapsed(hybrid);
      return { hybrid };
    },
  );

  parityTest(
    'keyless recall collapses a proven copy pair to the fresher twin and keeps unrelated same-slug pages apart',
    { methods: ['putPage', 'sealChunks', 'markSourceSynced', 'searchKeyword', 'readPageTwinMeta', 'pageCollapseFacts'] },
    async (engine, backend) => {
      await seedTwins(engine, backend);
      const recalled = rows(await twinReadsAreTyped(() =>
        recallKeylessKeywordRows(ctx(engine), 'zorbleword', 10, false, { sourceIds: ['default', 'notes'] }, [])) as Row[]);
      expectCollapsed(recalled);
      return { recalled };
    },
  );

  parityTest(
    'the search operation collapses a proven copy pair the same way on every arm',
    { methods: ['putPage', 'sealChunks', 'markSourceSynced', 'searchKeyword', 'readPageTwinMeta', 'pageCollapseFacts'], requires: 'raw_sql' },
    async (engine, backend) => {
      await seedTwins(engine, backend);
      const searched = rows(await twinReadsAreTyped(() => operationsByName.search!.handler(ctx(engine), { query: 'zorbleword', limit: 10 }), undefined, 'search') as Row[]);
      expectCollapsed(searched);
      return { searched };
    },
  );
});
