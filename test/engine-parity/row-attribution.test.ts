/**
 * BrainEngine parity: `readRowAttribution` (engine-sql/write-attribution.ts), the read `get_write_attribution` makes for one
 * fact, take or timeline entry.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: readRowAttribution reads one fact, take or timeline entry inside its page, source, slug, visibility,
 *    privacy and holder filters, or null; under excludePrivate a caller who is not the owner gets no take or timeline
 *    entry while a source is owner-only (closed form). A take and a timeline entry answer the trust_tier and write_origin
 *    their write stamped, not the column defaults. On every engine arm: PGLite always; Postgres with DATABASE_URL; the
 *    Rust arm with GBRAIN_TEST_RUST_ARM=1, where the trailing test pins every case as compared and none as refused.
 *  - Regression: an engine that serves a row outside the caller's source, world-only, privacy or holder filter leaks a
 *    hidden row to an admin's write-attribution answer; a Rust store that refuses the member leaves the engine swap's
 *    fail-back reading no trust tier for a take.
 *  - Why existing coverage misses it: test/write-attribution-read.test.ts runs on PGLite and Postgres only, and a plain
 *    parity case passes on a typed refusal, so only the pinned tally proves the Rust arm serves the member.
 *  - Seam: rows are written through typed members inside transactions whose write settings name the request and
 *    principal, as the persistence scope sets them. Ids and times differ between arms, so rows are compared by label and
 *    times by presence.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { ParityBackend } from './harness.ts';
import { createSource, parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { RowAttributionRow, RowAttributionTarget } from '../../src/core/engine-sql/write-attribution.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { withEngineScope } from '../../src/core/engine-scope.ts';
import { noteSchemaVersion } from '../../src/core/migrate-pending.ts';
import { LATEST_SCHEMA_VERSION } from '../../src/core/schema-migrations/latest.generated.ts';

const { parityTest } = parityArms(testBackends());

const REQ_A = 'a0000000-0000-4000-8000-0000000000a1';
const REQ_B = 'a0000000-0000-4000-8000-0000000000b2';
const WRITER = 'd0000000-0000-4000-8000-0000000000d1';
const OTHER = 'parity-other';
const SLUG = 'people/alice-example';

const SETTINGS = ['gbrain.write_request', 'gbrain.write_principal_kind', 'gbrain.write_principal_id'];

/** Runs `fn` in a transaction whose write settings name `request` and the principal `kind:id`. */
function as<T>(engine: BrainEngine, request: string, kind: string, id: string, fn: (tx: BrainEngine) => Promise<T>): Promise<T> {
  return engine.transaction(async (tx) => {
    await tx.applyTransactionSettings(SETTINGS, [request, kind, id]);
    return fn(tx);
  });
}

/** Admits one queued request of the principal `local_cli:principalId`, outside a transaction; returns its journal id. */
async function admit(engine: BrainEngine, backend: ParityBackend, requestId: string, principalId: string, operation: string): Promise<string> {
  const source = await engine.readSourceMembership('default');
  const keys = [`principal:local_cli:${principalId}`, 'brain'];
  // The Rust engine takes the counter lock on its store handle; the SQL engines through the typed member.
  if (backend === 'rust') await (engine as RustEngine).openStore('insertWriteRequest').brain.lockPersistenceCounters(keys);
  else await engine.lockPersistenceCounters(keys);
  const row = await engine.insertWriteRequest({
    principalKind: 'local_cli', principalId, requestId, operation, sourceId: 'default', sourceIncarnation: source!.incarnation,
    pageId: null, slug: SLUG, worktreeId: null, topologyGeneration: null, digest: 'd'.repeat(64), intent: { kind: operation, slug: SLUG },
    authority: { scopes: ['write'], agentLabel: `agent-${operation}` }, intentBytes: 100, terminalReservation: 4096, targetKind: 'page',
    protocolVersion: 1, admitterVersion: 'parity', admitterHostId: null, counterKeys: keys, clientRequestId: null, state: 'queued',
    deferredRefreshId: null,
  });
  return row.id;
}

/** Row labels keyed by `<table>:<id>`: ids are per-table sequences and differ between arms. */
type Labels = Map<string, string>;

