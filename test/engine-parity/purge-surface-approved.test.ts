/** Populated part 7.3 approved expiry, version reason and source restore contracts. */
import { describe, expect } from 'bun:test';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms, createSource } from './harness.ts';

const { parityTest } = parityArms(testBackends());
const PAGE = 'notes/purge-surface';
const note = { type: 'note' as const, title: 'Purge example', compiled_truth: 'Before.', timeline: '' };

describe('engine parity: part 7.3 approved purge surface', () => {
  parityTest('approved expiry locks and expires only active positioned ids in the approved source', {
    methods: ['listActivePositionedFactIds', 'lockApprovedFacts', 'expireApprovedFacts'],
  }, async engine => {
    await engine.putPage(PAGE, note);
    const { ids } = await engine.insertFacts([{ fact: 'Approved example.', source: 'chat', source_markdown_slug: PAGE, row_num: 1 }], { source_id: 'default' });
    const id = ids[0]!;
    expect(await engine.listActivePositionedFactIds([id, -1])).toEqual([id]);
    await engine.transaction(async tx => {
      await tx.lockApprovedFacts('another-source', [id]);
      expect(await tx.expireApprovedFacts('another-source', [id])).toEqual([]);
    });
    const expired = await engine.transaction(async tx => {
      await tx.lockApprovedFacts('default', [id]);
      return tx.expireApprovedFacts('default', [id, -1]);
    });
    expect(expired).toEqual([id]);
    expect(await engine.listActivePositionedFactIds([id])).toEqual([]);
    expect(await engine.expireApprovedFacts('default', [id])).toEqual([]);
    const fact = await engine.readFactForForget(id);
    expect(fact?.row_num).toBeNull();
    expect(fact?.expired_at).not.toBeNull();
    return { expired: expired.length, positioned: false };
  });

  parityTest('version reason replacement compares both source and expected old text', {
    methods: ['listVersionsByChangeReason', 'replaceVersionChangeReasons'],
  }, async engine => {
    await engine.putPage(PAGE, note);
    await engine.createVersion(PAGE, { sourceId: 'default' });
    const page = await engine.readPageSnapshot(PAGE, { sourceId: 'default' });
    const pageId = page!.page.id;
    expect(await engine.stampVersionChangeReason({ pageId, afterVersionId: 0, reason: 'purged-example-reason' })).toBeGreaterThan(0);
    const rows = await engine.listVersionsByChangeReason('default', ['purged-example-reason']);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]).toMatchObject({ slug: PAGE, reason: 'purged-example-reason' });
    expect(await engine.replaceVersionChangeReasons('another-source', rows, 'redacted-example')).toEqual([]);
    expect(await engine.replaceVersionChangeReasons('default', rows.map(row => ({ id: row.id, reason: 'stale-example' })), 'redacted-example')).toEqual([]);
    const replaced = await engine.replaceVersionChangeReasons('default', rows, 'redacted-example');
    expect(replaced).toEqual(rows.map(row => row.id));
    expect(await engine.listVersionsByChangeReason('default', ['purged-example-reason'])).toEqual([]);
    const after = await engine.listVersionsByChangeReason('default', ['redacted-example']);
    expect(after.map(row => row.reason)).toEqual(rows.map(() => 'redacted-example'));
    return after.map(row => ({ slug: row.slug, reason: row.reason }));
  });

  parityTest('source restoration is conditional and preserves an explicit federation choice', {
    methods: ['restoreArchivedSource'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'restore-example');
    expect(await engine.restoreArchivedSource('restore-example', true)).toBe(false);
    expect(await engine.archiveSource('restore-example', 24)).not.toBeNull();
    expect(await engine.restoreArchivedSource('restore-example', true)).toBe(true);
    expect(await engine.restoreArchivedSource('restore-example', false)).toBe(false);
    expect(await engine.restoreArchivedSource('missing-example', false)).toBe(false);
    expect((await engine.listArchivedSourceRows()).some(row => row.id === 'restore-example')).toBe(false);
    return { restored: true, archived: false };
  });
});
