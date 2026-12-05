// Value: protects=v0.60.805.0 keyless regression coverage for #11048 (slot-history.ts _E_ entity placeholder on led...on queries, unslotted work* as role cues and work-stem guards, deal renewal price paraphrase routing and negative guards) and #11047 (supersede_penalty_survives_rerank post-rerank ordering and negative-score-safe demotion); fails_when=dev20 S6 project.lead|exact evicts under distractors, unslotted role baseline lines with works as drop out or idiomatic works-as-expected/generic work stems leak, dev20 S7 deal-01.price|paraphrase evicts or renewal dates/durations/current-value queries leak into pricing history, any dev20 S6/S7/S8 query misses Tier-1 gold or S1-S5 leaks into readSlotHistory, or superseded reranked pages outrank current pages when rank_priors is on; seam=gbrain PGLiteEngine + readSlotHistory + slotHistoryDimensions + isTemporalHistoryQuery + isCurrentValueQuery + extractTemporalWindows + CHANGE_CUE + hybridSearch + applyRankPriors + __setEmbedTransportForTests + __setRerankTransportForTests; why_new=v0.60.805.0 ships #11048 closing all 3 residual BG1-C slot-history gaps from v0.60.801.0 and #11047 supersede_penalty_survives_rerank not covered by prior pin tests; no_claim=paid provider extraction recall or full-benchmark accuracy
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGLiteEngine } from 'gbrain/pglite-engine';
import {
  __setChatTransportForTests,
  __setEmbedTransportForTests,
  __setRerankTransportForTests,
  configureGateway,
  resetGateway,
} from 'gbrain/ai/gateway';
import { hybridSearch, SUPERSEDE_PENALTY } from 'gbrain/search/hybrid';
import type { SearchResult } from 'gbrain/types';
import { valueHash } from '../../node_modules/gbrain/src/core/chronicle/ontology.ts';
import { withEngineScope } from '../../node_modules/gbrain/src/core/engine-scope.ts';
import { fallbackSlugify } from '../../node_modules/gbrain/src/core/entities/resolve.ts';
import { CHANGE_CUE } from '../../node_modules/gbrain/src/core/facts/slots.ts';
import { extractTemporalWindows, isCurrentValueQuery } from '../../node_modules/gbrain/src/core/search/facts-arm.ts';
import { __resetPrivateVisibilityCacheForTests } from '../../node_modules/gbrain/src/core/search/private-visibility.ts';
import { applyRankPriors, rankPriors } from '../../node_modules/gbrain/src/core/search/rank-priors.ts';
import {
  isTemporalHistoryQuery,
  readSlotHistory,
  slotHistoryDimensions,
} from '../../node_modules/gbrain/src/core/search/slot-history.ts';
import { dispatchToolCall } from '../../node_modules/gbrain/src/mcp/dispatch.ts';
import { resolveBg1Dates } from '../../eval/runner/memory-qa/corpus.ts';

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
] as const;

const WORLD_END = '2026-11-08';
const AS_OF = '2026-11-09';
const DEFAULT_SCOPE = { sourceId: 'default', worldOnly: false, excludePrivate: false } as const;
const DEFAULT_READ_SCOPE = { sourceId: 'default' } as const;
const DEV_WORLDS_DIR = join(import.meta.dir, '../../eval/data/changing-facts-v1/dev/worlds');

const SLOT_KIND_TO_DIM: Readonly<Record<string, string | null>> = {
  city: 'location',
  hq: 'location',
  employer: 'employer',
  role: 'role',
  ops_lead: 'lead:ops',
  lead: 'lead',
  vendor: 'vendor',
  price: 'pricing',
};

interface Bg1QuestionRow {
  id: string;
  question: string;
  answer: string;
  bg1: {
    stratum: string;
    form: string;
    slot: string;
    gold_values: string[];
  };
}

interface Bg1Plan {
  id: string;
  entities: Array<{ id: string; type: string; name: string }>;
  slots: Array<{
    id: string;
    entity: string;
    kind: string;
    events: Array<{ id: string; type: string; value: string; valid_from: number }>;
  }>;
  sessions: Array<{
    id: string;
    lines?: Array<{ event?: string; text?: string }>;
  }>;
}

let savedEnv: Record<string, string | undefined> = {};