/** A row receipt with its id named by its label, its times by presence and its request ids by their role. */
function rowView(row: RowAttributionRow | null, table: string, s: Seed) {
  if (!row) return null;
  const { id, created_at, last_written_at, w_req, l_req, ...rest } = row;
  return { row: s.labels.get(`${table}:${Number(id)}`) ?? `unlabelled:${typeof id}`, created: created_at != null,
    lastWritten: last_written_at != null, w_req: s.request(w_req), l_req: s.request(l_req), ...rest };
}

/**
 * Writes the attributed fixture: `people/alice-example` created under REQ_A by WRITER and rewritten under REQ_B by
 * OTHER (a version in between), facts on it in two sources (world and private), takes by two holders, a timeline
 * entry on it and one on another page. Returns the labels of every row id and the page ids.
 */
async function seed(engine: BrainEngine, backend: ParityBackend) {
  await createSource(engine, backend, 'alt');
  const reqA = await admit(engine, backend, REQ_A, WRITER, 'put_page');
  const reqB = await admit(engine, backend, REQ_B, OTHER, 'add_link');
  const labels: Labels = new Map();
  const page = await as(engine, reqA, 'local_cli', WRITER, (tx) =>
    tx.putPage(SLUG, { type: 'person', title: 'Alice', compiled_truth: 'Alice v1', timeline: '' }));
  await engine.putPage('notes/secret', { type: 'note', title: 'Secret', compiled_truth: 'secret', timeline: '', frontmatter: { visibility: 'private' } });
  const plain = await engine.putPage('notes/plain', { type: 'note', title: 'Plain', compiled_truth: 'plain', timeline: '' });
  await as(engine, reqA, 'local_cli', WRITER, async (tx) => {
    const fact = (text: string, visibility: 'world' | 'private', source_id = 'default') =>
      tx.insertFact({ fact: text, entity_slug: SLUG, source: 'mcp:remember', visibility }, { source_id });
    labels.set(`facts:${(await fact('alice ships', 'world')).id}`, 'fact:world');
    labels.set(`facts:${(await fact('alice private', 'private')).id}`, 'fact:private');
    labels.set(`facts:${(await fact('alice alt', 'world', 'alt')).id}`, 'fact:alt');
    // A world fact whose provenance page is private: only the reader's private-page filter hides it.
    const fenced = await tx.insertFacts([{ fact: 'alice fenced', entity_slug: SLUG, source: 'mcp:remember', visibility: 'world', row_num: 1, source_markdown_slug: 'notes/secret' }], { source_id: 'default' });
    labels.set(`facts:${fenced.ids[0]}`, 'fact:fenced');
    await tx.addTakesBatch([
      { page_id: Number(page.id), row_num: 1, claim: 'garry take', kind: 'take', holder: 'garry' },
      { page_id: Number(page.id), row_num: 2, claim: 'alice take', kind: 'take', holder: 'alice' },
    ]);
    await tx.addTimelineEntry(SLUG, { date: '2026-01-02', source: 'cal', summary: 'Joined', detail: 'day one' });
  });
  await engine.addTimelineEntry('notes/plain', { date: '2026-01-03', source: 'cal', summary: 'Plain event', detail: '' });
  const version = await as(engine, reqB, 'local_cli', OTHER, (tx) => tx.createVersion(SLUG, { sourceId: 'default' }));
  labels.set(`page_versions:${Number(version.id)}`, 'version:1');
  await as(engine, reqB, 'local_cli', OTHER, async (tx) => {
    await tx.putPage(SLUG, { type: 'person', title: 'Alice', compiled_truth: 'Alice v2', timeline: '' });
    await tx.addTakesBatch([{ page_id: Number(page.id), row_num: 1, claim: 'garry take, revised', kind: 'take', holder: 'garry' }]);
  });
  for (const t of [...await engine.listTakes({ page_id: Number(page.id), active: true })]) labels.set(`takes:${Number(t.id)}`, `take:${t.holder}`);
  for (const e of await engine.getTimeline(SLUG)) labels.set(`timeline_entries:${Number(e.id)}`, 'timeline:alice');
  for (const e of await engine.getTimeline('notes/plain')) labels.set(`timeline_entries:${Number(e.id)}`, 'timeline:plain');
  const id = (label: string) => Number([...labels].find(([, l]) => l === label)![0].split(':')[1]);
  const request = (value: string | null) => value === reqA ? 'reqA' : value === reqB ? 'reqB' : value;
  return { labels, id, request, reqA, reqB, pageId: Number(page.id), plainId: Number(plain.id), versionId: Number(version.id) };
}
type Seed = Awaited<ReturnType<typeof seed>>;

