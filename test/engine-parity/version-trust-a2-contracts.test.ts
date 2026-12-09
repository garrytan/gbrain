/**
 * A2 direct trust/version/history/attribution reader contracts.
 * Populated typed-writer fixtures; source/private/deleted/missing boundaries are intentional.
 * These are metadata readers, not a remote privacy admission test: private rows named by id remain visible.
 * No historical privacy operation or raw SQL fixture path is used. Copy into test/engine-parity.
 * Ids are mapped to fixture names only after identity assertions; no dates are discarded.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { createSource, parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());
const MISSING = 2_000_000_000;
const WRITER = '00000000-0000-4000-8000-000000000011';
const ARCHIVER = '00000000-0000-4000-8000-000000000012';
const NO_REQUEST = '00000000-0000-4000-8000-000000000099';
const grant = { sourceIds: ['default', 'other'], operations: null, scopes: ['read', 'write'], slugPrefixes: null };

type Tier = 'operator_curated' | 'agent_written' | 'external_untrusted' | 'tool_observed';
async function trusted<T>(engine: BrainEngine, tier: Tier, body: (tx: BrainEngine) => Promise<T>, actor = WRITER) {
  return engine.transaction(async tx => {
    await tx.applyTransactionSettings(
      ['gbrain.write_trust_tier', 'gbrain.write_origin', 'gbrain.write_principal_kind', 'gbrain.write_principal_id'],
      [tier, JSON.stringify({ channel: `fixture:${tier}` }), 'local_cli', actor]);
    return body(tx);
  });
}
async function put(engine: BrainEngine, slug: string, tier: Tier, sourceId = 'default', frontmatter = {}, type = 'note') {
  return trusted(engine, tier, tx => tx.putPage(slug, {
    type, title: `${sourceId}:${slug}:${tier}`, compiled_truth: `${tier} body`, timeline: '', frontmatter,
  }, { sourceId }));
}
async function pages(engine: BrainEngine, backend: ParityBackend) {
  await createSource(engine, backend, 'other', { precedence: 'record' });
  const shared = await put(engine, 'notes/shared', 'operator_curated');
  const privatePage = await put(engine, 'notes/private', 'agent_written', 'default', { visibility: 'private' });
  const gone = await put(engine, 'notes/gone', 'external_untrusted');
  const other = await put(engine, 'notes/shared', 'tool_observed', 'other', { marker: 'other' }, 'person');
  await trusted(engine, 'external_untrusted', tx => tx.softDeletePage('notes/gone', { sourceId: 'default' }));
  return { shared, privatePage, gone, other };
}
function named<T extends { id: number | string }>(rows: T[], refs: Record<string, { id: number | string }>) {
  const names = new Map(Object.entries(refs).map(([name, row]) => [Number(row.id), name]));
  return rows.map(({ id, ...row }) => {
    expect(names.has(Number(id))).toBe(true);
    return { name: names.get(Number(id))!, ...row };
  }).sort((a, b) => a.name.localeCompare(b.name));
}
async function history(engine: BrainEngine, backend: ParityBackend) {
  await createSource(engine, backend, 'other');
  await engine.insertLocalWriterRow({ id: WRITER, lane: 'cli', credentialHash: 'writer-fixture', grant });
  await engine.insertLocalWriterRow({ id: ARCHIVER, lane: 'stdio', credentialHash: 'archiver-fixture', grant });
  const page = await put(engine, 'notes/history', 'operator_curated');
  const first = await trusted(engine, 'agent_written', tx => tx.createVersion('notes/history'), ARCHIVER);
  await put(engine, 'notes/history', 'agent_written', 'default', {}, 'chat');
  const second = await trusted(engine, 'external_untrusted', tx => tx.createVersion('notes/history'), ARCHIVER);
  await put(engine, 'notes/history', 'external_untrusted', 'default', {}, 'person');
  const other = await put(engine, 'notes/history', 'tool_observed', 'other', { visibility: 'private' });
  const privateVersion = await trusted(engine, 'agent_written', tx => tx.createVersion('notes/history', { sourceId: 'other' }), ARCHIVER);
  return { page, other, first, second, privateVersion };
}

// Every declaration below names a reader actually called on every arm. Writer/helper coverage is not claimed.
describe('engine parity: A2 version and trust reader contracts', () => {
  parityTest('listVersionTrustTiers returns stored snapshot tiers and opt-in origins, including another source private snapshot',
    { methods: ['listVersionTrustTiers'] }, async (engine, backend) => {
      const { first, second, privateVersion } = await history(engine, backend);
      const refs = { first, second, privateVersion };
      const ids = [second.id, first.id, privateVersion.id, first.id, MISSING];
      const plain = named(await engine.listVersionTrustTiers(ids), refs);
      const origin = named(await engine.listVersionTrustTiers(ids, { writeOrigin: true }), refs);
      expect(plain).toEqual([
        { name: 'first', trust_tier: 'operator_curated' },
        { name: 'privateVersion', trust_tier: 'tool_observed' },
        { name: 'second', trust_tier: 'agent_written' },
      ]);
      expect(origin).toEqual(plain.map(r => ({ ...r, write_origin: { channel: `fixture:${r.trust_tier}` } })));
      expect(await engine.listVersionTrustTiers([], { writeOrigin: true })).toEqual([]);
      return { plain, origin };
    });

  parityTest('listVersionReasonWriters selects the next snapshot writer type and tier, falling back to the live page',
    { methods: ['listVersionReasonWriters'] }, async (engine, backend) => {
      const { first, second, privateVersion } = await history(engine, backend);
      const rows = named(await engine.listVersionReasonWriters([second.id, first.id, privateVersion.id, first.id, MISSING]),
        { first, second, privateVersion });
      expect(rows).toEqual([
        { name: 'first', type: 'chat', tier: 'agent_written' },
        { name: 'privateVersion', type: 'note', tier: 'tool_observed' },
        { name: 'second', type: 'person', tier: 'external_untrusted' },
      ]);
      expect(await engine.listVersionReasonWriters([])).toEqual([]);
      return rows;
    });

  parityTest('listPageQuoteTiers distinguishes id lookup including deleted/private from live slug lookup in explicit sources',
    { methods: ['listPageQuoteTiers'] }, async (engine, backend) => {
      const refs = await pages(engine, backend);
      const ids = Object.values(refs).map(p => p.id);
      const all = named(await engine.listPageQuoteTiers({ ids: [...ids, ids[0]!, MISSING] }), refs);
      expect(all).toEqual([
        { name: 'gone', type: 'note', trust_tier: 'external_untrusted' },
        { name: 'other', type: 'person', trust_tier: 'tool_observed' },
        { name: 'privatePage', type: 'note', trust_tier: 'agent_written' },
        { name: 'shared', type: 'note', trust_tier: 'operator_curated' },
      ]);
      const source = named(await engine.listPageQuoteTiers({ slug: 'notes/shared', sourceIds: ['other'] }), refs);
      expect(source).toEqual([all.find(r => r.name === 'other')!]);
      expect(await engine.listPageQuoteTiers({ slug: 'notes/gone', sourceIds: ['default'] })).toEqual([]);
      expect(await engine.listPageQuoteTiers({ slug: 'notes/shared', sourceIds: ['missing'] })).toEqual([]);
      expect(await engine.listPageQuoteTiers({ slug: 'notes/shared', sourceIds: [] })).toEqual([]);
      expect(await engine.listPageQuoteTiers({ ids: [] })).toEqual([]);
      return { all, source };
    });

  parityTest('readPageTrustRows retains exact identity and byId, scopes keys, and requires includeDeleted for deleted keys',
    { methods: ['readPageTrustRows'] }, async (engine, backend) => {
      const refs = await pages(engine, backend);
      const ids = Object.values(refs).map(p => p.id);
      const all = named(await engine.readPageTrustRows({ ids: [...ids, ids[0]!, MISSING] }), refs);
      expect(all.map(r => [r.name, r.source_id, r.slug, r.trust_tier, r.byId, r.guest, r.flagged, r.precedence])).toEqual([
        ['gone', 'default', 'notes/gone', 'external_untrusted', true, false, false, 'curated'],
        ['other', 'other', 'notes/shared', 'tool_observed', true, false, false, 'record'],
        ['privatePage', 'default', 'notes/private', 'agent_written', true, false, false, 'curated'],
        ['shared', 'default', 'notes/shared', 'operator_curated', true, false, false, 'curated'],
      ]);
      expect(all.map(r => r.write_origin)).toEqual(all.map(r => ({ channel: `fixture:${r.trust_tier}` })));
      const keys = [{ source_id: 'default', slug: 'notes/gone' }, { source_id: 'other', slug: 'notes/shared' },
        { source_id: 'default', slug: 'notes/private' }, { source_id: 'missing', slug: 'notes/shared' }];
      const liveKeys = named(await engine.readPageTrustRows({ keys }), refs);
      const deletedKeys = named(await engine.readPageTrustRows({ keys, includeDeleted: true }), refs);
      expect(liveKeys.map(r => [r.name, r.byId])).toEqual([['other', false], ['privatePage', false]]);
      expect(deletedKeys.map(r => [r.name, r.byId])).toEqual([['gone', false], ['other', false], ['privatePage', false]]);
      expect(await engine.readPageTrustRows({})).toEqual([]);
      return { all, liveKeys, deletedKeys };
    });

  parityTest('readRowTrustRows returns populated timeline and private take stamps by id across source boundaries',
    { methods: ['readRowTrustRows'] }, async (engine, backend) => {
      const refs = await pages(engine, backend);
      await trusted(engine, 'agent_written', tx => tx.addTimelineEntry('notes/private', { date: '2026-01-02', summary: 'private timeline' }));
      await trusted(engine, 'tool_observed', tx => tx.addTimelineEntry('notes/shared', { date: '2026-01-03', summary: 'other timeline' }, { sourceId: 'other' }));
      const timeline = [
        ...(await engine.getTimeline('notes/private', { sourceId: 'default' })),
        ...(await engine.getTimeline('notes/shared', { sourceId: 'other' })),
      ];
      const timelineRefs = Object.fromEntries(timeline.map(r => [r.summary, r]));
      const rows = named(await engine.readRowTrustRows({ table: 'timeline_entries', ids: [...timeline.map(r => r.id), MISSING] }), timelineRefs);
      expect(rows).toEqual([
        { name: 'other timeline', trust_tier: 'tool_observed', write_origin: { channel: 'fixture:tool_observed' }, flagged: false, contested: null, precedence: null },
        { name: 'private timeline', trust_tier: 'agent_written', write_origin: { channel: 'fixture:agent_written' }, flagged: false, contested: null, precedence: null },
      ]);
      await trusted(engine, 'operator_curated', tx => tx.addTakesBatch([{ page_id: refs.privatePage.id, row_num: 1, claim: 'private take', kind: 'belief', holder: 'world' }]));
      const takes = await engine.listTakes({ page_id: refs.privatePage.id });
      expect(takes).toHaveLength(1);
      const takeRows = named(await engine.readRowTrustRows({ table: 'takes', ids: [takes[0]!.id, takes[0]!.id, MISSING] }), { take: takes[0]! });
      expect(takeRows).toEqual([{ name: 'take', trust_tier: 'operator_curated', write_origin: { channel: 'fixture:operator_curated' }, flagged: false, contested: null, precedence: null }]);
      expect(await engine.readRowTrustRows({ table: 'facts', ids: [] })).toEqual([]);
      expect(await engine.readRowTrustRows({ table: 'takes', ids: [] })).toEqual([]);
      expect(await engine.readRowTrustRows({ table: 'timeline_entries', ids: [] })).toEqual([]);
      return { rows, takeRows };
    });

  parityTest('readPagesForVersionHistory hydrates private and deleted page metadata without substituting same-slug sources',
    { methods: ['readPagesForVersionHistory'] }, async (engine, backend) => {
      const refs = await pages(engine, backend);
      const rows = named(await engine.readPagesForVersionHistory([...Object.values(refs).map(p => p.id), refs.other.id, MISSING]), refs);
      expect(rows).toEqual([
        { name: 'gone', slug: 'notes/gone', source_id: 'default', frontmatter: {} },
        { name: 'other', slug: 'notes/shared', source_id: 'other', frontmatter: { marker: 'other' } },
        { name: 'privatePage', slug: 'notes/private', source_id: 'default', frontmatter: { visibility: 'private' } },
        { name: 'shared', slug: 'notes/shared', source_id: 'default', frontmatter: {} },
      ]);
      expect(await engine.readPagesForVersionHistory([])).toEqual([]);
      return rows;
    });

  parityTest('readVersionHistoryPageRows applies source precedence only to live slug matches while explicit ids retain deleted rows',
    { methods: ['readVersionHistoryPageRows'] }, async (engine, backend) => {
      const refs = await pages(engine, backend);
      const all = named(await engine.readVersionHistoryPageRows({ ids: [refs.gone.id, refs.privatePage.id, MISSING], slug: 'notes/shared' }), refs);
      expect(all).toEqual([
        { name: 'gone', source_id: 'default', deleted: true }, { name: 'other', source_id: 'other', deleted: false },
        { name: 'privatePage', source_id: 'default', deleted: false }, { name: 'shared', source_id: 'default', deleted: false },
      ]);
      const scope = named(await engine.readVersionHistoryPageRows({ ids: [refs.gone.id], slug: 'notes/shared', sourceId: 'default', sourceIds: ['other'] }), refs);
      expect(scope).toEqual([{ name: 'gone', source_id: 'default', deleted: true }, { name: 'other', source_id: 'other', deleted: false }]);
      const fallback = named(await engine.readVersionHistoryPageRows({ ids: [], slug: 'notes/shared', sourceId: 'default', sourceIds: [] }), refs);
      expect(fallback).toEqual([{ name: 'shared', source_id: 'default', deleted: false }]);
      expect(await engine.readVersionHistoryPageRows({ ids: [], slug: 'notes/gone', sourceId: 'default' })).toEqual([]);
      expect(await engine.readVersionHistoryPageRows({ ids: [MISSING], slug: 'missing' })).toEqual([]);
      return { all, scope, fallback };
    });

  parityTest('readWriteAttributionNames resolves typed-written clients tokens and revoked writers; unknown request ids have no name',
    { methods: ['readWriteAttributionNames'] }, async engine => {
      await engine.insertLocalWriterRow({ id: WRITER, lane: 'cli', credentialHash: 'name-writer-fixture', grant });
      await engine.revokeLocalWriterRow(WRITER);
      await engine.insertOauthClient({ client_id: 'fixture-client', client_name: 'Fixture client' });
      const token = await engine.insertAccessToken({ name: 'Fixture token', token_hash: 'version-name-token-fixture', scopes: ['read'],
        permissions: {}, source_grant: 'default', source_id: null, federated_read: null, allowed_operations: null, takes_holders: null });
      await engine.revokeAccessToken(token.id);
      const rows = await engine.readWriteAttributionNames({ requestIds: [NO_REQUEST], oauthClientIds: ['fixture-client', 'missing', 'fixture-client'],
        legacyTokenIds: [token.id, 'missing', token.id], localWriterIds: [WRITER, 'missing', WRITER] });
      expect(rows).toEqual({ requests: [], clients: [{ id: 'fixture-client', name: 'Fixture client' }],
        tokens: [{ id: token.id, name: 'Fixture token' }], writers: [{ id: WRITER, lane: 'cli' }] });
      expect(await engine.readWriteAttributionNames({ requestIds: [], oauthClientIds: [], legacyTokenIds: [], localWriterIds: [] }))
        .toEqual({ requests: [], clients: [], tokens: [], writers: [] });
      return { ...rows, tokens: rows.tokens.map(r => ({ ...r, id: 'fixture-token' })) };
    });

  parityTest('readVersionAttributions retains snapshot author and distinct archiver for private cross-source versions',
    { methods: ['readVersionAttributions'] }, async (engine, backend) => {
      const { first, second, privateVersion, page, other } = await history(engine, backend);
      const refs = { first, second, privateVersion };
      const rows = named(await engine.readVersionAttributions([
        { id: second.id, page_id: page.id }, { id: first.id, page_id: page.id },
        { id: privateVersion.id, page_id: other.id }, { id: first.id, page_id: page.id }, { id: MISSING, page_id: page.id },
      ]), refs);
      expect(rows).toEqual([
        ['first', 'operator_curated'], ['privateVersion', 'tool_observed'], ['second', 'agent_written'],
      ].map(([name, trust_tier]) => ({ name, trust_tier, w_req: null, w_kind: 'local_cli', w_id: WRITER,
        a_req: null, a_kind: 'local_cli', a_id: ARCHIVER })));
      expect(await engine.readVersionAttributions([])).toEqual([]);
      return rows;
    });
});

// Bounded B1/B2 regression: preserve the original red assertion.
parityTest('readRowTrustRows facts retain fenced and source_markdown_slug from a private fact writer', {
  methods: ['readRowTrustRows'],
}, async engine => {
  await engine.putPage('notes/fact-trust', { type: 'note', title: 'Fact trust', compiled_truth: 'body', timeline: '' });
  const inserted = await engine.transaction(async tx => {
    await tx.applyTransactionSettings(['gbrain.write_trust_tier', 'gbrain.write_origin'], ['operator_curated', '{"channel":"fixture:fact"}']);
    return tx.insertFacts([{ fact: 'Private fence claim', row_num: 1, source_markdown_slug: 'notes/fact-trust',
      source: 'fence', visibility: 'private', valid_from: new Date('2026-01-01T00:00:00Z') }], { source_id: 'default' });
  });
  expect(inserted.ids).toHaveLength(1);
  const rows = await engine.readRowTrustRows({ table: 'facts', ids: [inserted.ids[0]!, 2_000_000_000] });
  expect(rows).toEqual([{ id: inserted.ids[0], trust_tier: 'operator_curated', write_origin: { channel: 'fixture:fact' },
    flagged: false, contested: null, precedence: 'curated', fenced: true, source_markdown_slug: 'notes/fact-trust' }]);
  return rows.map(({ id, ...row }) => row);
});

parityTest('readRowTrustRows fact identity preserves explicit false and null without inventing nonfact keys',
  { methods: ['readRowTrustRows'] }, async engine => {
    await engine.putPage('notes/nonfence', { type: 'note', title: 'Nonfence', compiled_truth: 'body', timeline: '' });
    const facts = await trusted(engine, 'operator_curated', async tx => [
      await tx.insertFact({ fact: 'World nonfence without provenance', source: 'mcp:extract_facts', visibility: 'world' }, { source_id: 'default' }),
      await tx.insertFact({ fact: 'Private nonfence without provenance', source: 'mcp:extract_facts', visibility: 'private' }, { source_id: 'default' }),
    ]);
    const ids = facts.map(row => row.id);
    expect(new Set(ids).size).toBe(2);
    const found = await engine.readRowTrustRows({ table: 'facts', ids: [...ids, ids[0]!, MISSING] });
    const rows = ids.map(id => {
      const row = found.find(row => row.id === id);
      expect(row).toBeDefined();
      if (!row) throw new Error('missing populated nonfence fact trust row');
      expect(Object.hasOwn(row, 'fenced')).toBe(true);
      expect(Object.hasOwn(row, 'source_markdown_slug')).toBe(true);
      return { ...row, id: undefined };
    });
    expect(found).toHaveLength(2);
    expect(rows).toEqual([null, null].map(source_markdown_slug => ({
      id: undefined, trust_tier: 'operator_curated', write_origin: { channel: 'fixture:operator_curated' },
      flagged: false, contested: null, precedence: 'curated', fenced: false, source_markdown_slug,
    })));
    return rows;
  });