function addDays(baseIso: string, delta: number): string {
  const d = new Date(`${baseIso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function loadDevWorldQuestions(worldId: string): Bg1QuestionRow[] {
  return JSON.parse(readFileSync(join(DEV_WORLDS_DIR, worldId, 'questions.json'), 'utf8')) as Bg1QuestionRow[];
}

function loadDevWorldPlan(worldId: string): Bg1Plan {
  return JSON.parse(readFileSync(join(DEV_WORLDS_DIR, worldId, 'plan.json'), 'utf8')) as Bg1Plan;
}

async function openMemoryBrain(opts?: { disableEmbeddings?: boolean }): Promise<PGLiteEngine> {
  const engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  if (opts?.disableEmbeddings !== false) {
    await engine.setConfig('embedding_disabled', 'true');
  }
  await engine.setConfig('facts.extraction_enabled', 'true');
  await engine.setConfig('facts.default_visibility', 'world');
  await engine.setConfig('conversation_parser.llm_fallback_enabled', 'false');
  return engine;
}

beforeEach(() => {
  savedEnv = {};
  for (const key of GUARDED_ENV_VARS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  __resetPrivateVisibilityCacheForTests();
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    throw new Error(`Keyless guard blocked outbound fetch to ${url}`);
  }) as unknown as typeof fetch;
});

afterEach(() => {
  __setRerankTransportForTests(null);
  __setChatTransportForTests(null);
  __setEmbedTransportForTests(null);
  resetGateway();
  __resetPrivateVisibilityCacheForTests();
  globalThis.fetch = ORIGINAL_FETCH;
  for (const key of GUARDED_ENV_VARS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('gbrain v0.60.805.0 #11048: Gap 1 (_E_ placeholder on led ... on), Gap 2 (work* as role cues), and Gap 3 (deal renewal price)', () => {
  test('Gap 1: all 7/7 dev20 s6_as_of project-NN.lead|exact queries pass Tier-1 across unbacked, full-title, and short-title project pages while keeping led-on veto', async () => {
    const dev20 = readdirSync(DEV_WORLDS_DIR).filter(w => /^bg1-dev-\d+$/.test(w)).sort();
    expect(dev20.length).toBe(20);

    // Phrasal-verb guard still blocks bare "led on", while named-project "led <Project> on" routes to lead
    expect(slotHistoryDimensions('Who led on in 2025?', AS_OF)).toEqual([]);
    expect(slotHistoryDimensions('Who led Project Heron on August 1, 2025?', AS_OF)).toContain('lead');

    const engine = await openMemoryBrain();
    try {
      let checked = 0;
      for (const w of dev20) {
        const plan = loadDevWorldPlan(w);
        const qs = loadDevWorldQuestions(w);
        const entityById = new Map(plan.entities.map(e => [e.id, e]));
        const slotById = new Map(plan.slots.map(s => [s.id, s]));
        const lineByEvent = new Map<string, string>();
        for (const sess of plan.sessions) {
          for (const l of sess.lines ?? []) {
            if (l.event && l.text) lineByEvent.set(l.event, resolveBg1Dates(l.text, WORLD_END));
          }
        }

        for (const q of qs) {
          const slot = slotById.get(q.bg1.slot);
          if (q.bg1.stratum !== 's6_as_of' || slot?.kind !== 'lead' || q.bg1.form !== 'exact') continue;
          checked++;
          const ent = entityById.get(slot.entity)!;
          const rendered = resolveBg1Dates(q.question, WORLD_END);
          const shortName = ent.name.replace(/^Project\s+/i, '');

          for (const backing of ['unbacked', 'page-full-title', 'page-short-title'] as const) {
            await engine.executeRaw('DELETE FROM facts', []);
            await engine.executeRaw('DELETE FROM pages', []);
            const slug = backing === 'unbacked'
              ? fallbackSlugify(ent.name)!
              : backing === 'page-full-title'
                ? `projects/${fallbackSlugify(ent.name)}`
                : `projects/${fallbackSlugify(shortName)}`;
            if (backing !== 'unbacked') {
              const title = backing === 'page-full-title' ? ent.name : shortName;
              await dispatchToolCall(engine, 'put_page', {
                slug,
                content: `---\ntype: project\ntitle: ${title}\n---\n\n# ${title}\nProject.`,
              }, { remote: false });
            }
            for (const ev of slot.events) {
              if (!['state', 'change', 'late', 'correct'].includes(ev.type)) continue;
              const vf = `${addDays(WORLD_END, ev.valid_from)}T09:00:00Z`;
              await engine.executeRaw(
                `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from)
                 VALUES ('default', $1, $2, 'event', 'cli:extract-conversation-facts', 'world', 1, $3::timestamptz)`,
                [slug, lineByEvent.get(ev.id)!, vf],
              );
            }
            for (let i = 0; i < 20; i++) {
              const day = addDays(WORLD_END, -(300 - i * 10));
              await engine.executeRaw(
                `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from)
                 VALUES ('default', $1, $2, 'fact', 'cli:extract-conversation-facts', 'world', 1, $3::timestamptz)`,
                [slug, `${ent.name} project sprint milestone ${i} closed on ${day}.`, `${day}T12:00:00Z`],
              );
            }

            const res = await readSlotHistory(engine, rendered, DEFAULT_SCOPE, DEFAULT_READ_SCOPE, AS_OF);
            expect(res).not.toBeNull();
            expect(q.bg1.gold_values.some(g => res!.rows.some(r => r.fact.includes(g)))).toBe(true);
            expect(res!.rows.some(r => r.fact.includes('project sprint milestone'))).toBe(false);
            expect(res!.fallbackRows ?? []).toEqual([]);
          }
        }
      }
      expect(checked).toBe(7);

      // Progressive "Who was leading <Project> on <Date>?" also recovers Tier-1 gold
      await engine.executeRaw('DELETE FROM facts', []);
      await engine.executeRaw('DELETE FROM pages', []);
      await dispatchToolCall(engine, 'put_page', {
        slug: 'projects/heron',
        content: '---\ntype: project\ntitle: Heron\n---\n\n# Heron\nProject.',
      }, { remote: false });
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES
          ('default', 'projects/heron', 'Nadia Holm led Project Heron.', 'event', 'cli:extract-conversation-facts', 'world', 1, '2025-05-01T09:00:00Z'::timestamptz),
          ('default', 'projects/heron', 'Project Heron milestone 1 closed.', 'fact', 'cli:extract-conversation-facts', 'world', 1, '2025-06-01T09:00:00Z'::timestamptz)`,
        [],
      );
      const prog = await readSlotHistory(
        engine,
        'Who was leading Project Heron on August 1, 2025?',
        DEFAULT_SCOPE,
        DEFAULT_READ_SCOPE,
        AS_OF,
      );
      expect(prog?.rows.map(r => r.fact)).toEqual(['Nadia Holm led Project Heron.']);
    } finally {
      await engine.disconnect();
    }
  }, 30_000);

  test('Gap 2: unslotted role history recovers works/working/work-mode as lines while blocking idiomatic works-as-expected and generic work stems', async () => {
    const engine = await openMemoryBrain();
    try {
      await dispatchToolCall(engine, 'put_page', {
        slug: 'people/wanjiru-pereira',
        content: '---\ntype: person\ntitle: Wanjiru Pereira\n---\n\n# Wanjiru Pereira\nPerson.',
      }, { remote: false });
      await dispatchToolCall(engine, 'put_page', {
        slug: 'people/bilal-sandoval',
        content: '---\ntype: person\ntitle: Bilal Sandoval\n---\n\n# Bilal Sandoval\nPerson.',
      }, { remote: false });

      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES
          ('default', 'people/wanjiru-pereira', 'Wanjiru Pereira works as Staff Data Scientist.', 'event', 'cli:extract-conversation-facts', 'world', 1, '2025-01-10T09:00:00Z'::timestamptz),
          ('default', 'people/wanjiru-pereira', 'Wanjiru Pereira works remotely as Lead Analyst.', 'event', 'cli:extract-conversation-facts', 'world', 1, '2025-04-10T09:00:00Z'::timestamptz),
          ('default', 'people/wanjiru-pereira', 'Wanjiru Pereira is working as Principal Data Scientist.', 'event', 'cli:extract-conversation-facts', 'world', 1, '2025-08-10T09:00:00Z'::timestamptz),
          ('default', 'people/wanjiru-pereira', 'The telemetry dashboard for Wanjiru Pereira works as expected.', 'fact', 'cli:extract-conversation-facts', 'world', 1, '2025-05-10T09:00:00Z'::timestamptz),
          ('default', 'people/wanjiru-pereira', 'The cache for Wanjiru Pereira works as intended.', 'fact', 'cli:extract-conversation-facts', 'world', 1, '2025-05-15T09:00:00Z'::timestamptz),
          ('default', 'people/wanjiru-pereira', 'Wanjiru Pereira did work on the quarterly deck.', 'fact', 'cli:extract-conversation-facts', 'world', 1, '2025-06-10T09:00:00Z'::timestamptz),
          ('default', 'people/wanjiru-pereira', 'Wanjiru Pereira worked at Vantor Biotech.', 'event', 'cli:extract-conversation-facts', 'world', 1, '2025-02-10T09:00:00Z'::timestamptz),
          ('default', 'people/wanjiru-pereira', 'Wanjiru Pereira works from Lisbon.', 'event', 'cli:extract-conversation-facts', 'world', 1, '2025-03-10T09:00:00Z'::timestamptz),
          ('default', 'people/bilal-sandoval', 'Bilal Sandoval works as Staff Data Scientist.', 'event', 'cli:extract-conversation-facts', 'world', 1, '2025-01-15T09:00:00Z'::timestamptz),
          ('default', 'people/bilal-sandoval', 'The sensor panel for Bilal Sandoval works as designed.', 'fact', 'cli:extract-conversation-facts', 'world', 1, '2025-03-15T09:00:00Z'::timestamptz)`,
        [],
      );

      const rRole = await readSlotHistory(
        engine,
        'List the job titles Wanjiru Pereira has held, oldest first.',
        DEFAULT_SCOPE,
        DEFAULT_READ_SCOPE,
        AS_OF,
      );
      expect(rRole?.rows.map(r => r.fact).sort()).toEqual([
        'Wanjiru Pereira is working as Principal Data Scientist.',
        'Wanjiru Pereira works as Staff Data Scientist.',
        'Wanjiru Pereira works remotely as Lead Analyst.',
      ]);

      const rBefore = await readSlotHistory(
        engine,
        'What did Wanjiru Pereira work as before August 2025?',
        DEFAULT_SCOPE,
        DEFAULT_READ_SCOPE,
        AS_OF,
      );
      expect(rBefore?.rows.some(r => r.fact === 'Wanjiru Pereira works as Staff Data Scientist.')).toBe(true);
      expect(rBefore?.rows.some(r => r.fact.includes('works as expected') || r.fact.includes('quarterly deck'))).toBe(false);

      const rEmp = await readSlotHistory(
        engine,
        'Where did Wanjiru Pereira work on June 1, 2025?',
        DEFAULT_SCOPE,
        DEFAULT_READ_SCOPE,
        AS_OF,
      );
      expect(rEmp?.rows.map(r => r.fact)).toEqual(['Wanjiru Pereira worked at Vantor Biotech.']);

      const rLoc = await readSlotHistory(
        engine,
        'Where did Wanjiru Pereira work from on June 1, 2025?',
        DEFAULT_SCOPE,
        DEFAULT_READ_SCOPE,
        AS_OF,
      );
      expect(rLoc?.rows.map(r => r.fact)).toEqual(['Wanjiru Pereira works from Lisbon.']);

      const rBilal = await readSlotHistory(
        engine,
        'What job title did Bilal Sandoval hold on February 1, 2025?',
        DEFAULT_SCOPE,
        DEFAULT_READ_SCOPE,
        AS_OF,
      );
      expect(rBilal?.rows.map(r => r.fact)).toEqual(['Bilal Sandoval works as Staff Data Scientist.']);
    } finally {
      await engine.disconnect();
    }
  }, 30_000);

  test('Gap 3: deal renewal price paraphrases route to pricing history across page-backed and unbacked deal slugs without firing on renewal dates, durations, or current-value queries', async () => {
    const engine = await openMemoryBrain();
    try {
      await dispatchToolCall(engine, 'put_page', {
        slug: 'deals/cinder',
        content: '---\ntype: deal\ntitle: Cinder\n---\n\n# Cinder\nCommercial renewal deal.',
      }, { remote: false });
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES
          ('default', 'deals/cinder', 'The Cinder deal annual fee is $234,000.', 'event', 'cli:extract-conversation-facts', 'world', 1, '2025-04-01T09:00:00Z'::timestamptz),
          ('default', 'deals/cinder', 'The Cinder deal deadline is due on December 15, 2026.', 'event', 'cli:extract-conversation-facts', 'world', 1, '2025-05-01T09:00:00Z'::timestamptz)`,
        [],
      );

      const rRenew = await readSlotHistory(
        engine,
        'On August 1, 2025, what did I think the Cinder deal renewed for each year?',
        DEFAULT_SCOPE,
        DEFAULT_READ_SCOPE,
        AS_OF,
      );
      expect(rRenew?.rows.map(r => r.fact)).toEqual(['The Cinder deal annual fee is $234,000.']);

      const rBill = await readSlotHistory(
        engine,
        'In 2025, what did we bill the Cinder deal for each year?',
        DEFAULT_SCOPE,
        DEFAULT_READ_SCOPE,
        AS_OF,
      );
      expect(rBill?.rows.map(r => r.fact)).toEqual(['The Cinder deal annual fee is $234,000.']);

      // Renewal date routes to deadline, not pricing
      const rDate = await readSlotHistory(
        engine,
        'What was the Cinder deal renewal date in 2025?',
        DEFAULT_SCOPE,
        DEFAULT_READ_SCOPE,
        AS_OF,
      );
      expect(rDate?.rows.map(r => r.fact)).toEqual(['The Cinder deal deadline is due on December 15, 2026.']);

      // Multi-year duration clause does not pull pricing facts
      const rDur = await readSlotHistory(
        engine,
        'Did the Cinder deal renew for 3 years in 2025?',
        DEFAULT_SCOPE,
        DEFAULT_READ_SCOPE,
        AS_OF,
      );
      expect(rDur?.rows ?? []).toEqual([]);

      // Current-value deal questions stay out of temporal history
      const currentQ = 'How much does the Cinder deal renew for each year now?';
      expect(isCurrentValueQuery(currentQ)).toBe(true);
      expect(isTemporalHistoryQuery(currentQ, AS_OF)).toBe(false);
      expect(await readSlotHistory(engine, currentQ, DEFAULT_SCOPE, DEFAULT_READ_SCOPE, AS_OF)).toBeNull();
    } finally {
      await engine.disconnect();
    }
  }, 30_000);
});

describe('gbrain v0.60.805.0 #11048: full keyless dev20 + dev-long live PGLite S1-S8 sweep', () => {
  test('dev20 hits 160/160 S6, 160/160 S7 (140 single + 11 deal paraphrase + 9 deal exact), 160/160 S8 in both slotted and unslotted modes with 0 S1-S5 leaks, and dev-long hits 72/72', async () => {
    const allWorlds = readdirSync(DEV_WORLDS_DIR).filter(w => w.startsWith('bg1-dev-')).sort();
    const dev20 = allWorlds.filter(w => /^bg1-dev-\d+$/.test(w));
    const devLong = allWorlds.filter(w => w.startsWith('bg1-dev-long-'));
    expect(dev20.length).toBe(20);
    expect(devLong.length).toBe(3);

    // Confirm static CHANGE_CUE and S1-S8 invariants stay 100% intact across dev20
    const cueCounts: Record<string, { total: number; hit: number }> = {};
    let staticS1to5Leaks = 0;
    let staticS6Win = 0;
    let staticS7Win = 0;
    for (const w of dev20) {
      const plan = loadDevWorldPlan(w);
      const evTypeById = new Map<string, string>();
      for (const s of plan.slots) for (const ev of s.events) evTypeById.set(ev.id, ev.type);
      for (const sess of plan.sessions) {
        for (const l of sess.lines ?? []) {
          const evType = l.event ? evTypeById.get(l.event) : undefined;
          if (!evType || !l.text) continue;
          cueCounts[evType] ??= { total: 0, hit: 0 };
          cueCounts[evType]!.total++;
          if (CHANGE_CUE.test(resolveBg1Dates(l.text, WORLD_END))) cueCounts[evType]!.hit++;
        }
      }
      for (const q of loadDevWorldQuestions(w)) {
        const rendered = resolveBg1Dates(q.question, WORLD_END);
        const st = q.bg1.stratum;
        if (st === 's6_as_of') {
          if (extractTemporalWindows(rendered, AS_OF).length > 0) staticS6Win++;
        } else if (st === 's7_as_known') {
          if (extractTemporalWindows(rendered, AS_OF).length > 0) staticS7Win++;
        } else if (st !== 's8_history') {
          if (isTemporalHistoryQuery(rendered, AS_OF) || slotHistoryDimensions(rendered, AS_OF).length > 0) {
            staticS1to5Leaks++;
          }
        }
      }
    }
    expect(cueCounts.correct).toEqual({ total: 120, hit: 120 });
    expect(cueCounts.change).toEqual({ total: 370, hit: 370 });
    expect(cueCounts.late).toEqual({ total: 60, hit: 60 });
    for (const nonChange of ['state', 'mention', 'source', 'plan', 'withdraw', 'scheduled'] as const) {
      expect(cueCounts[nonChange]?.hit).toBe(0);
    }
    expect(staticS1to5Leaks).toBe(0);
    expect(staticS6Win).toBe(160);
    expect(staticS7Win).toBe(160);

    const engine = await openMemoryBrain();
    try {
      const runSweep = async (
        worlds: readonly string[],
        mode: 'slotted' | 'unslotted',
        dealBacking: 'page-short' | 'unbacked-deal',
        checkS1to5: boolean,
      ) => {
        const stats: Record<string, { total: number; t1Gold: number; scopeLeaks: number; projLeaks: number; t2NonEmpty: number }> = {};
        let s1to5NonNull = 0;

        for (const w of worlds) {
          const plan = loadDevWorldPlan(w);
          const qs = loadDevWorldQuestions(w);
          const entityById = new Map(plan.entities.map(e => [e.id, e]));
          const slotById = new Map(plan.slots.map(s => [s.id, s]));
          const lineByEvent = new Map<string, string>();
          for (const sess of plan.sessions) {
            for (const l of sess.lines ?? []) {
              if (l.event && l.text) lineByEvent.set(l.event, resolveBg1Dates(l.text, WORLD_END));
            }
          }

          await engine.executeRaw('DELETE FROM facts', []);
          await engine.executeRaw('DELETE FROM pages', []);
          const insertedSlots = new Set<string>();
          const insertedNoise = new Set<string>();

          for (const q of qs) {
            const slot = slotById.get(q.bg1.slot);
            if (!slot) continue;
            const ent = entityById.get(slot.entity)!;
            const isDeal = ent.type === 'deal';
            const slug = isDeal
              ? (dealBacking === 'page-short' ? `deals/${fallbackSlugify(ent.name)}` : fallbackSlugify(`${ent.name} deal`)!)
              : fallbackSlugify(ent.name)!;
            const dim = mode === 'slotted' ? (SLOT_KIND_TO_DIM[slot.kind] ?? null) : null;

            if (isDeal && dealBacking === 'page-short' && !insertedNoise.has(`page:${slug}`)) {
              insertedNoise.add(`page:${slug}`);
              await dispatchToolCall(engine, 'put_page', {
                slug,
                content: `---\ntype: deal\ntitle: ${ent.name}\n---\n\n# ${ent.name}\nCommercial renewal deal.`,
              }, { remote: false });
            }

            if (!insertedSlots.has(slot.id)) {
              insertedSlots.add(slot.id);
              for (const ev of slot.events) {
                if (!['state', 'change', 'late', 'correct', 'source'].includes(ev.type)) continue;
                const vf = `${addDays(WORLD_END, ev.valid_from)}T09:00:00Z`;
                const factText = lineByEvent.get(ev.id) ?? `${ent.name} ${slot.kind} is ${ev.value}.`;
                if (dim) {
                  await engine.executeRaw(
                    `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status)
                     VALUES ('default', $1, $2, 'event', 'cli:extract-conversation-facts', 'world', 1, $3::timestamptz, $4, $5, $6, 'active')`,
                    [slug, factText, vf, dim, ev.value, valueHash(ev.value)],
                  );
                } else {
                  await engine.executeRaw(
                    `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from)
                     VALUES ('default', $1, $2, 'event', 'cli:extract-conversation-facts', 'world', 1, $3::timestamptz)`,
                    [slug, factText, vf],
                  );
                }
              }
            }

            if (!insertedNoise.has(slug)) {
              insertedNoise.add(slug);
              for (let i = 0; i < 20; i++) {
                const day = addDays(WORLD_END, -(300 - i * 10));
                await engine.executeRaw(
                  `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from)
                   VALUES ('default', $1, $2, 'fact', 'cli:extract-conversation-facts', 'world', 1, $3::timestamptz)`,
                  [slug, `${ent.name} project sprint milestone ${i} closed on ${day}.`, `${day}T12:00:00Z`],
                );
              }
              if (slot.kind === 'ops_lead') {
                if (mode === 'slotted') {
                  await engine.executeRaw(
                    `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status)
                     VALUES ('default', $1, $2, 'fact', 'cli:extract-conversation-facts', 'world', 1, $3::timestamptz, 'lead:security', 'Clara SecurityPeer', $4, 'active')`,
                    [slug, `Clara SecurityPeer leads security at ${ent.name}.`, `${addDays(WORLD_END, -50)}T12:00:00Z`, valueHash('Clara SecurityPeer')],
                  );
                } else {
                  await engine.executeRaw(
                    `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from)
                     VALUES ('default', $1, $2, 'fact', 'cli:extract-conversation-facts', 'world', 1, $3::timestamptz)`,
                    [slug, `Clara SecurityPeer leads security at ${ent.name}.`, `${addDays(WORLD_END, -50)}T12:00:00Z`],
                  );
                }
              }
            }
          }

          for (const q of qs) {
            const slot = slotById.get(q.bg1.slot);
            if (!slot) continue;
            const rendered = resolveBg1Dates(q.question, WORLD_END);
            const st = q.bg1.stratum;

            if (!['s6_as_of', 's7_as_known', 's8_history'].includes(st)) {
              if (checkS1to5) {
                const res = await readSlotHistory(engine, rendered, DEFAULT_SCOPE, DEFAULT_READ_SCOPE, AS_OF);
                if (res !== null) s1to5NonNull++;
              }
              continue;
            }

            const key = st === 's7_as_known' && slot.kind === 'price'
              ? `s7_deal_${q.bg1.form}`
              : st;
            const bucket = (stats[key] ??= { total: 0, t1Gold: 0, scopeLeaks: 0, projLeaks: 0, t2NonEmpty: 0 });
            bucket.total++;

            const res = await readSlotHistory(engine, rendered, DEFAULT_SCOPE, DEFAULT_READ_SCOPE, AS_OF);
            const rows = res?.rows ?? [];
            const fb = res?.fallbackRows ?? [];
            const hasGold = st === 's8_history'
              ? q.bg1.gold_values.every(g => rows.some(r => r.fact.includes(g)))
              : q.bg1.gold_values.some(g => rows.some(r => r.fact.includes(g)));
            const leakedProj = rows.some(r => r.fact.includes('project sprint milestone'));
            const leakedScope = slot.kind === 'ops_lead' && rows.some(r => r.fact.includes('Clara SecurityPeer'));

            if (res && hasGold && !leakedProj && !leakedScope) bucket.t1Gold++;
            if (leakedProj) bucket.projLeaks++;
            if (leakedScope) bucket.scopeLeaks++;
            if (fb.length > 0) bucket.t2NonEmpty++;
          }
        }

        return { stats, s1to5NonNull };
      };

      const slotted = await runSweep(dev20, 'slotted', 'page-short', true);
      expect(slotted.s1to5NonNull).toBe(0);
      expect(slotted.stats.s6_as_of).toEqual({ total: 160, t1Gold: 160, scopeLeaks: 0, projLeaks: 0, t2NonEmpty: 0 });
      expect(slotted.stats.s7_as_known).toEqual({ total: 140, t1Gold: 140, scopeLeaks: 0, projLeaks: 0, t2NonEmpty: 0 });
      expect(slotted.stats.s7_deal_paraphrase).toEqual({ total: 11, t1Gold: 11, scopeLeaks: 0, projLeaks: 0, t2NonEmpty: 0 });
      expect(slotted.stats.s7_deal_exact).toEqual({ total: 9, t1Gold: 9, scopeLeaks: 0, projLeaks: 0, t2NonEmpty: 0 });
      expect(slotted.stats.s8_history).toEqual({ total: 160, t1Gold: 160, scopeLeaks: 0, projLeaks: 0, t2NonEmpty: 0 });

      const unslotted = await runSweep(dev20, 'unslotted', 'unbacked-deal', true);
      expect(unslotted.s1to5NonNull).toBe(0);
      expect(unslotted.stats.s6_as_of).toEqual({ total: 160, t1Gold: 160, scopeLeaks: 0, projLeaks: 0, t2NonEmpty: 0 });
      expect(unslotted.stats.s7_as_known).toEqual({ total: 140, t1Gold: 140, scopeLeaks: 0, projLeaks: 0, t2NonEmpty: 0 });
      expect(unslotted.stats.s7_deal_paraphrase).toEqual({ total: 11, t1Gold: 11, scopeLeaks: 0, projLeaks: 0, t2NonEmpty: 0 });
      expect(unslotted.stats.s7_deal_exact).toEqual({ total: 9, t1Gold: 9, scopeLeaks: 0, projLeaks: 0, t2NonEmpty: 0 });
      expect(unslotted.stats.s8_history).toEqual({ total: 160, t1Gold: 160, scopeLeaks: 0, projLeaks: 0, t2NonEmpty: 0 });

      const longUnslotted = await runSweep(devLong, 'unslotted', 'page-short', false);
      expect(longUnslotted.stats.s6_as_of).toEqual({ total: 24, t1Gold: 24, scopeLeaks: 0, projLeaks: 0, t2NonEmpty: 0 });
      const longS7Buckets = [
        longUnslotted.stats.s7_as_known,
        longUnslotted.stats.s7_deal_paraphrase,
        longUnslotted.stats.s7_deal_exact,
      ].filter((b): b is NonNullable<typeof b> => b !== undefined);
      expect(longS7Buckets.reduce((sum, b) => sum + b.total, 0)).toBe(24);
      for (const b of longS7Buckets) {
        expect(b).toEqual({ total: b.total, t1Gold: b.total, scopeLeaks: 0, projLeaks: 0, t2NonEmpty: 0 });
      }
      expect(longUnslotted.stats.s8_history).toEqual({ total: 24, t1Gold: 24, scopeLeaks: 0, projLeaks: 0, t2NonEmpty: 0 });
    } finally {
      await engine.disconnect();
    }
  }, 90_000);
});

