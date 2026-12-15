/**
 * C1 carry parity: the options an import and a page read pass to createVersion (`reason`, `reasonSource`, `historyGap`
 * from a sync's Git trailers, commands/sync/reasons.ts fileHistory; `preimage` from a caller's own page read,
 * import-file.ts applyPrepared and generations/adapters/chronicle-events.ts), on every arm (PGLite always; Postgres
 * with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: an incremental sync of changed files versions each one with its Git reason: a trailer's text, nothing
 *    for a file with no trailer, nothing for a (commit, path) a purge tombstoned, and the newest commit's reason for a
 *    file changed by several commits (which also marks the page's history gap). The versions hold the pre-sync body,
 *    frontmatter, title and tags. A createVersion given a preimage versions the page as read, not the page as stored, at
 *    the revision read, also when the snapshot, the page write and the version run in one transaction (the import
 *    path's order); a segmented page's preimage versions its body generation by reference.
 *  - Regression: on Rust the createVersion store member took `sourceId` only (rust-engine/store-members/versions.ts),
 *    so any other key with a value other than false refused. A sync passes `reason: null` for a file with no trailer, so every changed
 *    file of an incremental sync failed its import and the sync ended blocked_by_failures.
 *  - Rust end: the sync case checks the versions on every arm against the same literal, and that the sync's
 *    best-effort steps swallow no typed refusal on Rust (SYNC_REFUSALS is empty), so the Rust arm compares it.
 *  - Why existing coverage misses it: test/engine-parity/versions-raw.test.ts calls createVersion with these options
 *    directly, but no parity case reached it through a sync, and none passed a preimage.
 *  - Seam: none. Real engines and real git checkouts. The tombstone is written through insertReasonPurgeTombstones,
 *    as a purge does. The page's history gap (`pages.version_history_gap_at`) has no read the Rust engine serves, so
 *    the gap is checked on the SQL arms only (a named limit).
 *
 * Strict: every typed `engine_capability_missing` an engine call raises during a case is recorded, even one a caller
 * swallows, and fails the case unless it is exactly the named list.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { PageVersion, PageVersionMetadata } from '../../src/core/page-state/version-types.ts';
import type { SegmentTextInput } from '../../src/core/page-body/types.ts';
import { flipInput, manifestRow, pageMeta, segmentText, stagingInput } from '../helpers/page-body-fixtures.ts';
import { addSource } from '../../src/core/sources-ops.ts';
import { performSync } from '../../src/commands/sync.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const root = mkdtempSync(join(tmpdir(), 'gbrain-c1-version-options-'));
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

const page = (title: string, body: string) => `---\ntitle: ${title}\ntype: note\ntags: [zeta, alpha]\nstatus: draft\n---\n${body}\n`;

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** Writes `files` into the git folder `name` under the temp root and commits them with `reasons` as trailers; returns the commit. */
function commit(name: string, files: Record<string, string>, reasons: string[] = []): string {
  const dir = join(root, name);
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  for (const [file, body] of Object.entries(files)) writeFileSync(join(dir, file), body);
  git(dir, 'add', '-A');
  git(dir, '-c', 'user.email=a@example.com', '-c', 'user.name=Example', 'commit', '-qm', `commit ${Object.keys(files).join(' ')}`,
    ...reasons.flatMap(reason => ['--trailer', `gbrain-reason: ${reason}`]));
  return git(dir, 'rev-parse', 'HEAD');
}

/** A typed refusal a caller swallowed: the member, with the start of its statement for raw SQL, and the error. */
interface Refusal { at: string; error: unknown }

