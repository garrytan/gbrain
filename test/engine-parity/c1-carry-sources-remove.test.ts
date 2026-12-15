/**
 * C1 carry parity: removing a source (`gbrain sources remove`, MCP sources_remove, `sources purge`) deletes its row
 * through the typed member deleteSourceRecord, on every arm (PGLite always; Postgres with DATABASE_URL; Rust through
 * test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: deleteSourceRow (src/core/source-delete.ts) deletes the sources row with its pages and returns true,
 *    and returns false for a missing or already deleted source; with expiredArchiveOnly it keeps a live source and an
 *    archive whose window has not elapsed. Inside a transaction that then fails, the source and its pages stay.
 *    removeSource (the MCP sources_remove handler) removes an empty source and a source with pages and reports the page
 *    count; `gbrain sources remove` prints the same lines for both.
 *  - Regression: on Rust, deleteSourceRow sent its delete statement through executeRaw and refused with
 *    engine_capability_missing, so no Rust brain could remove or purge a source. Then removeSource refused at its page
 *    count and the CLI remove at the owned-folder read, the apple-contacts kind read and the OAuth client recheck.
 *  - Rust end: the Rust store removes a source's pages with the source (one KV write); it has no foreign key that can
 *    be missing or disabled, so `stranded` is always 0 there and source_pages_remain never fires.
 *  - Why existing coverage misses it: source-delete-direct.test.ts calls the member, not deleteSourceRow or its callers;
 *    the deleteSourceRow suites (source-purge-stranded-pages-7072, purge-scrub-followups-9068) run on PGLite and
 *    Postgres only.
 *  - Seam: none. Real engines; sources come from the harness fixture and pages from putPage.
 *
 * Strict: every typed `engine_capability_missing` an engine call raises during a case is recorded, even one a caller
 * swallows, and fails the case.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import { deleteSourceRow } from '../../src/core/source-delete.ts';
import { removeSource } from '../../src/core/sources-ops.ts';
import { runSources } from '../../src/commands/sources.ts';
import { createSource, parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

interface Refusal { at: string; error: unknown }

/** The engine, with every typed refusal recorded in `errors` (a caller may swallow it), transactions included. */
function strict(engine: BrainEngine, errors: Refusal[], called: string[] = []): BrainEngine {
  const wrap = (target: BrainEngine): BrainEngine => new Proxy(target, {
    get(next, prop, receiver) {
      const value = Reflect.get(next, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        called.push(prop);
        if ((prop === 'transaction' || prop === 'transactionDirect') && typeof args[0] === 'function') {
          const run = args[0] as (tx: BrainEngine) => unknown;
          args = [(tx: BrainEngine) => run(wrap(tx)), ...args.slice(1)];
        }
        const note = (error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') {
            errors.push({ at: typeof args[0] === 'string' ? `${prop}: ${args[0].replace(/\s+/g, ' ').trim().slice(0, 48)}` : prop, error });
          }
          throw error;
        };
        try {
          const result = (value as (...a: unknown[]) => unknown).apply(target, args);
          return result instanceof Promise ? result.catch(note) : result;
        } catch (error) { return note(error); }
      };
    },
  });
  return wrap(engine);
}

const page = (title: string) => ({ type: 'note' as const, title, compiled_truth: `${title} body` });

/** Source `work` with two pages, and one page of the same slug in default. */
async function workWithPages(engine: BrainEngine, backend: Parameters<typeof createSource>[1]): Promise<void> {
  await createSource(engine, backend, 'work', {}, '/srv/brain/work');
  await engine.putPage('notes/a', page('Work A'), { sourceId: 'work' });
  await engine.putPage('notes/b', page('Work B'), { sourceId: 'work' });
  await engine.putPage('notes/a', page('Default A'));
}

