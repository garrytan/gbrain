/**
 * BrainEngine parity — the persistence readers that list text keys (source ids, slugs, fingerprints, paths) sort them by
 * byte on every engine and locale.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the managed-persistence doctor, sync, purge and recovery readers that return rows or name a first row in
 *    text-key order (orphan, pre-activation, freshness, movement, parked-group, terminal-failure and moved-root listings;
 *    purge selections, purge parks, sync tombstones; the reconcile audit's pages and its keyset cursor; moved-page
 *    verdicts; origin twin counts and revival refusals; manual link fences; recovery resolutions, suppressed writes,
 *    sync-failure acknowledgements and hold listings) return the same order on every engine arm (PGLite always; Postgres
 *    with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1, where each case stops on the typed raw_sql refusal):
 *    byte order, as PGLite sorts and as Postgres sorts with `COLLATE "C"`.
 *  - Regression: on an en_US Postgres these reads sorted by the locale, which skips punctuation (`ab` before `a-z`), so
 *    a doctor list, a purge preview, a refusal naming "the first" source or edge, and the reconcile audit's pages and
 *    `next_after` cursor came back in another order than on PGLite, and a page crossing a cursor could repeat or vanish.
 *  - Why existing coverage misses it: the cases used ids that sort the same in every locale, and CI's Postgres runs in
 *    C.UTF-8. Every case here mixes `a-z`, `ab`, `a.b` and `a_b`; run it against an en_US Postgres to see it fail.
 *  - Seam: none. Rows are seeded through the production writers where one exists (putPage, recordPurgeFailure) and raw
 *    SQL for persistence tables that only the managed lifecycle writes; the readers run unchanged.
 */
import { describe, expect } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSource, parityArms } from './harness.ts';
import { seedTypedRequest } from '../helpers/persistence-typed-seed.ts';
import { seedHostBinding, seedSource, seedSourceBinding, seedWorktree } from './persistence-fixtures.ts';

type Backend = Parameters<typeof createSource>[1];

/** Source ids every engine accepts (the Rust store takes a-z, 0-9 and -) that a locale and a byte sort still order apart. */
const SOURCE_IDS = ['ab', 'a-z', 'a-y'] as const;
import { testBackends } from '../helpers/test-backends.ts';
import { BYTE_SLUGS, MIXED_SLUGS, byteOrder } from '../helpers/byte-order.ts';
import { withEnv } from '../helpers/with-env.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { localHostId, registerLocalWriter } from '../../src/core/persistence/identity.ts';
import { movedPhysicalRoot } from '../../src/core/persistence/physical-root.ts';
import { claimWorktree } from '../../src/core/persistence/ownership.ts';
import { readResolutions, RESOLUTION_OP } from '../../src/core/persistence/recovery-resolve.ts';
import { listSuppressedWrites } from '../../src/core/persistence/refusal-breaker.ts';
import { GIT_HOLD_OP, GIT_HOLD_SUMMARY_OP, readGitHoldListing } from '../../src/core/persistence/sync-holds.ts';
import { refreshWorktree } from '../../src/core/persistence/worktree-refresh.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { performManagedSync } from '../../src/core/persistence/sync-run.ts';
import { commitFile, git, page as refreshPage } from '../helpers/worktree-refresh-fixture.ts';
import { withTopologyLocks } from '../../src/core/persistence/topology-locks.ts';

const { parityTest } = parityArms(testBackends());

/** Runs `run` with a private GBRAIN_HOME, so the host identity file and locks never touch the real one. */
async function inHome<T>(run: (home: string) => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-collate-pb-'));
  try { return await withEnv({ GBRAIN_HOME: home }, () => run(home)); } finally { rmSync(home, { recursive: true, force: true }); }
}

async function addSource(engine: BrainEngine, id: string): Promise<string> {
  const [row] = await engine.executeRaw<{ incarnation: string }>(
    'INSERT INTO sources(id,name) VALUES($1,$1) ON CONFLICT (id) DO UPDATE SET name=sources.name RETURNING incarnation::text AS incarnation', [id]);
  return row!.incarnation;
}

async function addWorktree(engine: BrainEngine, owner: string | null = null, state = 'active'): Promise<string> {
  const [row] = await engine.executeRaw<{ id: string }>('INSERT INTO persistence_worktrees(owner_host_id,state) VALUES($1::uuid,$2) RETURNING id::text AS id', [owner, state]);
  return row!.id;
}

