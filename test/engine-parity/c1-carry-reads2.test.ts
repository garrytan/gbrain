/**
 * C1 carry parity: more reads a fresh Rust brain reaches on import, search, get, remember and recall, on every arm
 * (PGLite always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts): page alias rows and
 * titles, row trust, guest sources, live chunks by id, the fence overlay, source state, the worktree binding and the
 * shared skill-pack roots, the write visibility probe, the segmented-gate evidence and the topology-change probe.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: each member returns the same value on every arm, with a positive effect and a control in each case.
 *  - Regression: on a Rust brain each member stopped with a typed `engine_capability_missing`, so the command that
 *    reached it stopped, or a caller's catch read the refusal as "nothing".
 *  - Why existing coverage misses it: the families' parity files count a Rust refusal as an expected stop.
 *  - Seam: none. Real engines, typed members; setup the public surface lacks uses SQL on the SQL arms and the native
 *    store on the Rust arm. Generated values (ids, incarnations, times, this host's id) are compared by relation.
 *
 * Strict: a typed `engine_capability_missing` anywhere in a case is a failure, and the completion check below proves
 * every selected arm reached every member.
 */
import { afterAll, describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { renderFactsTable, type ParsedFact } from '../../src/core/facts-fence.ts';
import { holdFingerprint } from '../../src/core/write-gate-store.ts';
import { fenceRowHoldTexts } from '../../src/core/eligibility/fence-overlay.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { archiveSource, createSource, parityArms, sorted } from './harness.ts';
import { chunk, installChunks } from './chunk-fixtures.ts';
import { seedHostBinding, seedSourceBinding, seedWorktree } from './persistence-fixtures.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['readPageAliasRows', 'readPageTitle', 'readRowTrustRows', 'listGuestSourceIds', 'listLiveChunksByIds',
  'readFenceOverlayRows', 'readSourceState', 'getWorktreeBinding', 'listSharedSkillPackRoots', 'readWriteVisibilityProbe',
  'readSegmentedGateEvidence', 'findTopologyChanges'] as const;

