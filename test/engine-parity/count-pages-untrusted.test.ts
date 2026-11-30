/**
 * BrainEngine parity: page counts under a remote caller's read policy (`countPagesBy` with `untrusted`), and the three
 * tools that read them for a remote (MCP) caller: get_stats with `by`, get_backlinks with a `type` filter, and the
 * unused-type notice of an empty list_pages.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: countPagesBy with an `untrusted` policy counts only the pages PGLite's `pageReadFilter(.., live)` admits:
 *    any policy object hides a quarantined page, `excludePrivate` a private page, `minTrust` a page below the floor and
 *    `suppressFlagged` an agent-written page with an instruction-family flag receipt; with `since` and with a type
 *    grouper too. The same on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm with
 *    GBRAIN_TEST_RUST_ARM=1). Through the operation handler and the MCP dispatcher, a remote caller (`remote: true`) gets
 *    the same get_stats `by=source,type` counts (with and without `since`, with `collapse_aliases`), the same
 *    get_backlinks type check (a visible type answers with its info notice, an unknown one is refused naming the types
 *    the caller can read) and the same list_pages notice text, byte for byte on every arm.
 *  - Regression: stats-by.ts passes the caller's policy as `untrusted` for every remote caller. The Rust adapter refused
 *    the option ("countPagesBy (option untrusted)"), so on a Rust brain an MCP get_stats with `by` failed, get_backlinks
 *    with a `type` filter failed, and list_pages dropped its notice without a word.
 *  - Why existing coverage misses it: pages.test.ts "countPagesBy counts live pages per source and type" runs only a
 *    trusted caller (no `untrusted`), so an engine that refuses or ignores the option passes it.
 *  - Seam: none. Real engines; pages are written in a transaction whose write trust settings declare the tier, receipts
 *    go through the typed write-gate member, and the tools run through the real handler and dispatcher. get_backlinks runs
 *    with `search.remote_private_pages` visible: under the default policy its target lookup is raw SQL the Rust store
 *    does not serve (a separate stop), which would hide the count read this file pins.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { operationsByName } from '../../src/core/operations.ts';
import type { UntrustedReadPolicy } from '../../src/core/page-find.ts';
import { QUARANTINE_KEY } from '../../src/core/quarantine.ts';
import { __resetPrivateVisibilityCacheForTests, REMOTE_PRIVATE_PAGES_KEY } from '../../src/core/search/private-visibility.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { createSource, parityArms, sorted, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

/** Run `fn` in a transaction whose write trust settings declare `tier`; `null` writes with no declared tier. */
function declared<T>(engine: BrainEngine, tier: string | null, fn: (tx: BrainEngine) => Promise<T>): Promise<T> {
  if (tier === null) return fn(engine);
  return engine.transaction(async (tx) => {
    await tx.applyTransactionSettings(['gbrain.write_trust_tier', 'gbrain.write_origin'], [tier, JSON.stringify({ channel: tier })]);
    return fn(tx);
  });
}

const receipt = (families: string[]) => ({
  content_hash: 'h1', tier: 'agent_written', detector_version: 1, verdict: 'flag' as const, reason_families: families,
  reasons: families.map(f => `${f} found`), detector_error: false, request_id: null,
});

/**
 * The pages, each with what makes a policy field change a count: `private` (excludePrivate), `quarantine` (any policy),
 * `tier` (minTrust), `flag` (suppressFlagged with an agent-written tier). `date` is the effective date `since` reads.
 */
const PAGES: Array<{ slug: string; type: string; date: string; tier?: string; flag?: string[]; private?: true; quarantine?: true; source?: string }> = [
  { slug: 'companies/acme-example', type: 'company', date: '2026-06-01', tier: 'operator_curated' },
  { slug: 'people/alice-example', type: 'person', date: '2026-06-01', tier: 'operator_curated' },
  { slug: 'people/charlie-example', type: 'person', date: '2025-01-01', tier: 'operator_curated' },
  { slug: 'people/private-example', type: 'person', date: '2026-06-01', tier: 'operator_curated', private: true },
  { slug: 'notes/quarantined', type: 'note', date: '2026-06-01', tier: 'operator_curated', quarantine: true },
  { slug: 'notes/outside', type: 'note', date: '2026-06-01', tier: 'external_untrusted' },
  { slug: 'notes/agent-flagged', type: 'note', date: '2026-06-01', tier: 'agent_written', flag: ['override'] },
  { slug: 'notes/agent', type: 'note', date: '2025-01-01', tier: 'agent_written' },
  { slug: 'people/alice-example', type: 'person', date: '2026-06-01', tier: 'operator_curated', source: 'alt' },
  { slug: 'meetings/alt-private', type: 'meeting', date: '2026-06-01', tier: 'operator_curated', private: true, source: 'alt' },
];

