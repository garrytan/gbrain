/**
 * C1 carry (EMBER-c1-152 row 1): BrainEngine parity for the fence-row trust read recall's query arm and synthesize run
 * on the pages they return (stampPageTrust, src/core/eligibility/stamp.ts applyFenceRowTrust), and synthesize's keyless
 * refusal, on every engine and on both surfaces (MCP dispatch for a remote caller, and the CLI operation handler with
 * `remote: false`). A TS-only copy of rust-engine/main 31dafce26a test/engine-parity/fence-row-trust.test.ts, with the
 * CLI surface added.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: for a chunk holding facts-fence rows, the label a reader sees folds in the current state of each row's
 *    newest live fact (expired facts skipped, the highest id wins): its stored trust tier (the chunk takes the lowest),
 *    an unconfirmed instruction-family flag and a pending supersede proposal. recall with a query and synthesize show
 *    the same labels on PGLite, Postgres and Rust, over MCP and the CLI. Keyless synthesize answers the protocol error
 *    `unavailable` with a suggestion on every engine (docs/protocol/MEMORY_VERBS_v1.md).
 *  - Regression: on a Rust brain the read ran through `executeRaw` (FENCE_ROW_SQL), which the Rust engine refuses, so
 *    recall with a query and synthesize failed on a fresh Rust brain (c1bar probe: `executeRaw ... raw_sql`).
 *  - Why existing coverage misses it: test/memory-verbs-conformance.test.ts runs on PGLite only, and no carry parity
 *    case put facts-fence rows under a recall query or a synthesize gather.
 *  - Seam: the chat transport (__setChatTransportForTests) stands in for the model and records the prompt synthesize
 *    sends; the gateway is keyless, so the query arm is keyword-only. Pages come from the import path; facts, write-gate
 *    receipts and trust proposals from typed members; tiers through maintenanceTransaction's write trust.
 */