/** What is left: the source ids, and which of the fixture pages still read. */
async function left(engine: BrainEngine) {
  const ids = (await engine.listAllSources({ includeArchived: true })).map(r => r.id).sort();
  const work = await Promise.all(['notes/a', 'notes/b'].map(async slug => (await engine.getPage(slug, { sourceId: 'work' }))?.title ?? null));
  const fallback = (await engine.getPage('notes/a', { sourceId: 'default' }))?.title ?? null;
  return { ids, work, default: fallback };
}

/**
 * Which way the delete went: the typed member on Rust; master's executeRaw statement (no member call) on the SQL arms.
 * Not part of the compared result (it differs by design).
 */
function route(backend: string, called: readonly string[]): void {
  const member = called.includes('deleteSourceRecord');
  const raw = called.includes('executeRaw');
  expect({ backend, member, raw }).toEqual({ backend, member: backend === 'rust', raw: backend !== 'rust' });
}

/** The CLI handler's printed lines and exit code (the real `gbrain sources` handler). */
async function cli(engine: BrainEngine, args: string[]): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  let code = 0;
  const push = (...a: unknown[]) => { lines.push(a.map(String).join(' ')); };
  const log = spyOn(console, 'log').mockImplementation(push);
  const error = spyOn(console, 'error').mockImplementation(push);
  const exit = spyOn(process, 'exit').mockImplementation(((c?: number) => { code = c ?? 0; throw new Error(`EXIT:${c}`); }) as never);
  try {
    await runSources(engine, args);
  } catch (e) {
    if ((e as { code?: unknown }).code === 'engine_capability_missing') throw e;
    if (!String(e).includes('EXIT:')) { code = -1; push(`threw ${(e as { code?: string }).code ?? ''} ${(e as Error).message}`); }
  } finally { log.mockRestore(); error.mockRestore(); exit.mockRestore(); }
  return { code, lines };
}

const digest = (lines: readonly string[]) => createHash('sha256').update(JSON.stringify(lines)).digest('hex').slice(0, 16);
const EMPTY_DIGEST = '061fb495f15db870';
const PAGES_DIGEST = '4a204021890617c3';


