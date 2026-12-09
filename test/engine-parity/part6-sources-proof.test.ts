/**
 * Populated source-row parity proof for the 6a sources capability batch.
 *
 * SQL-only persistence relations are seeded through the same backend fixture boundary as createSource. The Rust native
 * source fixture can seed its documented last_sync_at and shared-skill records; an observable mismatch remains a failing
 * parity result rather than an assumed divergence.
 */
import { describe, expect } from 'bun:test';
import { runSources } from '../../src/commands/sources.ts';
import { RustEngine } from '../../src/core/rust-engine.ts';
import { initGuestSource } from '../../src/core/guests/sources.ts';
import { archiveSource, createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { seedHostBinding, seedSourceBinding, seedWorktree } from './persistence-fixtures.ts';

const { parityTest } = parityArms(testBackends());

const PACK = {
  packId: 'source-proof-pack',
  revision: '11111111-2222-4333-8444-555555555555',
  headRevision: '22222222-2222-4333-8444-555555555555',
};

const note = (title: string, sourcePath?: string) => ({ type: 'note' as const, title, compiled_truth: `${title} body`, timeline: '',
  ...(sourcePath === undefined ? {} : { source_path: sourcePath }) });

async function setSynopsisMode(engine: Parameters<typeof createSource>[0], backend: Parameters<typeof createSource>[1], sourceId: string): Promise<void> {
  if (backend === 'rust') {
    await (engine as RustEngine).openStore('part6 source mode fixture').brain.setSourceContextualMode(sourceId, 'per_chunk_synopsis');
    return;
  }
  await engine.executeRaw("UPDATE sources SET contextual_retrieval_mode = 'per_chunk_synopsis' WHERE id = $1", [sourceId]);
}

const sourceView = (row: { id: string; local_path?: string | null; last_commit?: string | null; managed?: unknown; root?: string | null }) => ({
  id: row.id,
  ...(row.local_path === undefined ? {} : { local_path: row.local_path }),
  ...(row.last_commit === undefined ? {} : { last_commit: row.last_commit }),
  ...(row.managed === undefined ? {} : { managed: row.managed }),
  ...(row.root === undefined ? {} : { root: row.root }),
});

async function createHistoricalSource(engine: Parameters<typeof createSource>[0], backend: Parameters<typeof createSource>[1], id: string, lastSyncAt: string): Promise<void> {
  if (backend === 'rust') {
    await (engine as RustEngine).openStore('part6-sources-proof stale fixture').brain.upsertSource({ id, name: id, config: {}, last_sync_at: lastSyncAt });
    return;
  }
  await createSource(engine, backend, id);
  await engine.executeRaw('UPDATE sources SET last_sync_at=$2::timestamptz WHERE id=$1', [id, lastSyncAt]);
}

async function createAdoptedPack(engine: Parameters<typeof createSource>[0], backend: Parameters<typeof createSource>[1], sourceId: string): Promise<void> {
  const incarnation = (engine instanceof RustEngine ? await engine.openStore('source incarnation fixture').brain.readSourceState(sourceId) : await engine.readSourceState(sourceId))?.incarnation;
  if (!incarnation) throw new Error(`fixture source ${sourceId} has no incarnation`);
  if (backend === 'rust') {
    const brain = (engine as RustEngine).openStore('part6-sources-proof shared skill fixture').brain;
    await brain.activateSharedSkillPublication(false);
    await brain.writeSharedSkillPack({ sourceId, incarnation, packId: PACK.packId, revision: PACK.revision, manifest: {}, manifestHash: 'source-proof-hash' });
    await brain.writeSharedSkillRevision({ sourceId, incarnation, packId: PACK.packId, name: 'source-proof', revision: PACK.headRevision,
      metadata: {}, files: [], deleted: false, policyEpoch: '33333333-2222-4333-8444-555555555555', requestId: '44444444-2222-4333-8444-555555555555' });
    return;
  }
  await engine.transaction(async tx => {
    await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol','2',true),set_config('gbrain.writer_quiesced','true',true),set_config('gbrain.topology_change','on',true),set_config('gbrain.write_sources',$1,true)", [JSON.stringify([sourceId])]);
    await tx.executeRaw('UPDATE persistence_brain SET enabled=true,skill_bundles_enabled=true,writer_protocol_floor=2 WHERE singleton=1');
    await tx.executeRaw("INSERT INTO shared_skill_packs(source_id,source_incarnation,pack_id,revision,manifest,manifest_hash) VALUES ($1,$2::uuid,$3,$4::uuid,'{}'::jsonb,$5)", [sourceId, incarnation, PACK.packId, PACK.revision, 'source-proof-hash']);
    await tx.executeRaw("INSERT INTO shared_skill_revisions(source_id,source_incarnation,pack_id,name,revision,metadata,files,deleted,policy_epoch,request_id) VALUES ($1,$2::uuid,$3,'source-proof',$4::uuid,'{}'::jsonb,'[]'::jsonb,false,$5::uuid,$6::uuid)", [sourceId, incarnation, PACK.packId, PACK.headRevision, '33333333-2222-4333-8444-555555555555', '44444444-2222-4333-8444-555555555555']);
    await tx.executeRaw("INSERT INTO shared_skill_heads(source_id,source_incarnation,pack_id,name,revision,metadata,deleted,policy_epoch) VALUES ($1,$2::uuid,$3,'source-proof',$4::uuid,'{}'::jsonb,false,$5::uuid)", [sourceId, incarnation, PACK.packId, PACK.headRevision, '33333333-2222-4333-8444-555555555555']);
  });
}

describe('Part 6a sources capability proof', () => {
  parityTest(
    'doctor source rows keep a typed guest row, a config-only guest, live checkout roots, and an isolated pending roster after archiving another populated source',
    { methods: ['listGuestSourceRows', 'listCheckoutRoots', 'listPendingRoster'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'guest-config', { guest: true, label: 'fixture' });
      await createSource(engine, backend, 'guest-row');
      if (engine instanceof RustEngine) {
        await engine.openStore('guest row fixture').brain.upsertGuestSource('guest-row', ['writer-a', 'writer-z'], 'external_untrusted');
        await engine.updateSourceConfig('guest-row', { guest: true, federated: true, trust_ceiling: 'external_untrusted' });
      }
      else await initGuestSource(engine, 'guest-row', ['writer-z', 'writer-a']);
      await createSource(engine, backend, 'repo-live', { role: 'checkout' }, '/srv/parity/live');
      await createSource(engine, backend, 'repo-archived', { role: 'checkout' }, '/srv/parity/archived');
      await archiveSource(engine, backend, 'repo-archived');

      const guests = await engine.listGuestSourceRows();
      const roots = await engine.listCheckoutRoots(null);
      const all = await engine.listPendingRoster(null, null);
      const scoped = await engine.listPendingRoster(['repo-live'], null);
      const absent = await engine.listPendingRoster(['missing'], null);

      expect(guests.map((row) => ({ id: row.id, local_path: row.local_path, writers: row.writers, ceiling: row.ceiling })))
        .toEqual([
          { id: 'guest-config', local_path: null, writers: null, ceiling: null },
          { id: 'guest-row', local_path: null, writers: ['writer-a', 'writer-z'], ceiling: 'external_untrusted' },
        ]);
      expect(roots.map((row) => ({ root: row.root, source_id: row.source_id })).sort((a, b) => a.root.localeCompare(b.root)))
        .toEqual([{ root: '/srv/parity/live', source_id: 'repo-live' }]);
      expect(all.map(sourceView)).toEqual([{ id: 'repo-live', last_commit: null, managed: false, root: '/srv/parity/live' }]);
      expect(scoped.map(sourceView)).toEqual(all.map(sourceView));
      expect(absent).toEqual([]);
      return { guests, roots: roots.map((row) => ({ root: row.root, source_id: row.source_id })), all: all.map(sourceView), scoped: scoped.map(sourceView), absent };
    },
  );

  parityTest(
    'default source file counts distinguish file-backed live pages, unbacked live pages, and a deleted file-backed page',
    { methods: ['countDefaultSourceFiles'] },
    async (engine) => {
      const before = await engine.countDefaultSourceFiles();
      await engine.putPage('notes/file-backed', note('File backed', 'notes/file-backed.md'));
      await engine.putPage('notes/database-only', note('Database only'));
      await engine.putPage('notes/deleted-file', note('Deleted file', 'notes/deleted-file.md'));
      await engine.softDeletePage('notes/deleted-file');
      const after = await engine.countDefaultSourceFiles();
      expect({ before, after }).toEqual({ before: { live: 0, file_backed: 0 }, after: { live: 2, file_backed: 1 } });
      return { before, after };
    },
  );

  parityTest(
    'adopted skill-pack source enumeration includes a current-incarnation live head and excludes an ordinary populated source',
    { methods: ['listAdoptedSkillPackSourceIds'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'skill-candidate', { role: 'content' }, '/srv/parity/skills');
      await engine.putPage('skills/example', note('Skill candidate'), { sourceId: 'skill-candidate' });
      await createSource(engine, backend, 'adopted-pack', { role: 'content' }, '/srv/parity/adopted');
      await createAdoptedPack(engine, backend, 'adopted-pack');
      const ids = await engine.listAdoptedSkillPackSourceIds();
      expect(ids).toEqual(['adopted-pack']);
      return { ordinarySource: 'skill-candidate', ids };
    },
  );

  parityTest(
    'trust claim targets classify claimed, ordinary, connector, and archived source rows without widening a named scope',
    { methods: ['listTrustClaimTargets'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'claimed', { trust_claimed_at: '2026-01-01T00:00:00.000Z', trust_tier: 'operator_curated' });
      await createSource(engine, backend, 'ordinary', { trust_tier: 'operator_curated' });
      await createSource(engine, backend, 'connector', { kind: 'google', trust_claimed_at: '2026-01-01T00:00:00.000Z', trust_tier: 'operator_curated' });
      await createSource(engine, backend, 'archived-claimed', { trust_claimed_at: '2026-01-01T00:00:00.000Z', trust_tier: 'operator_curated' });
      await archiveSource(engine, backend, 'archived-claimed');
      const owned = await engine.listTrustClaimTargets('owned');
      const named = await engine.listTrustClaimTargets('named', ['connector', 'missing', 'claimed']);
      const claimed = await engine.listTrustClaimTargets('claimed');
      expect(owned.map((row) => `${row.id}:${row.claimed}`).sort()).toEqual([
        'archived-claimed:true', 'claimed:true', 'default:false', 'ordinary:false',
      ]);
      expect(named).toEqual([{ id: 'claimed', claimed: true }]);
      expect(claimed.map((row) => row.id)).toEqual(['archived-claimed', 'claimed']);
      return { owned: [...owned].sort((a, b) => a.id.localeCompare(b.id)), named, claimed };
    },
  );

  parityTest(
    'source controls distinguish the sole default source, a stale historic source, fresh rows, and a persisted upstream observation',
    { methods: ['readDoctorSources', 'writeSourceUpstreamObservation'] },
    async (engine, backend) => {
      expect(await engine.readSoleSourceId()).toBe('default');
      await createSource(engine, backend, 'sync-target', { remote_url: 'https://example.invalid/repo.git' }, '/srv/parity/sync-target');
      expect(await engine.readSoleSourceId()).toBeNull();
      await createHistoricalSource(engine, backend, 'stale-target', '2000-01-01T00:00:00.000Z');
      await engine.markSourceSynced('sync-target');
      await engine.lockAllSourceRows('share');
      await engine.lockAllSourceRows('update');
      await engine.writeSourceUpstreamObservation('sync-target', { checkedAt: '2026-02-03T04:05:06.000Z', commit: 'upstream-a', behind: 2 });
      await engine.writeSourceUpstreamObservation('missing-source', { checkedAt: '2026-02-03T04:05:06.000Z', commit: 'must-not-create', behind: null });
      const freshness = await engine.readDoctorSources('freshness', { sourceIds: ['sync-target'] });
      const stale = await engine.listStaleSyncSourceIds();
      const sole = await engine.readSoleSourceId();
      const target = await engine.getSource('sync-target');
      const missing = await engine.getSource('missing-source');
      expect(stale).toEqual(['stale-target']);
      expect(sole).toBeNull();
      expect(target?.id).toBe('sync-target');
      expect(missing).toBeNull();
      expect(freshness).toHaveLength(1);
      expect(freshness[0]).toMatchObject({ id: 'sync-target', upstream_commit: 'upstream-a', upstream_behind: 2 });
      expect(new Date(freshness[0]!.upstream_checked_at!).toISOString()).toBe('2026-02-03T04:05:06.000Z');
      return { stale, sole, target: target ? { id: target.id, local_path: target.local_path, config: target.config } : null, freshness: freshness.map(({ last_sync_at, ...row }) => ({ ...row, synced: last_sync_at !== null })), missing };
    },
  );
});

parityTest('checkout roots include only the requested host bindings, preserve null source identity, and deduplicate paths', {
  methods: ['listCheckoutRoots'],
}, async (engine, backend) => {
  const hostA = '22222222-2222-4222-8222-222222222222';
  const hostB = '33333333-3333-4333-8333-333333333333';
  await createSource(engine, backend, 'repo-live', {}, '/fixture/shared');
  await createSource(engine, backend, 'repo-archived', {}, '/fixture/archive-only');
  await archiveSource(engine, backend, 'repo-archived');
  const first = await seedWorktree(engine, hostA);
  await seedHostBinding(engine, first, hostA, '/fixture/shared');
  await seedHostBinding(engine, first, hostB, '/fixture/foreign');
  await seedSourceBinding(engine, 'repo-live', (engine instanceof RustEngine ? await engine.openStore('source incarnation fixture').brain.readSourceState('repo-live') : await engine.readSourceState('repo-live'))!.incarnation, first);
  await seedHostBinding(engine, await seedWorktree(engine, hostA), hostA, '/fixture/shared');
  await seedHostBinding(engine, await seedWorktree(engine, hostA), hostA, '/fixture/host-only');
  const view = (rows: Array<{ root: string; source_id: string | null }>) => rows
    .map(row => `${row.root}|${row.source_id ?? '<host>'}`).sort();
  const none = view(await engine.listCheckoutRoots(null));
  const a = view(await engine.listCheckoutRoots(hostA));
  const b = view(await engine.listCheckoutRoots(hostB));
  const missing = view(await engine.listCheckoutRoots('44444444-4444-4444-8444-444444444444'));
  expect(none).toEqual(['/fixture/shared|repo-live']);
  expect(a).toEqual(['/fixture/host-only|<host>', '/fixture/shared|<host>', '/fixture/shared|repo-live']);
  expect(b).toEqual(['/fixture/foreign|<host>', '/fixture/shared|repo-live']);
  expect(missing).toEqual(none);
  return { none, a, b, missing };
});

parityTest('pending roster reads committed sync anchors and host roots for live bound pathless sources', {
  methods: ['advanceSourceCommit', 'listPendingRoster'],
}, async (engine, backend) => {
  const host = '018f9b7d-23a4-7c8d-8e1f-123456789abc';
  await createSource(engine, backend, 'bound-source');
  await createSource(engine, backend, 'other-source', {}, '/fixture/other');
  const worktree = await seedWorktree(engine, host);
  await seedHostBinding(engine, worktree, host, '/fixture/managed');
  await seedSourceBinding(engine, 'bound-source', (engine instanceof RustEngine ? await engine.openStore('source incarnation fixture').brain.readSourceState('bound-source') : await engine.readSourceState('bound-source'))!.incarnation, worktree);
  await engine.advanceSourceCommit('bound-source', 'anchor-one');
  const rows = await engine.listPendingRoster(['bound-source'], host);
  expect(rows.map(sourceView)).toEqual([{ id: 'bound-source', last_commit: 'anchor-one', managed: true, root: '/fixture/managed' }]);
  const noHost = await engine.listPendingRoster(['bound-source'], null);
  const invalidHost = await engine.listPendingRoster(['bound-source'], 'not-a-uuid');
  const uppercaseHost = await engine.listPendingRoster(['bound-source'], host.toUpperCase());
  expect(noHost.map(sourceView)).toEqual([{ id: 'bound-source', last_commit: 'anchor-one', managed: true, root: null }]);
  expect(invalidHost.map(sourceView)).toEqual(noHost.map(sourceView));
  expect(uppercaseHost.map(sourceView)).toEqual(noHost.map(sourceView));
  return { rows: rows.map(sourceView), noHost: noHost.map(sourceView), invalidHost: invalidHost.map(sourceView), uppercaseHost: uppercaseHost.map(sourceView) };
});

parityTest('doctor source projections retain sync anchors, source modes, all-source drift rows, and SQL missing-source validation', {
  methods: ['advanceSourceCommit', 'readDoctorSources'],
}, async (engine, backend) => {
  await createSource(engine, backend, 'doctor-live', { canonical: 'git', strategy: 'detached' }, '/fixture/doctor-live');
  await createSource(engine, backend, 'doctor-archived', {}, '/fixture/doctor-archived');
  await archiveSource(engine, backend, 'doctor-archived');
  await engine.advanceSourceCommit('doctor-live', 'commit-123', '2026-12-01T02:03:04.567Z');
  await setSynopsisMode(engine, backend, 'doctor-live');

  const freshness = await engine.readDoctorSources('freshness', { sourceIds: ['doctor-live'] });
  const strict = await engine.readDoctorSources('strict_git');
  const detached = await engine.readDoctorSources('detached', { sourceId: 'doctor-live' });
  const synopsis = await engine.readDoctorSources('synopsis_ids');
  const driftAll = await engine.readDoctorSources('drift_roster');
  const driftNamed = await engine.readDoctorSources('drift_roster', { sourceIds: ['doctor-archived'] });
  const needsSourceId = await Promise.all(['storage_shelf', 'brain_writer_by_id', 'shared_skills_view', 'detached'].map(async variant => {
    try { await engine.readDoctorSources(variant as 'storage_shelf'); return null; }
    catch (error) { return error instanceof Error ? error.message : String(error); }
  }));

  expect(freshness.map(row => ({ ...row, last_sync_at: row.last_sync_at?.toISOString(), newest_content_at: row.newest_content_at?.toISOString() })))
    .toEqual([{ id: 'doctor-live', name: 'doctor-live', local_path: '/fixture/doctor-live', last_sync_at: expect.any(String), last_commit: 'commit-123', chunker_version: null, newest_content_at: '2026-12-01T02:03:04.567Z', config: { canonical: 'git', strategy: 'detached' }, upstream_checked_at: null, upstream_commit: null, upstream_behind: null }]);
  expect(strict).toEqual([{ id: 'doctor-live', local_path: '/fixture/doctor-live', last_commit: 'commit-123' }]);
  expect(detached).toEqual([{ local_path: '/fixture/doctor-live', strategy: 'detached', last_commit: 'commit-123' }]);
  expect(synopsis).toEqual([{ id: 'doctor-live' }]);
  expect(driftAll).toEqual([{ id: 'default', local_path: null }, { id: 'doctor-archived', local_path: '/fixture/doctor-archived' }, { id: 'doctor-live', local_path: '/fixture/doctor-live' }]);
  expect(driftNamed).toEqual([{ id: 'doctor-archived', local_path: '/fixture/doctor-archived' }]);
  expect(needsSourceId).toEqual([
    'readDoctorSources: storage_shelf needs a sourceId',
    'readDoctorSources: brain_writer_by_id needs a sourceId',
    'readDoctorSources: shared_skills_view needs a sourceId',
    'readDoctorSources: detached needs a sourceId',
  ]);
  return {
    freshness: freshness.map(({ last_sync_at, ...row }) => ({ ...row, synced: last_sync_at !== null, newest_content_at: row.newest_content_at?.toISOString() })),
    strict, detached, synopsis, driftAll, driftNamed, needsSourceId,
  };
});

parityTest('sole-source and stale-source reads distinguish populated fresh and historical sources without the Part 5 freshness reader', {
  methods: ['readSoleSourceId', 'listStaleSyncSourceIds', 'lockAllSourceRows'],
}, async (engine, backend) => {
  expect(await engine.readSoleSourceId()).toBe('default');
  await createSource(engine, backend, 'fresh-source');
  await engine.markSourceSynced('fresh-source');
  await createHistoricalSource(engine, backend, 'old-source', '2000-01-01T00:00:00.000Z');
  await engine.transaction(async tx => {
    await tx.lockAllSourceRows('share');
    expect(await tx.readSoleSourceId()).toBeNull();
  });
  await engine.transaction(async tx => { await tx.lockAllSourceRows('update'); });
  const sole = await engine.readSoleSourceId();
  const stale = await engine.listStaleSyncSourceIds();
  expect(sole).toBeNull();
  expect(stale).toEqual(['old-source']);
  return { sole, stale };
});

parityTest('source rename changes only the display name, preserves identity and pages, and ignores unknown IDs', {
  methods: ['renameSource'],
}, async (engine, backend) => {
  await createSource(engine, backend, 'rename-target', { retained: true }, '/fixture/rename');
  await createSource(engine, backend, 'rename-other');
  await engine.putPage('rename/page', note('Unchanged page'), { sourceId: 'rename-target' });
  const before = await engine.getSource('rename-target');
  expect(await engine.renameSource('rename-target', "Display 'name' → renamed")).toBe(true);
  expect(await engine.renameSource('missing-source', 'Must not exist')).toBe(false);
  const after = await engine.getSource('rename-target');
  expect(after).toEqual({ ...before!, name: "Display 'name' → renamed" });
  expect((await engine.getSource('rename-other'))?.name).toBe('rename-other');
  expect(await engine.getSource('missing-source')).toBeNull();
  expect((await engine.getPage('rename/page', { sourceId: 'rename-target' }))?.title).toBe('Unchanged page');
  return { id: after!.id, name: after!.name, config: after!.config, local_path: after!.local_path };
});

parityTest('sources rename CLI preserves exact output and reaches typed members on every engine', {
  methods: ['getSource', 'renameSource'],
}, async (engine, backend) => {
  await createSource(engine, backend, 'rename-cli');
  const output: string[] = [];
  const log = console.log;
  try {
    console.log = (...args: unknown[]) => { output.push(args.join(' ')); };
    await runSources(engine, ['rename', 'rename-cli', 'New display']);
  } finally { console.log = log; }
  expect(output).toEqual(['Renamed source "rename-cli" display: rename-cli → New display (id is immutable).']);
  expect((await engine.getSource('rename-cli'))?.name).toBe('New display');
  return output;
});