async function bind(engine: BrainEngine, sourceId: string, incarnation: string, worktreeId: string, relativePath = ''): Promise<void> {
  await engine.executeRaw('INSERT INTO persistence_source_bindings(source_id,source_incarnation,worktree_id,relative_path) VALUES($1,$2::uuid,$3::uuid,$4)',
    [sourceId, incarnation, worktreeId, relativePath]);
}

/** bindEach through the typed seeders (persistence-fixtures.ts), so the rows land on the Rust store too. */
async function bindEachTyped(engine: BrainEngine, backend: Backend, ids: readonly string[], real: boolean): Promise<Map<string, { worktree: string; incarnation: string }>> {
  const made = new Map<string, { worktree: string; incarnation: string }>();
  for (const id of ids) {
    const incarnation = real ? await seedSource(engine, backend, id) : randomUUID();
    const worktree = await seedWorktree(engine);
    await seedSourceBinding(engine, id, incarnation, worktree);
    made.set(id, { worktree, incarnation });
  }
  return made;
}

/** One worktree per id, a binding for each, and (with `real`) a source row behind it. */
async function bindEach(engine: BrainEngine, ids: readonly string[], real: boolean): Promise<Map<string, { worktree: string; incarnation: string }>> {
  const made = new Map<string, { worktree: string; incarnation: string }>();
  for (const id of ids) {
    const incarnation = real ? await addSource(engine, id) : randomUUID();
    const worktree = await addWorktree(engine);
    await bind(engine, id, incarnation, worktree);
    made.set(id, { worktree, incarnation });
  }
  return made;
}


interface SeedRequest {
  source: string; incarnation: string; slug?: string; state?: string; operation?: string; errorCode?: string | null; intent?: Record<string, unknown> | null;
  completed?: boolean; digest?: string; worktree?: string | null; errorDetail?: Record<string, unknown> | null;
}

/** One persistence_requests row (a terminal one by default), written the way the managed journal does: inside a transaction at protocol 2. */
async function seedRequest(engine: BrainEngine, r: SeedRequest): Promise<{ id: string; requestId: string }> {
  const requestId = randomUUID();
  return engine.transaction(async tx => {
    await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol','2',true)");
    const [row] = await tx.executeRaw<{ id: string }>(`INSERT INTO persistence_requests(principal_kind,principal_id,request_id,operation,source_id,source_incarnation,slug,digest,authority,
        intent_bytes,terminal_reservation,state,intent,error_code,worktree_id,completed_at)
      VALUES ('local_cli','collate',$1::uuid,$2,$3,$4::uuid,$5,$6,'{}'::jsonb,0,0,$7,$8::text::jsonb,$9,$10::uuid,${(r.completed ?? true) ? 'now()' : 'NULL'}) RETURNING id::text AS id`,
    [requestId, r.operation ?? 'put_page', r.source, r.incarnation, r.slug ?? 'notes/x', r.digest ?? 'x', r.state ?? 'failed', r.intent === undefined ? null : JSON.stringify(r.intent),
      r.errorCode ?? null, r.worktree ?? null]);
    return { id: row!.id, requestId };
  });
}

describe('moved-checkout members and topology refusals name sources by byte', () => {
  // managed_persistence held for callers: a moved checkout is read through the managed worktree it belongs to, which a Rust brain refuses.
  parityTest('movedPhysicalRoot lists the members of a moved checkout by byte source id', {
    methods: ['writerReleaseStore', 'worktreeClaimStore'], requires: 'managed_persistence',
  }, async (engine, backend) => inHome(async home => {
    const root = join(home, 'brains', 'old', 'root');
    const members = [...SOURCE_IDS];
    for (const id of members) mkdirSync(join(root, id), { recursive: true });
    execFileSync('git', ['-C', root, 'init', '-q', '-b', 'main']);
    await withEnv({ GBRAIN_BRAIN_ID: 'host', GBRAIN_SOURCE: undefined }, async () => {
      await (await engine.writerReleaseStore()).setBrainEnabled(false);
      for (const id of members) {
        await seedSource(engine, backend, id, join(root, id));
        await claimWorktree(engine, id, join(root, id));
      }
      await (await engine.writerReleaseStore()).setBrainEnabled(true);
    });
    const moved = join(home, 'brains', 'moved-root');
    renameSync(root, moved);
    const found = await movedPhysicalRoot(engine as never, moved, localHostId());
    expect(found).not.toBeNull();
    const ids = found!.members.map(member => member.sourceId);
    expect(ids).toEqual(byteOrder(members));
    return ids;
  }));

  parityTest('a topology lock refusal names the byte-first member of the worktree that holds the root', {
    methods: ['worktreeClaimStore', 'readPersistenceBrainId', 'listHostTopologyRows', 'listWorktreeMembers'],
  }, async (engine, backend) => inHome(async () => {
    const owner = randomUUID();
    const worktree = await seedWorktree(engine, owner);
    for (const id of SOURCE_IDS) await seedSourceBinding(engine, id, await seedSource(engine, backend, id), worktree);
    await seedHostBinding(engine, worktree, localHostId(), '/collate/root');
    const refusal = await withTopologyLocks(engine, 'unbound', async () => 'locked', '/collate/root/inside', 0)
      .then(() => null, (error: Error) => error);
    expect(refusal).not.toBeNull();
    const named = /The worktree holding source (\S+) is owned/.exec((refusal as { suggestion?: string }).suggestion ?? '')?.[1];
    expect(named).toBe(byteOrder(SOURCE_IDS)[0]);
    return named;
  }));
});