describe('engine parity: row attribution', () => {
  parityTest('readRowAttribution reads a fact, take or timeline entry only inside its page, source, slug, visibility, privacy and holder filters', {
    methods: ['readRowAttribution', 'insertFact', 'addTakesBatch', 'addTimelineEntry'],
  }, async (engine, backend) => {
    const s = await seed(engine, backend);
    const fact = (label: string, over: Partial<Extract<RowAttributionTarget, { kind: 'fact' }>> = {}): RowAttributionTarget =>
      ({ kind: 'fact', id: s.id(label), sourceId: 'default', slug: SLUG, worldOnly: false, excludePrivate: false, ...over });
    const table = { fact: 'facts', take: 'takes', timeline: 'timeline_entries' } as const;
    const read = async (target: RowAttributionTarget) => rowView(await engine.readRowAttribution(target), table[target.kind], s);
    const out = {
      world: await read(fact('fact:world')),
      worldRemote: await read(fact('fact:world', { worldOnly: true, excludePrivate: true })),
      // Leak decoys: each names a real row the filter must hide.
      privateWorldOnly: await read(fact('fact:private', { worldOnly: true })),
      privateExcluded: await read(fact('fact:private', { excludePrivate: true })),
      privateLocal: await read(fact('fact:private')),
      fencedExcluded: await read(fact('fact:fenced', { excludePrivate: true })),
      fencedLocal: await read(fact('fact:fenced')),
      otherSource: await read(fact('fact:alt')),
      altInItsSource: await read(fact('fact:alt', { sourceId: 'alt' })),
      wrongSlug: await read(fact('fact:world', { slug: 'notes/plain' })),
      take: await read({ kind: 'take', pageId: s.pageId, rowNum: 1 }),
      takeOwnHolder: await read({ kind: 'take', pageId: s.pageId, rowNum: 1, holders: ['garry'] }),
      takeOtherHolder: await read({ kind: 'take', pageId: s.pageId, rowNum: 1, holders: ['alice'] }),
      takeNoHolders: await read({ kind: 'take', pageId: s.pageId, rowNum: 2, holders: [] }),
      takeOtherPage: await read({ kind: 'take', pageId: s.plainId, rowNum: 1 }),
      timeline: await read({ kind: 'timeline', id: s.id('timeline:alice'), pageId: s.pageId }),
      timelineOtherPage: await read({ kind: 'timeline', id: s.id('timeline:plain'), pageId: s.pageId }),
      timelineUnattributed: await read({ kind: 'timeline', id: s.id('timeline:plain'), pageId: s.plainId }),
    };
    expect(out.world).toMatchObject({ row: 'fact:world', w_req: 'reqA', w_id: WRITER, l_req: 'reqA' });
    expect(out.privateLocal).toMatchObject({ row: 'fact:private' });
    // excludePrivate filters by provenance page, not by the fact's own visibility.
    expect(out.privateExcluded).toMatchObject({ row: 'fact:private' });
    expect(out.fencedLocal).toMatchObject({ row: 'fact:fenced' });
    expect(out.altInItsSource).toMatchObject({ row: 'fact:alt' });
    // Take row 1 was created under reqA and rewritten under reqB.
    expect(out.take).toMatchObject({ row: 'take:garry', w_req: 'reqA', w_id: WRITER, l_req: 'reqB', l_id: OTHER });
    expect(out.takeOwnHolder).toEqual(out.take);
    expect(out.timeline).toMatchObject({ row: 'timeline:alice', w_req: 'reqA' });
    expect(out.timelineUnattributed).toMatchObject({ row: 'timeline:plain', w_req: null, l_req: null });
    for (const hidden of ['privateWorldOnly', 'fencedExcluded', 'otherSource', 'wrongSlug', 'takeOtherHolder', 'takeNoHolders', 'takeOtherPage', 'timelineOtherPage'] as const) {
      expect({ hidden, row: out[hidden] }).toEqual({ hidden, row: null });
    }
    return out;
  });

  parityTest('readRowAttribution under excludePrivate hides a take and a timeline entry from a caller who is not the owner while a source is owner-only (closed form), and keeps them at the latest schema (no lineage) and for the owner', {
    methods: ['readRowAttribution', 'addTakesBatch', 'addTimelineEntry'],
  }, async (engine, backend) => {
    const s = await seed(engine, backend);
    const take: RowAttributionTarget = { kind: 'take', pageId: s.pageId, rowNum: 1, excludePrivate: true };
    const timeline: RowAttributionTarget = { kind: 'timeline', id: s.id('timeline:alice'), pageId: s.pageId, excludePrivate: true };
    const rows = async () => ({
      take: (await engine.readRowAttribution(take)) !== null,
      timeline: (await engine.readRowAttribution(timeline)) !== null,
    });
    const asOwner = () => withCallerAccess({ owner: true }, rows);
    // The fn form: a read in an engine scope that records the latest schema version.
    const latest = async () => {
      noteSchemaVersion(engine, LATEST_SCHEMA_VERSION);
      try { return await withEngineScope(engine, rows); } finally { noteSchemaVersion(engine, Number.NaN); }
    };
    const both = { take: true, timeline: true };
    // Before an owner-only source exists the closed form reads both rows: the hidden case is not vacuous.
    const before = await rows();
    expect(before).toEqual(both);
    await createSource(engine, backend, 'chat', { kind: 'imessage' });
    const closed = await rows();
    expect(closed).toEqual({ take: false, timeline: false });
    const owner = await asOwner();
    expect(owner).toEqual(both);
    const fn = await latest();
    expect(fn).toEqual(both);
    return { before, closed, owner, fn };
  });

  parityTest('readRowAttribution answers the trust tier and write origin a take and a timeline entry were written with', {
    methods: ['readRowAttribution', 'addTakesBatch', 'addTimelineEntry', 'applyTransactionSettings'],
  }, async (engine, backend) => {
    const reqA = await admit(engine, backend, REQ_A, WRITER, 'put_page');
    const page = await as(engine, reqA, 'local_cli', WRITER, (tx) =>
      tx.putPage(SLUG, { type: 'person', title: 'Alice', compiled_truth: 'Alice v1', timeline: '' }));
    const origin = { channel: 'mcp', tool: 'parity-take' };
    // One write whose trust context declares a tier and an origin, as an agent's MCP write does.
    await engine.transaction(async (tx) => {
      await tx.applyTransactionSettings([...SETTINGS, 'gbrain.write_trust_tier', 'gbrain.write_origin'],
        [reqA, 'local_cli', WRITER, 'agent_written', JSON.stringify(origin)]);
      await tx.addTakesBatch([{ page_id: Number(page.id), row_num: 1, claim: 'a stamped take', kind: 'take', holder: 'garry' }]);
      await tx.addTimelineEntry(SLUG, { date: '2026-01-02', source: 'cal', summary: 'Joined', detail: 'day one' });
    });
    const [entry] = await engine.getTimeline(SLUG);
    const trust = (row: RowAttributionRow | null) => row && { trust_tier: row.trust_tier, write_origin: row.write_origin };
    const take = trust(await engine.readRowAttribution({ kind: 'take', pageId: Number(page.id), rowNum: 1 }));
    const timeline = trust(await engine.readRowAttribution({ kind: 'timeline', id: Number(entry!.id), pageId: Number(page.id) }));
    // The stored tier and origin, not the column default `unknown` and NULL.
    expect(take).toEqual({ trust_tier: 'agent_written', write_origin: expect.objectContaining(origin) });
    expect(take).toEqual(timeline);
    return { take, timeline };
  });
});

// A plain parity case passes on a typed refusal, so the Rust arm must compare every case here: a refusal is the regression.
test('the Rust arm compares every row-attribution case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/row-attribution.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged })
    .toEqual({ compared: 3, refused: 0, diverged: 0 });
});
