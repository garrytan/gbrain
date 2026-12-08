/**
 * Proposed scratch-only direct parity cases for five shared read members.
 * Derived from owned contracts in engine-members/governance.ts, list-reads.ts,
 * ledgers.ts and engine-sql/{trust-withdrawals,list-reads,belief-purge-ledger}.ts.
 * Not a partition: no original assertions are removed or renamed.
 */
import { describe, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { rustAccessBrain } from './rust-arm.ts';

const { parityTest } = parityArms(testBackends());
const page = (title: string, body = title, timeline = '') => ({ type: 'note' as const, title, compiled_truth: body, timeline });
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
type BeliefRow = Parameters<BrainEngine['insertBeliefEvents']>[0][number];
const event = (sourceId: string, incarnation: string, n: number, key: string): BeliefRow => ({
  event_key: String(n).padStart(64, '0'),
  source_id: sourceId, source_incarnation: incarnation, page_lifetime: null, slug: 'notes/known',
  subject_kind: 'fact', subject_key: key, event_type: 'assert', origin: 'live', trust_tier: 'operator_curated',
  writer_tier: null, tier_basis: 'row', visibility: 'private',
  publication_id: 'a2000000-0000-4000-8000-000000000001', ord: n,
  source_time: null, valid_from: null, valid_until: null, value: JSON.stringify({ fact: key }), value_hash: null,
  prior_hash: null, state_hash: 'fixture-state', cause: '{}', claim_fp: null, purged: false, redacted_fields: null,
});

// Real fixture mutation only: the early Rust typed writer adapter is not installed until 8.5.
// Reuse the existing raw fixture handle, exactly as createSource seeds native state.
async function seedWithdrawal(engine: BrainEngine, backend: Parameters<typeof createSource>[1], sourceId: string, claim: string, subject: string): Promise<void> {
  if (backend === 'rust') {
    await rustAccessBrain(engine).insertFactWithdrawal(sourceId, 'private', claim, subject, null);
    return;
  }
  await engine.executeRaw(
    `INSERT INTO fact_withdrawals(source_id,visibility,subject,fact_hash,withdrawn_at)
      VALUES ($1,'private',$3,gbrain_fact_fingerprint($2),now()) ON CONFLICT DO NOTHING`,
    [sourceId, claim, subject],
  );
}

describe('shared direct belief reads', () => {
  parityTest('covering fact withdrawal changes only the matching source visibility and entity scope', { methods: ['hasCoveringFactWithdrawal'] }, async (engine, backend) => {
    await createSource(engine, backend, 'withdrawal-other');
    const claim = 'Alpha claim';
    const fp = hash('alpha claim');
    const covered = (sourceId: string, visibility: 'private' | 'world', entity: string) => engine.hasCoveringFactWithdrawal(sourceId, visibility, fp, claim, entity);
    expect(await covered('default', 'private', 'notes/a')).toBe(false);
    await seedWithdrawal(engine, backend, 'withdrawal-other', claim, '*');
    expect(await covered('default', 'private', 'notes/a')).toBe(false);
    expect(await covered('withdrawal-other', 'private', 'notes/a')).toBe(true);
    await seedWithdrawal(engine, backend, 'default', claim, 'notes/a');
    expect(await covered('default', 'private', 'notes/a')).toBe(true);
    expect(await covered('default', 'private', 'notes/b')).toBe(false);
    expect(await covered('default', 'private', '*')).toBe(false);
    expect(await covered('default', 'world', 'notes/a')).toBe(false);
    expect(await engine.hasCoveringFactWithdrawal('default', 'private', hash('different claim'), 'Different claim', 'notes/a')).toBe(false);
    await seedWithdrawal(engine, backend, 'default', claim, '*');
    const afterGlobal = await Promise.all(['notes/a', 'notes/b', '*'].map(entity => covered('default', 'private', entity)));
    expect(afterGlobal).toEqual([true, true, true]);
    expect(await covered('default', 'world', 'notes/b')).toBe(false);
    return { afterGlobal };
  });

  parityTest('chain anchor rows preserve source ownership byte order and live filtering after deletion', { methods: ['putPage', 'resolveChainAnchorRows', 'softDeletePage'] }, async (engine, backend) => {
    const slug = 'notes/anchor';
    const ids = ['ab', 'a0', 'a-z'];
    for (const sourceId of ids) {
      await createSource(engine, backend, sourceId);
      await engine.putPage(slug, page(`anchor ${sourceId}`), { sourceId });
    }
    await engine.putPage('notes/not-the-anchor', page('unrelated'), { sourceId: 'a0' });
    const rows = await engine.resolveChainAnchorRows(slug, {});
    expect(rows.map(row => row.source_id)).toEqual(['a-z', 'a0', 'ab']);
    expect(rows.every(row => Number.isInteger(row.id) && row.id > 0)).toBe(true);
    expect(new Set(rows.map(row => row.id)).size).toBe(3);
    const scoped = await engine.resolveChainAnchorRows(slug, { sourceIds: ['ab', 'a-z'] });
    expect(scoped.map(row => row.source_id)).toEqual(['a-z', 'ab']);
    expect(await engine.resolveChainAnchorRows(slug, { sourceIds: [] })).toEqual([]);
    expect(await engine.resolveChainAnchorRows(slug, { sourceId: 'a0', sourceIds: [] })).toEqual([]);
    expect(await engine.resolveChainAnchorRows('notes/missing', {})).toEqual([]);
    expect(await engine.softDeletePage(slug, { sourceId: 'a0' })).toEqual({ slug });
    const after = await engine.resolveChainAnchorRows(slug, {});
    expect(after).toEqual(rows.filter(row => row.source_id !== 'a0'));
    expect(await engine.resolveChainAnchorRows(slug, { sourceId: 'a0' })).toEqual([]);
    return { before: rows.map(row => row.source_id), after: after.map(row => row.source_id) };
  });

  parityTest('known belief subjects are source scoped distinct sorted and updated by inserted events', { methods: ['readLedgerSource', 'insertBeliefEvents', 'listKnownBeliefSubjectKeys'] }, async (engine, backend) => {
    await createSource(engine, backend, 'known-other');
    const current = await engine.readLedgerSource('default');
    const other = await engine.readLedgerSource('known-other');
    expect(current).not.toBeNull();
    expect(other).not.toBeNull();
    const keys = ['fact:z', 'fact:a', 'fact:z', 'fact:missing'];
    expect(await engine.listKnownBeliefSubjectKeys('default', keys)).toEqual([]);
    expect(await engine.insertBeliefEvents([
      event('default', current!.incarnation, 1, 'fact:z'),
      event('known-other', other!.incarnation, 2, 'fact:a'),
      event('default', current!.incarnation, 3, 'fact:z'),
    ])).toBe(3);
    expect(await engine.listKnownBeliefSubjectKeys('default', [])).toEqual([]);
    expect(await engine.listKnownBeliefSubjectKeys('default', keys)).toEqual(['fact:z']);
    expect(await engine.listKnownBeliefSubjectKeys('known-other', keys)).toEqual(['fact:a']);
    expect(await engine.insertBeliefEvents([event('default', current!.incarnation, 4, 'fact:a')])).toBe(1);
    const after = await engine.listKnownBeliefSubjectKeys('default', keys);
    expect(after).toEqual(['fact:a', 'fact:z']);
    expect(await engine.listKnownBeliefSubjectKeys('known-other', keys)).toEqual(['fact:a']);
    expect(await engine.listKnownBeliefSubjectKeys('default', ['fact:missing'])).toEqual([]);
    return after;
  });

  parityTest('page purge live claim inventory unions fence-page facts and owned page takes but excludes entity-only facts', { methods: ['putPage', 'insertFacts', 'addTakesBatch', 'listPagePurgeLiveClaims'] }, async (engine, backend) => {
    await createSource(engine, backend, 'claims-other');
    const slug = 'notes/claims';
    const home = await engine.putPage(slug, page('home'));
    const peerSlug = 'notes/peer';
    const peer = await engine.putPage(peerSlug, page('peer'));
    const foreign = await engine.putPage(slug, page('foreign'), { sourceId: 'claims-other' });
    const foreignPeer = await engine.putPage(peerSlug, page('foreign peer'), { sourceId: 'claims-other' });
    expect(new Set([home.id, peer.id, foreign.id, foreignPeer.id]).size).toBe(4);
    const inventory = async () => {
      const rows = await engine.listPagePurgeLiveClaims('default', slug, home.id);
      expect(rows.every(row => row.fp === hash(row.claim))).toBe(true);
      return rows.map(row => row.claim).sort();
    };
    expect(await inventory()).toEqual([]);
    const facts = await engine.insertFacts([
      { fact: 'entity claim', entity_slug: slug, source_markdown_slug: 'notes/peer', row_num: 1, source: 'parity:claim-fixture' },
      { fact: 'fence claim', entity_slug: 'notes/peer', source_markdown_slug: slug, row_num: 1, source: 'parity:claim-fixture' },
      { fact: 'unrelated claim', entity_slug: 'notes/peer', source_markdown_slug: 'notes/peer', row_num: 2, source: 'parity:claim-fixture' },
    ], { source_id: 'default' });
    expect(facts.inserted).toBe(3);
    expect((await engine.insertFacts([{ fact: 'foreign claim', entity_slug: slug, source_markdown_slug: slug, row_num: 1, source: 'parity:claim-fixture' }], { source_id: 'claims-other' })).inserted).toBe(1);
    expect(await engine.addTakesBatch([
      { page_id: home.id, row_num: 1, holder: 'tester', kind: 'opinion', claim: 'owned take', since_date: '2024-01-01', weight: 0.5 },
      { page_id: peer.id, row_num: 1, holder: 'tester', kind: 'opinion', claim: 'peer take', since_date: '2024-01-01', weight: 0.5 },
      { page_id: foreign.id, row_num: 1, holder: 'tester', kind: 'opinion', claim: 'foreign take', since_date: '2024-01-01', weight: 0.5 },
    ])).toBe(3);
    // Entity linkage alone is not the fence-page ownership contract.
    expect(await inventory()).toEqual(['fence claim', 'owned take']);
    // Every supplied global page id belongs to the named source and fence page.
    expect((await engine.listPagePurgeLiveClaims('default', peerSlug, peer.id)).map(row => row.claim).sort()).toEqual(['entity claim', 'peer take', 'unrelated claim']);
    // Same slug in another source has neither these source-scoped facts nor page-owned takes.
    expect(await engine.listPagePurgeLiveClaims('claims-other', peerSlug, foreignPeer.id)).toEqual([]);
    expect((await engine.listPagePurgeLiveClaims('claims-other', slug, foreign.id)).map(row => row.claim).sort()).toEqual(['foreign claim', 'foreign take']);
    expect(await engine.listPagePurgeLiveClaims('default', 'notes/missing', -1)).toEqual([]);
    expect((await engine.insertFacts([{ fact: 'entity claim', entity_slug: slug, source_markdown_slug: slug, row_num: 2, source: 'parity:claim-fixture' }], { source_id: 'default' })).inserted).toBe(1);
    expect(await engine.addTakesBatch([{ page_id: home.id, row_num: 2, holder: 'tester', kind: 'opinion', claim: 'second take', since_date: '2024-01-02', weight: 0.5 }])).toBe(1);
    const after = await inventory();
    expect(after).toEqual(['entity claim', 'fence claim', 'owned take', 'second take']);
    return after;
  });

  parityTest('page version fence bodies isolate page identity and advance an exclusive id cursor', { methods: ['putPage', 'createVersion', 'listPageVersionFenceBodies'] }, async (engine, backend) => {
    await createSource(engine, backend, 'versions-other');
    const slug = 'notes/version-claims';
    const body1 = 'first body';
    const timeline1 = 'first timeline claim';
    const home = await engine.putPage(slug, page('home', body1, timeline1));
    await engine.putPage(slug, page('foreign', 'foreign body', 'foreign timeline'), { sourceId: 'versions-other' });
    expect(await engine.listPageVersionFenceBodies(home.id, 0)).toEqual([]);
    const first = await engine.createVersion(slug);
    const foreign = await engine.createVersion(slug, { sourceId: 'versions-other' });
    expect(foreign.id).not.toBe(first.id);
    const before = await engine.listPageVersionFenceBodies(home.id, 0);
    expect(before).toEqual([{ id: first.id, compiled_truth: body1, timeline: timeline1 }]);
    expect(await engine.listPageVersionFenceBodies(home.id, first.id)).toEqual([]);
    await engine.putPage(slug, page('home updated', 'second body', 'second timeline'), { force: true });
    const second = await engine.createVersion(slug);
    expect(second.id).toBeGreaterThan(first.id);
    const after = await engine.listPageVersionFenceBodies(home.id, 0);
    expect(after).toEqual([...before, { id: second.id, compiled_truth: 'second body', timeline: 'second timeline' }]);
    expect(await engine.listPageVersionFenceBodies(home.id, first.id)).toEqual([after[1]]);
    expect(await engine.listPageVersionFenceBodies(home.id, second.id)).toEqual([]);
    expect(await engine.listPageVersionFenceBodies(-1, 0)).toEqual([]);
    // Live changes are not retroactively substituted for either saved snapshot.
    expect(after[0]).toEqual(before[0]);
    return after.map(({ compiled_truth, timeline }) => ({ compiled_truth, timeline }));
  });
});