const TOMBSTONE_SOURCES = ['ab', 'a-z'] as const;

/** Every slug of MIXED_SLUGS in both TOMBSTONE_SOURCES, soft-deleted at one instant 48 hours ago (so only the keys break the tie). */
async function seedTombstones(engine: BrainEngine, backend: Parameters<typeof createSource>[1]): Promise<Array<{ source_id: string; slug: string; deleted_us: string }>> {
  for (const source of TOMBSTONE_SOURCES) {
    await createSource(engine, backend, source);
    for (const slug of MIXED_SLUGS) {
      await engine.putPage(slug, { type: 'note', title: `${source} ${slug}`, compiled_truth: `body of ${source} ${slug}`, timeline: '' }, { sourceId: source });
    }
  }
  await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '48 hours' WHERE source_id = ANY($1::text[])", [[...TOMBSTONE_SOURCES]]);
  return engine.executeRaw<{ source_id: string; slug: string; deleted_us: string }>(
    'SELECT source_id, slug, floor(extract(epoch FROM deleted_at)*1000000)::bigint::text AS deleted_us FROM pages WHERE source_id = ANY($1::text[])', [[...TOMBSTONE_SOURCES]]);
}

/** Tombstone keys in the order a byte sort gives. */
const BYTE_TOMBSTONES = byteOrder(TOMBSTONE_SOURCES).flatMap(source => BYTE_SLUGS.map(slug => `${source}/${slug}`));

describe('the revival read sorts sources by byte', () => {
  parityTest('listRevivalPages lists the tombstones of a slug by byte source id, of one source when named', {
    methods: ['putPage', 'softDeletePage', 'listRevivalPages'],
  }, async (engine, backend) => {
    for (const id of ['ab', 'a-z', 'live']) {
      await createSource(engine, backend, id);
      await engine.putPage('notes/revived', { type: 'note', title: 'revived', compiled_truth: 'x', timeline: '' }, { sourceId: id });
      if (id !== 'live') await engine.softDeletePage('notes/revived', { sourceId: id });
    }
    const all = (await engine.listRevivalPages('notes/revived', null)).map(row => row.source_id);
    const one = (await engine.listRevivalPages('notes/revived', 'ab')).map(row => row.source_id);
    const live = await engine.listRevivalPages('notes/revived', 'live');
    expect(all).toEqual(['a-z', 'ab']);
    expect({ one, live: live.length }).toEqual({ one: ['ab'], live: 0 });
    return { all, one, live: live.length };
  });
});

