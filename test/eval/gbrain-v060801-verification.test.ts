// Value: protects=v0.60.801.0 keyless regression coverage for #10976 (slots.ts CHANGE_CUE_PARTS self-corrections, slot-history.ts rendered-date S6+S7 employer/location/lead routing, in-charge-of scope capture, HELD_LIST_CUE venue veto, and structurally gated unslotted fact cues); fails_when=dev20 self-corrections miss CHANGE_CUE or static lines false-trigger, rendered-date S6/S7/S8 questions miss slotHistoryDimensions or S1-S5 leak into history via being-held venue wording, in-charge-of leaks concurrent scopes or drops companywide history across dates, or unslotted fact cues drop active past-tense led/employer/vendor facts or accept hyphenated -led/outbound-supply/artifact distractors; seam=gbrain PGLiteEngine + CHANGE_CUE + deriveSlotEnds + slotHistoryDimensions + isTemporalHistoryQuery + readSlotHistory + extractTemporalWindows + isCurrentValueQuery; why_new=v0.60.801.0 ships #10976 BG1-C self-correction and rendered-date slot-history fixes not covered by prior pin tests; no_claim=paid provider extraction recall or full-benchmark accuracy
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGLiteEngine } from 'gbrain/pglite-engine';
import {
  __setChatTransportForTests,
  __setEmbedTransportForTests,
  resetGateway,
} from 'gbrain/ai/gateway';
import { valueHash } from '../../node_modules/gbrain/src/core/chronicle/ontology.ts';
import { fallbackSlugify } from '../../node_modules/gbrain/src/core/entities/resolve.ts';
import { CHANGE_CUE, deriveSlotEnds, type SlotRow } from '../../node_modules/gbrain/src/core/facts/slots.ts';
import { extractTemporalWindows, isCurrentValueQuery } from '../../node_modules/gbrain/src/core/search/facts-arm.ts';
import { __resetPrivateVisibilityCacheForTests } from '../../node_modules/gbrain/src/core/search/private-visibility.ts';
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
  price: null,
};

