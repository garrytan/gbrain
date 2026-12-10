/**
 * Contract: the named-sync routing reads answer the same on every engine. Two sources hold the same slug; a quarantine
 * marker, a writer claim, reason-purge tombstones and a local path in one never show in the other. A source that does
 * not exist answers the empty value of each read.
 */
import { expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { createSource, parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const page = (title: string, extra: Record<string, unknown> = {}) => ({ type: 'note' as const, title, compiled_truth: `${title} body`, ...extra });

async function writeTombstones(engine: BrainEngine, backend: ParityBackend, sourceId: string, pairs: Array<[string, string]>): Promise<void> {
  if (backend === 'rust') {
    await (engine as RustEngine).openStore('readReasonPurgeTombstones').brain.writeReasonPurgeTombstones(sourceId, pairs.map(([commit_sha, path]) => ({ commit_sha, path })));
    return;
  }
  for (const [commit, path] of pairs) await engine.executeRaw('INSERT INTO reason_purge_tombstones(source_id, commit_sha, path) VALUES ($1,$2,$3)', [sourceId, commit, path]);
}

parityTest(
  'the same slug in two sources keeps its quarantine marker and local path apart',
  { methods: ['listQuarantinedSlugs', 'readSourceLocalPath'], timeout: 60_000 },
  async (engine, backend) => {
    await createSource(engine, backend, 'acme-example', {}, '/srv/acme-example');
    await createSource(engine, backend, 'acme2', {});
    await engine.putPage('notes/shared', page('Shared', { frontmatter: { quarantine: { reason: 'fixture' } } }), { sourceId: 'acme-example' });
    await engine.putPage('notes/shared', page('Shared'), { sourceId: 'acme2' });
    await engine.putPage('notes/other', page('Other'), { sourceId: 'acme-example' });
    await engine.putPage('notes/second', page('Second', { frontmatter: { quarantine: true } }), { sourceId: 'acme2' });
    const result = {
      acme: await engine.listQuarantinedSlugs('acme-example'),
      acme2: await engine.listQuarantinedSlugs('acme2'),
      missing: await engine.listQuarantinedSlugs('nobody-example'),
      acmePath: await engine.readSourceLocalPath('acme-example'),
      acme2Path: await engine.readSourceLocalPath('acme2'),
      missingPath: await engine.readSourceLocalPath('nobody-example'),
    };
    expect(result).toEqual({
      acme: ['notes/shared'], acme2: ['notes/second'], missing: [],
      acmePath: '/srv/acme-example', acme2Path: null, missingPath: null,
    });
    return result;
  },
);

parityTest(
  'reason-purge tombstones list by commit then path, filter by pair and stay inside their source',
  { methods: ['readReasonPurgeTombstones'], timeout: 60_000 },
  async (engine, backend) => {
    await createSource(engine, backend, 'acme-example', {});
    await createSource(engine, backend, 'acme2', {});
    await writeTombstones(engine, backend, 'acme-example', [['b2', 'notes/z.md'], ['a1', 'notes/y.md'], ['a1', 'notes/x.md']]);
    await writeTombstones(engine, backend, 'acme2', [['a1', 'notes/x.md']]);
    const result = {
      all: await engine.readReasonPurgeTombstones('acme-example'),
      pair: await engine.readReasonPurgeTombstones('acme-example', { commit_sha: 'a1', path: 'notes/y.md' }),
      absentPair: await engine.readReasonPurgeTombstones('acme-example', { commit_sha: 'a1', path: 'notes/none.md' }),
      other: await engine.readReasonPurgeTombstones('acme2'),
      missing: await engine.readReasonPurgeTombstones('nobody-example'),
    };
    expect(result).toEqual({
      all: [{ commit_sha: 'a1', path: 'notes/x.md' }, { commit_sha: 'a1', path: 'notes/y.md' }, { commit_sha: 'b2', path: 'notes/z.md' }],
      pair: [{ commit_sha: 'a1', path: 'notes/y.md' }],
      absentPair: [],
      other: [{ commit_sha: 'a1', path: 'notes/x.md' }],
      missing: [],
    });
    return result;
  },
);

/** Fixture: bind a source's current incarnation to a new worktree, as a writer claim records it (the claim itself needs raw SQL the Rust engine refuses). */
async function bindSource(engine: BrainEngine, backend: ParityBackend, sourceId: string): Promise<void> {
  const incarnation = (await engine.readSyncDispatchRow(sourceId))!.incarnation!;
  const worktreeId = randomUUID();
  if (backend === 'rust') {
    const { brain } = (engine as RustEngine).openStore('isSourceClaimed');
    await brain.insertWorktree({ id: worktreeId, ownerHostId: null });
    await brain.insertSourceBinding({ sourceId, incarnation, worktreeId, relativePath: '', topologyGeneration: 1 });
    return;
  }
  await engine.executeRaw('INSERT INTO persistence_worktrees(id) VALUES ($1::uuid)', [worktreeId]);
  await engine.executeRaw('INSERT INTO persistence_source_bindings(source_id, source_incarnation, worktree_id) VALUES ($1, $2::uuid, $3::uuid)', [sourceId, incarnation, worktreeId]);
}

parityTest(
  'a writer claim marks only its own source and the routing row reports it',
  { methods: ['isSourceClaimed', 'readSyncDispatchRow'], timeout: 60_000 },
  async (engine, backend) => {
    await createSource(engine, backend, 'acme-example', { canonical: 'git' }, '/srv/acme-example');
    await createSource(engine, backend, 'acme2', {});
    const row = async (id: string) => {
      const r = await engine.readSyncDispatchRow(id);
      return r && { id: r.id, archived: r.archived, local_path: r.local_path, claimed: r.claimed, company_receipt: r.company_receipt, hasIncarnation: typeof r.incarnation === 'string', config: r.config };
    };
    const before = { claimed: await engine.isSourceClaimed('acme-example'), row: await row('acme-example') };
    await bindSource(engine, backend, 'acme-example');
    const after = {
      acme: await engine.isSourceClaimed('acme-example'), acme2: await engine.isSourceClaimed('acme2'), missing: await engine.isSourceClaimed('nobody-example'),
      acmeRow: await row('acme-example'), acme2Row: await row('acme2'), missingRow: await row('nobody-example'),
    };
    expect(before.claimed).toBe(false);
    expect(before.row?.claimed).toBe(false);
    expect(after.acme).toBe(true);
    expect(after.acme2).toBe(false);
    expect(after.missing).toBe(false);
    expect(after.acmeRow?.claimed).toBe(true);
    expect(after.acme2Row?.claimed).toBe(false);
    expect(after.missingRow?.id ?? null).toBeNull();
    return { before, after };
  },
);