describe('c1 carry: removing a source', () => {
  parityTest('deleteSourceRow deletes a source with pages once and leaves default', { methods: ['listAllSources', 'getPage'], timeout: 60000 }, async (raw, backend) => {
    const errors: Refusal[] = [];
    const called: string[] = [];
    await workWithPages(raw, backend);
    const engine = strict(raw, errors, called);
    const first = await deleteSourceRow(engine, 'work');
    const second = await deleteSourceRow(engine, 'work');
    const result = { first, second, left: await left(raw) };
    expect({ ...result, refusals: errors.map(e => e.at) }).toEqual({ first: true, second: false,
      left: { ids: ['default'], work: [null, null], default: 'Default A' }, refusals: [] });
    route(backend, called);
    return result;
  });

  parityTest('expiredArchiveOnly keeps a live source and an unexpired archive; a missing source is false', { methods: ['listAllSources', 'getPage', 'archiveSource'], timeout: 60000 }, async (raw, backend) => {
    const errors: Refusal[] = [];
    const called: string[] = [];
    await workWithPages(raw, backend);
    const engine = strict(raw, errors, called);
    const live = await deleteSourceRow(engine, 'work', { expiredArchiveOnly: true });
    await raw.archiveSource('work', 24);
    const unexpired = await deleteSourceRow(engine, 'work', { expiredArchiveOnly: true });
    const missing = await deleteSourceRow(engine, 'missing', { expiredArchiveOnly: true });
    const result = { live, unexpired, missing, left: await left(raw) };
    expect({ ...result, refusals: errors.map(e => e.at) }).toEqual({ live: false, unexpired: false, missing: false,
      left: { ids: ['default', 'work'], work: ['Work A', 'Work B'], default: 'Default A' }, refusals: [] });
    route(backend, called);
    return result;
  });

  parityTest('a transaction that fails after deleteSourceRow keeps the source and its pages', { methods: ['listAllSources', 'getPage', 'transaction'], timeout: 60000 }, async (raw, backend) => {
    const errors: Refusal[] = [];
    const called: string[] = [];
    await workWithPages(raw, backend);
    const engine = strict(raw, errors, called);
    const seen: { deleted: boolean | null; inside: string[] | null } = { deleted: null, inside: null };
    const outcome = await engine.transaction(async tx => {
      seen.deleted = await deleteSourceRow(tx, 'work');
      seen.inside = (await tx.listAllSources({ includeArchived: true })).map(r => r.id).sort();
      throw new Error('fixture rollback');
    }).then(() => 'committed', (error: Error) => error.message);
    const result = { ...seen, outcome, left: await left(raw) };
    expect({ ...result, refusals: errors.map(e => e.at) }).toEqual({ deleted: true, inside: ['default'], outcome: 'fixture rollback',
      left: { ids: ['default', 'work'], work: ['Work A', 'Work B'], default: 'Default A' }, refusals: [] });
    route(backend, called);
    return result;
  });

  parityTest('a removed source leaves no managed-sync cursor, rating or captured slug of its own', {
    timeout: 60000, methods: ['listAllSources', 'getPage', 'insertOpCheckpointIfAbsent', 'readOpCheckpointKeys',
      'insertRetrievalEvents', 'applyRetrievalRatings', 'readFeedbackStatus', 'logEvalCandidate', 'listEvalCandidates'],
  }, async (raw, backend) => {
    const errors: Refusal[] = [];
    const called: string[] = [];
    await workWithPages(raw, backend);
    for (const sourceId of ['work', 'default']) {
      await raw.insertOpCheckpointIfAbsent('managed-sync', `cursor-${sourceId}`, [{ sourceId }]);
      await raw.insertRetrievalEvents([{ id: `event-${sourceId}`, client_id: 'fixture', op: 'query',
        pages: [{ source_id: sourceId, slug: 'notes/a', content_hash: null, rank: 1, cited: true }], links: [] }]);
      await raw.applyRetrievalRatings({ eventId: `event-${sourceId}`, clientId: 'fixture', signal: 'explicit', alpha: 0.5,
        targets: [{ kind: 'page', source_id: sourceId, key: 'notes/a', rating: 5, content_hash: null }] });
    }
    await raw.logEvalCandidate({ tool_name: 'query', query: 'fixture capture', retrieved_slugs: ['notes/b', 'notes/a'], retrieved_chunk_ids: [],
      source_ids: ['work', 'default'], expand_enabled: true, detail: 'medium', detail_resolved: 'high', vector_enabled: true,
      expansion_applied: false, latency_ms: 1, remote: false, job_id: null, subagent_id: null, embedding_column: 'embedding' });
    const engine = strict(raw, errors, called);
    const deleted = await deleteSourceRow(engine, 'work');
    const status = await raw.readFeedbackStatus();
    const result = {
      deleted,
      cursors: { work: (await raw.readOpCheckpointKeys('managed-sync', 'cursor-work')).keys, default: (await raw.readOpCheckpointKeys('managed-sync', 'cursor-default')).keys },
      ratings: status.ratings_explicit, weights: status.weights_total,
      captured: (await raw.listEvalCandidates({ limit: 5 })).map(c => c.retrieved_slugs),
      left: await left(raw),
    };
    expect({ ...result, refusals: errors.map(e => e.at) }).toEqual({ deleted: true,
      cursors: { work: [], default: ['{"sourceId": "default"}'] }, ratings: 1, weights: 1, captured: [['notes/a']],
      left: { ids: ['default'], work: [null, null], default: 'Default A' }, refusals: [] });
    route(backend, called);
    return result;
  });

  parityTest('removeSource (MCP sources_remove) removes a source with pages', { methods: ['listAllSources', 'getPage'], timeout: 60000 }, async (raw, backend) => {
    const errors: Refusal[] = [];
    await workWithPages(raw, backend);
    const engine = strict(raw, errors);
    const removed = await removeSource(engine, { id: 'work', yes: true, keepStorage: true });
    const result = { removed: { id: removed.id, pages_deleted: removed.pages_deleted, clone_removed: removed.clone_removed, dryRun: removed.dryRun }, left: await left(raw) };
    expect({ ...result, refusals: errors.map(e => e.at) }).toEqual({ removed: { id: 'work', pages_deleted: 2, clone_removed: false, dryRun: false },
      left: { ids: ['default'], work: [null, null], default: 'Default A' }, refusals: [] });
    return result;
  });

  parityTest('removeSource (MCP sources_remove) removes an empty source', { methods: ['listAllSources', 'getPage'], timeout: 60000 }, async (raw, backend) => {
    const errors: Refusal[] = [];
    await workWithPages(raw, backend);
    await createSource(raw, backend, 'empty', {}, '/srv/brain/empty');
    const engine = strict(raw, errors);
    const removed = await removeSource(engine, { id: 'empty', yes: true, keepStorage: true });
    const result = { removed: { id: removed.id, pages_deleted: removed.pages_deleted, clone_removed: removed.clone_removed, dryRun: removed.dryRun }, left: await left(raw) };
    expect({ ...result, refusals: errors.map(e => e.at) }).toEqual({ removed: { id: 'empty', pages_deleted: 0, clone_removed: false, dryRun: false },
      left: { ids: ['default', 'work'], work: ['Work A', 'Work B'], default: 'Default A' }, refusals: [] });
    return result;
  });

  // `gbrain sources remove` / `sources purge`: (a) an empty source, (b) a source with pages, (c) an unknown id, (d) the
  // expired-archive purge with only an unexpired archive. Each arm prints the same lines (pinned by digest here; the
  // Rust arm is also compared with PGLite whole). On Rust the owned-folder read, the apple-contacts kind read and the
  // in-transaction OAuth client recheck go through typed members (readSourceIncarnation, listSourceOAuthClients).
  parityTest('gbrain sources remove prints the same lines for an empty source and a source with pages', { methods: ['listAllSources', 'getPage'], timeout: 60000 }, async (raw, backend) => {
    await workWithPages(raw, backend);
    await createSource(raw, backend, 'empty', {}, '/srv/brain/empty');
    const result = {
      empty: await cli(raw, ['remove', 'empty', '--yes', '--keep-storage']),
      pages: await cli(raw, ['remove', 'work', '--confirm-destructive', '--keep-storage']),
      left: await left(raw),
    };
    expect({ empty: [result.empty.code, result.empty.lines.at(-2), digest(result.empty.lines)], pages: [result.pages.code, result.pages.lines.at(-2), digest(result.pages.lines)], left: result.left })
      .toEqual({ empty: [0, 'Removed source "empty" (0 pages + dependent rows cascaded).', EMPTY_DIGEST],
        pages: [0, 'Removed source "work" (2 pages + dependent rows cascaded).', PAGES_DIGEST],
        left: { ids: ['default'], work: [null, null], default: 'Default A' } });
    return result;
  });

  parityTest('gbrain sources remove of an unknown id and purge with only an unexpired archive print the same lines', { methods: ['listAllSources', 'getPage', 'archiveSource'], timeout: 60000 }, async (raw, backend) => {
    await workWithPages(raw, backend);
    await raw.archiveSource('work', 24);
    const result = { unknown: await cli(raw, ['remove', 'missing', '--yes']), unexpired: await cli(raw, ['purge']), left: await left(raw) };
    expect(result).toEqual({ unknown: { code: 4, lines: ['Source "missing" not found.'] }, unexpired: { code: 0, lines: ['No expired archives to purge.'] },
      left: { ids: ['default', 'work'], work: ['Work A', 'Work B'], default: 'Default A' } });
    return result;
  });
});

// On Rust every case compares: the page counts read through countSourcePages, and the owned-folder, apple-contacts kind
// and OAuth client reads through typed members. An apple-contacts source with person-page rows still stops at
// retireAllPersonFacts (apple-contacts/person-facts.ts, raw SQL); no case here reaches it.
test('the Rust arm compares every source-removal case on the CLI and MCP paths', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-sources-remove.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 8, refused: 0, diverged: 0 });
});