const EXPECTED_DIM_BY_SLOT_PATTERN: Readonly<Record<string, string>> = {
  'company-NN.hq': 'location',
  'company-NN.ops_lead': 'lead',
  'person-NN.city': 'location',
  'person-NN.employer': 'employer',
  'person-NN.role': 'role',
  'project-NN.lead': 'lead',
  'project-NN.vendor': 'vendor',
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

async function openMemoryBrain(): Promise<PGLiteEngine> {
  const engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.setConfig('embedding_disabled', 'true');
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
  resetGateway();
  __setChatTransportForTests(null);
  __setEmbedTransportForTests(null);
  __resetPrivateVisibilityCacheForTests();
  globalThis.fetch = ORIGINAL_FETCH;
  for (const key of GUARDED_ENV_VARS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('gbrain v0.60.801.0 #10976: CHANGE_CUE_PARTS self-corrections and static guards', () => {
  test('dev20 (120/120) and all 26 dev worlds (156/156) correct lines hit CHANGE_CUE with 0 non-change false positives', () => {
    const allWorlds = readdirSync(DEV_WORLDS_DIR).filter(w => w.startsWith('bg1-dev-')).sort();
    const dev20 = allWorlds.filter(w => /^bg1-dev-\d+$/.test(w));
    expect(dev20.length).toBe(20);
    expect(allWorlds.length).toBe(26);

    const sweep = (worlds: string[]) => {
      const counts: Record<string, { total: number; hit: number }> = {};
      for (const w of worlds) {
        const plan = loadDevWorldPlan(w);
        const evTypeById = new Map<string, string>();
        for (const s of plan.slots) {
          for (const ev of s.events) evTypeById.set(ev.id, ev.type);
        }
        for (const sess of plan.sessions) {
          for (const l of sess.lines ?? []) {
            const evType = l.event ? evTypeById.get(l.event) : undefined;
            if (!evType || !l.text) continue;
            const rendered = resolveBg1Dates(l.text, WORLD_END);
            counts[evType] ??= { total: 0, hit: 0 };
            counts[evType]!.total++;
            if (CHANGE_CUE.test(rendered)) counts[evType]!.hit++;
          }
        }
      }
      return counts;
    };

    const dev20Counts = sweep(dev20);
    // #10976 closes the remaining 47/120 dev20 self-corrections ('Scratch <VAL>, that was my mistake;')
    expect(dev20Counts.correct).toEqual({ total: 120, hit: 120 });
    expect(dev20Counts.change).toEqual({ total: 370, hit: 370 });
    expect(dev20Counts.late).toEqual({ total: 60, hit: 60 });
    for (const nonChange of ['state', 'mention', 'source', 'plan', 'withdraw', 'scheduled'] as const) {
      expect(dev20Counts[nonChange]?.hit).toBe(0);
    }

    const all26Counts = sweep(allWorlds);
    expect(all26Counts.correct).toEqual({ total: 156, hit: 156 });
    expect(all26Counts.change).toEqual({ total: 487, hit: 487 });
    expect(all26Counts.late).toEqual({ total: 78, hit: 78 });
    for (const nonChange of ['state', 'mention', 'source', 'plan', 'withdraw', 'scheduled'] as const) {
      expect(all26Counts[nonChange]?.hit).toBe(0);
    }
  });

  test('deriveSlotEnds closes cross-page stints on Scratch self-corrections while keeping proper-noun and idiom Scratch open', () => {
    const mk = (id: number, dim: string, val: string, day: string, page: string, fact: string): SlotRow => ({
      id,
      source_id: 'default',
      entity_slug: 'people/fenna-fairbairn',
      dimension: dim,
      value_hash: valueHash(val),
      valid_from: `${day}T00:00:00Z`,
      source_markdown_slug: page,
      fact,
    });

    const cases: Array<{ dim: string; oldVal: string; newVal: string; fact: string; shouldClose: boolean }> = [
      {
        dim: 'location',
        oldVal: 'Turin',
        newVal: 'Leeds',
        fact: 'Scratch Turin, that was my mistake; Fenna Fairbairn lives in Leeds.',
        shouldClose: true,
      },
      {
        dim: 'compensation',
        oldVal: '$78,000',
        newVal: '$92,000',
        fact: 'Scratch $78,000, that was my mistake; Fenna Fairbairn earns $92,000 a year.',
        shouldClose: true,
      },
      {
        dim: 'lead',
        oldVal: 'Dr. Maria Chen',
        newVal: 'Nadia Holm',
        fact: 'Scratch Dr. Maria Chen, I misspoke; Nadia Holm leads Project Sandpiper.',
        shouldClose: true,
      },
      {
        dim: 'location',
        oldVal: 'St. Louis',
        newVal: 'Lyon',
        fact: 'Scratch St. Louis — my bad; Fenna Fairbairn lives in Lyon.',
        shouldClose: true,
      },
      // Negative guards: proper nouns and idioms with "scratch" do not auto-close cross-page stints
      {
        dim: 'employer',
        oldVal: 'OldCorp',
        newVal: 'Scratch Labs',
        fact: 'Fenna Fairbairn works at Scratch Labs.',
        shouldClose: false,
      },
      {
        dim: 'location',
        oldVal: 'Turin',
        newVal: 'Leeds',
        fact: 'Fenna Fairbairn built the dashboard from scratch in Leeds.',
        shouldClose: false,
      },
      {
        dim: 'location',
        oldVal: 'Turin',
        newVal: 'Leeds',
        fact: 'Scratch card sales rose in Leeds.',
        shouldClose: false,
      },
    ];

    for (const [idx, c] of cases.entries()) {
      const ends = deriveSlotEnds([
        mk(idx * 2 + 1, c.dim, c.oldVal, '2026-01-10', 'conversations/2026-01-10/s1', `Baseline ${c.oldVal}.`),
        mk(idx * 2 + 2, c.dim, c.newVal, '2026-05-10', 'conversations/2026-05-10/s2', c.fact),
      ]);
      if (c.shouldClose) {
        expect(ends.get(idx * 2 + 1)?.toISOString().slice(0, 10)).toBe('2026-05-10');
      } else {
        expect(ends.has(idx * 2 + 1)).toBe(false);
      }
    }
  });
});

describe('gbrain v0.60.801.0 #10976: rendered-date S1-S8 routing and HELD_LIST_CUE venue veto', () => {
  test('dev20 (1,280 Qs) and all 26 dev worlds (1,664 Qs) hit 100% single-valued S6+S7+S8 DIMENSION_CUES and 0% S1-S5 history leaks', () => {
    const allWorlds = readdirSync(DEV_WORLDS_DIR).filter(w => w.startsWith('bg1-dev-')).sort();
    const dev20 = allWorlds.filter(w => /^bg1-dev-\d+$/.test(w));

    const verifyCorpus = (worlds: string[], expectedPerStratum: number, expectedS7Single: number) => {
      let s1to5Total = 0;
      let s1to5HistLeaks = 0;
      let s5Total = 0;
      let s5HistLeaks = 0;
      let s6Total = 0;
      let s6Slotted = 0;
      let s6Win = 0;
      let s7Total = 0;
      let s7Hist = 0;
      let s7Win = 0;
      let s7SingleTotal = 0;
      let s7SingleSlotted = 0;
      let s8Total = 0;
      let s8Slotted = 0;

      for (const w of worlds) {
        for (const q of loadDevWorldQuestions(w)) {
          const rendered = resolveBg1Dates(q.question, WORLD_END);
          const st = q.bg1.stratum;
          const slotPattern = q.bg1.slot.replace(/\d+/g, 'NN');
          const expectedDim = EXPECTED_DIM_BY_SLOT_PATTERN[slotPattern];
          const hist = isTemporalHistoryQuery(rendered, AS_OF);
          const dims = slotHistoryDimensions(rendered, AS_OF);
          const wins = extractTemporalWindows(rendered, AS_OF);

          if (st === 's6_as_of') {
            s6Total++;
            expect(hist).toBe(true);
            if (wins.length > 0) s6Win++;
            if (expectedDim) {
              expect(dims).toContain(expectedDim);
              if (dims.length > 0) s6Slotted++;
            }
          } else if (st === 's7_as_known') {
            s7Total++;
            if (hist) s7Hist++;
            if (wins.length > 0) s7Win++;
            if (expectedDim) {
              s7SingleTotal++;
              expect(dims).toContain(expectedDim);
              if (dims.length > 0) s7SingleSlotted++;
            } else {
              // Multi-valued deal.price stays out of SLOT_DIMENSIONS
              expect(dims).toEqual([]);
            }
          } else if (st === 's8_history') {
            s8Total++;
            expect(hist).toBe(true);
            if (expectedDim) {
              expect(dims).toContain(expectedDim);
              if (dims.length > 0) s8Slotted++;
            }
          } else {
            s1to5Total++;
            if (hist) s1to5HistLeaks++;
            if (st === 's5_withdrawn') {
              s5Total++;
              if (hist) s5HistLeaks++;
            }
          }
        }
      }

      expect(s1to5Total).toBe(expectedPerStratum * 5);
      expect(s1to5HistLeaks).toBe(0);
      expect(s5Total).toBe(expectedPerStratum);
      expect(s5HistLeaks).toBe(0);
      expect(s6Total).toBe(expectedPerStratum);
      expect(s6Slotted).toBe(expectedPerStratum);
      expect(s6Win).toBe(expectedPerStratum);
      expect(s7Total).toBe(expectedPerStratum);
      expect(s7Hist).toBe(expectedPerStratum);
      expect(s7Win).toBe(expectedPerStratum);
      expect(s7SingleTotal).toBe(expectedS7Single);
      expect(s7SingleSlotted).toBe(expectedS7Single);
      expect(s8Total).toBe(expectedPerStratum);
      expect(s8Slotted).toBe(expectedPerStratum);
    };

    verifyCorpus(dev20, 160, 140);
    verifyCorpus(allWorlds, 208, 184);
  });

  test('employer/location/lead point-in-time cues and HELD_LIST_CUE venue vetoes preserve negative guards', () => {
    // Point-in-time employer vs location ('work from') vs noun ('the work')
    expect(slotHistoryDimensions('Where did Halima Haddad work on March 10, 2026?', AS_OF)).toContain('employer');
    expect(slotHistoryDimensions('On March 10, 2026, where had I been told Halima Haddad worked?', AS_OF)).toContain('employer');
    expect(slotHistoryDimensions('Where did Halima Haddad work from on March 10, 2026?', AS_OF)).toEqual(['location']);
    expect(slotHistoryDimensions('Where did the work get published on March 10, 2026?', AS_OF)).not.toContain('employer');

    // Epistemic lead clauses & historical 'ran' vs artifact/intransitive negative guards
    expect(slotHistoryDimensions('On August 1, 2025, who had I been told led Project Sandpiper?', AS_OF)).toContain('lead');
    expect(slotHistoryDimensions('As of August 1, 2025, who did I think was running Project Sandpiper?', AS_OF)).toContain('lead');
    expect(slotHistoryDimensions('Who ran Project Sandpiper in 2025?', AS_OF)).toContain('lead');
    expect(slotHistoryDimensions('Who ran tests on Project Sandpiper in 2025?', AS_OF)).not.toContain('lead');
    expect(slotHistoryDimensions('Who was running late on August 1, 2025?', AS_OF)).not.toContain('lead');
    expect(isCurrentValueQuery('Who runs Project Sandpiper now?')).toBe(true);
    expect(slotHistoryDimensions('Who runs Project Sandpiper now?', AS_OF)).toEqual([]);

    // Venue / passive 'being held' and idiom vetoes vs real stint 'held' history
    for (const nonHistory of [
      'Where is the Marlpit Software team offsite being held?',
      'Where is the annual summit held?',
      'When is the Vantor Biotech town hall held?',
      'Why is the shipment being held at customs?',
      'Who is held responsible for the outage?',
    ]) {
      expect(isTemporalHistoryQuery(nonHistory, AS_OF)).toBe(false);
    }
    expect(isTemporalHistoryQuery('List the roles Halima Haddad has held.', AS_OF)).toBe(true);
    expect(slotHistoryDimensions('List the roles Halima Haddad has held.', AS_OF)).toContain('role');
    expect(slotHistoryDimensions('Who held the VP Engineering title before 2025?', AS_OF)).toContain('role');
  });
});

describe('gbrain v0.60.801.0 #10976: live PGLite S6+S7+S8 sweep, in-charge-of scope capture, and unslotted fact cues', () => {
  test('live PGLite dev20 sweep passes 140/140 S7 single-valued, 160/160 S8 slotted and unslotted, and >=153/160 S6 slotted under 20 distractors with 0 scope or project-stem leaks', async () => {
    const dev20 = readdirSync(DEV_WORLDS_DIR).filter(w => /^bg1-dev-\d+$/.test(w)).sort();
    expect(dev20.length).toBe(20);

    const engine = await openMemoryBrain();
    try {
      const runMode = async (mode: 'slotted' | 'unslotted', strata: readonly string[]) => {
        const stats: Record<string, { total: number; t1Gold: number; scopeLeaks: number; projLeaks: number; t2NonEmpty: number }> = {};

        for (const w of dev20) {
          const plan = loadDevWorldPlan(w);
          const qs = loadDevWorldQuestions(w).filter(q => strata.includes(q.bg1.stratum));
          const entityById = new Map(plan.entities.map(e => [e.id, e]));
          const slotById = new Map(plan.slots.map(s => [s.id, s]));
          const lineByEvent = new Map<string, string>();
          for (const sess of plan.sessions) {
            for (const l of sess.lines ?? []) {
              if (l.event && l.text) lineByEvent.set(l.event, resolveBg1Dates(l.text, WORLD_END));
            }
          }

          await engine.executeRaw('DELETE FROM facts', []);
          const insertedSlots = new Set<string>();
          const insertedNoise = new Set<string>();

          for (const q of qs) {
            const slot = slotById.get(q.bg1.slot)!;
            if (SLOT_KIND_TO_DIM[slot.kind] === null) continue;
            const ent = entityById.get(slot.entity)!;
            const bareSlug = fallbackSlugify(ent.name)!;
            const dim = mode === 'slotted' ? SLOT_KIND_TO_DIM[slot.kind]! : null;

            if (!insertedSlots.has(slot.id)) {
              insertedSlots.add(slot.id);
              for (const ev of slot.events) {
                if (!['state', 'change', 'late', 'correct'].includes(ev.type)) continue;
                const vf = `${addDays(WORLD_END, ev.valid_from)}T09:00:00Z`;
                const factText = lineByEvent.get(ev.id) ?? `${ent.name} ${slot.kind} is ${ev.value}.`;
                if (dim) {
                  await engine.executeRaw(
                    `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status)
                     VALUES ('default', $1, $2, 'event', 'cli:extract-conversation-facts', 'world', 1, $3::timestamptz, $4, $5, $6, 'active')`,
                    [bareSlug, factText, vf, dim, ev.value, valueHash(ev.value)],
                  );
                } else {
                  await engine.executeRaw(
                    `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from)
                     VALUES ('default', $1, $2, 'event', 'cli:extract-conversation-facts', 'world', 1, $3::timestamptz)`,
                    [bareSlug, factText, vf],
                  );
                }
              }
            }
            if (!insertedNoise.has(bareSlug)) {
              insertedNoise.add(bareSlug);
              for (let d = 0; d < 20; d++) {
                const vf = `${addDays(WORLD_END, -22 + d)}T12:00:00Z`;
                await engine.executeRaw(
                  `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from)
                   VALUES ('default', $1, $2, 'fact', 'cli:extract-conversation-facts', 'world', 1, $3::timestamptz)`,
                  [bareSlug, `${ent.name} finished project sprint milestone ${d + 1}.`, vf],
                );
              }
              if (mode === 'slotted') {
                await engine.executeRaw(
                  `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status)
                   VALUES ('default', $1, $2, 'fact', 'cli:extract-conversation-facts', 'world', 1, $3::timestamptz, 'lead:security', 'Clara SecurityPeer', $4, 'active')`,
                  [bareSlug, `Clara SecurityPeer leads security at ${ent.name}.`, `${addDays(WORLD_END, -50)}T12:00:00Z`, valueHash('Clara SecurityPeer')],
                );
              } else {
                await engine.executeRaw(
                  `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from)
                   VALUES ('default', $1, $2, 'fact', 'cli:extract-conversation-facts', 'world', 1, $3::timestamptz)`,
                  [bareSlug, `Clara SecurityPeer leads security at ${ent.name}.`, `${addDays(WORLD_END, -50)}T12:00:00Z`],
                );
              }
            }
          }

          for (const q of qs) {
            const slot = slotById.get(q.bg1.slot)!;
            if (SLOT_KIND_TO_DIM[slot.kind] === null) continue;
            const rendered = resolveBg1Dates(q.question, WORLD_END);
            const st = q.bg1.stratum;
            stats[st] ??= { total: 0, t1Gold: 0, scopeLeaks: 0, projLeaks: 0, t2NonEmpty: 0 };
            const bucket = stats[st]!;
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

        return stats;
      };

      const slotted = await runMode('slotted', ['s6_as_of', 's7_as_known', 's8_history']);
      expect(slotted.s7_as_known).toEqual({ total: 140, t1Gold: 140, scopeLeaks: 0, projLeaks: 0, t2NonEmpty: 0 });
      expect(slotted.s8_history).toEqual({ total: 160, t1Gold: 160, scopeLeaks: 0, projLeaks: 0, t2NonEmpty: 0 });
      // All 153 non-"Who led <Project> on <Date>?" S6 queries pass Tier-1 cleanly; the 7 "Who led <Project> on <Date>?"
      // queries drop 'lead' after stripEntityName collapses the entity into 'led   on' (tracked as a follow-up).
      expect(slotted.s6_as_of?.total).toBe(160);
      expect(slotted.s6_as_of?.t1Gold).toBeGreaterThanOrEqual(153);
      expect(slotted.s6_as_of?.scopeLeaks).toBe(0);
      expect(slotted.s6_as_of?.projLeaks).toBe(0);

      // Unslotted S8 sweep verifies 13/13 ops_lead|paraphrase ('in charge of operations') scope narrowing and
      // DIMENSION_FACT_CUES coverage across all 160 dev20 S8 queries with zero scope or project-stem leaks
      const unslottedS8 = await runMode('unslotted', ['s8_history']);
      expect(unslottedS8.s8_history).toEqual({ total: 160, t1Gold: 160, scopeLeaks: 0, projLeaks: 0, t2NonEmpty: 0 });
    } finally {
      await engine.disconnect();
    }
  }, 30_000);

  test('in charge of narrows to explicit functional scopes while keeping companywide history across date and relative-duration phrases', async () => {
    const engine = await openMemoryBrain();
    try {
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status)
         VALUES
           ('default', 'vantor-biotech', 'Wanjiru Tanaka is in charge of operations at Vantor Biotech.', 'event', 'cli:extract-conversation-facts', 'world', 1, '2025-01-10T09:00:00Z'::timestamptz, 'lead:ops', 'Wanjiru Tanaka', $1, 'active'),
           ('default', 'vantor-biotech', 'Clara SecurityPeer is in charge of security at Vantor Biotech.', 'event', 'cli:extract-conversation-facts', 'world', 1, '2025-01-15T09:00:00Z'::timestamptz, 'lead:security', 'Clara SecurityPeer', $2, 'active'),
           ('default', 'vantor-biotech', 'Desmond Chief is in charge of Vantor Biotech.', 'event', 'cli:extract-conversation-facts', 'world', 1, '2024-01-10T09:00:00Z'::timestamptz, 'lead', 'Desmond Chief', $3, 'active')`,
        [valueHash('Wanjiru Tanaka'), valueHash('Clara SecurityPeer'), valueHash('Desmond Chief')],
      );

      for (const opsQ of [
        'Who has been in charge of operations at Vantor Biotech, oldest first?',
        'Who was in charge of operations at Vantor Biotech on June 1, 2025?',
      ]) {
        const res = await readSlotHistory(engine, opsQ, DEFAULT_SCOPE, DEFAULT_READ_SCOPE, AS_OF);
        expect(res?.rows.map(r => r.dimension)).toEqual(['lead:ops']);
        expect(res?.rows.some(r => r.fact.includes('Clara SecurityPeer'))).toBe(false);
      }

      for (const wideQ of [
        'Who was in charge of Vantor Biotech in 2024?',
        'Who was in charge of Vantor Biotech two years ago?',
        'Who was in charge of the company Vantor Biotech in 2024?',
      ]) {
        const res = await readSlotHistory(engine, wideQ, DEFAULT_SCOPE, DEFAULT_READ_SCOPE, AS_OF);
        expect(res?.rows.some(r => r.fact.includes('Desmond Chief'))).toBe(true);
        expect(res?.rows.length).toBe(3);
      }
    } finally {
      await engine.disconnect();
    }
  });

  test('structurally gated unslotted fact cues recover active past-tense led, started-job, and vendor contracts while blocking -led compounds, artifact runs, and outbound supply', async () => {
    const engine = await openMemoryBrain();
    try {
      await dispatchToolCall(engine, 'put_page', {
        slug: 'projects/lodestar',
        content: '---\ntype: project\ntitle: Lodestar\n---\n\n# Lodestar\nProject.',
      }, { remote: false });
      await dispatchToolCall(engine, 'put_page', {
        slug: 'companies/vantor-biotech',
        content: '---\ntype: company\ntitle: Vantor Biotech\n---\n\n# Vantor Biotech\nCompany.',
      }, { remote: false });
      await dispatchToolCall(engine, 'put_page', {
        slug: 'people/talia-pires',
        content: '---\ntype: person\ntitle: Talia Pires\n---\n\n# Talia Pires\nPerson.',
      }, { remote: false });

      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from)
         VALUES
           ('default', 'projects/lodestar', 'Talia Pires led Project Lodestar.', 'event', 'cli:extract-conversation-facts', 'world', 1, '2025-02-01T09:00:00Z'::timestamptz),
           ('default', 'projects/lodestar', 'Mirela Okafor ran Project Lodestar from May 2025.', 'event', 'cli:extract-conversation-facts', 'world', 1, '2025-05-15T09:00:00Z'::timestamptz),
           ('default', 'projects/lodestar', 'Project Lodestar is a founder-led community-led effort.', 'fact', 'cli:extract-conversation-facts', 'world', 1, '2025-03-01T09:00:00Z'::timestamptz),
           ('default', 'projects/lodestar', 'Project Lodestar ran benchmarks overnight.', 'fact', 'cli:extract-conversation-facts', 'world', 1, '2025-04-01T09:00:00Z'::timestamptz),
           ('default', 'projects/lodestar', 'Project Lodestar runs fast on PGLite.', 'fact', 'cli:extract-conversation-facts', 'world', 1, '2025-05-01T09:00:00Z'::timestamptz),
           ('default', 'people/talia-pires', 'Talia Pires started a new job at Vantor Biotech.', 'event', 'cli:extract-conversation-facts', 'world', 1, '2025-01-10T09:00:00Z'::timestamptz),
           ('default', 'people/talia-pires', 'Talia Pires started at Vantor Biotech.', 'event', 'cli:extract-conversation-facts', 'world', 1, '2025-01-12T09:00:00Z'::timestamptz),
           ('default', 'people/talia-pires', 'Talia Pires started at 9am with coffee.', 'fact', 'cli:extract-conversation-facts', 'world', 1, '2025-01-14T09:00:00Z'::timestamptz),
           ('default', 'companies/vantor-biotech', 'Vantor Biotech buys from Copperleaf Systems.', 'event', 'cli:extract-conversation-facts', 'world', 1, '2025-01-10T09:00:00Z'::timestamptz),
           ('default', 'companies/vantor-biotech', 'Vantor Biotech moved its contract to Jasperwood Furniture.', 'event', 'cli:extract-conversation-facts', 'world', 1, '2025-06-10T09:00:00Z'::timestamptz),
           ('default', 'companies/vantor-biotech', 'Vantor Biotech supplied reagents to Northgate Clinics.', 'fact', 'cli:extract-conversation-facts', 'world', 1, '2025-07-10T09:00:00Z'::timestamptz),
           ('default', 'companies/vantor-biotech', 'Vantor Biotech had a short supply of pipettes.', 'fact', 'cli:extract-conversation-facts', 'world', 1, '2025-08-10T09:00:00Z'::timestamptz)`,
        [],
      );

      const rLead = await readSlotHistory(
        engine,
        'Who has led Project Lodestar, oldest first?',
        DEFAULT_SCOPE,
        DEFAULT_READ_SCOPE,
        AS_OF,
      );
      expect(rLead?.rows.map(r => r.fact)).toEqual([
        'Mirela Okafor ran Project Lodestar from May 2025.',
        'Talia Pires led Project Lodestar.',
      ]);

      const rEmp = await readSlotHistory(
        engine,
        'Where did Talia Pires work on June 1, 2025?',
        DEFAULT_SCOPE,
        DEFAULT_READ_SCOPE,
        AS_OF,
      );
      expect(rEmp?.rows.map(r => r.fact)).toEqual([
        'Talia Pires started at Vantor Biotech.',
        'Talia Pires started a new job at Vantor Biotech.',
      ]);

      const rVend = await readSlotHistory(
        engine,
        'List the vendors Vantor Biotech has used, oldest first.',
        DEFAULT_SCOPE,
        DEFAULT_READ_SCOPE,
        AS_OF,
      );
      expect(rVend?.rows.map(r => r.fact)).toEqual([
        'Vantor Biotech moved its contract to Jasperwood Furniture.',
        'Vantor Biotech buys from Copperleaf Systems.',
      ]);
    } finally {
      await engine.disconnect();
    }
  });
});