describe('checkpoint and receipt listings sort their text keys by byte', () => {
  /** Inserts one op_checkpoints row. */
  const checkpoint = (engine: BrainEngine, op: string, fingerprint: string, record: Record<string, unknown>) =>
    engine.executeRaw('INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES($1,$2,$3::text::jsonb)', [op, fingerprint, JSON.stringify([record])]);
  /** The same row through the typed `writeOpCheckpointRecord`. */
  const typedCheckpoint = (engine: BrainEngine, op: string, fingerprint: string, record: Record<string, unknown>) =>
    engine.writeOpCheckpointRecord(op, fingerprint, [record]);

  parityTest('readResolutions returns the finished resolutions of one preview hash in byte fingerprint order', {
    methods: ['writeOpCheckpointRecord', 'listPreviewHashCheckpoints'],
  }, async (engine) => {
    for (const fingerprint of MIXED_SLUGS) await typedCheckpoint(engine, RESOLUTION_OP, fingerprint, { preview_hash: 'H', fingerprint });
    await typedCheckpoint(engine, RESOLUTION_OP, 'other', { preview_hash: 'not-H', fingerprint: 'other' });
    const found = (await readResolutions(engine, 'H')).map(entry => (entry as unknown as { fingerprint: string }).fingerprint);
    expect(found).toEqual([...BYTE_SLUGS]);
    return found;
  });

  parityTest('listSuppressedWrites lists the slugs the breaker holds back in byte order, and its limit keeps the byte-first ones', {
    methods: ['insertWriteRequest', 'completeWriteRow', 'getConfig', 'listRefusalBreakerRows'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'ab');
    for (const slug of MIXED_SLUGS) {
      for (let attempt = 0; attempt < 3; attempt++) {
        await seedTypedRequest(engine, { source: 'ab', slug, operation: 'submit_job', state: 'failed', errorCode: 'revision_conflict', intent: {}, digest: `d-${slug}` });
      }
    }
    const all = (await listSuppressedWrites(engine, 'ab')).map(row => row.slug);
    const limited = (await listSuppressedWrites(engine, 'ab', 3)).map(row => row.slug);
    expect(all).toEqual([...BYTE_SLUGS]);
    expect(limited).toEqual(BYTE_SLUGS.slice(0, 3));
    return { all, limited };
  });

  parityTest('readGitHoldListing lists each source in byte id order and its holds in byte fingerprint order, within the limit', {
    methods: ['readSourceState', 'writeOpCheckpointRecord'],
  }, async (engine, backend) => {
    for (const id of ['ab', 'a-z']) {
      const incarnation = await seedSource(engine, backend, id);
      await typedCheckpoint(engine, GIT_HOLD_SUMMARY_OP, `${id}:${incarnation}`, { count: MIXED_SLUGS.length });
      for (const slug of MIXED_SLUGS) await typedCheckpoint(engine, GIT_HOLD_OP, `${id}/${slug}`, { source_id: id, incarnation, code: 'x', path: slug });
    }
    const listing = await readGitHoldListing(engine, ['ab', 'a-z'], 3);
    expect(listing.map(entry => entry.sourceId)).toEqual(['a-z', 'ab']);
    for (const entry of listing) expect(entry.holds.map(hold => (hold as unknown as { path: string }).path)).toEqual(BYTE_SLUGS.slice(0, 3));
    return listing.map(entry => ({ id: entry.sourceId, holds: entry.holds.map(hold => (hold as unknown as { path: string }).path) }));
  });
});

describe('a worktree refresh orders its member sources by byte', () => {
  // managed_persistence held for callers: the refresh needs a managed sync of each member, which a Rust brain refuses.
  parityTest('refreshWorktree plans the members of one worktree in byte id order, so the topology fence accepts the plan and the refresh completes', {
    methods: ['writerReleaseStore', 'worktreeClaimStore'], requires: 'managed_persistence',
  }, async (engine, backend) => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-collate-refresh-'));
    try {
      return await withEnv({ GBRAIN_HOME: join(dir, 'home') }, async () => {
        try {
          const remote = join(dir, 'origin.git'), upstream = join(dir, 'upstream'), root = join(dir, 'brain');
          const members = [...SOURCE_IDS];
          execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
          execFileSync('git', ['clone', '-q', remote, upstream], { stdio: 'ignore' });
          git(upstream, 'checkout', '-q', '-b', 'main');
          for (const id of members) commitFile(upstream, `${id}/one.md`, refreshPage(`${id} one`, `The first ${id} observation.`));
          git(upstream, 'push', '-q', 'origin', 'main');
          execFileSync('git', ['clone', '-q', remote, root], { stdio: 'ignore' });
          await registerLocalWriter(engine, 'cli');
          await (await engine.writerReleaseStore()).setBrainEnabled(false);
          for (const id of members) {
            await createSource(engine, backend, id, { remote_url: remote }, join(root, id));
            await claimWorktree(engine, id, join(root, id));
          }
          await (await engine.writerReleaseStore()).setBrainEnabled(true);
          for (const id of members) await performManagedSync(engine, { sourceId: id, noPull: true, noEmbed: true });
          const dry = await refreshWorktree(engine, 'ab', { dryRun: true });
          expect(dry.status).toBe('dry_run');
          expect(dry.source_ids).toEqual(byteOrder(members));
          commitFile(upstream, 'ab/two.md', refreshPage('ab two', 'A later ab observation.'));
          git(upstream, 'push', '-q', 'origin', 'main');
          const done = await refreshWorktree(engine, 'ab', { fetchTimeoutMs: 60_000 });
          expect(done.status).toBe('completed');
          return { planned: dry.source_ids, status: done.status };
        } finally { await disposePersistenceConsumer(engine); }
      });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
