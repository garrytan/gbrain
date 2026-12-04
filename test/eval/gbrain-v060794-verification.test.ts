// Value: protects=v0.60.794.0 keyless regression coverage for #10865/#10867/#10876 and budget-ledger Dec 1 rate sync; fails_when=10-slot temporal history regresses on BG1-C S8 facts, GBRAIN_F6=1 inline extraction leaks default-on/HTTP/zero-cap calls or drops incremental facts, or Dec 1 vendor pricing/thinking_by_default/budget-ledger drifts; seam=gbrain PGLiteEngine + dispatchToolCall + BudgetMeter + budget-ledger; no_claim=paid provider latency or full-benchmark accuracy
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from 'gbrain/pglite-engine';
import {
  __setChatTransportForTests,
  __setEmbedTransportForTests,
  configureGateway,
  resetGateway,
  type ChatOpts,
  type ChatResult,
} from 'gbrain/ai/gateway';
import { canonicalLookup } from 'gbrain/core/model-pricing';
import {
  SLOT_DIMENSION_ALIASES,
  SLOT_DIMENSIONS,
  deriveSlotEnds,
  normalizeSlot,
} from '../../node_modules/gbrain/src/core/facts/slots.ts';
import {
  extractTemporalWindows,
  isTemporalHistoryQuery,
  readSlotHistory,
  slotHistoryDimensions,
} from '../../node_modules/gbrain/src/core/search/slot-history.ts';
import {
  isF6IncrementalEnabled,
  resolveF6IncrementalMaxCostUsd,
} from '../../node_modules/gbrain/src/core/facts/f6-incremental.ts';
import { managedPersistenceEnabled } from '../../node_modules/gbrain/src/core/persistence/ownership.ts';
import { dispatchToolCall } from '../../node_modules/gbrain/src/mcp/dispatch.ts';
import {
  BudgetMeter,
  _resetBudgetMeterWarningsForTest,
} from '../../node_modules/gbrain/src/core/cycle/budget-meter.ts';
import {
  googleSupportsPromptCache,
  googleThinkingByDefault,
} from '../../node_modules/gbrain/src/core/ai/recipes/google.ts';
import {
  CHAT_PRICE_OVERRIDES,
  chatPrice,
  priceRequest,
  responseUsd,
} from '../../eval/runner/budget-ledger.ts';

const ORIGINAL_FETCH = globalThis.fetch;
const GUARDED_ENV_VARS = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'VOYAGE_API_KEY',
  'PARTICLE_API_KEY',
  'DEEPSEEK_API_KEY',
  'XAI_API_KEY',
  'OPENROUTER_API_KEY',
  'GROQ_API_KEY',
  'GBRAIN_F6',
  'GBRAIN_F6_EXTRACT_CAP_USD',
  'GBRAIN_F6_INCREMENTAL_TIMEOUT_MS',
  'GBRAIN_F6_INCREMENTAL_MAX_SYNC_SLUGS',
] as const;

let savedEnv: Record<string, string | undefined> = {};
const tempDirs: string[] = [];

function freshTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function openMemoryBrain(): Promise<PGLiteEngine> {
  const engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.setConfig('embedding_disabled', 'true');
  await engine.setConfig('facts.default_visibility', 'world');
  return engine;
}

beforeEach(() => {
  savedEnv = {};
  for (const key of GUARDED_ENV_VARS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    throw new Error(`Keyless guard blocked outbound fetch to ${url}`);
  }) as unknown as typeof fetch;
});