async function seed(engine: BrainEngine, backend: ParityBackend): Promise<void> {
  __resetPrivateVisibilityCacheForTests();
  await createSource(engine, backend, 'alt');
  for (const p of PAGES) {
    const sourceId = p.source ?? 'default';
    await declared(engine, p.tier ?? null, (tx) => tx.putPage(p.slug, {
      type: p.type, title: p.slug, compiled_truth: `${p.slug} body`, timeline: '',
      effective_date: new Date(`${p.date}T00:00:00Z`), effective_date_source: 'date',
      frontmatter: { date: p.date, ...(p.private ? { visibility: 'private' } : {}), ...(p.quarantine ? { [QUARANTINE_KEY]: { reason: 'parity' } } : {}) },
    }, { sourceId }));
    if (p.flag) await engine.upsertPageWriteGateReceipt(sourceId, p.slug, receipt(p.flag));
  }
  await engine.addLink('people/alice-example', 'companies/acme-example', 'Works at companies/acme-example.', 'mentions', 'markdown',
    undefined, undefined, { fromSourceId: 'default', toSourceId: 'default' });
}

/** The count policies every member read runs under; `trusted` passes none. */
const POLICIES: Record<string, UntrustedReadPolicy | undefined> = {
  trusted: undefined,
  empty: {},
  owner: { excludePrivate: false },
  private: { excludePrivate: true },
  floor: { minTrust: 'agent_written' },
  curatedFloor: { excludePrivate: true, minTrust: 'operator_curated' },
  suppressed: { suppressFlagged: true },
  all: { excludePrivate: true, minTrust: 'agent_written', suppressFlagged: true },
};

const view = (counts: Awaited<ReturnType<BrainEngine['countPagesBy']>>) => ({
  bySourceType: sorted(counts.bySourceType, (r) => `${r.source_id}:${r.type}`),
  byTypeGroup: sorted(counts.byTypeGroup, (r) => r.group),
  total: counts.total,
});

function remoteCtx(engine: BrainEngine, backend: ParityBackend, notices: unknown[]): OperationContext {
  return { engine, config: { engine: backend === 'rust' ? 'pglite' : backend }, remote: true, transport: 'stdio', dryRun: false,
    sourceId: 'default', auth: { allowedSources: ['default', 'alt'] }, takesHoldersAllowList: ['world'],
    logger: { info() {}, warn() {}, error() {} }, emitNotice(n: unknown) { notices.push(n); } } as unknown as OperationContext;
}

/** The op's answer as a remote caller sees it: the result or the error's code, message and hint, and the notices it emitted. */
async function answer(engine: BrainEngine, backend: ParityBackend, op: string, params: Record<string, unknown>): Promise<unknown> {
  const notices: unknown[] = [];
  try {
    const ok = await operationsByName[op]!.handler(remoteCtx(engine, backend, notices), params);
    return { ok, notices };
  } catch (e) {
    const err = e as { code?: string; message?: string; suggestion?: string; detail?: string };
    if (err.code === 'engine_capability_missing') throw e;
    return { error: { code: err.code, message: err.message, suggestion: err.suggestion, detail: err.detail }, notices };
  }
}

/** get_backlinks `group: page` rows carry each arm's own write time as `date`: compare the rest. */
const stable = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (k, v) => (k === 'date' ? '<date>' : v)));

/** An MCP answer with only each row's write time masked in its text: every other byte is compared across arms. */
const maskDates = (value: unknown): unknown => JSON.parse(JSON.stringify(value).replace(/\\"date\\":\\"[0-9T:.Z-]+\\"/g, '\\"date\\":\\"<date>\\"'));

const STATS_READS: Array<Record<string, unknown>> = [
  { by: 'source,type' },
  { by: 'source,type', since: '2026-01-01' },
  { by: 'type', collapse_aliases: true },
  { by: 'type', since: '2026-01-01', collapse_aliases: true },
  { by: 'source' },
];

const BACKLINK_READS: Array<Record<string, unknown>> = [
  { slug: 'companies/acme-example', group: 'page', type: 'person' },
  { slug: 'companies/acme-example', group: 'page', type: 'note' },
  { slug: 'companies/acme-example', group: 'page', type: 'zz-not-a-type' },
  { slug: 'companies/acme-example', type: 'note' },
];

