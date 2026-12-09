/** A1's remaining storage contracts: populated state, owner semantics and generation-CAS readback. */
import { expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { publishSegmentedPage, segmentText } from '../helpers/page-body-fixtures.ts';

const { parityTest } = parityArms(testBackends());
const page = (title: string) => ({ type: 'note' as const, title, compiled_truth: `${title} body`, timeline: '' });
async function served<T>(body: () => Promise<T>): Promise<T> {
  try { return await body(); } catch (cause) { throw new Error('A1 storage success contract failed', { cause }); }
}

parityTest('A1S1 schema ownership serves a populated owner and rejects a real SQL non-owner',
  { methods: ['ownsSchemaTables'] }, async (engine, backend) => served(async () => {
    await engine.putPage('owner/control', page('Owner control'));
    expect(await engine.ownsSchemaTables()).toBe(true);
    expect((await engine.getPage('owner/control'))?.compiled_truth).toBe('Owner control body');
    if (backend !== 'rust') {
      // Real SQL role, not a stubbed pg_has_role answer. Rust owns its KV store; it has no SQL role model.
      const role = `a1_nonowner_${randomUUID().replaceAll('-', '')}`;
      await engine.executeRaw(`CREATE ROLE ${role} NOLOGIN`);
      try {
        await engine.transaction(async tx => {
          await tx.executeRaw(`SET LOCAL ROLE ${role}`);
          expect(await tx.ownsSchemaTables()).toBe(false);
        });
      } finally { await engine.executeRaw(`DROP ROLE ${role}`); }
      expect(await engine.ownsSchemaTables()).toBe(true);
    } else {
      expect(await engine.transaction(tx => tx.ownsSchemaTables())).toBe(true);
    }
    return { owner: true, retained: (await engine.getPage('owner/control'))?.slug };
  }));

parityTest('A1S2 source state preserves identity, paths, config, archival and transaction share reads',
  { methods: ['readSourceState'] }, async (engine, backend) => served(async () => {
    await createSource(engine, backend, 'state-work', { kind: 'shared', nested: { keep: 7 }, enabled: true }, '/vaults/state-work');
    await createSource(engine, backend, 'state-other', { marker: 'other' });
    const state = await engine.readSourceState('state-work');
    expect(state).not.toBeNull();
    expect(state!.incarnation).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(state).toMatchObject({ archived: false, local_path: '/vaults/state-work', config: { kind: 'shared', nested: { keep: 7 }, enabled: true } });
    expect(await engine.transaction(tx => tx.readSourceState('state-work', { lock: 'share' }))).toEqual(state);
    expect(await engine.readSourceState('state-missing')).toBeNull();
    expect(await engine.transaction(tx => tx.readSourceState('state-missing', { lock: 'share' }))).toBeNull();
    expect(await engine.updateSourceConfig('state-work', { enabled: false, added: ['a', 'b'] })).toBe(true);
    await engine.archiveSource('state-work', 24);
    const archived = await engine.readSourceState('state-work');
    expect(archived).toEqual({ ...state!, archived: true, config: { ...state!.config, enabled: false, added: ['a', 'b'], federated: false } });
    expect(await engine.readSourceState('state-other')).toMatchObject({ archived: false, local_path: null, config: { marker: 'other' } });
    // Incarnations are generated independently; compare their stability within each arm, never raw across arms.
    return { ...archived!, incarnation: 'stable-uuid', other: (await engine.readSourceState('state-other'))!.config };
  }));

parityTest('A1S3 segment derivations commit exact outputs only at the live segmented generation',
  { methods: ['storeSegmentDerivationsIfLive'] }, async engine => served(async () => {
    const published = await publishSegmentedPage(engine, 'derive/live', [segmentText('# Derive\nfirst\n'), segmentText('## Next\nsecond\n')]);
    const other = await publishSegmentedPage(engine, 'derive/other', [segmentText('# Other\nuntouched\n')]);
    const inline = await engine.putPage('derive/inline', page('Inline'));
    const row = (pipeline: string, occurrence: number, output: unknown, version = 2) => ({ pipeline, occurrence_id: occurrence,
      pipeline_version: version, segment_sha256: 'ab'.repeat(32), context_hash: 'cd'.repeat(32), output });
    const rows = [row('links', published.occurrences[0]!, { links: ['target'] }), row('mentions', published.occurrences[1]!, { mentions: 3 })];
    const snapshot = async () => (await engine.readSegmentDerivations(published.pageId)).map(r => ({ kind: r.kind,
      occurrence: published.occurrences.indexOf(r.occurrenceId), version: r.version, state: r.state,
      segment: Buffer.from(r.segmentSha256).toString('hex'), context: Buffer.from(r.contextHash).toString('hex'), output: r.output, receipt: r.receipt }));
    expect(await engine.storeSegmentDerivationsIfLive(published.pageId, 99, rows)).toBe(0);
    expect(await engine.storeSegmentDerivationsIfLive(inline.id, 1, rows)).toBe(0);
    expect(await engine.storeSegmentDerivationsIfLive(2_000_000_000, 1, rows)).toBe(0);
    expect(await snapshot()).toEqual([]);
    expect(await engine.storeSegmentDerivationsIfLive(published.pageId, 1, rows)).toBe(2);
    expect(await snapshot()).toEqual([
      { kind: 'links', occurrence: 0, version: 2, state: 'done', segment: 'ab'.repeat(32), context: 'cd'.repeat(32), output: { links: ['target'] }, receipt: null },
      { kind: 'mentions', occurrence: 1, version: 2, state: 'done', segment: 'ab'.repeat(32), context: 'cd'.repeat(32), output: { mentions: 3 }, receipt: null },
    ]);
    expect(await engine.storeSegmentDerivationsIfLive(published.pageId, 1, [row('links', published.occurrences[0]!, { links: ['updated'] }, 3)])).toBe(1);
    const after = await snapshot();
    expect(after[0]).toMatchObject({ version: 3, output: { links: ['updated'] } });
    expect(after[1]).toEqual({ kind: 'mentions', occurrence: 1, version: 2, state: 'done', segment: 'ab'.repeat(32), context: 'cd'.repeat(32), output: { mentions: 3 }, receipt: null });
    expect(await engine.storeSegmentDerivationsIfLive(published.pageId, 2, rows)).toBe(0);
    expect(await engine.storeSegmentDerivationsIfLive(published.pageId, 1, [])).toBe(0);
    expect(await snapshot()).toEqual(after);
    expect(await engine.readSegmentDerivations(other.pageId)).toEqual([]);
    expect(await engine.readSegmentDerivations(inline.id)).toEqual([]);
    await engine.softDeletePage('derive/live');
    expect(await engine.storeSegmentDerivationsIfLive(published.pageId, 1, [row('links', published.occurrences[0]!, { links: ['must-not-write'] }, 4)])).toBe(0);
    expect(await snapshot()).toEqual(after);
    return after;
  }));
