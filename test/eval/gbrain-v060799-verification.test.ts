// Value: protects=v0.60.799.0 keyless regression coverage for #10944 (slot-history.ts DIMENSION_CUES verb phrasings + entity-prefix topic-stem stripping, slots.ts broadened CHANGE_CUE role transitions & corrections, and conversation-window-extract.ts unbacked index remapping after withdrawal filtering); fails_when=BG1-C S8 questions miss DIMENSION_CUES or leak entity-kind prefixes like 'project'/'company' into Tier 1, broadened CHANGE_CUE regresses on dev20 change/late/correction transitions or false-triggers on static statements, or withdrawal filtering misaligns unbacked slot-tagging indices onto non-exact rows; seam=gbrain PGLiteEngine + slotHistoryDimensions + isTemporalHistoryQuery + readSlotHistory + CHANGE_CUE + deriveSlotEnds + runExtractConversationFactsCore + recordFactWithdrawal; no_claim=paid provider extraction recall or full-benchmark accuracy
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGLiteEngine } from 'gbrain/pglite-engine';
import {
  __setChatTransportForTests,
  __setEmbedTransportForTests,
  resetGateway,
  type ChatOpts,
  type ChatResult,
} from 'gbrain/ai/gateway';
import { valueHash } from '../../node_modules/gbrain/src/core/chronicle/ontology.ts';
import { fallbackSlugify } from '../../node_modules/gbrain/src/core/entities/resolve.ts';
import { CHANGE_CUE, deriveSlotEnds, type SlotRow } from '../../node_modules/gbrain/src/core/facts/slots.ts';
import { SLOT_TAG_SYSTEM } from '../../node_modules/gbrain/src/core/facts/slot-tagging.ts';
import { recordFactWithdrawal } from '../../node_modules/gbrain/src/core/facts/withdrawal.ts';
import { runExtractConversationFactsCore } from '../../node_modules/gbrain/src/commands/extract-conversation-facts.ts';
import { isCurrentValueQuery } from '../../node_modules/gbrain/src/core/search/facts-arm.ts';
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