afterEach(() => {
  resetGateway();
  __setChatTransportForTests(null);
  __setEmbedTransportForTests(null);
  globalThis.fetch = ORIGINAL_FETCH;
  for (const key of GUARDED_ENV_VARS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('gbrain v0.60.794.0 #10865: 10-slot vocabulary and general temporal history arm', () => {
  test('SLOT_DIMENSIONS holds all 10 single-valued slots from #10865 (plus #10901 scoped lead/vendor) while keeping multi-valued attributes outside', () => {
    for (const dim of [
      'budget',
      'compensation',
      'employer',
      'location',
      'manager',
      'plan',
      'role',
      'status',
      'team',
      'valuation',
    ]) {
      expect(SLOT_DIMENSIONS.has(dim)).toBe(true);
    }
    expect([...SLOT_DIMENSIONS].sort()).toEqual([
      'budget',
      'compensation',
      'employer',
      'lead',
      'location',
      'manager',
      'plan',
      'role',
      'status',
      'team',
      'valuation',
      'vendor',
    ]);

    expect(SLOT_DIMENSION_ALIASES.salary).toBe('compensation');
    expect(SLOT_DIMENSION_ALIASES.department).toBe('team');
    expect(SLOT_DIMENSION_ALIASES.boss).toBe('manager');
    expect(SLOT_DIMENSION_ALIASES.stage).toBe('status');
    expect(SLOT_DIMENSION_ALIASES.tier).toBe('plan');
    expect(SLOT_DIMENSION_ALIASES.market_cap).toBe('valuation');
    expect(SLOT_DIMENSION_ALIASES.spend_cap).toBe('budget');

    expect(normalizeSlot('salary', '$210k', 'people/alice-okafor')).toEqual({
      dimension: 'compensation',
      value: '$210k',
    });
    expect(normalizeSlot('boss', 'Devon Brooks', 'people/alice-okafor')).toEqual({
      dimension: 'manager',
      value: 'Devon Brooks',
    });

    for (const multiValued of ['pricing', 'address', 'policy', 'advisor', 'board', 'project', 'owner', 'education', 'relation', 'deadline']) {
      expect(SLOT_DIMENSIONS.has(multiValued)).toBe(false);
      expect(normalizeSlot(multiValued, 'value', 'companies/vantor-biotech')).toBeNull();
    }
  });

  test('deriveSlotEnds closes superseded stints on widened single-valued slots when a change cue is present', () => {
    const ends = deriveSlotEnds([
      {
        id: 1,
        source_id: 'default',
        entity_slug: 'people/alice-okafor',
        dimension: 'compensation',
        value_hash: 'v1',
        valid_from: '2025-01-10',
        source_markdown_slug: 'meetings/comp-1',
        fact: 'Alice Okafor earns $180k base salary.',
      },
      {
        id: 2,
        source_id: 'default',
        entity_slug: 'people/alice-okafor',
        dimension: 'compensation',
        value_hash: 'v2',
        valid_from: '2025-07-01',
        source_markdown_slug: 'meetings/comp-2',
        fact: 'Alice Okafor salary increased to $215k after review.',
      },
      {
        id: 3,
        source_id: 'default',
        entity_slug: 'companies/vantor-biotech',
        dimension: 'advisor',
        value_hash: 'a1',
        valid_from: '2025-02-01',
        source_markdown_slug: 'meetings/adv-1',
        fact: 'Marcus Chen joined as advisor.',
      },
      {
        id: 4,
        source_id: 'default',
        entity_slug: 'companies/vantor-biotech',
        dimension: 'advisor',
        value_hash: 'a2',
        valid_from: '2025-06-01',
        source_markdown_slug: 'meetings/adv-2',
        fact: 'Priya Nair also joined as advisor.',
      },
    ]);

    expect(ends.get(1)?.toISOString().slice(0, 10)).toBe('2025-07-01');
    expect(ends.has(2)).toBe(false);
    expect(ends.has(3)).toBe(false);
  });

  test('readSlotHistory retrieves widened slot histories and unslotted BG1-C S8 changing facts while vetoing current-value queries', async () => {
    const engine = await openMemoryBrain();
    try {
      await dispatchToolCall(engine, 'put_page', { slug: 'people/alice-okafor', content: '---\ntype: person\ntitle: Alice Okafor\n---\n\n# Alice Okafor\nEngineer.' }, { remote: false });
      await dispatchToolCall(engine, 'put_page', { slug: 'companies/vantor-biotech', content: '---\ntype: company\ntitle: Vantor Biotech\n---\n\n# Vantor Biotech\nBiotech.' }, { remote: false });
      await dispatchToolCall(engine, 'put_page', { slug: 'projects/project-halyard', content: '---\ntype: project\ntitle: Project Halyard\n---\n\n# Project Halyard\nInfra.' }, { remote: false });
      await dispatchToolCall(engine, 'put_page', { slug: 'projects/project-sandpiper', content: '---\ntype: project\ntitle: Project Sandpiper\n---\n\n# Project Sandpiper\nData.' }, { remote: false });

      const insertFact = async (p: { entity: string; fact: string; validFrom: string; dimension?: string; value?: string }) => {
        const hash = p.value ? new Bun.CryptoHasher('sha256').update(p.value.toLowerCase()).digest('hex').slice(0, 16) : null;
        await engine.executeRaw(
          `INSERT INTO facts (source_id, entity_slug, fact, kind, source, valid_from, dimension, value, value_hash, visibility, source_session, context)
           VALUES ($1, $2, $3, 'fact', 'extracted', $4::timestamptz, $5, $6, $7, 'world', 'test:s8', 'from conversations/2025-01-01/s1 segment 1')`,
          ['default', p.entity, p.fact, p.validFrom, p.dimension ?? null, p.value ?? null, hash],
        );
      };

      // Widened single-valued slots
      await insertFact({ entity: 'people/alice-okafor', fact: 'Alice Okafor earns $140,000 a year.', validFrom: '2024-01-10T00:00:00Z', dimension: 'compensation', value: '$140,000' });
      await insertFact({ entity: 'people/alice-okafor', fact: 'Alice Okafor salary increased to $185,000 a year.', validFrom: '2025-03-15T00:00:00Z', dimension: 'compensation', value: '$185,000' });
      await insertFact({ entity: 'people/alice-okafor', fact: 'Alice Okafor reports to Nadia Holm.', validFrom: '2024-02-01T00:00:00Z', dimension: 'manager', value: 'Nadia Holm' });
      await insertFact({ entity: 'people/alice-okafor', fact: 'Alice Okafor transferred and now reports to Oren Okonjo.', validFrom: '2025-07-01T00:00:00Z', dimension: 'manager', value: 'Oren Okonjo' });
      await insertFact({ entity: 'companies/vantor-biotech', fact: 'Vantor Biotech is valued at $40M.', validFrom: '2024-03-01T00:00:00Z', dimension: 'valuation', value: '$40M' });
      await insertFact({ entity: 'companies/vantor-biotech', fact: 'Vantor Biotech valuation increased to $120M.', validFrom: '2025-09-01T00:00:00Z', dimension: 'valuation', value: '$120M' });

      // Unslotted BG1-C S8 changing facts (dimension IS NULL)
      await insertFact({ entity: 'companies/vantor-biotech', fact: 'Wanjiru Tanaka runs operations at Vantor Biotech.', validFrom: '2024-05-01T00:00:00Z' });
      await insertFact({ entity: 'companies/vantor-biotech', fact: 'Hiro Vance took over operations at Vantor Biotech.', validFrom: '2025-01-12T00:00:00Z' });
      await insertFact({ entity: 'companies/vantor-biotech', fact: 'Soren Yeboah became head of operations at Vantor Biotech.', validFrom: '2025-10-03T00:00:00Z' });
      await insertFact({ entity: 'companies/vantor-biotech', fact: 'Vantor Biotech is headquartered in Adelaide.', validFrom: '2024-02-10T00:00:00Z' });
      await insertFact({ entity: 'companies/vantor-biotech', fact: 'Vantor Biotech moved its headquarters to Valencia.', validFrom: '2025-08-20T00:00:00Z' });
      await insertFact({ entity: 'projects/project-halyard', fact: 'Project Halyard uses Jasperwood Furniture as its vendor.', validFrom: '2024-06-01T00:00:00Z' });
      await insertFact({ entity: 'projects/project-halyard', fact: 'Project Halyard switched vendor to Copperleaf Systems.', validFrom: '2025-08-01T00:00:00Z' });
      await insertFact({ entity: 'projects/project-sandpiper', fact: 'Nadia Holm leads Project Sandpiper.', validFrom: '2024-04-01T00:00:00Z' });
      await insertFact({ entity: 'projects/project-sandpiper', fact: 'Ivo Sokolov took over as lead of Project Sandpiper.', validFrom: '2025-06-01T00:00:00Z' });

      const scope = { sourceId: 'default', remote: false, worldOnly: false, excludePrivate: false };
      const readScope = { sourceId: 'default', excludePrivate: false };

      expect(slotHistoryDimensions("List Alice Okafor's salaries, oldest first.")).toContain('compensation');
      const compHist = await readSlotHistory(engine, "List Alice Okafor's salaries, oldest first.", scope, readScope, '2026-12-01');
      expect(compHist).not.toBeNull();
      expect(compHist!.rows.map(r => r.fact)).toEqual([
        'Alice Okafor salary increased to $185,000 a year.',
        'Alice Okafor earns $140,000 a year.',
      ]);

      const mgrHist = await readSlotHistory(engine, 'Which managers has Alice Okafor reported to over time?', scope, readScope, '2026-12-01');
      expect(mgrHist).not.toBeNull();
      expect(mgrHist!.rows.map(r => r.fact).join(' | ')).toContain('Nadia Holm');
      expect(mgrHist!.rows.map(r => r.fact).join(' | ')).toContain('Oren Okonjo');

      const valHist = await readSlotHistory(engine, "How has Vantor Biotech's valuation changed from 2024 to 2025?", scope, readScope, '2026-12-01');
      expect(valHist).not.toBeNull();
      expect(valHist!.rows.map(r => r.fact).join(' | ')).toContain('$40M');
      expect(valHist!.rows.map(r => r.fact).join(' | ')).toContain('$120M');

      // Unslotted BG1-C S8 changing-fact queries via general dated-fact temporal history arm
      const opsQuery = 'In order from earliest, who has been in charge of operations at Vantor Biotech?';
      expect(isTemporalHistoryQuery(opsQuery)).toBe(true);
      const opsHist = await readSlotHistory(engine, opsQuery, scope, readScope, '2026-12-01');
      expect(opsHist).not.toBeNull();
      const opsByDate = [...opsHist!.rows]
        .sort((a, b) => new Date(a.valid_from!).getTime() - new Date(b.valid_from!).getTime())
        .map(r => r.fact);
      expect(opsByDate).toEqual([
        'Wanjiru Tanaka runs operations at Vantor Biotech.',
        'Hiro Vance took over operations at Vantor Biotech.',
        'Soren Yeboah became head of operations at Vantor Biotech.',
      ]);

      const hqHist = await readSlotHistory(engine, 'List the cities Vantor Biotech has been headquartered in, oldest first.', scope, readScope, '2026-12-01');
      expect(hqHist).not.toBeNull();
      expect(hqHist!.rows.map(r => r.fact).join(' | ')).toContain('Adelaide');
      expect(hqHist!.rows.map(r => r.fact).join(' | ')).toContain('Valencia');

      const vendorHist = await readSlotHistory(engine, 'List the vendors Project Halyard has used, oldest first.', scope, readScope, '2026-12-01');
      expect(vendorHist).not.toBeNull();
      expect(vendorHist!.rows.map(r => r.fact).join(' | ')).toContain('Jasperwood Furniture');
      expect(vendorHist!.rows.map(r => r.fact).join(' | ')).toContain('Copperleaf Systems');

      const leadHist = await readSlotHistory(engine, 'List the people who have led Project Sandpiper, oldest first.', scope, readScope, '2026-12-01');
      expect(leadHist).not.toBeNull();
      expect(leadHist!.rows.map(r => r.fact).join(' | ')).toContain('Nadia Holm');
      expect(leadHist!.rows.map(r => r.fact).join(' | ')).toContain('Ivo Sokolov');

      expect(extractTemporalWindows('Where did Alice Okafor work in Q1 2025?').length).toBeGreaterThan(0);

      // Current-value veto: must return null
      expect(await readSlotHistory(engine, "What is Alice Okafor's salary now?", scope, readScope, '2026-12-01')).toBeNull();
      expect(await readSlotHistory(engine, 'Who runs operations at Vantor Biotech now?', scope, readScope, '2026-12-01')).toBeNull();
    } finally {
      await engine.disconnect();
    }
  });
});

describe('gbrain v0.60.794.0 #10867: strictly opt-in GBRAIN_F6=1 inline extraction on incremental writes', () => {
  test('flag and cap parsing stay default-off and fail closed on invalid cap values', () => {
    expect(isF6IncrementalEnabled({})).toBe(false);
    expect(isF6IncrementalEnabled({ GBRAIN_F6: '0' })).toBe(false);
    expect(isF6IncrementalEnabled({ GBRAIN_F6: 'false' })).toBe(false);
    expect(isF6IncrementalEnabled({ GBRAIN_F6: '1' })).toBe(true);
    expect(isF6IncrementalEnabled({ GBRAIN_F6: 'true' })).toBe(true);
    expect(isF6IncrementalEnabled({ GBRAIN_F6: 'yes' })).toBe(true);
    expect(isF6IncrementalEnabled({ GBRAIN_F6: 'on' })).toBe(true);

    expect(resolveF6IncrementalMaxCostUsd({ GBRAIN_F6_EXTRACT_CAP_USD: '0' })).toEqual({ cap: 0, explicit: true });
    expect(resolveF6IncrementalMaxCostUsd({ GBRAIN_F6_EXTRACT_CAP_USD: '-1' })).toEqual({ cap: 0, explicit: true, invalid: true });
    expect(resolveF6IncrementalMaxCostUsd({ GBRAIN_F6_EXTRACT_CAP_USD: 'NaN' })).toEqual({ cap: 0, explicit: true, invalid: true });
    expect(resolveF6IncrementalMaxCostUsd({ GBRAIN_F6_EXTRACT_CAP_USD: '0.25' })).toEqual({ cap: 0.25, explicit: true });
  });

  test('put_page is default-OFF, runs inline extraction over local_stdio with GBRAIN_F6=1, fails closed on HTTP/zero-cap, and fails open on provider error', async () => {
    const engine = await openMemoryBrain();
    try {
      expect(await managedPersistenceEnabled(engine)).toBe(false);

      let chatCalls = 0;
      let failChat = false;

      resetGateway();
      configureGateway({
        chat_model: 'anthropic:claude-haiku-5-5',
        env: { ANTHROPIC_API_KEY: 'keyless-mock-token' },
      });
      __setChatTransportForTests(async (_opts: ChatOpts): Promise<ChatResult> => {
        chatCalls++;
        if (failChat) throw new Error('Simulated 503 provider outage');
        const userText = typeof _opts.messages?.[0]?.content === 'string'
          ? _opts.messages[0].content
          : JSON.stringify(_opts.messages ?? '');
        const isSlotTagging =
          (_opts.system ?? '').includes('slot') ||
          userText.includes('"slots"') ||
          userText.includes('slot_tagging');
        if (isSlotTagging) {
          const text = JSON.stringify({ slots: [{ i: 1, dimension: 'location', value: 'Zurich' }] });
          return {
            text,
            blocks: [{ type: 'text', text }],
            model: 'claude-haiku-5-5',
            providerId: 'anthropic',
            stopReason: 'end',
            usage: { input_tokens: 120, output_tokens: 30, cache_read_tokens: 0, cache_creation_tokens: 0 },
          };
        }
        const text = JSON.stringify({
          facts: [
            {
              fact: 'Nadia Holm moved to Zurich in April 2026.',
              kind: 'fact',
              entity: 'Nadia Holm',
              valid_from: '2026-04-10',
              confidence: 0.95,
              quote: 'Nadia Holm moved to Zurich on April 10, 2026.',
            },
          ],
        });
        return {
          text,
          blocks: [{ type: 'text', text }],
          model: 'claude-haiku-5-5',
          providerId: 'anthropic',
          stopReason: 'end',
          usage: { input_tokens: 200, output_tokens: 50, cache_read_tokens: 0, cache_creation_tokens: 0 },
        };
      });

      const conv = (n: number) => [
        '---',
        'type: conversation',
        `title: Conversation 2026-04-1${n}`,
        `date: 2026-04-1${n}`,
        '---',
        '',
        `**User** (2026-04-1${n} 9:00 AM): Nadia Holm moved to Zurich on April 10, 2026.`,
        '',
        `**Assistant** (2026-04-1${n} 9:01 AM): Noted that Nadia Holm relocated to Zurich.`,
        '',
      ].join('\n');

      // 1. Default OFF (GBRAIN_F6 unset): 0 chat calls, 0 facts
      delete process.env.GBRAIN_F6;
      chatCalls = 0;
      const rOff = await dispatchToolCall(
        engine,
        'put_page',
        { slug: 'conversations/2026-04-10/inc-off', content: conv(0) },
        { remote: true, sourceId: 'default' },
      );
      expect(rOff.isError).toBeFalsy();
      expect(chatCalls).toBe(0);
      const offFacts = await engine.executeRaw<{ c: string }>(
        `SELECT count(*)::text AS c FROM facts WHERE source_session LIKE '%inc-off%'`,
      );
      expect(Number(offFacts[0]?.c ?? 0)).toBe(0);

      // 2. Opt-in ON (GBRAIN_F6=1) over local_stdio (matches gbrain-defaults/shim.py incremental writes)
      process.env.GBRAIN_F6 = '1';
      process.env.GBRAIN_F6_EXTRACT_CAP_USD = '1';
      chatCalls = 0;
      const rStdio = await dispatchToolCall(
        engine,
        'put_page',
        { slug: 'conversations/2026-04-12/inc-on-stdio', content: conv(2) },
        { remote: true, transport: 'stdio', sourceId: 'default' } as Parameters<typeof dispatchToolCall>[3],
      );
      expect(rStdio.isError).toBeFalsy();
      expect(chatCalls).toBeGreaterThanOrEqual(1);
      const stdioFacts = await engine.executeRaw<{ fact: string; source_session: string; visibility: string; dimension: string | null; value: string | null }>(
        `SELECT fact, source_session, visibility, dimension, value FROM facts WHERE source_session = 'cli:extract-conversation-facts:conversations/2026-04-12/inc-on-stdio'`,
      );
      expect(stdioFacts.length).toBe(1);
      expect(stdioFacts[0]?.fact).toContain('Zurich');
      expect(stdioFacts[0]?.visibility).toBe('world');
      expect(stdioFacts[0]?.dimension).toBe('location');
      expect(stdioFacts[0]?.value).toBe('Zurich');

      const rec = await dispatchToolCall(
        engine,
        'recall',
        { query: 'Nadia Holm Zurich' },
        { remote: true, transport: 'stdio', sourceId: 'default' } as Parameters<typeof dispatchToolCall>[3],
      );
      expect(rec.isError).toBeFalsy();
      expect(rec.content[0]?.text ?? '').toContain('Zurich');

      // 3. Fail closed on HTTP transport: write commits cleanly while inline extraction makes 0 LLM calls
      chatCalls = 0;
      const rHttp = await dispatchToolCall(
        engine,
        'put_page',
        { slug: 'conversations/2026-04-13/inc-http', content: conv(3) },
        { remote: true, sourceId: 'default', transport: 'http' } as Parameters<typeof dispatchToolCall>[3],
      );
      expect(rHttp.isError).toBeFalsy();
      expect(chatCalls).toBe(0);
      expect(await engine.getPage('conversations/2026-04-13/inc-http')).not.toBeNull();

      // 4. Fail closed on zero extraction cap
      process.env.GBRAIN_F6_EXTRACT_CAP_USD = '0';
      chatCalls = 0;
      const rZeroCap = await dispatchToolCall(
        engine,
        'put_page',
        { slug: 'conversations/2026-04-14/inc-cap0', content: conv(4) },
        { remote: true, sourceId: 'default' },
      );
      expect(rZeroCap.isError).toBeFalsy();
      expect(chatCalls).toBe(0);

      // 5. Fail open on provider outage: committed page survives extraction failure
      process.env.GBRAIN_F6_EXTRACT_CAP_USD = '1';
      failChat = true;
      chatCalls = 0;
      const rOutage = await dispatchToolCall(
        engine,
        'put_page',
        { slug: 'conversations/2026-04-15/inc-503', content: conv(5) },
        { remote: true, sourceId: 'default' },
      );
      expect(rOutage.isError).toBeFalsy();
      expect(chatCalls).toBeGreaterThanOrEqual(1);
      const savedOutagePage = await engine.getPage('conversations/2026-04-15/inc-503');
      expect(savedOutagePage).not.toBeNull();
    } finally {
      await engine.disconnect();
    }
  });
});

describe('gbrain v0.60.794.0 #10876: Dec 1 pricing, BudgetMeter, Gemini 4 thinking_by_default, and budget-ledger sync', () => {
  test('canonicalLookup carries Dec 1 vendor rates and rejects untrusted prefixes and prototype keys', () => {
    expect(canonicalLookup('google:gemini-4-neon')).toMatchObject({ input: 3, output: 15, cache_read: 0.15 });
    expect(canonicalLookup('gemini-4-neon')).toMatchObject({ input: 3, output: 15, cache_read: 0.15 });
    expect(canonicalLookup('google:gemini-4-carbon')).toMatchObject({ input: 4, output: 20, cache_read: 0.2 });
    expect(canonicalLookup('google:gemini-4-argon')).toMatchObject({ input: 4, output: 20, cache_read: 0.2 });
    expect(canonicalLookup('google:gemini-4-hydrogen')).toMatchObject({ input: 1.5, output: 7.5, cache_read: 0.075 });
    expect(canonicalLookup('google:gemini-3.8-flash')).toMatchObject({ input: 0.75, output: 3.75, cache_read: 0.075 });
    expect(canonicalLookup('deepseek:deepseek-v4-pro')).toMatchObject({ input: 1.32, output: 3.96, cache_read: 0.044 });
    expect(canonicalLookup('deepseek:deepseek-v4.1-flash-1017')).toMatchObject({ input: 0.3, output: 1.2, cache_read: 0.006 });
    expect(canonicalLookup('deepseek:deepseek-v4-flash')).toMatchObject({ input: 0.3, output: 1.2, cache_read: 0.006 });
    expect(canonicalLookup('anthropic:claude-fable-5-2')).toMatchObject({ input: 8, output: 40, cache_read: 0.2, cache_write: 10 });
    expect(canonicalLookup('openai:gpt-6.1-terra')).toMatchObject({ input: 1, output: 5, cache_read: 0.05 });
    expect(canonicalLookup('xai:grok-4.7')).toMatchObject({ input: 2, output: 6, cache_read: 0.5 });
    expect(canonicalLookup('meta:muse-spark-1.3')).toMatchObject({ input: 1.25, output: 4.25, cache_read: 0.15 });

    // Security boundaries: mismatched providers, proxies, and prototype keys never match
    expect(canonicalLookup('proxy:gemini-4-neon')).toBeUndefined();
    expect(canonicalLookup('anthropic:gemini-4-neon')).toBeUndefined();
    expect(canonicalLookup('__proto__')).toBeUndefined();
    expect(canonicalLookup('constructor')).toBeUndefined();
  });

  test('BudgetMeter prices Gemini 4 Neon/Carbon and DeepSeek V4 Pro with zero BUDGET_METER_NO_PRICING warnings', () => {
    _resetBudgetMeterWarningsForTest();
    const auditDir = freshTempDir('v060794-bm-');
    const meter = new BudgetMeter({
      budgetUsd: 100,
      phase: 'auto_think',
      auditPath: join(auditDir, 'dream-budget.jsonl'),
    });

    const stderrChunks: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stderr.write;

    try {
      const neon = meter.check({
        modelId: 'google:gemini-4-neon',
        estimatedInputTokens: 1_000_000,
        maxOutputTokens: 100_000,
      });
      expect(neon.allowed).toBe(true);
      expect(neon.unpriced).toBeFalsy();
      expect(neon.estimatedCostUsd).toBeCloseTo(4.5, 6);

      const bareNeon = meter.check({
        modelId: 'gemini-4-neon',
        estimatedInputTokens: 1_000_000,
        maxOutputTokens: 100_000,
      });
      expect(bareNeon.allowed).toBe(true);
      expect(bareNeon.unpriced).toBeFalsy();
      expect(bareNeon.estimatedCostUsd).toBeCloseTo(4.5, 6);

      const carbon = meter.check({
        modelId: 'google:gemini-4-carbon',
        estimatedInputTokens: 1_000_000,
        maxOutputTokens: 100_000,
      });
      expect(carbon.allowed).toBe(true);
      expect(carbon.unpriced).toBeFalsy();
      expect(carbon.estimatedCostUsd).toBeCloseTo(6.0, 6);

      const deepseek = meter.check({
        modelId: 'deepseek:deepseek-v4-pro',
        estimatedInputTokens: 1_000_000,
        maxOutputTokens: 100_000,
      });
      expect(deepseek.allowed).toBe(true);
      expect(deepseek.unpriced).toBeFalsy();
      expect(deepseek.estimatedCostUsd).toBeCloseTo(1.716, 6);

      expect(stderrChunks.join('')).not.toContain('BUDGET_METER_NO_PRICING');
    } finally {
      process.stderr.write = origWrite;
    }
  });

  test('googleThinkingByDefault enables mandatory-thinking Gemini 4 and 3.8 Flash while excluding lite and non-chat variants', () => {
    for (const model of ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon', 'gemini-4-hydrogen', 'gemini-3.8-flash']) {
      expect(googleThinkingByDefault(model)).toBe(true);
      expect(googleSupportsPromptCache(model)).toBe(true);
    }
    for (const model of ['gemini-3.5-flash-lite', 'gemini-2.5-flash-lite', 'gemini-4-neon-image', 'gemini-4-neon-tts']) {
      expect(googleThinkingByDefault(model)).toBe(false);
    }
  });

  test('budget-ledger.ts syncs Dec 1 rates for Gemini 4 tiers, Fable 5.2, DeepSeek V4, Grok 4.7, and Muse Spark 1.3', () => {
    expect(chatPrice('gemini:gemini-4-neon')).toMatchObject({ input: 3, output: 15, cache_read: 0.15 });
    expect(chatPrice('gemini:gemini-4-carbon')).toMatchObject({ input: 4, output: 20, cache_read: 0.2 });
    expect(chatPrice('gemini:gemini-4-argon')).toMatchObject({ input: 4, output: 20, cache_read: 0.2 });
    expect(chatPrice('gemini:gemini-4-hydrogen')).toMatchObject({ input: 1.5, output: 7.5, cache_read: 0.075 });
    expect(chatPrice('gemini:gemini-3.8-flash')).toMatchObject({ input: 0.75, output: 3.75, cache_read: 0.075 });
    expect(CHAT_PRICE_OVERRIDES['anthropic:claude-fable-5-2']).toEqual({ input: 8, output: 40, cache_read: 0.2, cache_write: 10 });
    expect(chatPrice('anthropic:claude-fable-5-2')).toMatchObject({ input: 8, output: 40, cache_read: 0.2, cache_write: 10 });
    expect(chatPrice('deepseek:deepseek-v4-pro')).toMatchObject({ input: 1.32, output: 3.96, cache_read: 0.044 });
    expect(chatPrice('deepseek:deepseek-v4.1-flash-1017')).toMatchObject({ input: 0.3, output: 1.2, cache_read: 0.006 });
    expect(chatPrice('xai:grok-4.7')).toMatchObject({ input: 2, output: 6, cache_read: 0.5 });
    expect(chatPrice('meta:muse-spark-1.3')).toMatchObject({ input: 1.25, output: 4.25, cache_read: 0.15 });

    // Gemini OpenAI-compatible path prices both gemini-4-neon and newly synced gemini-4-hydrogen
    const neonReq = priceRequest('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', {
      model: 'gemini-4-neon',
      max_tokens: 1000,
      messages: [{ role: 'user', content: 'hello' }],
    });
    expect(neonReq).not.toBeNull();
    expect(neonReq!.provider).toBe('gemini');
    expect(neonReq!.model).toBe('gemini-4-neon');

    const hydrogenReq = priceRequest('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', {
      model: 'gemini-4-hydrogen',
      max_tokens: 1000,
      messages: [{ role: 'user', content: 'hello' }],
    });
    expect(hydrogenReq).not.toBeNull();
    expect(hydrogenReq!.provider).toBe('gemini');
    expect(hydrogenReq!.model).toBe('gemini-4-hydrogen');
    const hydrogenSettled = responseUsd('gemini', 'gemini-4-hydrogen', {
      usage: { prompt_tokens: 1_000_000, completion_tokens: 100_000, prompt_tokens_details: { cached_tokens: 500_000 } },
    });
    expect(hydrogenSettled).toBeCloseTo(0.5 * 1.5 + 0.5 * 0.075 + 0.1 * 7.5, 6);

    const fableReq = priceRequest('https://api.anthropic.com/v1/messages', {
      model: 'claude-fable-5-2',
      max_tokens: 1000,
      messages: [{ role: 'user', content: 'hello' }],
    });
    expect(fableReq).not.toBeNull();
    const fableSettled = responseUsd('anthropic', 'claude-fable-5-2', {
      usage: { input_tokens: 500_000, output_tokens: 100_000, cache_read_input_tokens: 500_000, cache_creation_input_tokens: 100_000 },
    });
    expect(fableSettled).toBeCloseTo(0.5 * 8 + 0.5 * 0.2 + 0.1 * 10 + 0.1 * 40, 6);
  });
});