describe('engine parity: page counts under a remote read policy', () => {
  parityTest(
    'countPagesBy under untrusted hides quarantined, private, below-floor and flagged pages, with since and a grouper',
    { methods: ['transaction', 'applyTransactionSettings', 'putPage', 'upsertPageWriteGateReceipt', 'addLink', 'countPagesBy'] },
    async (engine, backend) => {
      await seed(engine, backend);
      const grouper = (types: string[]) => types.map((t) => (t === 'person' ? 'people' : 'other'));
      const out: Record<string, unknown> = {};
      for (const [name, untrusted] of Object.entries(POLICIES)) {
        out[name] = {
          plain: view(await engine.countPagesBy({ untrusted })),
          since: view(await engine.countPagesBy({ since: '2026-01-01', untrusted })),
          grouped: view(await engine.countPagesBy({ untrusted }, grouper)),
          alt: view(await engine.countPagesBy({ sourceIds: ['alt'], untrusted })),
        };
      }
      const total = (name: string) => (out[name] as { plain: { total: { pages: number } } }).plain.total.pages;
      // Each policy field changes the count: quarantine (any policy), private, the floor and suppression.
      expect([total('trusted'), total('empty'), total('private'), total('floor'), total('suppressed'), total('all')]).toEqual([10, 9, 7, 8, 8, 5]);
      // `since` drops the two pages dated 2025 under every policy that kept them.
      expect((out.all as { since: { total: { pages: number } } }).since.total.pages).toBe(3);
      return out;
    },
  );

  parityTest(
    'a remote caller gets the same get_stats by counts, get_backlinks type check and list_pages notice',
    { methods: ['transaction', 'applyTransactionSettings', 'putPage', 'upsertPageWriteGateReceipt', 'addLink', 'countPagesBy', 'setConfig'] },
    async (engine, backend) => {
      await seed(engine, backend);
      const out: Record<string, unknown> = {};
      for (const params of STATS_READS) out[`get_stats ${JSON.stringify(params)}`] = await answer(engine, backend, 'get_stats', params);
      out['list_pages guessed type'] = await answer(engine, backend, 'list_pages', { type: 'zz-guessed' });
      expect(JSON.stringify(out['list_pages guessed type'])).toContain('No page you can read has type \\"zz-guessed\\"');
      // The policy hides the private, quarantined pages from the counts the caller sees.
      expect(out[`get_stats ${JSON.stringify(STATS_READS[0])}`]).not.toMatchObject({ error: expect.anything() });
      await engine.setConfig(REMOTE_PRIVATE_PAGES_KEY, 'visible');
      __resetPrivateVisibilityCacheForTests();
      for (const params of BACKLINK_READS) out[`get_backlinks ${JSON.stringify(params)}`] = stable(await answer(engine, backend, 'get_backlinks', params));
      out['visible get_stats by=source,type'] = await answer(engine, backend, 'get_stats', { by: 'source,type' });
      out['visible list_pages guessed type'] = await answer(engine, backend, 'list_pages', { type: 'zz-guessed' });
      expect(out[`get_backlinks ${JSON.stringify(BACKLINK_READS[2])}`]).toMatchObject({ error: { code: 'invalid_params' } });
      return out;
    },
  );

  parityTest(
    'MCP: get_stats by, get_backlinks with a type and an empty list_pages answer a remote caller byte for byte',
    { methods: ['transaction', 'applyTransactionSettings', 'putPage', 'upsertPageWriteGateReceipt', 'addLink', 'countPagesBy', 'setConfig'] },
    async (engine, backend) => {
      await seed(engine, backend);
      const opts = { remote: true, transport: 'stdio' as const, sourceId: 'default', takesHoldersAllowList: ['world'], config: { engine: backend } };
      const call = async (tool: string, params: Record<string, unknown>) => maskDates(await dispatchToolCall(engine, tool, { ...params }, opts as never));
      const out: Record<string, unknown> = {};
      for (const params of STATS_READS) out[`get_stats ${JSON.stringify(params)}`] = await call('get_stats', params);
      out['list_pages guessed type'] = await call('list_pages', { type: 'zz-guessed' });
      await engine.setConfig(REMOTE_PRIVATE_PAGES_KEY, 'visible');
      __resetPrivateVisibilityCacheForTests();
      for (const params of BACKLINK_READS) out[`get_backlinks ${JSON.stringify(params)}`] = await call('get_backlinks', params);
      for (const [key, value] of Object.entries(out)) expect({ key, isError: (value as { isError?: boolean }).isError === true }).toEqual({ key, isError: key.includes('zz-not-a-type') });
      return out;
    },
  );
});