describe('gbrain v0.60.805.0 #11047: supersede_penalty_survives_rerank', () => {
  test('live PGLite hybridSearch demotes a close superseded page below a current page after rerank and honors search.rank_priors=false', async () => {
    const engine = await openMemoryBrain({ disableEmbeddings: false });
    try {
      configureGateway({
        env: { VOYAGE_API_KEY: 'test-stub-keyless' },
        embedding_model: 'voyage/voyage-4',
        embedding_dimensions: 1024,
        reranker_model: 'voyage/rerank-2.5',
      });
      const unitVec = new Array<number>(1024).fill(0);
      unitVec[0] = 1;
      __setEmbedTransportForTests(async ({ values }) => ({
        values,
        embeddings: values.map(() => [...unitVec]),
        usage: { tokens: values.length },
        warnings: [],
      }));

      await withEngineScope(engine, async () => {
        await dispatchToolCall(engine, 'put_page', {
          slug: 'policies/shipping-v1',
          content: '---\ntype: note\ntitle: Shipping Policy v1\n---\n\n# Shipping Policy v1\nStandard shipping policy v1 takes 14 business days for international freight orders.',
        }, { remote: false });
        await dispatchToolCall(engine, 'put_page', {
          slug: 'policies/shipping-v2',
          content: '---\ntype: note\ntitle: Shipping Policy v2\n---\n\n# Shipping Policy v2\nStandard shipping policy v2 takes 3 business days for international freight orders. Supersedes v1.',
        }, { remote: false });
        const pages = await engine.executeRaw('SELECT id, slug FROM pages ORDER BY id', []) as Array<{ id: number; slug: string }>;
        const bySlug = new Map(pages.map(p => [p.slug, p.id]));
        await engine.executeRaw(
          `INSERT INTO links (from_page_id, to_page_id, link_type) VALUES ($1, $2, 'supersedes')`,
          [bySlug.get('policies/shipping-v2'), bySlug.get('policies/shipping-v1')],
        );
        const chunks = await engine.executeRaw('SELECT id FROM content_chunks', []) as Array<{ id: number }>;
        const vecStr = `[${unitVec.join(',')}]`;
        for (const c of chunks) {
          await engine.executeRaw('UPDATE content_chunks SET embedding = $1::vector WHERE id = $2', [vecStr, c.id]);
        }
      });

      let rerankCalls = 0;
      __setRerankTransportForTests(async (_url, init) => {
        rerankCalls++;
        const body = JSON.parse(String(init.body)) as { documents?: string[] };
        const docs = body.documents ?? [];
        const data = docs
          .map((d, index) => ({
            index,
            relevance_score: d.includes('Shipping Policy v1') ? 0.85 : 0.70,
          }))
          .sort((a, b) => b.relevance_score - a.relevance_score);
        return new Response(JSON.stringify({ data }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });

      const query = 'Standard shipping policy international freight orders';
      const reranker = { enabled: true, topNIn: 10, topNOut: 10, model: 'voyage/rerank-2.5', timeoutMs: 5000 };

      const withPriors = await withEngineScope(engine, () => hybridSearch(engine, query, { limit: 10, reranker }));
      expect(withPriors.map(r => r.slug)).toEqual(['policies/shipping-v2', 'policies/shipping-v1']);
      expect(withPriors[1]!.superseded).toBe(true);
      expect(withPriors[1]!.superseded_by).toBe('policies/shipping-v2');
      expect(withPriors[1]!.supersede_penalty).toBe(SUPERSEDE_PENALTY);
      expect(withPriors[1]!.rank_prior).toBe(SUPERSEDE_PENALTY);
      expect(withPriors[1]!.rank_score).toBeCloseTo(0.85 * SUPERSEDE_PENALTY, 6);

      await engine.setConfig('search.rank_priors', 'false');
      const withoutPriors = await withEngineScope(engine, () => hybridSearch(engine, query, { limit: 10, reranker }));
      expect(withoutPriors.map(r => r.slug)).toEqual(['policies/shipping-v1', 'policies/shipping-v2']);
      expect(withoutPriors[0]!.rank_prior).toBeUndefined();
      expect(rerankCalls).toBe(2);
    } finally {
      await engine.disconnect();
    }
  }, 30_000);

  test('applyRankPriors demotes negative rerank scores safely, skips when no current row exists, and stays a rank preference rather than a hard override', () => {
    const mkRow = (overrides: Partial<SearchResult>): SearchResult => ({
      slug: 'policies/row',
      title: 'Row',
      type: 'note',
      chunk_text: 'policy details',
      chunk_source: 'compiled_truth',
      chunk_id: 1,
      chunk_index: 0,
      page_id: 1,
      score: 0.5,
      stale: false,
      ...overrides,
    });

    // Negative rerank scores divide by prior (base / 0.5 = -1.0 < -0.8) instead of multiplying toward 0
    const negOrdered = applyRankPriors([
      mkRow({ slug: 'policies/old', page_id: 1, chunk_id: 1, rerank_score: -0.5, superseded: true, superseded_by: 'policies/new', supersede_penalty: SUPERSEDE_PENALTY }),
      mkRow({ slug: 'policies/new', page_id: 2, chunk_id: 2, rerank_score: -0.8 }),
    ], 'policy');
    expect(negOrdered.map(r => r.slug)).toEqual(['policies/new', 'policies/old']);
    expect(negOrdered[1]!.rank_score).toBe(-1);

    // No current competitor -> prior stays 1 and order stays unchanged
    const allSuperseded = [
      mkRow({ slug: 'policies/old-a', page_id: 1, chunk_id: 1, rerank_score: 0.9, superseded: true, superseded_by: 'policies/other', supersede_penalty: SUPERSEDE_PENALTY }),
      mkRow({ slug: 'policies/old-b', page_id: 2, chunk_id: 2, rerank_score: 0.6, superseded: true, superseded_by: 'policies/other', supersede_penalty: SUPERSEDE_PENALTY }),
    ];
    expect(rankPriors(allSuperseded, 'policy')).toEqual([1, 1]);
    expect(applyRankPriors(allSuperseded, 'policy').map(r => r.slug)).toEqual(['policies/old-a', 'policies/old-b']);

    // Distant-score preference: 0.95 * 0.5 = 0.475 > 0.30, so stale still leads when far more relevant
    const distant = applyRankPriors([
      mkRow({ slug: 'policies/old', page_id: 1, chunk_id: 1, rerank_score: 0.95, superseded: true, superseded_by: 'policies/new', supersede_penalty: SUPERSEDE_PENALTY }),
      mkRow({ slug: 'policies/new', page_id: 2, chunk_id: 2, rerank_score: 0.30 }),
    ], 'policy');
    expect(distant.map(r => r.slug)).toEqual(['policies/old', 'policies/new']);
    expect(distant[0]!.rank_score).toBeCloseTo(0.475, 6);
  });
});