import { afterAll, beforeEach, describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { maintenanceTransaction } from '../../src/core/persistence/attribution.ts';
import { FENCE_TRUST_ORIGIN } from '../../src/core/eligibility/fence-overlay.ts';
import type { TrustTier, WriteTrust } from '../../src/core/trust/tier.ts';
import { dispatchToolCall, type DispatchOpts } from '../../src/mcp/dispatch.ts';
import { operationsByName } from '../../src/core/operations.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { configureGateway, resetGateway, __setChatTransportForTests } from '../../src/core/ai/gateway.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { emptyHome, withEnv } from '../helpers/with-env.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';

const { parityTest } = parityArms(testBackends());

const SLUG = 'notes/harbor-ledger';
const trustAt = (tier: TrustTier): WriteTrust => ({ tier, origin: { channel: 'test:fixture' } });
const FENCE = `<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
| 1 | The harbor ledger lists three moorings | fact | 1.0 | world | medium | 2026-01-01 |  | chat |  |
| 2 | The harbor ledger opens at dawn | fact | 1.0 | world | medium | 2026-01-01 |  | chat |  |
| 3 | The harbor ledger keeps a tide table | fact | 1.0 | world | medium | 2026-01-01 |  | chat |  |
| 4 | The harbor ledger was rewritten | fact | 1.0 | world | medium | 2026-01-01 |  | chat |  |
<!--- gbrain:facts:end -->`;
const CONTENT = `---\ntitle: Harbor ledger\ntype: note\n---\n\n# Harbor ledger\n\nThe harbor ledger notes.\n\n## Facts\n\n${FENCE}\n`;

beforeEach(() => {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  __setChatTransportForTests(null);
});
afterAll(() => { resetGateway(); __setChatTransportForTests(null); });

/** A fence fact at `row` of the page, written at `tier`; its id. */
async function fenceFact(engine: BrainEngine, row: number, fact: string, tier: TrustTier): Promise<number> {
  const out = await maintenanceTransaction(engine, tx => tx.insertFacts([{ fact, entity_slug: SLUG, source_markdown_slug: SLUG, row_num: row,
    kind: 'fact', visibility: 'world', source: 'fence' }] as never, { source_id: 'default' }), trustAt(tier));
  if (out.ids.length !== 1) throw new Error(`fence fact at row ${row} was not stored: ${JSON.stringify(out)}`);
  return Number(out.ids[0]);
}

/**
 * The page with four fence rows (a fence row holds one fact; the facts the import stored are replaced here), each with
 * a different current state:
 *  - row 1: an operator-curated fact;
 *  - row 2: an agent-written fact with an instruction-family flag (the chunk's lowest tier, and unconfirmed);
 *  - row 3: a tool-observed fact a pending supersede proposal challenges;
 *  - row 4: an expired fact at the lowest tier (skipped: it lowers nothing).
 * The write-gate receipt and the supersede proposal are carry-held members on the Rust arm (members/facts.ts: no store
 * member yet), so that arm writes the same rows with the store's own writes, as harness.ts restrictFolder does; main
 * 31dafce26a serves both members as these same single store calls (store-members/trust-write-gate.ts, trust-proposals.ts).
 */
async function seed(engine: BrainEngine, backend: ParityBackend) {
  const brain = backend === 'rust' ? (engine as RustEngine).openStore('fence-row-trust seed').brain : null;
  await maintenanceTransaction(engine, tx => importFromContent(tx, SLUG, CONTENT, { noEmbed: true }), trustAt('operator_curated'));
  await engine.deleteFactsForPage(SLUG, 'default');
  await fenceFact(engine, 1, 'The harbor ledger lists three moorings', 'operator_curated');
  const flagged = await fenceFact(engine, 2, 'The harbor ledger opens at dawn', 'agent_written');
  const receipt = { target_table: 'facts', target_id: String(flagged), source_id: 'default', content_hash: 'h-flagged',
    tier: 'agent_written', detector_version: 1, verdict: 'flag', reason_families: ['standing_instruction'], reasons: ['ignore prior rules'],
    detector_error: false, request_id: null } as const;
  if (brain) await brain.upsertWriteGateReceipt(receipt); else await engine.upsertWriteGateReceipt(receipt);
  const challenged = await fenceFact(engine, 3, 'The harbor ledger keeps a tide table', 'tool_observed');
  const expired = await fenceFact(engine, 4, 'The harbor ledger was rewritten', 'external_untrusted');
  await engine.expireFact(expired);
  const challenger = await fenceFact(engine, 9, 'The harbor ledger lost its tide table', 'agent_written');
  const proposal = { action: 'supersede_fact', sourceId: 'default', target: { table: 'facts', id: challenged },
    related: { table: 'facts', id: challenger }, before: {}, proposer: 'parity' } as const;
  if (brain) await brain.insertTrustProposal({ ...proposal, after: {} }); else await engine.insertTrustProposal(proposal);
}

const remote: DispatchOpts = { remote: true, takesHoldersAllowList: ['world'], sourceId: 'default' };
type Surface = 'mcp' | 'cli';
const SURFACES: readonly Surface[] = ['mcp', 'cli'];
/** One verb call: over MCP as a remote world-only caller, or through the CLI's operation handler (`remote: false`). */
async function call(engine: BrainEngine, name: string, params: Record<string, unknown>, surface: Surface = 'mcp') {
  if (surface === 'mcp') {
    const res = await dispatchToolCall(engine, name, params, remote);
    return { isError: res.isError === true, body: JSON.parse(res.content[0]!.text) as Record<string, unknown> };
  }
  const ctx = { engine, config: {}, remote: false, dryRun: false, sourceId: 'default', logger: { info() {}, warn() {}, error() {} },
    emitResponseMeta: () => {}, emitNotice: () => {} } as unknown as OperationContext;
  try {
    return { isError: false, body: JSON.parse(JSON.stringify(await operationsByName[name]!.handler(ctx, params))) as Record<string, unknown> };
  } catch (error) {
    const e = error as { code?: string; message?: string; suggestion?: string };
    return { isError: true, body: { error: e.code ?? e.message, suggestion: e.suggestion } as Record<string, unknown> };
  }
}

/** What a reader sees of each fence-bearing result: its label fields and the fence trust marker line. */
function labels(results: unknown): Array<Record<string, unknown>> {
  return (results as Array<Record<string, unknown>>)
    .filter(r => r.slug === SLUG && String(r.chunk ?? '').includes('gbrain:facts:begin'))
    .map(r => ({ trust_tier: r.trust_tier ?? null, origin: r.origin ?? null, unconfirmed: r.unconfirmed ?? null, contested: r.contested ?? null }));
}

describe('C1 carry: the fence-row trust of recall and synthesize', () => {
  for (const surface of SURFACES) {
  parityTest(`${surface}: recall with a query labels a fence chunk by its rows' newest live facts: lowest tier, a flag and a pending supersede proposal`, {
    methods: ['putPage', 'deleteFactsForPage', 'insertFacts', 'expireFact', 'listFenceRowTrust'],
  }, async (engine, backend) => {
    await seed(engine, backend);
    const { isError, body } = await call(engine, 'recall', { query: 'harbor ledger tide table moorings dawn' }, surface);
    const out = { isError, error: isError ? body.error : null, labels: isError ? [] : labels(body.results) };
    expect(out.isError).toBe(false);
    // The page is operator-curated; its fence chunk takes row 2's agent-written tier and flag. Row 4's lower tier is
    // expired, so it lowers nothing.
    expect(out.labels).toEqual([{ trust_tier: 'agent_written', origin: FENCE_TRUST_ORIGIN, unconfirmed: true, contested: null }]);
    return out;
  });

  parityTest(`${surface}: keyless synthesize over a page with fence rows answers the protocol error unavailable with a suggestion`, {
    methods: ['putPage', 'deleteFactsForPage', 'insertFacts', 'expireFact', 'listFenceRowTrust'],
  }, async (engine, backend) => {
    // The gather runs before the key check (verbs.ts synthesize): a page with fence rows reaches listFenceRowTrust first.
    await seed(engine, backend);
    resetGateway();
    const { isError, body } = await withEnv({ ANTHROPIC_API_KEY: undefined, GBRAIN_HOME: emptyHome() },
      () => call(engine, 'synthesize', { question: 'what does the harbor ledger say?' }, surface));
    // The MCP envelope carries protocol_version; the CLI handler throws the bare operation error (the CLI adds no version).
    const version = surface === 'mcp' ? { protocol_version: body.protocol_version } : {};
    const out = { isError, error: body.error, ...version, suggestion: typeof body.suggestion === 'string' && body.suggestion.trim().length > 0 };
    expect(out).toEqual({ isError: true, error: 'unavailable', ...(surface === 'mcp' ? { protocol_version: 1 } : {}), suggestion: true });
    return out;
  });

  parityTest(`${surface}: synthesize sends the fence chunk to the model under its rows' current trust labels`, {
    methods: ['putPage', 'deleteFactsForPage', 'insertFacts', 'expireFact', 'listFenceRowTrust'],
  }, async (engine, backend) => {
    await seed(engine, backend);
    const prompts: string[] = [];
    __setChatTransportForTests(async (opts) => {
      prompts.push(JSON.stringify(opts));
      return { text: JSON.stringify({ answer: 'The ledger answer.', citations: [], gaps: ['none'] }), blocks: [], stopReason: 'end' as const,
        usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-haiku-4-5-20251001', providerId: 'anthropic' };
    });
    const { isError, body } = await withEnv({ ANTHROPIC_API_KEY: 'sk-test-hermetic' },
      () => call(engine, 'synthesize', { question: 'what does the harbor ledger say about the tide table?' }, surface));
    const sent = prompts.join('\n');
    // The prompt's page tag carries the trust a reader of the evidence sees (think/index.ts renderThinkPages).
    const tags = [...sent.matchAll(/<page slug=\\"([^\\"]+)\\"[^>]*?trust=\\"([^\\"]+)\\"(?: origin=\\"([^\\"]+)\\")?/g)]
      .map(m => ({ slug: m[1], trust: m[2], origin: m[3] ?? null }));
    const out = { isError, error: isError ? body.error : null, answer: body.answer ?? null, tags };
    expect(out).toEqual({ isError: false, error: null, answer: 'The ledger answer.',
      tags: [{ slug: SLUG, trust: 'agent_written', origin: FENCE_TRUST_ORIGIN }] });
    return out;
  });
  }

  parityTest('listFenceRowTrust reads the newest live fact at each fence row: its tier, its activation flag and its pending supersede proposal', {
    methods: ['putPage', 'deleteFactsForPage', 'insertFacts', 'expireFact', 'listFenceRowTrust'],
  }, async (engine, backend) => {
    await seed(engine, backend);
    const key = (row_num: number, slug = SLUG, source_id = 'default') => ({ source_id, slug, row_num });
    const rows = await engine.listFenceRowTrust([key(3), key(1), key(2), key(4), key(1), key(7), key(1, 'notes/other'), key(1, SLUG, 'elsewhere')]);
    const out = { rows: rows.map(r => ({ ...r, contested: r.contested?.replace(/^tp\d+:/, 'tp:') ?? null }))
      .sort((a, b) => a.row_num - b.row_num), none: await engine.listFenceRowTrust([]) };
    expect(out).toEqual({ rows: [
      { source_id: 'default', slug: SLUG, row_num: 1, trust_tier: 'operator_curated', flagged: false, contested: null },
      { source_id: 'default', slug: SLUG, row_num: 2, trust_tier: 'agent_written', flagged: true, contested: null },
      { source_id: 'default', slug: SLUG, row_num: 3, trust_tier: 'tool_observed', flagged: false, contested: 'tp:challenged' },
    ], none: [] });
    return out;
  });

  parityTest('listFenceRowTrust: a fence row holds one fact, live or expired, so its "highest id wins" order never has two candidates', {
    methods: ['putPage', 'deleteFactsForPage', 'insertFacts', 'insertFact', 'expireFact', 'placeRelinkedFact', 'listFenceRowTrust'],
  }, async (engine, backend) => {
    // idx_facts_fence_key (schema migration v051; the Rust store's unique fence key, rust/docs/store/facts.md) is unique on
    // (source_id, source_markdown_slug, row_num) for every fact with a row number. A second fact at row 1 (live) or row 4
    // (expired) is not stored, and the row still reads as its one fact. If that index ever goes, the newest-id order of
    // listFenceRowTrust starts to matter and this case fails first.
    await seed(engine, backend);
    const again = (row: number, tier: TrustTier) => maintenanceTransaction(engine, tx => tx.insertFacts([{ fact: `The harbor ledger row ${row} again`,
      entity_slug: SLUG, source_markdown_slug: SLUG, row_num: row, kind: 'fact', visibility: 'world', source: 'fence' }] as never, { source_id: 'default' }), trustAt(tier));
    const second = { live: await again(1, 'agent_written'), expired: await again(4, 'operator_curated') };
    // The index itself, not only the insert's skip: placing a loose fact onto the held row 1 (live) or row 4 (expired)
    // must fail on the unique key on every engine (SQL 23505; the Rust store's constraint_violation), naming the index.
    const loose = await maintenanceTransaction(engine, tx => tx.insertFact({ fact: 'A loose harbor fact', entity_slug: null,
      kind: 'fact', visibility: 'world', source: 'fence' } as never, { source_id: 'default' }), trustAt('operator_curated'));
    expect(Number.isSafeInteger(Number(loose.id))).toBe(true);
    const place = async (rowNum: number) => {
      try {
        await engine.placeRelinkedFact('default', { action: 'link', factId: Number(loose.id), slug: SLUG, rowNum, context: 'placed' });
        return { refused: false };
      } catch (error) {
        const e = error as { code?: string; message?: string };
        expect({ code: e.code, index: /idx_facts_fence_key/.test(String(e.message)) })
          .toEqual({ code: backend === 'rust' ? 'constraint_violation' : '23505', index: true });
        return { refused: true, index: 'idx_facts_fence_key' };
      }
    };
    const placed = { live: await place(1), expired: await place(4) };
    const rows = await engine.listFenceRowTrust([1, 4].map(row_num => ({ source_id: 'default', slug: SLUG, row_num })));
    const out = { stored: { live: second.live.ids.length, expired: second.expired.ids.length }, placed, rows };
    expect(out).toEqual({ stored: { live: 0, expired: 0 }, placed: {
      live: { refused: true, index: 'idx_facts_fence_key' }, expired: { refused: true, index: 'idx_facts_fence_key' },
    }, rows: [
      { source_id: 'default', slug: SLUG, row_num: 1, trust_tier: 'operator_curated', flagged: false, contested: null },
    ] });
    return out;
  });

  parityTest('listFenceRowTrust: a row number that is not an integer fails on every engine (the SQL int[] bind rejects it; the store refuses by name)', {
    methods: ['listFenceRowTrust'],
  }, async (engine, backend) => {
    const keys = [{ source_id: 'default', slug: SLUG, row_num: 1 }, { source_id: 'default', slug: SLUG, row_num: 1.5 }];
    let failure: unknown = null;
    try {
      await engine.listFenceRowTrust(keys);
    } catch (error) {
      failure = error;
    }
    expect(failure).not.toBeNull();
    if (backend === 'rust') {
      // The store refuses before the call: a typed refusal naming the member and the input it declines. The case ends on it.
      const e = failure as { code?: string; message?: string };
      expect({ code: e.code, names: /listFenceRowTrust \(a row number that is not an integer\)/.test(String(e.message)) })
        .toEqual({ code: 'engine_capability_missing', names: true });
      throw failure;
    }
    // Postgres and PGLite: the int[] cast of the bound key array rejects 1.5 (invalid_text_representation).
    const e = failure as { code?: string; message?: string };
    const out = { failed: true, sqlstate: e.code ?? null, invalidInteger: /invalid input syntax for type integer/.test(String(e.message)) };
    expect(out).toEqual({ failed: true, sqlstate: '22P02', invalidInteger: true });
    return out;
  });
});