const SLOT_KIND_TO_DIM: Readonly<Record<string, string>> = {
  city: 'location',
  hq: 'location',
  employer: 'employer',
  role: 'role',
  ops_lead: 'lead:ops',
  lead: 'lead',
  vendor: 'vendor',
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

const stubReply = (text: string): ChatResult => ({
  text,
  blocks: [{ type: 'text', text }],
  stopReason: 'end',
  model: 'test:stub',
  providerId: 'test',
  usage: { input_tokens: 16, output_tokens: 16, cache_read_tokens: 0, cache_creation_tokens: 0 },
}) as ChatResult;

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

describe('gbrain v0.60.799.0 #10944: slot-history DIMENSION_CUES and entity-prefix topic-stem stripping', () => {
  test('BG1-C dev20 (160/160) and all 26 dev worlds (208/208) S8 questions hit exact DIMENSION_CUES with 0% miss rate and 0% S1/S2/S3 leaks', () => {
    const allWorlds = readdirSync(DEV_WORLDS_DIR).filter(w => w.startsWith('bg1-dev-')).sort();
    const dev20 = allWorlds.filter(w => /^bg1-dev-\d+$/.test(w));
    expect(dev20.length).toBe(20);
    expect(allWorlds.length).toBe(26);

    const expectedDimBySlotForm: Readonly<Record<string, string>> = {
      'company-NN.hq|exact': 'location',
      'company-NN.hq|paraphrase': 'location',
      'company-NN.ops_lead|exact': 'lead',
      'company-NN.ops_lead|paraphrase': 'lead',
      'person-NN.city|exact': 'location',
      'person-NN.city|paraphrase': 'location',
      'person-NN.employer|exact': 'employer',
      'person-NN.employer|paraphrase': 'employer',
      'person-NN.role|exact': 'role',
      'person-NN.role|paraphrase': 'role',
      'project-NN.lead|exact': 'lead',
      'project-NN.lead|paraphrase': 'lead',
      'project-NN.vendor|exact': 'vendor',
      'project-NN.vendor|paraphrase': 'vendor',
    };

    const checkSet = (worlds: string[], expectedS8: number) => {
      let s8Total = 0;
      let s8Hist = 0;
      let s8Slotted = 0;
      let s123HistLeak = 0;

      for (const w of worlds) {
        for (const q of loadDevWorldQuestions(w)) {
          const rendered = resolveBg1Dates(q.question, WORLD_END);
          if (q.bg1.stratum === 's8_history') {
            s8Total++;
            if (isTemporalHistoryQuery(rendered, AS_OF)) s8Hist++;
            const dims = slotHistoryDimensions(rendered, AS_OF);
            if (dims.length > 0) s8Slotted++;
            const key = `${q.bg1.slot.replace(/\d+/g, 'NN')}|${q.bg1.form}`;
            expect(dims).toContain(expectedDimBySlotForm[key]!);
          } else if (
            q.bg1.stratum === 's1_updated'
            || q.bg1.stratum === 's2_corrected'
            || q.bg1.stratum === 's3_repeated_stale'
          ) {
            if (isTemporalHistoryQuery(rendered, AS_OF)) s123HistLeak++;
          }
        }
      }

      expect(s8Total).toBe(expectedS8);
      expect(s8Hist).toBe(expectedS8);
      expect(s8Slotted).toBe(expectedS8);
      expect(s123HistLeak).toBe(0);
    };

    checkSet(dev20, 160);
    checkSet(allWorlds, 208);

    // Guard non-leadership verbs and inventory/noun supply phrases against false triggers
    expect(slotHistoryDimensions('Who has run tests on Project Halyard, oldest first?', AS_OF)).not.toContain('lead');
    expect(slotHistoryDimensions('Who was heading to Lisbon in chronological order?', AS_OF)).not.toContain('lead');
    expect(slotHistoryDimensions('Who was running late to meetings over time?', AS_OF)).not.toContain('lead');
    expect(slotHistoryDimensions('List the office supplies Vantor Biotech bought, oldest first.', AS_OF)).not.toContain('vendor');
    // Present-tense current-value veto stays intact on the newly covered verbs
    expect(isCurrentValueQuery('Who runs operations at Vantor Biotech now?')).toBe(true);
    expect(slotHistoryDimensions('Who runs operations at Vantor Biotech now?', AS_OF)).toEqual([]);
  });

  test('live PGLite dev20 S8 sweep retrieves all 160/160 gold histories in Tier 1 with zero project-stem leaks, zero scope leaks, and zero T2 fallbacks', async () => {
    const dev20 = readdirSync(DEV_WORLDS_DIR).filter(w => /^bg1-dev-\d+$/.test(w)).sort();
    expect(dev20.length).toBe(20);

    const engine = await openMemoryBrain();
    try {
      let ok = 0;
      let projLeaks = 0;
      let scopeLeaks = 0;
      let t2Fallbacks = 0;

      for (const w of dev20) {
        const plan = loadDevWorldPlan(w);
        const qs = loadDevWorldQuestions(w).filter(q => q.bg1.stratum === 's8_history');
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
          const ent = entityById.get(slot.entity)!;
          const bareSlug = fallbackSlugify(ent.name)!;
          const dim = SLOT_KIND_TO_DIM[slot.kind]!;

          if (!insertedSlots.has(slot.id)) {
            insertedSlots.add(slot.id);
            for (const ev of slot.events) {
              if (!['state', 'change', 'late', 'correct'].includes(ev.type)) continue;
              const vf = `${addDays(WORLD_END, ev.valid_from)}T09:00:00Z`;
              const factText = lineByEvent.get(ev.id) ?? `${ent.name} ${slot.kind} is ${ev.value}.`;
              await engine.executeRaw(
                `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status)
                 VALUES ('default', $1, $2, 'event', 'cli:extract-conversation-facts', 'world', 1, $3::timestamptz, $4, $5, $6, 'active')`,
                [bareSlug, factText, vf, dim, ev.value, valueHash(ev.value)],
              );
            }
          }
          if (!insertedNoise.has(bareSlug)) {
            insertedNoise.add(bareSlug);
            for (let d = 0; d < 18; d++) {
              const vf = `${addDays(WORLD_END, -20 + d)}T12:00:00Z`;
              await engine.executeRaw(
                `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from)
                 VALUES ('default', $1, $2, 'fact', 'cli:extract-conversation-facts', 'world', 1, $3::timestamptz)`,
                [bareSlug, `${ent.name} finished project sprint milestone ${d + 1}.`, vf],
              );
            }
            await engine.executeRaw(
              `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status)
               VALUES ('default', $1, $2, 'fact', 'cli:extract-conversation-facts', 'world', 1, $3::timestamptz, 'lead:security', 'Clara SecurityPeer', $4, 'active')`,
              [bareSlug, `Clara SecurityPeer leads security at ${ent.name}.`, `${addDays(WORLD_END, -50)}T12:00:00Z`, valueHash('Clara SecurityPeer')],
            );
          }
        }

        for (const q of qs) {
          const rendered = resolveBg1Dates(q.question, WORLD_END);
          const slot = slotById.get(q.bg1.slot)!;
          const res = await readSlotHistory(engine, rendered, DEFAULT_SCOPE, DEFAULT_READ_SCOPE, AS_OF);
          const rows = res?.rows ?? [];
          const fb = res?.fallbackRows ?? [];
          const hasAllGold = q.bg1.gold_values.every(g => rows.some(r => r.fact.includes(g)));
          const leakedProj = rows.some(r => r.fact.includes('project sprint milestone'));
          const leakedScope = slot.kind === 'ops_lead' && rows.some(r => r.fact.includes('Clara SecurityPeer'));

          if (leakedProj) projLeaks++;
          if (leakedScope) scopeLeaks++;
          if (fb.length > 0) t2Fallbacks++;
          if (res && hasAllGold && !leakedProj && !leakedScope && fb.length === 0) ok++;
        }
      }

      expect(ok).toBe(160);
      expect(projLeaks).toBe(0);
      expect(scopeLeaks).toBe(0);
      expect(t2Fallbacks).toBe(0);
    } finally {
      await engine.disconnect();
    }
  }, 30_000);

  test('stripEntityName removes entity-kind prefixes (Project, company) on backed pages and guards outbound supply direction', async () => {
    const engine = await openMemoryBrain();
    try {
      await dispatchToolCall(engine, 'put_page', {
        slug: 'projects/halyard',
        content: '---\ntype: project\ntitle: Halyard\n---\n\n# Halyard\nProject page.',
      }, { remote: false });
      await dispatchToolCall(engine, 'put_page', {
        slug: 'companies/vantor-biotech',
        content: '---\ntype: company\ntitle: Vantor Biotech\n---\n\n# Vantor Biotech\nCompany page.',
      }, { remote: false });

      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from)
         VALUES
           ('default', 'projects/halyard', 'Jasperwood Furniture supplied Project Halyard.', 'fact', 'cli:extract-conversation-facts', 'world', 1, '2026-01-10T00:00:00Z'::timestamptz),
           ('default', 'projects/halyard', 'Copperleaf Systems supplied Project Halyard.', 'event', 'cli:extract-conversation-facts', 'world', 1, '2026-06-10T00:00:00Z'::timestamptz),
           ('default', 'projects/halyard', 'Halyard passed the project budget audit.', 'fact', 'cli:extract-conversation-facts', 'world', 1, '2026-09-10T00:00:00Z'::timestamptz),
           ('default', 'companies/vantor-biotech', 'Wanjiru Tanaka runs operations at Vantor Biotech.', 'fact', 'cli:extract-conversation-facts', 'world', 1, '2026-01-10T00:00:00Z'::timestamptz),
           ('default', 'companies/vantor-biotech', 'Vantor Biotech hosted the company offsite picnic.', 'fact', 'cli:extract-conversation-facts', 'world', 1, '2026-09-10T00:00:00Z'::timestamptz),
           ('default', 'companies/vantor-biotech', 'Vantor Biotech supplied reagents to Northgate Clinics.', 'fact', 'cli:extract-conversation-facts', 'world', 1, '2026-05-10T00:00:00Z'::timestamptz)`,
        [],
      );

      // 'Project' prefix before 'Halyard' must not leak the unrelated 'project budget audit' fact into Tier 1
      const halyardRes = await readSlotHistory(
        engine,
        'In order from earliest, who has supplied Project Halyard?',
        DEFAULT_SCOPE,
        DEFAULT_READ_SCOPE,
        AS_OF,
      );
      expect(halyardRes?.rows.map(r => r.fact)).toEqual([
        'Copperleaf Systems supplied Project Halyard.',
        'Jasperwood Furniture supplied Project Halyard.',
      ]);

      // 'company' prefix before 'Vantor Biotech' must not leak the unrelated 'company offsite picnic' fact
      const vantorOps = await readSlotHistory(
        engine,
        'List the people who have run operations at company Vantor Biotech, oldest first.',
        DEFAULT_SCOPE,
        DEFAULT_READ_SCOPE,
        AS_OF,
      );
      expect(vantorOps?.rows.map(r => r.fact)).toEqual([
        'Wanjiru Tanaka runs operations at Vantor Biotech.',
      ]);

      // Outbound supply ('Vantor Biotech supplied <Customer>') must not leak into vendor history for Vantor Biotech
      const vantorVendors = await readSlotHistory(
        engine,
        'List the vendors Vantor Biotech has used, oldest first.',
        DEFAULT_SCOPE,
        DEFAULT_READ_SCOPE,
        AS_OF,
      );
      expect(vantorVendors?.rows.some(r => r.fact.includes('reagents to Northgate Clinics'))).toBe(false);
    } finally {
      await engine.disconnect();
    }
  });
});

describe('gbrain v0.60.799.0 #10944: broadened CHANGE_CUE transitions and corrections', () => {
  test('dev20 plan.json change (370/370) and late (60/60) lines hit CHANGE_CUE with 0/2695 non-change false positives', () => {
    const dev20 = readdirSync(DEV_WORLDS_DIR).filter(w => /^bg1-dev-\d+$/.test(w)).sort();
    const counts: Record<string, { total: number; hit: number }> = {};

    for (const w of dev20) {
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

    // #10944 closes 100% of BG1-C dev20 'change' (was 329/370) and 'late' (was 48/60) event phrasings
    expect(counts.change).toEqual({ total: 370, hit: 370 });
    expect(counts.late).toEqual({ total: 60, hit: 60 });
    // #10944 moves 'correct' from 0/120 on v0.60.797.0 to 73/120 (remaining 47 are 'Scratch <VAL>, that was my mistake;')
    expect(counts.correct?.total).toBe(120);
    expect(counts.correct?.hit).toBeGreaterThanOrEqual(73);
    // Zero false positives across all non-transition baseline/mention/plan/source/withdraw/scheduled event lines
    for (const nonChange of ['state', 'mention', 'source', 'plan', 'withdraw', 'scheduled'] as const) {
      expect(counts[nonChange]?.hit).toBe(0);
    }
  });

  test('deriveSlotEnds closes superseded cross-page stints on natural role transitions and explicit corrections while keeping static facts and proper noun Scratch open', () => {
    const mk = (id: number, dim: string, val: string, day: string, page: string, fact: string): SlotRow => ({
      id,
      source_id: 'default',
      entity_slug: 'people/halima-haddad',
      dimension: dim,
      value_hash: valueHash(val),
      valid_from: `${day}T00:00:00Z`,
      source_markdown_slug: page,
      fact,
    });

    const cases: Array<{ dim: string; oldVal: string; newVal: string; fact: string; shouldClose: boolean }> = [
      { dim: 'role', oldVal: 'Research Lead', newVal: 'Director of Research', fact: 'Halima Haddad took on the Director of Research role.', shouldClose: true },
      { dim: 'role', oldVal: 'Research Lead', newVal: 'VP Engineering', fact: 'Halima Haddad stepped into the VP Engineering position.', shouldClose: true },
      { dim: 'employer', oldVal: 'OldCorp', newVal: 'NewCorp', fact: 'Halima Haddad started a new job at NewCorp.', shouldClose: true },
      { dim: 'location', oldVal: 'Adelaide', newVal: 'Valencia', fact: 'Halima Haddad is now based in Valencia.', shouldClose: true },
      { dim: 'location', oldVal: 'Adelaide', newVal: 'Valencia', fact: 'Correction: Halima Haddad lives in Valencia.', shouldClose: true },
      { dim: 'location', oldVal: 'Adelaide', newVal: 'Valencia', fact: 'Actually, scratch Adelaide; Halima Haddad lives in Valencia.', shouldClose: true },
      { dim: 'location', oldVal: 'Adelaide', newVal: 'Valencia', fact: 'Scratch that, Halima Haddad lives in Valencia.', shouldClose: true },
      { dim: 'location', oldVal: 'Adelaide', newVal: 'Valencia', fact: 'Not Adelaide. In fact Halima Haddad lives in Valencia.', shouldClose: true },
      { dim: 'location', oldVal: 'Adelaide', newVal: 'Valencia', fact: 'Halima Haddad is not in Adelaide, but in Valencia.', shouldClose: true },
      { dim: 'vendor', oldVal: 'OldVendor', newVal: 'NewVendor', fact: 'Project Halyard chose NewVendor instead of OldVendor.', shouldClose: true },
      // Negative guards: static biography statements and proper noun 'Scratch' stay open across pages
      { dim: 'location', oldVal: 'Adelaide', newVal: 'Valencia', fact: 'Halima Haddad lives in Valencia.', shouldClose: false },
      { dim: 'employer', oldVal: 'OldCorp', newVal: 'Scratch Labs', fact: 'Halima Haddad works at Scratch Labs.', shouldClose: false },
      { dim: 'employer', oldVal: 'OldCorp', newVal: 'NewCorp', fact: 'Halima Haddad started a job search in Valencia.', shouldClose: false },
    ];

    for (const [idx, c] of cases.entries()) {
      const ends = deriveSlotEnds([
        mk(idx * 2 + 1, c.dim, c.oldVal, '2026-01-10', 'conversations/2026-01-10/s1', `Halima Haddad baseline ${c.oldVal}.`),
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

describe('gbrain v0.60.799.0 #10944: conversation-window-extract unbacked index remapping after withdrawal filtering', () => {
  test('dropping a withdrawn owner row remaps unbacked indices onto surviving unbacked rows and never leaks labels onto prefix_expansion rows', async () => {
    const engine = await openMemoryBrain();
    try {
      await dispatchToolCall(engine, 'put_page', {
        slug: 'people/meredith-holloway',
        content: '---\ntype: person\ntitle: Meredith Holloway\n---\n\n# Meredith Holloway\nColleague.',
      }, { remote: false });

      // Withdraw an owner-scoped fact so guardOwnerFact + isFactWithdrawn drops row 0 during extraction (kept = [1, 2])
      const inserted = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from)
         VALUES ('default', 'memory/owner', 'Owner moved to Montreal.', 'event', 'cli:extract-conversation-facts', 'world', 1, '2026-02-01T00:00:00Z'::timestamptz)
         RETURNING id`,
        [],
      );
      const withdrawal = await recordFactWithdrawal(engine, Number(inserted[0]!.id), 'default');
      expect(withdrawal.withdrawn).toBe(true);

      await dispatchToolCall(engine, 'put_page', {
        slug: 'conversations/2026-03-10/unbacked-remap',
        content: [
          '---',
          'title: Unbacked Remap',
          'type: conversation',
          'date: 2026-03-10',
          '---',
          '',
          '**user** (2026-03-10 9:00 AM): Unbacked index remapping verification turn.',
          '**assistant** (2026-03-10 9:01 AM): Noted.',
        ].join('\n'),
      }, { remote: false });

      const slotTagPrompts: string[] = [];
      __setChatTransportForTests(async (opts: ChatOpts) => {
        if (opts.system === SLOT_TAG_SYSTEM) {
          slotTagPrompts.push(String(opts.messages[0]?.content ?? ''));
          // Return tags for both 1 and 2 so any leaked prefix_expansion row would visibly receive a slot tag
          return stubReply(JSON.stringify({
            slots: [
              { i: 1, dimension: 'lead', value: 'Nadia Holm' },
              { i: 2, dimension: 'location', value: 'Lisbon' },
            ],
          }));
        }
        return stubReply(JSON.stringify({
          facts: [
            // orig idx 0 -> dropped by guardOwnerFact + isFactWithdrawn
            { fact: 'Owner moved to Montreal.', kind: 'event', entity: 'memory/owner', valid_from: '2026-03-10' },
            // orig idx 1 -> remapped k=0: surviving unbacked entity
            { fact: 'Nadia Holm took over as lead of Project Cobalt.', kind: 'event', entity: 'Project Cobalt', valid_from: '2026-03-10' },
            // orig idx 2 -> remapped k=1: prefix_expansion ('Meredith' -> people/meredith-holloway), neither strict exact nor unbacked
            { fact: 'Meredith moved to Lisbon.', kind: 'event', entity: 'Meredith', valid_from: '2026-03-10' },
          ],
        }));
      });

      const extractResult = await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: 'conversations/2026-03-10/unbacked-remap',
        noEmbed: true,
      });
      expect(extractResult.facts_inserted).toBe(2);

      // Only the surviving unbacked row [Project Cobalt] reaches SLOT_TAG_SYSTEM; prefix_expansion 'Meredith' is excluded
      expect(slotTagPrompts.length).toBe(1);
      expect(slotTagPrompts[0]).toContain('1. [Project Cobalt] Nadia Holm took over as lead of Project Cobalt.');
      expect(slotTagPrompts[0]).not.toContain('Meredith');

      const stored = await engine.executeRaw<{ entity_slug: string; fact: string; dimension: string | null; value: string | null }>(
        `SELECT entity_slug, fact, dimension, value
         FROM facts
         WHERE source_markdown_slug = 'conversations/2026-03-10/unbacked-remap'
           AND source = 'cli:extract-conversation-facts'
         ORDER BY id`,
        [],
      );
      expect(stored).toEqual([
        {
          entity_slug: 'project-cobalt',
          fact: 'Nadia Holm took over as lead of Project Cobalt.',
          dimension: 'lead',
          value: 'Nadia Holm',
        },
        {
          entity_slug: 'people/meredith-holloway',
          fact: 'Meredith moved to Lisbon.',
          dimension: null,
          value: null,
        },
      ]);
    } finally {
      await engine.disconnect();
    }
  });
});
