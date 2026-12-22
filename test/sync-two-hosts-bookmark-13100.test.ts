/**
 * #13100: Multi-host classic sync guard against stale-host full-sync fallback
 * and reverse tree-to-tree soft-deletes.
 *
 * When two hosts sync the same classic source into one shared brain, a host
 * whose checkout HEAD does not contain the bookmark commit recorded by another
 * host must stop BEFORE syncAccessPolicyAt, full-sync fallback, or tree-to-tree
 * diffing, returning partial/behind_other_host without mutating pages, access
 * policy, working tree, sync anchor, or minting host.json on --dry-run.
 *
 * Dual-backend: PGLite always, and real PostgreSQL 16 when DATABASE_URL is set
 * (registered in test/e2e/sync-two-hosts-bookmark-13100-postgres.test.ts).
 * Synthetic fixtures only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { performSync, type SyncResult } from '../src/commands/sync.ts';
import { isFailedPartial, printSyncResult } from '../src/commands/sync/report.ts';
import { syncOutcome } from '../src/core/persistence/sync-drain.ts';
import { setEngineHostId } from '../src/core/persistence/identity.ts';
import { buildPartialResult } from '../src/core/sync-lock.ts';
import { readMarkers, readRecordedSyncerHost, upsertMarker } from '../src/core/notifier/store.ts';
import { delegatedStatusToJobStatus } from '../src/core/notifier/resident.ts';
import { toWireSyncResult } from '../src/core/context/sync-ipc.ts';
import { makeSyncHandler } from '../src/core/minions/handlers/sync.ts';
import {
  __resetDelegatedSyncForTests,
  getDelegatedSyncStatus,
  isDelegatedSyncRunning,
  startDelegatedSync,
} from '../src/core/serve-sync-runner.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { runCycle } from '../src/core/cycle.ts';
import { listRevisions } from '../src/core/access/policy.ts';
import { decisionId, decisionPath, serializeDecision } from '../src/core/entities/identity-decisions.ts';
import { _resetForTests as resetCleanupRegistry, triggerCleanupAndExit } from '../src/core/process-cleanup.ts';
import { readUpstreamBaseline, readUpstreamDivergence } from '../src/core/sync-upstream-rewrite.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const backends = testBackends();
const engines: Array<{ name: string; engine: BrainEngine; fileIdEngine: BrainEngine }> = [];
let closePostgres: (() => Promise<void>) | undefined;
let home: string;

const HOST_A = '00000000-0000-4000-8000-00000000000a';
const HOST_B = '00000000-0000-4000-8000-00000000000b';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function commitAll(cwd: string, msg: string): string {
  git(cwd, 'add', '-A');
  git(cwd, '-c', 'user.name=Example User', '-c', 'user.email=example@example.invalid', 'commit', '-qm', msg);
  return git(cwd, 'rev-parse', 'HEAD');
}

function noteDoc(title: string, body: string): string {
  return `---\ntitle: ${title}\ntype: note\n---\n\n${body}\n`;
}

function writeRel(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

interface TwoHostFixture {
  sourceId: string;
  origin: string;
  brain: string;
  mount: (host: string, applyEngineHostId?: boolean) => void;
  sync: (extra?: Record<string, unknown>, envHome?: string) => Promise<SyncResult>;
  livePages: () => Promise<Record<string, string>>;
  lastCommit: () => Promise<string | null>;
}

async function createTwoHostFixture(
  engine: BrainEngine,
  seedFiles: Record<string, string>,
  opts: { useEngineHostIds?: boolean; sourceId?: string } = {},
): Promise<TwoHostFixture> {
  const base = mkdtempSync(join(home, 'fixture-'));
  const seed = join(base, 'seed');
  mkdirSync(seed, { recursive: true });
  for (const [rel, content] of Object.entries(seedFiles)) writeRel(seed, rel, content);
  git(seed, 'init', '-q');
  commitAll(seed, 'c0 seed');

  const origin = join(base, 'origin.git');
  execFileSync('git', ['clone', '-q', '--bare', seed, origin], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

  const brain = join(base, 'brain');
  const clones: Record<string, string> = {
    [HOST_A]: join(base, 'clone-a'),
    [HOST_B]: join(base, 'clone-b'),
  };
  for (const c of Object.values(clones)) {
    execFileSync('git', ['clone', '-q', origin, c], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  }

  let mounted: string | null = null;
  const mount = (host: string, applyEngineHostId = opts.useEngineHostIds ?? true) => {
    if (mounted === host) {
      if (applyEngineHostId) setEngineHostId(engine, host);
      return;
    }
    if (mounted) renameSync(brain, clones[mounted]!);
    renameSync(clones[host]!, brain);
    mounted = host;
    if (applyEngineHostId) setEngineHostId(engine, host);
  };

  const sourceId = opts.sourceId ?? `acme-example-${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  await engine.executeRaw(
    `INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)
     ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path, last_commit = NULL, config = '{}'::jsonb`,
    [sourceId, brain],
  );
  await engine.executeRaw('DELETE FROM sync_notifier_sources WHERE source_id = $1', [sourceId]);

  const sync = (extra: Record<string, unknown> = {}, envHome = home) =>
    withEnv({ GBRAIN_HOME: envHome, GBRAIN_SYNC_FAILURES_DIR: envHome }, () =>
      performSync(engine, {
        repoPath: brain,
        sourceId,
        noPull: true,
        noEmbed: true,
        noExtract: true,
        concurrency: 1,
        ...extra,
      } as never),
    );

  const livePages = async () => {
    const rows = await engine.executeRaw<{ slug: string; compiled_truth: string }>(
      'SELECT slug, compiled_truth FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY slug',
      [sourceId],
    );
    return Object.fromEntries(rows.map(r => [r.slug, r.compiled_truth.trim()]));
  };

  const lastCommit = async () =>
    (await engine.executeRaw<{ last_commit: string | null }>(
      'SELECT last_commit FROM sources WHERE id = $1',
      [sourceId],
    ))[0]?.last_commit ?? null;

  return { sourceId, origin, brain, mount, sync, livePages, lastCommit };
}

beforeAll(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-13100-')));
  if (backends.includes('pglite')) {
    const pglite = new PGLiteEngine();
    await pglite.connect({});
    await pglite.initSchema();
    await pglite.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
    const fileIdPglite = new PGLiteEngine();
    await fileIdPglite.connect({});
    await fileIdPglite.initSchema();
    await fileIdPglite.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
    engines.push({ name: 'pglite', engine: pglite, fileIdEngine: fileIdPglite });
  }
  if (backends.includes('postgres')) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    await pg.engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
    const fileIdPg = new PostgresEngine();
    await fileIdPg.connect({ database_url: pg.databaseUrl });
    engines.push({ name: 'postgres', engine: pg.engine, fileIdEngine: fileIdPg });
    closePostgres = pg.close;
  }
}, 120_000);

afterAll(async () => {
  for (const { engine, fileIdEngine } of engines) {
    await fileIdEngine.disconnect();
    if (engine.kind === 'pglite') await engine.disconnect();
  }
  await closePostgres?.();
  if (home) rmSync(home, { recursive: true, force: true });
}, 60_000);

const eachEngine = (fn: (engine: BrainEngine, backend: string, fileIdEngine: BrainEngine) => Promise<void>) => async () => {
  for (const { name, engine, fileIdEngine } of engines) {
    await fn(engine, name, fileIdEngine);
  }
};

describe('#13100: multi-host classic sync guard against stale-host fallback & reverse-diff deletes', () => {
  test('1. missing bookmark fallback: behind Host B stops with partial/behind_other_host, leaves pages & checkout clean, and git pull --ff-only succeeds after push', eachEngine(async (engine) => {
    const f = await createTwoHostFixture(engine, {
      'notes/alpha.md': noteDoc('Alpha', 'Alpha first text.'),
      'notes/retired.md': noteDoc('Retired', 'Note to retire.'),
    });

    f.mount(HOST_A);
    await f.sync();
    writeRel(f.brain, 'notes/from-a.md', noteDoc('From A', 'Written on host A.'));
    writeRel(f.brain, 'notes/alpha.md', noteDoc('Alpha', 'Alpha second text from host A.'));
    rmSync(join(f.brain, 'notes/retired.md'));
    const commitL = commitAll(f.brain, 'L on host A (unpushed)');
    const resA = await f.sync();
    expect(resA.status).toBe('synced');
    const afterA = await f.livePages();
    expect(afterA).toEqual({
      'notes/alpha': 'Alpha second text from host A.',
      'notes/from-a': 'Written on host A.',
    });

    // Host B lacks commit L completely (A has not pushed).
    f.mount(HOST_B);
    const resB = await f.sync();
    expect(resB.status).toBe('partial');
    expect(resB.reason).toBe('behind_other_host');
    expect(resB.fromCommit).toBe(commitL);
    expect(resB.toCommit).toBe(commitL);
    expect(resB.added + resB.modified + resB.deleted + resB.renamed).toBe(0);
    expect(await f.livePages()).toEqual(afterA);
    expect(await f.lastCommit()).toBe(commitL);
    // Crucial: Host B's working tree must stay clean (no untracked notes/from-a.md from dbOnlySlugs re-export).
    expect(git(f.brain, 'status', '--porcelain', '--untracked-files=all')).toBe('');

    // Host A pushes L; Host B's git pull --ff-only must succeed cleanly and subsequent sync is up_to_date.
    f.mount(HOST_A);
    git(f.brain, 'push', '-q', 'origin', 'HEAD');
    f.mount(HOST_B);
    git(f.brain, 'pull', '-q', '--ff-only');
    const afterPull = await f.sync();
    expect(afterPull.status).toBe('up_to_date');
    expect(await f.livePages()).toEqual(afterA);
  }), 120_000);

  test('2. fetched-but-unmerged & diverged Host B: prevents reverse tree-to-tree soft-delete and protects DB-only takes across purge', eachEngine(async (engine) => {
    const f = await createTwoHostFixture(engine, {
      'notes/alpha.md': noteDoc('Alpha', 'Alpha first text.'),
      'notes/retired.md': noteDoc('Retired', 'Note to retire.'),
    });

    f.mount(HOST_A);
    await f.sync();
    writeRel(f.brain, 'notes/from-a.md', noteDoc('From A', 'Written on host A.'));
    writeRel(f.brain, 'notes/alpha.md', noteDoc('Alpha', 'Alpha second text from host A.'));
    rmSync(join(f.brain, 'notes/retired.md'));
    const commitL = commitAll(f.brain, 'L on host A');
    await f.sync();
    git(f.brain, 'push', '-q', 'origin', 'HEAD');

    // Attach a DB-only take on notes/from-a so we prove purge cannot destroy DB-only rows.
    const [pageA] = await engine.executeRaw<{ id: number | string }>(
      'SELECT id FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL',
      [f.sourceId, 'notes/from-a'],
    );
    expect(pageA).toBeDefined();
    await engine.addTakesBatch([{
      page_id: Number(pageA!.id),
      row_num: 1,
      claim: 'Host A note carries durable database-only take',
      kind: 'position',
      holder: 'alice-example',
      weight: 0.8,
    }]);
    const afterA = await f.livePages();

    // Case 2a: Host B fetched L (objects present) but HEAD stays behind at c0.
    f.mount(HOST_B);
    git(f.brain, 'fetch', '-q');
    const fetchedUnmerged = await f.sync();
    expect(fetchedUnmerged.status).toBe('partial');
    expect(fetchedUnmerged.reason).toBe('behind_other_host');
    expect(await f.livePages()).toEqual(afterA);

    // Purge any soft-deleted rows immediately: notes/from-a and its take MUST survive!
    await engine.purgeDeletedPages(0);
    const takesAfterFetch = await engine.listTakes({ page_id: Number(pageA!.id) });
    expect(takesAfterFetch).toHaveLength(1);
    expect(takesAfterFetch[0]?.claim).toContain('durable database-only take');

    // Case 2b: Host B commits diverged commit M on top of c0 while L is fetched in object store.
    writeRel(f.brain, 'notes/from-b.md', noteDoc('From B', 'Diverged local note on host B.'));
    commitAll(f.brain, 'M diverged on host B');
    const divergedRes = await f.sync();
    expect(divergedRes.status).toBe('partial');
    expect(divergedRes.reason).toBe('behind_other_host');
    expect(await f.livePages()).toEqual(afterA);
    expect(await f.lastCommit()).toBe(commitL);
    expect(await engine.listTakes({ page_id: Number(pageA!.id) })).toHaveLength(1);
  }), 120_000);

  test('3. Catch #1: stale-host guard runs BEFORE syncAccessPolicyAt so behind Host B never evaluates stale .gbrain/access.yml', eachEngine(async (engine) => {
    const widerAccessYml = [
      'version: 1',
      'rules:',
      '  - id: restricted-folder',
      '    prefix: restricted/',
      '    readable_by: [alice-example, bob-example]',
      '',
    ].join('\n');
    const narrowerAccessYml = [
      'version: 1',
      'rules:',
      '  - id: restricted-folder',
      '    prefix: restricted/',
      '    readable_by: [alice-example]',
      '',
    ].join('\n');

    const f = await createTwoHostFixture(engine, {
      'restricted/plan.md': noteDoc('Plan', 'Restricted plan text.'),
      '.gbrain/access.yml': widerAccessYml,
    });

    f.mount(HOST_A);
    await f.sync();
    writeRel(f.brain, '.gbrain/access.yml', narrowerAccessYml);
    writeRel(f.brain, 'restricted/plan.md', noteDoc('Plan', 'Narrowed restricted plan.'));
    const commitL = commitAll(f.brain, 'narrow access policy on host A');
    const resA = await f.sync();
    expect(resA.status).toBe('synced');

    const revisionsBeforeB = await listRevisions(engine, f.sourceId);
    expect(revisionsBeforeB.length).toBeGreaterThanOrEqual(2);

    // Host B is still at c0 with the WIDER .gbrain/access.yml.
    f.mount(HOST_B);
    const resB = await f.sync();
    expect(resB.status).toBe('partial');
    expect(resB.reason).toBe('behind_other_host');
    expect(await f.lastCommit()).toBe(commitL);

    // Crucial: syncAccessPolicyAt must NOT have run on Host B's stale HEAD (no new widening revision recorded).
    const revisionsAfterB = await listRevisions(engine, f.sourceId);
    expect(revisionsAfterB).toEqual(revisionsBeforeB);
  }), 120_000);

  test('4. Catch #2: real host.json identities + --dry-run on behind Host B with no host.json never mints host.json', eachEngine(async (_engine, _backend, fileIdEngine) => {
    const homeA = mkdtempSync(join(home, 'host-a-home-'));
    const homeB = mkdtempSync(join(home, 'host-b-home-'));
    const f = await createTwoHostFixture(
      fileIdEngine,
      {
        'notes/alpha.md': noteDoc('Alpha', 'Alpha v1.'),
        'notes/retired.md': noteDoc('Retired', 'Retired note.'),
      },
      { useEngineHostIds: false },
    );

    // Host A syncs c0 and L using real host.json under homeA.
    f.mount(HOST_A, false);
    await f.sync({}, homeA);
    expect(existsSync(join(homeA, '.gbrain', 'persistence', 'host.json'))).toBe(true);
    writeRel(f.brain, 'notes/from-a.md', noteDoc('From A', 'From host A with real host.json.'));
    writeRel(f.brain, 'notes/alpha.md', noteDoc('Alpha', 'Alpha v2 from host A.'));
    rmSync(join(f.brain, 'notes/retired.md'));
    commitAll(f.brain, 'L on host A');
    await f.sync({}, homeA);
    const afterA = await f.livePages();

    // Host B has a brand-new GBRAIN_HOME with NO persistence/host.json yet.
    f.mount(HOST_B, false);
    const hostBIdentityPath = join(homeB, '.gbrain', 'persistence', 'host.json');
    expect(existsSync(hostBIdentityPath)).toBe(false);

    // --dry-run must NOT mint host.json AND must stop with behind_other_host.
    const dryRes = await f.sync({ dryRun: true }, homeB);
    expect(dryRes.status).toBe('partial');
    expect(dryRes.reason).toBe('behind_other_host');
    expect(existsSync(hostBIdentityPath)).toBe(false);
    expect(await f.livePages()).toEqual(afterA);

    // Plain sync on brand-new Host B (still no host.json) also stops cleanly without minting host.json or reverting A.
    const liveRes = await f.sync({}, homeB);
    expect(liveRes.status).toBe('partial');
    expect(liveRes.reason).toBe('behind_other_host');
    expect(existsSync(hostBIdentityPath)).toBe(false);
    expect(await f.livePages()).toEqual(afterA);

    // Pre-create a distinct real host.json under homeB and verify both missing-L and fetched-unmerged-L still block.
    mkdirSync(join(homeB, '.gbrain', 'persistence'), { recursive: true });
    writeFileSync(hostBIdentityPath, JSON.stringify({ version: 1, id: randomUUID() }), 'utf8');
    const missingWithHostBJson = await f.sync({}, homeB);
    expect(missingWithHostBJson.status).toBe('partial');
    expect(missingWithHostBJson.reason).toBe('behind_other_host');
    expect(await f.livePages()).toEqual(afterA);

    f.mount(HOST_A, false);
    git(f.brain, 'push', '-q', 'origin', 'HEAD');
    f.mount(HOST_B, false);
    git(f.brain, 'fetch', '-q');
    const fetchedWithHostBJson = await f.sync({}, homeB);
    expect(fetchedWithHostBJson.status).toBe('partial');
    expect(fetchedWithHostBJson.reason).toBe('behind_other_host');
    expect(await f.livePages()).toEqual(afterA);
  }), 120_000);

  test('5. Catch #3: dedicated behind_other_host reason wired across report, syncOutcome, and dream cycle (never lies git pull failed)', eachEngine(async (engine) => {
    const f = await createTwoHostFixture(engine, {
      'notes/alpha.md': noteDoc('Alpha', 'Alpha v1.'),
    });

    f.mount(HOST_A);
    await f.sync();
    writeRel(f.brain, 'notes/from-a.md', noteDoc('From A', 'Host A unpushed note.'));
    const commitL = commitAll(f.brain, 'L unpushed on host A');
    await f.sync();
    const afterA = await f.livePages();

    // Consumer helpers treat behind_other_host as failed/blocked and never claim git pull failed.
    const samplePartial = buildPartialResult({
      fromCommit: commitL,
      toCommit: commitL,
      filesImported: 0,
      pagesAffected: [],
      chunksCreated: 0,
      added: 0, modified: 0, deleted: 0, renamed: 0,
      reason: 'behind_other_host',
    });
    expect(samplePartial.status).toBe('partial');
    expect(samplePartial.reason).toBe('behind_other_host');
    expect(isFailedPartial(samplePartial)).toBe(true);
    expect(syncOutcome(samplePartial)).toBe('blocked');
    let printed = '';
    printSyncResult(samplePartial, { write: (s: string) => { printed += s; return true; } } as unknown as NodeJS.WriteStream);
    expect(printed).not.toContain('git pull failed');
    expect(printed).toContain('another host');
    expect(printed).toContain('--full');

    // Dream cycle sync phase on behind Host B reports warn + behind_other_host and never says git pull failed.
    f.mount(HOST_B);
    const cycle = await withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home }, () =>
      runCycle(engine, {
        brainDir: f.brain,
        sourceId: f.sourceId,
        phases: ['sync'],
        pull: false,
      }),
    );
    expect(cycle.status).toBe('partial');
    const syncPhase = cycle.phases.find(p => p.phase === 'sync');
    expect(syncPhase?.status).toBe('warn');
    expect(syncPhase?.details?.syncStatus).toBe('partial');
    expect(syncPhase?.details?.syncReason).toBe('behind_other_host');
    expect(syncPhase?.summary).not.toContain('git pull failed');
    expect(await f.livePages()).toEqual(afterA);
  }), 120_000);

  test('6. Catch #4: preserves all 3 positive/control paths (single-host reset, Host B ff+commit M on top of L, and explicit --full override)', eachEngine(async (engine) => {
    // Control 1: Single-host git reset --hard HEAD~1 still diffs tree-to-tree and reverts dropped commit.
    const c1 = await createTwoHostFixture(engine, {
      'notes/alpha.md': noteDoc('Alpha', 'Alpha v1.'),
    });
    c1.mount(HOST_A);
    await c1.sync();
    writeRel(c1.brain, 'notes/alpha.md', noteDoc('Alpha', 'Alpha v2 dropped.'));
    writeRel(c1.brain, 'notes/temp.md', noteDoc('Temp', 'Dropped commit note.'));
    commitAll(c1.brain, 'L to be dropped on same host');
    await c1.sync();
    expect(await c1.livePages()).toEqual({
      'notes/alpha': 'Alpha v2 dropped.',
      'notes/temp': 'Dropped commit note.',
    });
    git(c1.brain, 'reset', '--hard', 'HEAD~1');
    const resetRes = await c1.sync();
    expect(resetRes.status).toBe('synced');
    expect(await c1.livePages()).toEqual({ 'notes/alpha': 'Alpha v1.' });

    // Control 2: Host B fast-forwards to L and commits M on top of L (merge-base --is-ancestor L M is true).
    const c2 = await createTwoHostFixture(engine, {
      'notes/alpha.md': noteDoc('Alpha', 'Alpha v1.'),
    });
    c2.mount(HOST_A);
    await c2.sync();
    writeRel(c2.brain, 'notes/from-a.md', noteDoc('From A', 'Committed by host A.'));
    commitAll(c2.brain, 'L on host A');
    await c2.sync();
    git(c2.brain, 'push', '-q', 'origin', 'HEAD');

    c2.mount(HOST_B);
    git(c2.brain, 'pull', '-q', '--ff-only');
    expect((await c2.sync()).status).toBe('up_to_date');
    writeRel(c2.brain, 'notes/from-b.md', noteDoc('From B', 'Committed on top of L by host B.'));
    const commitM = commitAll(c2.brain, 'M on top of L on host B');
    const resM = await c2.sync();
    expect(resM.status).toBe('synced');
    expect(resM.toCommit).toBe(commitM);
    expect(await c2.livePages()).toEqual({
      'notes/alpha': 'Alpha v1.',
      'notes/from-a': 'Committed by host A.',
      'notes/from-b': 'Committed on top of L by host B.',
    });

    // Control 3: Explicit gbrain sync --full operator override still lets Host B's checkout win.
    const c3 = await createTwoHostFixture(engine, {
      'notes/alpha.md': noteDoc('Alpha', 'Alpha v1.'),
    });
    c3.mount(HOST_A);
    await c3.sync();
    writeRel(c3.brain, 'notes/alpha.md', noteDoc('Alpha', 'Alpha v2 from host A.'));
    commitAll(c3.brain, 'L unpushed on host A');
    await c3.sync();

    c3.mount(HOST_B);
    const fullRes = await c3.sync({ full: true });
    expect(fullRes.status).toBe('first_sync');
    expect(await c3.livePages()).toEqual({ 'notes/alpha': 'Alpha v1.' });
  }), 120_000);

  test('7. incarnation-aware readRecordedSyncerHost, fail-closed error handling, and upstream_commit preservation', eachEngine(async (engine) => {
    const f = await createTwoHostFixture(engine, {
      'notes/alpha.md': noteDoc('Alpha', 'Alpha v1.'),
    });

    f.mount(HOST_A);
    await f.sync();
    expect(await readRecordedSyncerHost(engine, f.sourceId)).toBe(HOST_A);

    writeRel(f.brain, 'notes/alpha.md', noteDoc('Alpha', 'Alpha v2.'));
    const commitL = commitAll(f.brain, 'L on host A');
    await f.sync();
    git(f.brain, 'push', '-q', 'origin', 'HEAD');
    // Stamp upstream_commit as Host A's fresh observation.
    await engine.executeRaw(
      'UPDATE sources SET upstream_commit = $2, upstream_behind = 0, upstream_checked_at = now() WHERE id = $1',
      [f.sourceId, commitL],
    );

    // Behind Host B must NOT overwrite Host A's upstream_commit observation.
    f.mount(HOST_B);
    const blocked = await f.sync();
    expect(blocked.status).toBe('partial');
    expect(blocked.reason).toBe('behind_other_host');
    const [srcAfterB] = await engine.executeRaw<{ upstream_commit: string | null; upstream_behind: number | null }>(
      'SELECT upstream_commit, upstream_behind FROM sources WHERE id = $1',
      [f.sourceId],
    );
    expect(srcAfterB?.upstream_commit).toBe(commitL);
    expect(srcAfterB?.upstream_behind).toBe(0);

    // Incarnation mismatch: a sync_notifier_sources row from a prior source incarnation is ignored.
    await engine.executeRaw('UPDATE sync_notifier_sources SET source_incarnation = $2 WHERE source_id = $1', [f.sourceId, randomUUID()]);
    expect(await readRecordedSyncerHost(engine, f.sourceId)).toBeNull();

    // Missing table (pre-v262) returns null; any other database error fails closed (rethrows).
    const missingTableExec = {
      executeRaw: async () => {
        const err = new Error('relation "sync_notifier_sources" does not exist') as Error & { code?: string };
        err.code = '42P01';
        throw err;
      },
    };
    expect(await readRecordedSyncerHost(missingTableExec, f.sourceId)).toBeNull();

    const realDbErrorExec = {
      executeRaw: async () => {
        throw new Error('connection terminated unexpectedly');
      },
    };
    await expect(readRecordedSyncerHost(realDbErrorExec, f.sourceId)).rejects.toThrow('connection terminated unexpectedly');
  }), 120_000);

  test('8. remote=true sync_brain MCP op, --include-gitignored, and delegated notifier mapping enforce behind_other_host', eachEngine(async (engine) => {
    const syncBrainOp = operations.find(o => o.name === 'sync_brain')!;
    const f = await createTwoHostFixture(engine, {
      'notes/alpha.md': noteDoc('Alpha', 'Alpha v1.'),
    });

    f.mount(HOST_A);
    await f.sync();
    writeRel(f.brain, 'notes/from-a.md', noteDoc('From A', 'From host A.'));
    writeRel(f.brain, 'notes/alpha.md', noteDoc('Alpha', 'Alpha v2 from A.'));
    const commitL = commitAll(f.brain, 'L on host A');
    await f.sync();
    const afterA = await f.livePages();

    // Host B calling sync_brain through MCP with remote=true must still hit behind_other_host.
    f.mount(HOST_B);
    const mcpCtx = {
      engine,
      config: { engine: engine.kind },
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      dryRun: false,
      remote: true,
      sourceId: f.sourceId,
    } as unknown as OperationContext;
    const mcpRes = await withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home }, () =>
      syncBrainOp.handler(mcpCtx, {
        repo: f.brain,
        source_id: f.sourceId,
        no_pull: true,
        no_embed: true,
      }),
    ) as SyncResult;
    expect(mcpRes.status).toBe('partial');
    expect(mcpRes.reason).toBe('behind_other_host');
    expect(mcpRes.fromCommit).toBe(commitL);
    expect(await f.livePages()).toEqual(afterA);

    // --include-gitignored on behind Host B is also blocked before full-sync fallback.
    const gitignoredRes = await f.sync({ includeGitignored: true });
    expect(gitignoredRes.status).toBe('partial');
    expect(gitignoredRes.reason).toBe('behind_other_host');
    expect(await f.livePages()).toEqual(afterA);

    // Delegated sync IPC -> resident notifier maps behind_other_host to blocked (never synced/retried endlessly).
    const jobStatus = delegatedStatusToJobStatus({
      ok: true,
      protocol: 2,
      state: 'done',
      sourceId: f.sourceId,
      result: toWireSyncResult(mcpRes),
    });
    expect(jobStatus).toMatchObject({
      state: 'done',
      outcome: 'blocked',
      committed: false,
      reason: 'behind_other_host',
    });
  }), 120_000);

  test('9. red-team#2: refused behind_other_host sync on default source never runs syncIdentityDecisions or deletes Host A identity decisions/links', eachEngine(async (engine) => {
    const f = await createTwoHostFixture(
      engine,
      {
        'people/alice-a.md': '---\ntitle: Alice Alpha\ntype: person\n---\n\nAlice alpha profile.\n',
        'people/alice-b.md': '---\ntitle: Alice Beta\ntype: person\n---\n\nAlice beta profile.\n',
      },
      { sourceId: 'default' },
    );

    f.mount(HOST_A);
    await f.sync();

    const members = [
      { source_id: 'default', slug: 'people/alice-a' },
      { source_id: 'default', slug: 'people/alice-b' },
    ];
    const id = decisionId(members);
    const entityId = 'ent-alice-example-13100';
    writeRel(
      f.brain,
      decisionPath(id),
      serializeDecision({
        verdict: 'same',
        members,
        group_id: null,
        entity_id: entityId,
        canonical: members[0]!,
        decided_by: 'alice-example',
        decided_at: '2026-12-21T00:00:00.000Z',
      }),
    );
    const commitL = commitAll(f.brain, 'L commits identity decision on host A');
    const resA = await f.sync();
    expect(['synced', 'up_to_date']).toContain(resA.status);
    expect(await f.lastCommit()).toBe(commitL);

    const beforeDecisions = await engine.listIdentityDecisions();
    expect(beforeDecisions.decisions.map(d => d.decision_id)).toContain(id);
    const beforeLinks = await engine.executeRaw<{ entity_id: string; established_by: string }>(
      "SELECT entity_id, established_by FROM entity_identities WHERE entity_id = $1 AND established_by = 'dedupe:confirm'",
      [entityId],
    );
    expect(beforeLinks).toHaveLength(2);

    // Host B is still at c0 without .gbrain/identity/<id>.md.
    f.mount(HOST_B);
    const resB = await f.sync();
    expect(resB.status).toBe('partial');
    expect(resB.reason).toBe('behind_other_host');
    expect(await f.lastCommit()).toBe(commitL);

    // Crucial: Host A's projected entity_identity_reviews and dedupe:confirm entity_identities MUST survive untouched.
    const afterDecisions = await engine.listIdentityDecisions();
    expect(afterDecisions.decisions.map(d => d.decision_id)).toContain(id);
    const afterLinks = await engine.executeRaw<{ entity_id: string; established_by: string }>(
      "SELECT entity_id, established_by FROM entity_identities WHERE entity_id = $1 AND established_by = 'dedupe:confirm'",
      [entityId],
    );
    expect(afterLinks).toHaveLength(2);
  }), 120_000);

  test('10. red-team#3: behind_other_host never mutates shared upstream_baseline or clears Host A upstream_rewritten alert during git pull', eachEngine(async (engine) => {
    const f = await createTwoHostFixture(engine, {
      'notes/alpha.md': noteDoc('Alpha', 'Alpha v1.'),
    });
    const syncWithPull = () =>
      withEnv(
        { GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home, GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' },
        () => performSync(engine, {
          repoPath: f.brain,
          sourceId: f.sourceId,
          noPull: false,
          noEmbed: true,
          noExtract: true,
          concurrency: 1,
        }),
      );

    // Host A syncs c1, commits c2, pushes c2, and syncs with pull enabled (records upstream_baseline = c2).
    f.mount(HOST_A);
    const c1 = git(f.brain, 'rev-parse', 'HEAD');
    await syncWithPull();
    writeRel(f.brain, 'notes/from-a.md', noteDoc('From A', 'Commit C2 on host A.'));
    const c2 = commitAll(f.brain, 'C2 on host A');
    git(f.brain, 'push', '-q', 'origin', 'HEAD');
    const resA2 = await syncWithPull();
    expect(resA2.status).toBe('synced');
    expect((await readUpstreamBaseline(engine, f.sourceId))?.sha).toBe(c2);

    // Force-push origin from C2 to C2' (descending from C1) using a separate clone.
    const rewriteClone = mkdtempSync(join(home, 'rewrite-origin-'));
    execFileSync('git', ['clone', '-q', f.origin, rewriteClone], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    git(rewriteClone, 'reset', '--hard', c1);
    writeRel(rewriteClone, 'notes/rewritten.md', noteDoc('Rewritten', 'Force-pushed commit C2 prime.'));
    const c2Prime = commitAll(rewriteClone, 'C2 prime force-pushed');
    git(rewriteClone, 'push', '-q', '--force', 'origin', 'HEAD');

    // Host A syncs with pull -> pull fails fast-forward and records upstream_rewritten (ask_user + destructive consent).
    const resARewrite = await syncWithPull();
    expect(resARewrite.status).toBe('partial');
    expect(resARewrite.reason).toBe('pull_failed');
    const divBeforeB = await readUpstreamDivergence(engine, f.sourceId);
    expect(divBeforeB?.code).toBe('upstream_rewritten');
    expect(divBeforeB?.fix.ask_user).toBe(true);
    expect(divBeforeB?.fix.consent).toEqual(['destructive']);
    expect((await readUpstreamBaseline(engine, f.sourceId))?.sha).toBe(c2);

    // Stale Host B at C1 syncs with pull -> git pull fast-forwards Host B to C2' (which does NOT contain last_commit C2).
    // Guard must fire behind_other_host AND leave shared upstream_baseline (C2) + upstream_rewritten intact!
    f.mount(HOST_B);
    const resB = await syncWithPull();
    expect(resB.status).toBe('partial');
    expect(resB.reason).toBe('behind_other_host');
    expect(git(f.brain, 'rev-parse', 'HEAD')).toBe(c2Prime);
    expect((await readUpstreamBaseline(engine, f.sourceId))?.sha).toBe(c2);
    const divAfterB = await readUpstreamDivergence(engine, f.sourceId);
    expect(divAfterB?.code).toBe('upstream_rewritten');
    expect(divAfterB?.fix.ask_user).toBe(true);
    expect(divAfterB?.fix.consent).toEqual(['destructive']);

    // Also prove pullFailed=true on stale Host B (local diverged commit) never overwrites upstream_divergence with Host B's HEAD.
    writeRel(f.brain, 'notes/local-b.md', noteDoc('Local B', 'Diverged local note on host B.'));
    commitAll(f.brain, 'Diverged local commit on host B');
    git(f.brain, 'reset', '--hard', c1);
    writeRel(f.brain, 'notes/local-b2.md', noteDoc('Local B2', 'Diverged local commit from c1.'));
    const bLocal = commitAll(f.brain, 'Diverged from c1 on host B');
    const resBFail = await syncWithPull();
    expect(resBFail.status).toBe('partial');
    expect(resBFail.reason).toBe('behind_other_host');
    const divAfterBFail = await readUpstreamDivergence(engine, f.sourceId);
    expect(divAfterBFail?.code).toBe('upstream_rewritten');
    expect(divAfterBFail?.local).not.toBe(bLocal);
    expect((await readUpstreamBaseline(engine, f.sourceId))?.sha).toBe(c2);

    // Host A's next sync MUST STILL classify upstream_rewritten (never downgraded to auto-merge upstream_diverged).
    f.mount(HOST_A);
    const resANext = await syncWithPull();
    expect(resANext.status).toBe('partial');
    expect(resANext.reason).toBe('pull_failed');
    const divAfterANext = await readUpstreamDivergence(engine, f.sourceId);
    expect(divAfterANext?.code).toBe('upstream_rewritten');
    expect(divAfterANext?.fix.ask_user).toBe(true);
    expect(divAfterANext?.fix.consent).toEqual(['destructive']);
  }), 120_000);

  test('11. p3/adversarial-native#1: behind_other_host never settles wanted markers or spawns priority -10 sync minion loops', eachEngine(async (engine) => {
    const f = await createTwoHostFixture(engine, {
      'notes/alpha.md': noteDoc('Alpha', 'Alpha v1.'),
    });

    f.mount(HOST_A);
    const c0 = git(f.brain, 'rev-parse', 'HEAD');
    await f.sync();
    writeRel(f.brain, 'notes/from-a.md', noteDoc('From A', 'Unpushed host A commit.'));
    const commitL = commitAll(f.brain, 'L unpushed on host A');
    expect((await f.sync()).status).toBe('synced');
    expect(await f.lastCommit()).toBe(commitL);

    // Behind Host B (HEAD = c0) with a due freshness marker (wanted_head = c0).
    f.mount(HOST_B);
    const freshnessMarker = await upsertMarker(engine, {
      sourceId: f.sourceId,
      intent: 'freshness',
      wantedHead: c0,
      requestedBy: 'sync_nudge',
    });

    const minionResNoPull = await withEnv(
      { GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home },
      () => makeSyncHandler(engine)({
        id: 131001,
        name: 'sync',
        data: { sourceId: f.sourceId, repoPath: f.brain, pull: false, auto_embed_backfill: false },
        signal: new AbortController().signal,
        updateProgress: async () => {},
        log: async () => {},
      } as never),
    ) as Record<string, unknown>;
    expect(minionResNoPull.status).toBe('partial');
    expect(minionResNoPull.reason).toBe('behind_other_host');
    expect(minionResNoPull.marker_follow_up).toBeUndefined();
    const queuedSyncJobs = await engine.executeRaw<{ id: number; priority: number }>(
      "SELECT id, priority FROM minion_jobs WHERE name = 'sync'",
    );
    expect(queuedSyncJobs).toHaveLength(0);
    expect((await readMarkers(engine, [f.sourceId])).map(m => [m.intent, m.generation])).toEqual([
      ['freshness', freshnessMarker.generation],
    ]);

    // Due pull marker with pull: true on behind Host B must NOT be deleted by makeSyncHandler.
    const pullMarker = await upsertMarker(engine, {
      sourceId: f.sourceId,
      intent: 'pull',
      wantedHead: null,
      requestedBy: 'webhook',
    });
    const minionResPull = await withEnv(
      { GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home, GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' },
      () => makeSyncHandler(engine)({
        id: 131002,
        name: 'sync',
        data: { sourceId: f.sourceId, repoPath: f.brain, pull: true, auto_embed_backfill: false },
        signal: new AbortController().signal,
        updateProgress: async () => {},
        log: async () => {},
      } as never),
    ) as Record<string, unknown>;
    expect(minionResPull.status).toBe('partial');
    expect(minionResPull.reason).toBe('behind_other_host');
    expect(minionResPull.marker_follow_up).toBeUndefined();
    expect((await readMarkers(engine, [f.sourceId])).map(m => [m.intent, m.generation]).sort()).toEqual([
      ['freshness', freshnessMarker.generation],
      ['pull', pullMarker.generation],
    ]);

    // Legacy delegated serve-sync lane (serve-sync-runner.ts) must also preserve wanted markers on behind_other_host.
    __resetDelegatedSyncForTests();
    try {
      const started = await withEnv(
        { GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home, GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' },
        async () => {
          const s = await startDelegatedSync(
            engine,
            { sourceId: f.sourceId, noPull: false, noEmbed: true, timeoutSeconds: 60 },
            `delegated-13100-${randomUUID()}`,
          );
          if (!s.ok) return s;
          const deadline = Date.now() + 30_000;
          while (isDelegatedSyncRunning() && Date.now() < deadline) {
            await new Promise(r => setTimeout(r, 25));
          }
          return s;
        },
      );
      expect(started.ok).toBe(true);
      if (started.ok) {
        expect(started.jobId).toBeDefined();
        const status = getDelegatedSyncStatus(started.jobId!);
        expect(status.state).toBe('done');
        expect(status.result?.status).toBe('partial');
        expect(status.result?.reason).toBe('behind_other_host');
      }
      expect((await readMarkers(engine, [f.sourceId])).map(m => [m.intent, m.generation]).sort()).toEqual([
        ['freshness', freshnessMarker.generation],
        ['pull', pullMarker.generation],
      ]);
    } finally {
      __resetDelegatedSyncForTests();
    }
  }), 120_000);

  test('12. p3/outside-voice#1: fresh --depth=1 shallow clone on Host B ahead of Host A deepens on live sync and stays fail-closed otherwise', eachEngine(async (engine) => {
    const f = await createTwoHostFixture(engine, {
      'notes/alpha.md': noteDoc('Alpha', 'Alpha v1.'),
    });

    // Host A syncs c0, commits & pushes c1, syncs c1 (last_commit = c1, syncer = HOST_A).
    f.mount(HOST_A);
    await f.sync();
    writeRel(f.brain, 'notes/from-c1.md', noteDoc('From C1', 'Commit C1 synced by host A.'));
    const c1 = commitAll(f.brain, 'C1 on host A');
    git(f.brain, 'push', '-q', 'origin', 'HEAD');
    expect((await f.sync()).status).toBe('synced');
    expect(await f.lastCommit()).toBe(c1);

    // Upstream advances to c2 (not yet synced into DB; last_commit remains c1).
    const pusher = mkdtempSync(join(home, 'pusher-13100-'));
    execFileSync('git', ['clone', '-q', f.origin, pusher], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    writeRel(pusher, 'notes/from-c2.md', noteDoc('From C2', 'Commit C2 ahead of host A bookmark.'));
    const c2 = commitAll(pusher, 'C2 pushed upstream');
    git(pusher, 'push', '-q', 'origin', 'HEAD');

    // Replace Host B checkout with a real --depth=1 shallow clone at c2 (missing c1 in shallow object store).
    f.mount(HOST_B);
    rmSync(f.brain, { recursive: true, force: true });
    execFileSync('git', ['clone', '-q', '--depth=1', `file://${f.origin}`, f.brain], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    expect(git(f.brain, 'rev-parse', '--is-shallow-repository')).toBe('true');
    expect(git(f.brain, 'rev-parse', 'HEAD')).toBe(c2);

    // 12a: --dry-run must NOT touch network or unshallow; stays fail-closed behind_other_host.
    const dryRes = await withEnv(
      { GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home, GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' },
      () => performSync(engine, { repoPath: f.brain, sourceId: f.sourceId, dryRun: true, noPull: false, noEmbed: true, noExtract: true, concurrency: 1 }),
    );
    expect(dryRes.status).toBe('partial');
    expect(dryRes.reason).toBe('behind_other_host');
    expect(git(f.brain, 'rev-parse', '--is-shallow-repository')).toBe('true');
    expect(await f.lastCommit()).toBe(c1);

    // 12b: --no-pull must NOT touch network or unshallow; stays fail-closed behind_other_host.
    const noPullRes = await f.sync({ noPull: true });
    expect(noPullRes.status).toBe('partial');
    expect(noPullRes.reason).toBe('behind_other_host');
    expect(git(f.brain, 'rev-parse', '--is-shallow-repository')).toBe('true');

    // 12c: live pull when SSRF blocks file:// (GBRAIN_GIT_ALLOW_FILE_TRANSPORT unset) stays fail-closed behind_other_host.
    const blockedFetchRes = await withEnv(
      { GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home, GBRAIN_GIT_ALLOW_FILE_TRANSPORT: undefined },
      () => performSync(engine, { repoPath: f.brain, sourceId: f.sourceId, noPull: false, noEmbed: true, noExtract: true, concurrency: 1 }),
    );
    expect(blockedFetchRes.status).toBe('partial');
    expect(blockedFetchRes.reason).toBe('behind_other_host');
    expect(git(f.brain, 'rev-parse', '--is-shallow-repository')).toBe('true');
    expect(await f.lastCommit()).toBe(c1);

    // 12d: live pull with allowed transport deepens the shallow clone, proves c1 ancestor of c2, and incrementally syncs c1..c2.
    const liveRes = await withEnv(
      { GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home, GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' },
      () => performSync(engine, { repoPath: f.brain, sourceId: f.sourceId, noPull: false, noEmbed: true, noExtract: true, concurrency: 1 }),
    );
    expect(liveRes.status).toBe('synced');
    expect(liveRes.fromCommit).toBe(c1);
    expect(liveRes.toCommit).toBe(c2);
    expect(git(f.brain, 'rev-parse', '--is-shallow-repository')).toBe('false');
    expect(await f.lastCommit()).toBe(c2);
    expect(await readRecordedSyncerHost(engine, f.sourceId)).toBe(HOST_B);
    expect(await f.livePages()).toEqual({
      'notes/alpha': 'Alpha v1.',
      'notes/from-c1': 'Commit C1 synced by host A.',
      'notes/from-c2': 'Commit C2 ahead of host A bookmark.',
    });

    // 12e: safety control — Host A commits unpushed c3 and syncs; a fresh --depth=1 Host B at c2 deepens
    // and MUST STILL refuse with behind_other_host because c3 is not in origin.
    f.mount(HOST_A);
    git(f.brain, 'pull', '-q', '--ff-only');
    writeRel(f.brain, 'notes/from-a-c3.md', noteDoc('From A C3', 'Unpushed C3 on host A.'));
    const c3 = commitAll(f.brain, 'C3 unpushed on host A');
    expect((await f.sync()).status).toBe('synced');
    expect(await f.lastCommit()).toBe(c3);

    f.mount(HOST_B);
    rmSync(f.brain, { recursive: true, force: true });
    execFileSync('git', ['clone', '-q', '--depth=1', `file://${f.origin}`, f.brain], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stillBehindRes = await withEnv(
      { GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home, GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' },
      () => performSync(engine, { repoPath: f.brain, sourceId: f.sourceId, noPull: false, noEmbed: true, noExtract: true, concurrency: 1 }),
    );
    expect(stillBehindRes.status).toBe('partial');
    expect(stillBehindRes.reason).toBe('behind_other_host');
    expect(await f.lastCommit()).toBe(c3);
    expect(await f.livePages()).toEqual({
      'notes/alpha': 'Alpha v1.',
      'notes/from-c1': 'Commit C1 synced by host A.',
      'notes/from-c2': 'Commit C2 ahead of host A bookmark.',
      'notes/from-a-c3': 'Unpushed C3 on host A.',
    });
  }), 120_000);

  test('13. p4/red-team#1: different local checkout path on Host B (cross-OS macOS/Linux) never bypasses default bookmark guard across cycle, minion, and MCP', eachEngine(async (engine) => {
    const base = mkdtempSync(join(home, 'cross-os-13100-'));
    const seed = join(base, 'seed');
    mkdirSync(seed, { recursive: true });
    writeRel(seed, 'notes/doc.md', noteDoc('Doc', 'V1 initial.'));
    writeRel(seed, 'notes/deleted-then-restored.md', noteDoc('Restored', 'Restored page.'));
    git(seed, 'init', '-q');
    const c0 = commitAll(seed, 'c0 seed');

    const origin = join(base, 'origin.git');
    execFileSync('git', ['clone', '-q', '--bare', seed, origin], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

    // Host A lives at a macOS-style path; Host B lives at a distinct Linux-style path.
    const dirA = join(base, 'Users-alice-brain');
    const dirB = join(base, 'home-bob-brain');
    execFileSync('git', ['clone', '-q', origin, dirA], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    execFileSync('git', ['clone', '-q', origin, dirB], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

    // Stale/diverged Host B checkout deletes notes/deleted-then-restored.md and edits notes/doc.md to V1.5.
    rmSync(join(dirB, 'notes/deleted-then-restored.md'));
    writeRel(dirB, 'notes/doc.md', noteDoc('Doc', 'Stale V1.5 from host B.'));
    commitAll(dirB, 'c1 stale on host B');

    await engine.executeRaw("DELETE FROM pages WHERE source_id = 'default'");
    await engine.executeRaw(
      'INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, $3) ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path, last_commit = NULL, config = EXCLUDED.config',
      ['default', dirA, '{}'],
    );
    await engine.setConfig('sync.last_commit', '');

    // Host A syncs c0, then commits & syncs c2 into default (sources['default'].last_commit = c2, syncer_host_id = HOST_A).
    setEngineHostId(engine, HOST_A);
    await withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home }, () =>
      performSync(engine, { repoPath: dirA, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 }),
    );
    writeRel(dirA, 'notes/doc.md', noteDoc('Doc', 'Host A V2 canonical.'));
    const c2 = commitAll(dirA, 'c2 canonical on host A');
    const syncA = await withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home }, () =>
      performSync(engine, { repoPath: dirA, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 }),
    );
    expect(syncA.status).toBe('synced');
    await engine.executeRaw(
      'UPDATE sources SET upstream_commit = $2, upstream_behind = 0, upstream_checked_at = now() WHERE id = $1',
      ['default', c2],
    );
    await engine.executeRaw('DELETE FROM config WHERE key = $1', ['sync.last_commit']);
    await engine.executeRaw('DELETE FROM sync_wanted_markers WHERE source_id = $1', ['default']);
    const pullMarker = await upsertMarker(engine, {
      sourceId: 'default',
      intent: 'pull',
      wantedHead: null,
      requestedBy: 'webhook',
    });

    const readDefaultPages = async () => {
      const rows = await engine.executeRaw<{ slug: string; compiled_truth: string }>(
        "SELECT slug, compiled_truth FROM pages WHERE source_id = 'default' AND deleted_at IS NULL ORDER BY slug",
      );
      return Object.fromEntries(rows.map(r => [r.slug, r.compiled_truth.trim()]));
    };
    const expectedPages = {
      'notes/deleted-then-restored': 'Restored page.',
      'notes/doc': 'Host A V2 canonical.',
    };
    expect(await readDefaultPages()).toEqual(expectedPages);

    // Switch to Host B operating on distinct path dirB (misses sources.local_path = dirA).
    setEngineHostId(engine, HOST_B);

    // 13a: runCycle with explicit sourceId='default' AND without sourceId (both with config.sync.last_commit=null).
    const cycleWithSource = await withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home }, () =>
      runCycle(engine, { brainDir: dirB, phases: ['sync'], pull: false, sourceId: 'default' }),
    );
    expect(cycleWithSource.phases.find(p => p.phase === 'sync')?.status).toBe('warn');
    expect(cycleWithSource.phases.find(p => p.phase === 'sync')?.details?.syncReason).toBe('behind_other_host');
    expect(await readDefaultPages()).toEqual(expectedPages);

    const cycleNoSource = await withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home }, () =>
      runCycle(engine, { brainDir: dirB, phases: ['sync'], pull: false }),
    );
    expect(cycleNoSource.phases.find(p => p.phase === 'sync')?.status).toBe('warn');
    expect(cycleNoSource.phases.find(p => p.phase === 'sync')?.details?.syncReason).toBe('behind_other_host');
    expect(await readDefaultPages()).toEqual(expectedPages);

    // 13b: makeSyncHandler with repoPath=dirB (no sourceId) and null config.sync.last_commit.
    const minionNull = await withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home }, () =>
      makeSyncHandler(engine)({
        id: 131013,
        name: 'sync',
        data: { repoPath: dirB, pull: false, auto_embed_backfill: false },
        signal: new AbortController().signal,
        updateProgress: async () => {},
        log: async () => {},
      } as never),
    ) as Record<string, unknown>;
    expect(minionNull.status).toBe('partial');
    expect(minionNull.reason).toBe('behind_other_host');
    expect(await readDefaultPages()).toEqual(expectedPages);

    // 13c: MCP sync_brain (remote: true) with repo=dirB and no source_id.
    const syncBrainOp = operations.find(o => o.name === 'sync_brain')!;
    const mcpCtx = {
      engine,
      config: { engine: engine.kind },
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      dryRun: false,
      remote: true,
    } as unknown as OperationContext;
    const mcpRes = await withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home }, () =>
      syncBrainOp.handler(mcpCtx, { repo: dirB, no_pull: true, no_embed: true }),
    ) as SyncResult;
    expect(mcpRes.status).toBe('partial');
    expect(mcpRes.reason).toBe('behind_other_host');
    expect(await readDefaultPages()).toEqual(expectedPages);

    // 13d: Legacy pre-v0.18 config.sync.last_commit=c0 (ancestor of Host B's c1) MUST NOT let Host B diff c0..c1 into default.
    await engine.setConfig('sync.last_commit', c0);
    const minionLegacy = await withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home }, () =>
      makeSyncHandler(engine)({
        id: 131014,
        name: 'sync',
        data: { repoPath: dirB, pull: false, auto_embed_backfill: false },
        signal: new AbortController().signal,
        updateProgress: async () => {},
        log: async () => {},
      } as never),
    ) as Record<string, unknown>;
    expect(minionLegacy.status).toBe('partial');
    expect(minionLegacy.reason).toBe('behind_other_host');
    expect(await readDefaultPages()).toEqual(expectedPages);
    const [srcRow] = await engine.executeRaw<{ last_commit: string | null; upstream_commit: string | null }>(
      "SELECT last_commit, upstream_commit FROM sources WHERE id = 'default'",
    );
    expect(srcRow?.last_commit).toBe(c2);
    expect(srcRow?.upstream_commit).toBe(c2);
    expect((await readMarkers(engine, ['default'])).map(m => [m.intent, m.generation])).toEqual([
      ['pull', pullMarker.generation],
    ]);
    await engine.executeRaw("DELETE FROM pages WHERE source_id = 'default'");
    await engine.executeRaw("DELETE FROM sync_wanted_markers WHERE source_id = 'default'");
    await engine.executeRaw('DELETE FROM config WHERE key = $1', ['sync.last_commit']);
  }), 120_000);

  test('14. p4/specialist-batched#1: pull_timeout during shallow deepen preserves Host A identity decisions, links, and upstream_commit', eachEngine(async (engine) => {
    const f = await createTwoHostFixture(
      engine,
      {
        'people/alice-a.md': '---\ntitle: Alice Alpha\ntype: person\n---\n\nAlice alpha profile.\n',
        'people/alice-b.md': '---\ntitle: Alice Beta\ntype: person\n---\n\nAlice beta profile.\n',
      },
      { sourceId: 'default' },
    );

    f.mount(HOST_A);
    await f.sync();

    const members = [
      { source_id: 'default', slug: 'people/alice-a' },
      { source_id: 'default', slug: 'people/alice-b' },
    ];
    const id = decisionId(members);
    const entityId = 'ent-alice-timeout-13100';
    writeRel(
      f.brain,
      decisionPath(id),
      serializeDecision({
        verdict: 'same',
        members,
        group_id: null,
        entity_id: entityId,
        canonical: members[0]!,
        decided_by: 'alice-example',
        decided_at: '2026-12-21T00:00:00.000Z',
      }),
    );
    const commitL = commitAll(f.brain, 'L commits identity decision on host A');
    expect(['synced', 'up_to_date']).toContain((await f.sync()).status);
    await engine.executeRaw(
      'UPDATE sources SET upstream_commit = $2, upstream_behind = 0, upstream_checked_at = now() WHERE id = $1',
      ['default', commitL],
    );

    // Replace Host B checkout with a --depth=1 shallow clone at c0, wired to a local ssh stub that
    // fails fast on call #1 (pullRepo) and hangs on call #2 (deepenShallowRepo) until cleanup pass stops it.
    f.mount(HOST_B);
    rmSync(f.brain, { recursive: true, force: true });
    execFileSync('git', ['clone', '-q', '--depth=1', `file://${f.origin}`, f.brain], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stubDir = mkdtempSync(join(home, 'deepen-timeout-stub-'));
    const callCounter = join(stubDir, 'calls');
    const deepenStarted = join(stubDir, 'deepen-started');
    const sshStub = join(stubDir, 'ssh-stub.sh');
    writeFileSync(
      sshStub,
      [
        '#!/usr/bin/env bash',
        `if [ ! -f "${callCounter}" ]; then`,
        `  echo 1 > "${callCounter}"`,
        '  echo "fatal: simulated pull failure before deepen" >&2',
        '  exit 128',
        'fi',
        `echo $$ > "${deepenStarted}"`,
        'sleep 25',
      ].join('\n') + '\n',
      'utf8',
    );
    chmodSync(sshStub, 0o755);
    git(f.brain, 'remote', 'set-url', 'origin', 'ssh://fixture.invalid/repo.git');
    git(f.brain, 'config', 'ssh.variant', 'simple');
    git(f.brain, 'config', 'core.sshCommand', sshStub);

    const realExit = process.exit;
    process.exit = (() => {}) as typeof process.exit;
    try {
      const running = withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home }, () =>
        performSync(engine, {
          repoPath: f.brain,
          sourceId: 'default',
          noPull: false,
          noEmbed: true,
          noExtract: true,
          concurrency: 1,
        }),
      );
      const deadline = Date.now() + 20_000;
      while (!existsSync(deepenStarted) && Date.now() < deadline) {
        await Bun.sleep(25);
      }
      expect(existsSync(deepenStarted)).toBe(true);
      await triggerCleanupAndExit(143);
      const res = await running;
      expect(res.status).toBe('partial');
      expect(res.reason).toBe('pull_timeout');
    } finally {
      process.exit = realExit;
      resetCleanupRegistry();
    }

    // Host A's identity decisions, dedupe:confirm links, and upstream_commit MUST survive pull_timeout untouched.
    const afterDecisions = await engine.listIdentityDecisions();
    expect(afterDecisions.decisions.map(d => d.decision_id)).toContain(id);
    const afterLinks = await engine.executeRaw<{ entity_id: string; established_by: string }>(
      "SELECT entity_id, established_by FROM entity_identities WHERE entity_id = $1 AND established_by = 'dedupe:confirm'",
      [entityId],
    );
    expect(afterLinks).toHaveLength(2);
    const [srcAfter] = await engine.executeRaw<{ last_commit: string | null; upstream_commit: string | null; upstream_behind: number | null }>(
      "SELECT last_commit, upstream_commit, upstream_behind FROM sources WHERE id = 'default'",
    );
    expect(srcAfter?.last_commit).toBe(commitL);
    expect(srcAfter?.upstream_commit).toBe(commitL);
    expect(srcAfter?.upstream_behind).toBe(0);
  }), 120_000);
});