/** The engine, with every typed refusal recorded in `errors` (a caller may swallow it), transactions included. */
function strict(engine: BrainEngine, errors: Refusal[]): BrainEngine {
  const wrap = (target: BrainEngine): BrainEngine => new Proxy(target, {
    get(next, prop, receiver) {
      const value = Reflect.get(next, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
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

/** Refusals a sync case checked (the exact list) before it rethrew one; see guarded. */
const checked = new WeakSet<object>();

/** A case body. A typed refusal that escapes it before the case checked where it stopped fails as an ordinary failure. */
async function guarded<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing' && !checked.has(error as object)) {
      throw new Error(`a typed refusal escaped before the case checked where it stopped: ${(error as Error).message}`);
    }
    throw error;
  }
}

/** `result` when no caller swallowed a typed refusal, else the first of them once the list is exactly `expected`. */
function endOn<T>(errors: Refusal[], expected: string[], result: T): T {
  if (errors.length === 0) return result;
  expect(errors.map(e => e.at)).toEqual(expected);
  checked.add(errors[0]!.error as object);
  throw errors[0]!.error;
}

/**
 * The refusals two syncs of a folder swallow on Rust: none. Dedupe's identity-decision reads are served
 * (test/engine-parity/c1-carry-dedupe.test.ts).
 */
const SYNC_REFUSALS: string[] = [];

/** A version as every arm reports it: without its ids, snapshot time and revision token (each arm mints its own). */
function view(v: PageVersion): Record<string, unknown> {
  const { id: _id, page_id: _page, snapshot_at: _at, knowledge_revision: revision, ...rest } = v as PageVersion & Record<string, unknown>;
  return { ...rest, revision: typeof revision === 'string' ? 'uuid' : revision ?? null };
}

async function versions(engine: BrainEngine, slug: string, sourceId?: string) {
  return (await engine.getVersions(slug, sourceId ? { sourceId } : undefined)).map(view);
}

describe('c1 carry: createVersion options from a sync and from a page read', () => {
  parityTest('an incremental sync versions each changed file with its Git reason, minus a tombstoned one', { methods: ['createVersion', 'getVersions', 'insertReasonPurgeTombstones', 'readReasonPurgeTombstones'], timeout: 120000 }, async (raw, backend) => guarded(async () => {
    const errors: Refusal[] = [];
    const engine = strict(raw, errors);
    const name = `reasons-${backend}`;
    commit(name, { 'a.md': page('A', 'A one.'), 'b.md': page('B', 'B one.'), 'c.md': page('C', 'C one.'), 'd.md': page('D', 'D one.') });
    const dir = join(root, name);
    await addSource(engine, { id: 'notes', localPath: dir, federated: true });
    const sync = async () => {
      const r = await performSync(engine, { sourceId: 'notes', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
      return { status: r.status, added: r.added, modified: r.modified, deleted: r.deleted };
    };
    const first = await sync();
    commit(name, { 'c.md': page('C', 'C two.') }, ['c.md: First reason.']);
    const purged = commit(name, { 'a.md': page('A', 'A two.'), 'b.md': page('B', 'B two.'), 'c.md': page('C', 'C three.'), 'd.md': page('D', 'D two.') },
      ['a.md: Client asked for the 30-day window.', 'b.md: Quotes a purged claim.', 'c.md: Newest reason.']);
    const tombstoned = await engine.insertReasonPurgeTombstones('notes', [purged], ['b.md']);
    const second = await sync();
    const seen = {
      first, tombstoned, second,
      a: await versions(engine, 'a', 'notes'), b: await versions(engine, 'b', 'notes'),
      c: await versions(engine, 'c', 'notes'), d: await versions(engine, 'd', 'notes'),
    };
    const snapshot = (title: string, body: string, reason: string | null) => ({
      compiled_truth: body, frontmatter: { status: 'draft' }, timeline: '', title, type: 'note', tags: ['alpha', 'zeta'], is_deleted: false,
      source_path: `${title.toLowerCase()}.md`, replaced_because: reason, valid_from: null, valid_until: null, revision: 'uuid',
    });
    expect(seen).toEqual({
      first: { status: 'first_sync', added: 4, modified: 0, deleted: 0 },
      tombstoned: 1,
      second: { status: 'synced', added: 0, modified: 4, deleted: 0 },
      a: [snapshot('A', 'A one.', 'Client asked for the 30-day window.')],
      b: [snapshot('B', 'B one.', null)],
      c: [snapshot('C', 'C one.', 'Newest reason.')],
      d: [snapshot('D', 'D one.', null)],
    });
    if (backend !== 'rust') {
      const gaps = await raw.executeRaw<{ slug: string; gap: boolean }>(
        "SELECT slug, version_history_gap_at IS NOT NULL AS gap FROM pages WHERE source_id = 'notes' ORDER BY slug");
      expect(gaps).toEqual([{ slug: 'a', gap: false }, { slug: 'b', gap: false }, { slug: 'c', gap: true }, { slug: 'd', gap: false }]);
    }
    return endOn(errors, SYNC_REFUSALS, seen);
  }));

  parityTest('createVersion with a preimage versions the page as read, not as stored, with the reason given', { methods: ['putPage', 'readPageSnapshot', 'createVersion', 'getVersions', 'addTag'] }, async (raw) => guarded(async () => {
    const errors: Refusal[] = [];
    const engine = strict(raw, errors);
    await engine.putPage('notes/read', { type: 'note', title: 'As read', compiled_truth: 'Body as read.', timeline: '- 2026-01-01 read', frontmatter: { status: 'read' } });
    await engine.addTag('notes/read', 'zeta');
    await engine.addTag('notes/read', 'alpha');
    const preimage = await engine.readPageSnapshot('notes/read');
    expect(preimage).not.toBeNull();
    await engine.putPage('notes/read', { type: 'concept', title: 'As stored', compiled_truth: 'Body as stored.', timeline: '', frontmatter: { status: 'stored' } });
    await engine.addTag('notes/read', 'beta');
    const createdRow = await engine.createVersion('notes/read', { preimage: preimage!, reason: 'Replaced on read', historyGap: false });
    const [listedRow] = await engine.getVersions('notes/read');
    const stored = await engine.readPageSnapshot('notes/read');
    // The version carries the revision read, not the one stored after it (view() hides the token itself).
    expect(stored!.revision).not.toBe(preimage!.revision);
    expect([createdRow.knowledge_revision, listedRow!.knowledge_revision]).toEqual([preimage!.revision, preimage!.revision]);
    const created = view(createdRow);
    const seen = { created, versions: await versions(engine, 'notes/read'), live: (await engine.getPage('notes/read'))?.compiled_truth ?? null };
    expect(errors.map(e => e.at)).toEqual([]);
    expect(seen).toEqual({
      created: expect.objectContaining({ compiled_truth: 'Body as read.', title: 'As read', type: 'note', frontmatter: { status: 'read' }, timeline: '- 2026-01-01 read', change_reason: 'Replaced on read' }),
      versions: [{ compiled_truth: 'Body as read.', frontmatter: { status: 'read' }, timeline: '- 2026-01-01 read', title: 'As read', type: 'note', tags: ['alpha', 'zeta'],
        is_deleted: false, source_path: null, replaced_because: 'Replaced on read', valid_from: null, valid_until: null, revision: 'uuid' }],
      live: 'Body as stored.',
    });
    return seen;
  }));

  parityTest('createVersion with a preimage read before a putPage in the same transaction versions the page as read', { methods: ['putPage', 'readPageSnapshot', 'createVersion', 'getVersions'] }, async (raw) => guarded(async () => {
    // The import path's shape (import-file.ts pipelined apply): read the snapshot, write the page, then version the read state, in one transaction.
    const errors: Refusal[] = [];
    const engine = strict(raw, errors);
    await engine.putPage('notes/tx', { type: 'note', title: 'Before', compiled_truth: 'Body before.', timeline: '', frontmatter: { status: 'before' } });
    const { read, ...inside } = await engine.transaction(async (tx) => {
      const preimage = await tx.readPageSnapshot('notes/tx');
      await tx.putPage('notes/tx', { type: 'note', title: 'After', compiled_truth: 'Body after.', timeline: '', frontmatter: { status: 'after' } });
      const created = await tx.createVersion('notes/tx', { preimage: preimage!, reason: 'Rewritten in one go', historyGap: false });
      const stored = await tx.readPageSnapshot('notes/tx');
      return { revisionRead: created.knowledge_revision === preimage!.revision, storedMoved: stored!.revision !== preimage!.revision, created: view(created), read: preimage!.revision };
    });
    // The stored version carries the revision read, too (view() hides the token itself).
    const [listedRow] = await engine.getVersions('notes/tx');
    expect(listedRow!.knowledge_revision).toBe(read);
    const seen = { inside, versions: await versions(engine, 'notes/tx'), live: (await engine.getPage('notes/tx'))?.compiled_truth ?? null };
    expect(errors.map(e => e.at)).toEqual([]);
    expect(seen).toEqual({
      inside: { revisionRead: true, storedMoved: true,
        created: expect.objectContaining({ compiled_truth: 'Body before.', title: 'Before', frontmatter: { status: 'before' }, change_reason: 'Rewritten in one go' }) },
      versions: [{ compiled_truth: 'Body before.', frontmatter: { status: 'before' }, timeline: '', title: 'Before', type: 'note', tags: [],
        is_deleted: false, source_path: null, replaced_because: 'Rewritten in one go', valid_from: null, valid_until: null, revision: 'uuid' }],
      live: 'Body after.',
    });
    return seen;
  }));

  parityTest('createVersion with a segmented page\'s preimage versions its body generation by reference', { methods: ['createSegmentedPageShell', 'flipBodyGeneration', 'readPageSnapshot', 'createVersion', 'getVersions', 'getPage'] }, async (raw) => guarded(async () => {
    const errors: Refusal[] = [];
    const engine = strict(raw, errors);
    const slug = 'notes/big';
    const { id: pageId } = await engine.createSegmentedPageShell(slug, pageMeta(), { sourceId: 'default' });
    const texts: SegmentTextInput[] = [segmentText('# Intro\nfirst segment about quillwort\n'), segmentText('## Middle\nsecond segment about heron\n')];
    const occ = await engine.allocateBodyOccurrenceIds(texts.length);
    const staging = stagingInput({ slug, pageId, mode: 'create' });
    await engine.openBodyStaging(staging);
    await engine.stageSegmentTexts('default', texts, { stagingId: staging.id });
    let byteStart = 0;
    await engine.stageManifestRows(texts.map((text, seq) => {
      const row = manifestRow({ pageId, occurrenceId: occ[seq]!, genFrom: 1, seq, text, byteStart, stagingId: staging.id });
      byteStart += text.body.byteLength;
      return row;
    }));
    await engine.flipBodyGeneration(flipInput(pageId, 0, staging.id, texts));
    await engine.setBodyStagingState(staging.id, 'committed');
    const preimage = await engine.readPageSnapshot(slug);
    const live = await engine.getPage(slug);
    const created = await engine.createVersion(slug, { preimage: preimage!, reason: 'Read as segmented' });
    const [listed] = await engine.getVersions(slug, { includeBody: false });
    const row = (v: PageVersion | PageVersionMetadata) => ({ title: v.title, body_storage: v.body_storage ?? null, body_generation: v.body_generation == null ? null : Number(v.body_generation),
      body_bytes: v.body_bytes == null ? null : Number(v.body_bytes), content_hash: v.content_hash ?? null, revision_read: v.knowledge_revision === preimage!.revision });
    // The stored body columns stay NULL on every arm (page-body-readers row for rust-engine/store-members/versions.ts storePreimage).
    const body = (value: string | null | undefined) => value === undefined ? 'unset' : value;
    const seen = { created: { ...row(created), change_reason: (created as { change_reason?: string | null }).change_reason ?? null,
      compiled_truth: body(created.compiled_truth), timeline: body(created.timeline) },
      listed: { ...row(listed!), replaced_because: listed!.replaced_because ?? null } };
    expect(errors.map(e => e.at)).toEqual([]);
    const expected = { title: 'Segmented probe', body_storage: 'segmented' as const, body_generation: 1, body_bytes: byteStart, content_hash: live!.content_hash ?? null, revision_read: true };
    expect(seen).toEqual({ created: { ...expected, change_reason: 'Read as segmented', compiled_truth: null, timeline: null }, listed: { ...expected, replaced_because: 'Read as segmented' } });
    return seen;
  }));
});

// Carry alone: the three preimage cases and the sync case are compared. The sync case checks the versions on every arm
// against one literal, with no swallowed typed refusal on Rust. A createVersion option or a sync step that starts
// refusing again changes this pin.
test('the Rust arm compares the preimage cases and the sync case', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-version-options.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 4, refused: 0, diverged: 0 });
});