/** The engine, with each member call recorded as reached on success and a typed refusal turned into a failure (transactions included). */
function strict(engine: BrainEngine, backend: string): BrainEngine {
  const wrap = (target: BrainEngine): BrainEngine => new Proxy(target, {
    get(next, prop, receiver) {
      const value = Reflect.get(next, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        if (prop === 'transaction' && typeof args[0] === 'function') {
          const run = args[0] as (tx: BrainEngine) => unknown;
          args = [(tx: BrainEngine) => run(wrap(tx)), ...args.slice(1)];
        }
        const result = (value as (...a: unknown[]) => unknown).apply(target, args);
        if (!(result instanceof Promise)) return result;
        return result.then(done => { reached.add(`${backend}:${prop}`); return done; }, (error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${prop}: typed refusal is a parity failure`);
          throw error;
        });
      };
    },
  });
  return wrap(engine);
}

afterAll(() => {
  for (const backend of selected()) for (const member of MEMBERS) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true);
});

const native = (engine: BrainEngine, member: string) => (engine as unknown as RustEngine).openStore(member).brain;
const page = (title: string, type = 'note', frontmatter: Record<string, unknown> = {}) =>
  ({ type: type as 'note', title, compiled_truth: `About ${title}.`, timeline: '', frontmatter });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Run `fn` in a transaction whose write trust context declares `tier` and `origin`. */
function declaredWrite<T>(engine: BrainEngine, tier: string, origin: Record<string, unknown>, fn: (tx: BrainEngine) => Promise<T>): Promise<T> {
  return engine.transaction(async (tx) => {
    await tx.applyTransactionSettings(['gbrain.write_trust_tier', 'gbrain.write_origin'], [tier, JSON.stringify(origin)]);
    return fn(tx);
  });
}

async function idOf(engine: BrainEngine, slug: string, sourceId = 'default'): Promise<number> {
  const id = await engine.readPageIdInSource(slug, sourceId);
  expect(id).not.toBeNull();
  return Number(id);
}

describe('c1 carry parity: more reads', () => {
  parityTest('readPageAliasRows reads a page set\'s alias rows by source, slug, alias, origin; readPageTitle reads live and deleted titles', {
    methods: ['putPage', 'setPageAliases', 'replaceDerivedAliases', 'softDeletePage', 'readPageAliasRows', 'readPageTitle'],
  }, async (raw, backend) => {
    const engine = strict(raw, backend);
    await createSource(engine, backend, 'other');
    await engine.putPage('companies/widget-co', page('Widget Co', 'company'));
    await engine.putPage('companies/acme-example', page('Acme Example', 'company'));
    await engine.putPage('companies/acme-example', page('Acme Other', 'company'), { sourceId: 'other' });
    await engine.putPage('companies/gone-co', page('Gone Co', 'company'));
    await engine.setPageAliases('companies/widget-co', 'default', ['wgco']);
    await engine.replaceDerivedAliases('companies/widget-co', 'default', [
      { alias_norm: 'aaa', origin: 'declared', case_sensitive: true, alias_text: 'AAA' },
      { alias_norm: 'wgco', origin: 'subject', case_sensitive: true, alias_text: 'WGCO' },
      { alias_norm: 'copper fox', origin: 'declared', case_sensitive: false, alias_text: 'Copper Fox' },
    ]);
    await engine.replaceDerivedAliases('companies/acme-example', 'other', [{ alias_norm: 'acme', origin: 'declared', case_sensitive: false, alias_text: 'Acme' }]);
    await engine.softDeletePage('companies/gone-co');
    const line = (rows: Awaited<ReturnType<BrainEngine['readPageAliasRows']>>) => rows.map(r => `${r.source_id}|${r.slug}|${r.alias_norm}|${r.origin}|${r.alias_text}`);
    const out = {
      both: line(await engine.readPageAliasRows(['other', 'default'], ['companies/widget-co', 'companies/acme-example'])),
      oneSource: line(await engine.readPageAliasRows(['default'], ['companies/acme-example', 'companies/widget-co'])),
      none: line(await engine.readPageAliasRows(['default'], ['companies/acme-example'])),
      empty: line(await engine.readPageAliasRows([], ['companies/widget-co'])),
      titles: {
        live: await engine.readPageTitle('default', 'companies/widget-co'),
        other: await engine.readPageTitle('other', 'companies/acme-example'),
        deleted: await engine.readPageTitle('default', 'companies/gone-co'),
        missing: await engine.readPageTitle('default', 'companies/none'),
        wrongSource: await engine.readPageTitle('other', 'companies/widget-co'),
      },
    };
    expect(out).toEqual({
      both: [
        'default|companies/widget-co|aaa|declared|AAA',
        'default|companies/widget-co|copper fox|declared|Copper Fox',
        'default|companies/widget-co|wgco|frontmatter|null',
        'default|companies/widget-co|wgco|subject|WGCO',
        'other|companies/acme-example|acme|declared|Acme',
      ],
      oneSource: [
        'default|companies/widget-co|aaa|declared|AAA',
        'default|companies/widget-co|copper fox|declared|Copper Fox',
        'default|companies/widget-co|wgco|frontmatter|null',
        'default|companies/widget-co|wgco|subject|WGCO',
      ],
      none: [], empty: [],
      titles: { live: 'Widget Co', other: 'Acme Other', deleted: 'Gone Co', missing: null, wrongSource: null },
    });
    return out;
  });

  parityTest('readRowTrustRows reads the tier and origin each fact, take and timeline write stamped; an unknown id reads none', {
    methods: ['transaction', 'applyTransactionSettings', 'putPage', 'insertFacts', 'addTakesBatch', 'listTakes', 'addTimelineEntry', 'getTimeline', 'readRowTrustRows'],
  }, async (raw, backend) => {
    const engine = strict(raw, backend);
    await engine.putPage('people/trust-example', page('Trust Example', 'person'));
    const pageId = await idOf(engine, 'people/trust-example');
    const fact = (tier: string, text: string) => declaredWrite(engine, tier, { channel: tier }, tx => tx.insertFacts([{
      fact: text, entity_slug: 'people/trust-example', source_markdown_slug: 'people/trust-example', kind: 'fact', visibility: 'world', source: 'parity',
    }] as never, { source_id: 'default' })) as Promise<{ ids: number[] }>;
    const agentFact = (await fact('agent_written', 'Agent fact')).ids[0]!;
    const toolFact = (await fact('tool_observed', 'Tool fact')).ids[0]!;
    await declaredWrite(engine, 'agent_written', { channel: 'agent' }, tx => tx.addTakesBatch([
      { page_id: pageId, row_num: 1, claim: 'Agent take', kind: 'take', holder: 'world', weight: 0.5 },
    ]));
    await engine.addTakesBatch([{ page_id: pageId, row_num: 2, claim: 'Plain take', kind: 'take', holder: 'world', weight: 0.5 }]);
    await declaredWrite(engine, 'tool_observed', { channel: 'tool' }, tx => tx.addTimelineEntry('people/trust-example', { date: '2026-07-01', summary: 'tool entry' }));
    await engine.addTimelineEntry('people/trust-example', { date: '2026-07-02', summary: 'plain entry' });
    const takes = new Map((await engine.listTakes({ limit: 10 })).map(t => [Number(t.id), t.claim]));
    const entries = new Map((await engine.getTimeline('people/trust-example')).map(e => [Number(e.id), e.summary]));
    const facts = new Map([[agentFact, 'Agent fact'], [toolFact, 'Tool fact']]);
    const read = async (table: 'facts' | 'takes' | 'timeline_entries', names: Map<number, string>) => {
      const missing = Math.max(...names.keys()) + 1000;
      const rows = await engine.readRowTrustRows({ table, ids: [...names.keys(), missing] });
      return Object.fromEntries(sorted(rows.map(r => [names.get(Number(r.id)) ?? `unknown:${r.id}`,
        { tier: r.trust_tier, origin: r.write_origin ?? null, flagged: r.flagged, contested: r.contested ?? null }] as const), ([name]) => name));
    };
    const out = { facts: await read('facts', facts), takes: await read('takes', takes), timeline: await read('timeline_entries', entries),
      none: await engine.readRowTrustRows({ table: 'facts', ids: [] }) };
    expect(out.facts['Agent fact']).toMatchObject({ tier: 'agent_written', origin: { channel: 'agent_written' }, flagged: false, contested: null });
    expect(out.facts['Tool fact']).toMatchObject({ tier: 'tool_observed', origin: { channel: 'tool_observed' }, flagged: false });
    expect(Object.keys(out.takes)).toEqual(['Agent take', 'Plain take']);
    expect(out.takes['Agent take']?.tier).toBe('agent_written');
    expect(Object.keys(out.timeline)).toEqual(['plain entry', 'tool entry']);
    expect(out.timeline['tool entry']?.tier).toBe('tool_observed');
    expect(out.none).toEqual([]);
    return out;
  });

  parityTest('listGuestSourceIds keeps the named sources whose config says guest, each once', {
    methods: ['listGuestSourceIds'],
  }, async (raw, backend) => {
    const engine = strict(raw, backend);
    const before = await engine.listGuestSourceIds(['default', 'visitors']);
    await createSource(engine, backend, 'visitors', { guest: true });
    await createSource(engine, backend, 'texty', { guest: 'true' });
    await createSource(engine, backend, 'plain', { guest: false });
    const ids = sorted(await engine.listGuestSourceIds(['plain', 'visitors', 'texty', 'visitors', 'no-such-source', 'default']));
    const empty = await engine.listGuestSourceIds([]);
    expect({ before, ids, empty }).toEqual({ before: [], ids: ['texty', 'visitors'], empty: [] });
    return { before, ids, empty };
  });

  parityTest('listLiveChunksByIds keeps the live chunks a caller\'s policy admits', {
    methods: ['putPage', 'sealChunks', 'getChunks', 'softDeletePage', 'readPageIdInSource', 'listLiveChunksByIds'],
  }, async (raw, backend) => {
    const engine = strict(raw, backend);
    await createSource(engine, backend, 'other');
    await engine.putPage('notes/open', page('Open'));
    await engine.putPage('notes/private', page('Private', 'note', { visibility: 'private' }));
    await engine.putPage('notes/open', page('Other open'), { sourceId: 'other' });
    await engine.putPage('notes/gone', page('Gone'));
    await installChunks(engine, 'notes/open', [chunk(0, 'Open text.'), chunk(1, 'Open second.')]);
    await installChunks(engine, 'notes/private', [chunk(0, 'Private text.')]);
    await installChunks(engine, 'notes/open', [chunk(0, 'Other open text.')], { sourceId: 'other' });
    await installChunks(engine, 'notes/gone', [chunk(0, 'Gone text.')]);
    const ids = [
      ...(await engine.getChunks('notes/open', { sourceId: 'default' })), ...(await engine.getChunks('notes/private', { sourceId: 'default' })),
      ...(await engine.getChunks('notes/open', { sourceId: 'other' })), ...(await engine.getChunks('notes/gone', { sourceId: 'default' })),
    ].map(c => Number(c.id));
    expect(ids).toHaveLength(5);
    await engine.softDeletePage('notes/gone');
    const openId = await idOf(engine, 'notes/open');
    const view = async (policy: Parameters<BrainEngine['listLiveChunksByIds']>[1], floor?: Parameters<BrainEngine['listLiveChunksByIds']>[2]) =>
      sorted((await engine.listLiveChunksByIds([...ids, Math.max(...ids) + 1000], policy, floor)).map(r => `${r.source_id}:${r.slug}:${r.chunk_text}`));
    const rows = await engine.listLiveChunksByIds(ids, { sourceId: 'default' }, undefined);
    const out = {
      all: await view({}),
      oneSource: await view({ sourceId: 'other' }),
      none: (await engine.listLiveChunksByIds([], {}, undefined)).length,
      floor: await view({}, 'user_confirmed'),
      privateHidden: await withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, () => view({ excludePrivate: true })),
      openRowsOnOpenPage: rows.filter(r => r.slug === 'notes/open').map(r => r.page_id === openId),
      idsAreNumbers: rows.every(r => typeof r.id === 'number' && ids.includes(r.id)),
    };
    expect(out).toEqual({
      all: ['default:notes/open:Open second.', 'default:notes/open:Open text.', 'default:notes/private:Private text.', 'other:notes/open:Other open text.'],
      oneSource: ['other:notes/open:Other open text.'],
      none: 0,
      floor: [],
      privateHidden: ['default:notes/open:Open second.', 'default:notes/open:Open text.', 'other:notes/open:Other open text.'],
      openRowsOnOpenPage: [true, true],
      idsAreNumbers: true,
    });
    return out;
  });

  parityTest('readFenceOverlayRows reads the page tier, each row\'s newest fact and, with hideHeld, a narrower stored fact, in incoming order', {
    methods: ['transaction', 'applyTransactionSettings', 'putPage', 'insertFacts', 'expireFact', 'readFenceOverlayRows'],
  }, async (raw, backend) => {
    const engine = strict(raw, backend);
    const row = (rowNum: number, claim: string): ParsedFact => ({
      rowNum, claim, kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', validFrom: '2024-01-01', source: 'user', active: true,
    });
    const rows = [row(1, 'Ana lives in Lima'), row(2, 'Ana keeps bees'), row(3, 'Ana paints'), row(4, 'Ana rides horses')];
    const slug = 'people/overlay-example';
    const body = `Ana Example runs acme-example.\n\n## Facts\n\n${renderFactsTable(rows)}\n`;
    await declaredWrite(engine, 'tool_observed', { channel: 'tool' }, tx => tx.putPage(slug, { type: 'person', title: 'Ana Example', compiled_truth: body, timeline: '' }));
    const fact = async (tier: string, rowNum: number, text: string, visibility: 'world' | 'private' = 'world') =>
      ((await declaredWrite(engine, tier, { channel: tier === 'agent_written' ? 'agent' : 'tool' }, tx => tx.insertFacts([{
        fact: text, entity_slug: slug, source_markdown_slug: slug, row_num: rowNum, kind: 'fact', visibility, source: 'fence',
      }] as never, { source_id: 'default' }))) as { ids: number[] }).ids[0]!;
    await engine.expireFact(await fact('agent_written', 1, 'Ana lives in Lima'));
    await fact('agent_written', 3, 'Ana paints', 'private');
    await fact('tool_observed', 4, 'Ana rides horses');
    const incoming = [rows[3]!, rows[0]!, rows[1]!, rows[2]!].map(r => ({ row_num: r.rowNum, claim: r.claim, visibility: 'world', fp: holdFingerprint('fact', fenceRowHoldTexts(r)) }));
    const out = {
      hidden: await engine.readFenceOverlayRows({ sourceId: 'default', slug }, incoming, { hideHeld: true }),
      open: await engine.readFenceOverlayRows({ sourceId: 'default', slug }, incoming.slice(3, 4), { hideHeld: false }),
      elsewhere: await engine.readFenceOverlayRows({ sourceId: 'default', slug: 'people/other-example' }, incoming.slice(1, 2), { hideHeld: true }),
      none: await engine.readFenceOverlayRows({ sourceId: 'default', slug }, [], { hideHeld: true }),
    };
    const cell = (row_num: number, row_tier: string | null, narrower = false) =>
      ({ row_num, page_tier: 'tool_observed', row_tier, row_flagged: row_tier === null ? null : false, purged: false, held: false, narrower });
    expect(out).toEqual({
      hidden: [cell(4, 'tool_observed'), cell(1, 'agent_written'), cell(2, null), cell(3, 'agent_written', true)],
      open: [cell(3, 'agent_written')],
      elsewhere: [{ row_num: 1, page_tier: null, row_tier: null, row_flagged: null, purged: false, held: false, narrower: false }],
      none: [],
    });
    return out;
  });

  parityTest('readWriteVisibilityProbe says what the empty identity could open and which sources are owner-only', {
    methods: ['putPage', 'softDeletePage', 'readWriteVisibilityProbe'],
  }, async (raw, backend) => {
    const engine = strict(raw, backend);
    const note = (frontmatter: Record<string, unknown> = {}) => ({ type: 'note' as const, title: 'Visibility note', compiled_truth: 'A visibility example.', timeline: '', frontmatter });
    await engine.putPage('notes/vis-open', note());
    await engine.putPage('notes/vis-private', note({ visibility: 'private' }));
    await engine.putPage('notes/vis-alice', note({ readable_by: ['member:alice-example'] }));
    await engine.putPage('notes/vis-gone', note());
    await engine.softDeletePage('notes/vis-gone');
    const probe = async (sourceId: string, slug: string) => {
      const row = await engine.readWriteVisibilityProbe(sourceId, slug);
      return row && { any_labelled: row.any_labelled, identity_may_open: row.identity_may_open, owner_only_source: row.owner_only_source, owner_only_any: row.owner_only_any };
    };
    const pages = async () => {
      const out: Record<string, unknown> = {};
      for (const slug of ['notes/vis-open', 'notes/vis-private', 'notes/vis-alice', 'notes/vis-gone', 'notes/vis-missing']) out[slug] = (await probe('default', slug))?.identity_may_open;
      return out;
    };
    const before = { pages: await pages(), member: await withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, pages), owner: await probe('default', 'notes/vis-open') };
    await createSource(engine, backend, 'vis-chat', { kind: 'imessage' });
    await createSource(engine, backend, 'vis-plain', { owner_only: false });
    const after = { chat: await probe('vis-chat', 'notes/vis-open'), plain: await probe('vis-plain', 'notes/vis-open') };
    const pagesExpected = { 'notes/vis-open': null, 'notes/vis-private': false, 'notes/vis-alice': true, 'notes/vis-gone': null, 'notes/vis-missing': null };
    const row = (ownerOnlySource: boolean, ownerOnlyAny: boolean) => ({ any_labelled: false, identity_may_open: null, owner_only_source: ownerOnlySource, owner_only_any: ownerOnlyAny });
    expect({ before, after }).toEqual({
      before: { pages: pagesExpected, member: pagesExpected, owner: row(false, false) },
      after: { chat: row(true, true), plain: row(false, true) },
    });
    return { before, after };
  });

  parityTest('readSegmentedGateEvidence groups admitted requests and importers in the window with their segment-reader mark', {
    methods: ['readSegmentedGateEvidence', 'logIngest', 'insertWriteRequest', 'readSourceMembership'],
    timeout: 60_000,
  }, async (raw, backend) => {
    const engine = strict(raw, backend);
    const empty = await engine.readSegmentedGateEvidence(7);
    const source = await engine.readSourceMembership('default');
    const keys = ['principal:local_cli:parity-writer', 'brain'];
    for (const [requestId, version] of [['b0000000-0000-4000-8000-0000000000b1', 'parity-1'], ['b0000000-0000-4000-8000-0000000000b2', 'parity-1'], ['b0000000-0000-4000-8000-0000000000b3', 'parity-2']] as const) {
      await engine.insertWriteRequest({
        principalKind: 'local_cli', principalId: 'parity-writer', requestId, operation: 'put_page', sourceId: 'default',
        sourceIncarnation: source!.incarnation, pageId: null, slug: 'notes/parity-example', worktreeId: null, topologyGeneration: null,
        digest: 'd'.repeat(64), intent: { kind: 'put_page', slug: 'notes/parity-example' }, authority: { scopes: ['write'] }, intentBytes: 100,
        terminalReservation: 4096, targetKind: 'page', protocolVersion: 1, admitterVersion: version, admitterHostId: 'e0000000-0000-4000-8000-0000000000e1', counterKeys: keys,
        clientRequestId: null, state: 'queued', deferredRefreshId: null,
      });
    }
    await engine.logIngest({ source_type: 'parity-import', source_ref: 'parity', pages_updated: ['notes/a'], summary: 'one' });
    await engine.logIngest({ source_type: 'parity-import', source_ref: 'parity', pages_updated: ['notes/b'], summary: 'two' });
    const rows = await engine.readSegmentedGateEvidence(7);
    for (const row of rows) {
      expect(row.last_seen).toMatch(ISO);
      expect(row.first_seen).toMatch(ISO);
      expect(Date.parse(row.first_seen!)).toBeLessThanOrEqual(Date.parse(row.last_seen!));
    }
    for (let i = 1; i < rows.length; i++) expect(Date.parse(rows[i - 1]!.last_seen!)).toBeGreaterThanOrEqual(Date.parse(rows[i]!.last_seen!));
    const importer = rows.find(row => row.role === 'importer');
    expect(importer?.host_id === null || UUID.test(importer?.host_id ?? '')).toBe(true);
    const week = sorted(rows.map(({ first_seen: _f, last_seen: _l, ...row }) => row.role === 'importer' ? { ...row, host_id: 'this-host' } : row), r => `${r.role}|${r.version}`);
    expect(empty).toEqual([]);
    expect(week.filter(r => r.role !== 'importer')).toEqual([
      { role: 'admitter', host_id: 'e0000000-0000-4000-8000-0000000000e1', principal: 'local_cli:parity-writer', version: 'parity-1', segment_reader: true, requests: 2 },
      { role: 'admitter', host_id: 'e0000000-0000-4000-8000-0000000000e1', principal: 'local_cli:parity-writer', version: 'parity-2', segment_reader: true, requests: 1 },
    ]);
    expect(week.filter(r => r.role === 'importer').map(r => r.requests).reduce((a, b) => a + b, 0)).toBe(2);
    return { empty, week };
  });

  parityTest('findTopologyChanges finds the request id a lifecycle change of the same writer used, and none for another writer', {
    methods: ['readLedgerSource', 'insertTopologyChange', 'findTopologyChanges'],
  }, async (raw, backend) => {
    const engine = strict(raw, backend);
    const writer = 'd0000000-0000-4000-8000-0000000000d1';
    const request = 'b0000000-0000-4000-8000-0000000000b1';
    const other = 'c0000000-0000-4000-8000-0000000000c2';
    const before = await engine.findTopologyChanges(writer, [request]);
    const source = await engine.readLedgerSource('default');
    await engine.insertTopologyChange({
      principalId: writer, requestId: request, digest: 'e'.repeat(64), operation: 'remove', sourceId: 'default', sourceIncarnation: source!.incarnation,
      worktreeIds: [], state: 'recovering', recovery: { step: 1 }, recoveryBytes: 12, intentBytes: 34, terminalBytes: 4096,
      outcome: { operation: 'remove', source_id: 'default' },
    });
    const out = {
      before,
      one: await engine.findTopologyChanges(writer, [request]),
      many: await engine.findTopologyChanges(writer, [other, request]),
      unused: await engine.findTopologyChanges(writer, [other]),
      otherWriter: await engine.findTopologyChanges('d0000000-0000-4000-8000-0000000000d2', [request]),
    };
    expect(out).toEqual({ before: [], one: [{ request_id: request }], many: [{ request_id: request }], unused: [], otherWriter: [] });
    return out;
  });

  // Last in the file: turning shared publication on raises the brain's writer protocol floor, which no later case resets.
  parityTest('readSourceState, getWorktreeBinding and listSharedSkillPackRoots read a source, its binding and its pack roots on one host', {
    methods: ['readSourceState', 'getWorktreeBinding', 'listSharedSkillPackRoots'],
    timeout: 60_000,
  }, async (raw, backend) => {
    const engine = strict(raw, backend);
    const host = 'e0000000-0000-4000-8000-0000000000e1';
    const otherHost = 'e0000000-0000-4000-8000-0000000000e2';
    await createSource(engine, backend, 'bound', { keep: 1, kind: 'notes' }, '/var/tmp/c1-carry-bound');
    await createSource(engine, backend, 'loose', {}, '/var/tmp/c1-carry-loose');
    await createSource(engine, backend, 'shelved', {});
    await archiveSource(engine, backend, 'shelved');
    const bound = (await engine.readSourceState('bound'))!;
    const loose = (await engine.readSourceState('loose'))!;
    const packRevision = '22222222-2222-4333-8444-555555555555';
    for (const [sourceId, incarnation] of [['bound', bound.incarnation], ['loose', loose.incarnation]] as const) {
      if (backend === 'rust') {
        await native(engine, 'listSharedSkillPackRoots').activateSharedSkillPublication(false);
        await native(engine, 'listSharedSkillPackRoots').writeSharedSkillPack({ sourceId, incarnation: String(incarnation), packId: `${sourceId}-pack`, revision: packRevision, manifest: {}, manifestHash: 'fixture-hash' });
      } else {
        await engine.transaction(async tx => {
          // Setup the public surface lacks: shared publication on, then one pack row.
          await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol','2',true),set_config('gbrain.writer_quiesced','true',true),set_config('gbrain.topology_change','on',true),set_config('gbrain.write_sources',$1,true)", [JSON.stringify([sourceId])]);
          await tx.executeRaw('UPDATE persistence_brain SET enabled=true,skill_bundles_enabled=true,writer_protocol_floor=2 WHERE singleton=1');
          await tx.executeRaw("INSERT INTO shared_skill_packs(source_id,source_incarnation,pack_id,revision,manifest,manifest_hash) VALUES ($1,$2::uuid,$3,$4::uuid,'{}'::jsonb,$5)", [sourceId, String(incarnation), `${sourceId}-pack`, packRevision, 'fixture-hash']);
        });
      }
    }
    // Bound after the packs: the SQL arms refuse to turn shared publication on while a worktree's owner is unverified.
    const worktree = await seedWorktree(engine, host);
    await seedSourceBinding(engine, 'bound', String(bound.incarnation), worktree, 'notes');
    await seedHostBinding(engine, worktree, host, '/var/tmp/c1-carry-worktree');
    const state = (row: Awaited<ReturnType<BrainEngine['readSourceState']>>) => row && { incarnation: UUID.test(String(row.incarnation)), archived: row.archived, local_path: row.local_path, config: row.config };
    const binding = (row: Awaited<ReturnType<BrainEngine['getWorktreeBinding']>>) => row && {
      ...row, worktree_id: row.worktree_id === worktree, source_incarnation: row.source_incarnation === bound.incarnation,
      topology_generation: String(row.topology_generation), owner_epoch: String(row.owner_epoch),
    };
    const roots = async (hostId: string) => sorted(await engine.listSharedSkillPackRoots(hostId), r => r.source_id)
      .map(r => ({ ...r, source_incarnation: r.source_incarnation === (r.source_id === 'bound' ? bound.incarnation : loose.incarnation) }));
    const out = {
      states: { bound: state(bound), loose: state(loose), shelved: state(await engine.readSourceState('shelved')), missing: await engine.readSourceState('nowhere') },
      binding: binding(await engine.getWorktreeBinding('bound', host)),
      otherHost: binding(await engine.getWorktreeBinding('bound', otherHost)),
      noHost: binding(await engine.getWorktreeBinding('bound', null)),
      unbound: await engine.getWorktreeBinding('loose', host),
      roots: await roots(host),
      otherRoots: await roots(otherHost),
    };
    const boundRow = {
      source_id: 'bound', source_incarnation: true, worktree_id: true, relative_path: 'notes', topology_generation: '1',
      owner_host_id: host, owner_epoch: '0', state: 'active' as const, local_path: '/var/tmp/c1-carry-worktree',
      coordination_path: '/var/tmp/c1-carry-worktree.lock', git_durability: null, prepared_at: null, canonical_git: false,
    };
    const noHostRow = { ...boundRow, local_path: null, coordination_path: null, git_durability: null };
    expect(out).toEqual({
      states: {
        bound: { incarnation: true, archived: false, local_path: '/var/tmp/c1-carry-bound', config: { keep: 1, kind: 'notes' } },
        loose: { incarnation: true, archived: false, local_path: '/var/tmp/c1-carry-loose', config: {} },
        shelved: { incarnation: true, archived: true, local_path: null, config: expect.any(Object) },
        missing: null,
      },
      binding: boundRow, otherHost: noHostRow, noHost: noHostRow, unbound: null,
      roots: [
        { source_id: 'bound', source_incarnation: true, source_root: '/var/tmp/c1-carry-bound', worktree_root: '/var/tmp/c1-carry-worktree', relative_path: 'notes' },
        { source_id: 'loose', source_incarnation: true, source_root: '/var/tmp/c1-carry-loose', worktree_root: null, relative_path: null },
      ],
      otherRoots: [
        { source_id: 'bound', source_incarnation: true, source_root: '/var/tmp/c1-carry-bound', worktree_root: null, relative_path: 'notes' },
        { source_id: 'loose', source_incarnation: true, source_root: '/var/tmp/c1-carry-loose', worktree_root: null, relative_path: null },
      ],
    });
    return out;
  });
});
