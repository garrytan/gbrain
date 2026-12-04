// Value: protects=v0.60.797.0 keyless regression coverage for #10901 (widened automatic slot tagging across all 12 SLOT_DIMENSIONS, HQ->location, scoped lead:<scope>/vendor:<scope>, non-person entity types, NAME_KEY_PAGE_DIRS TS/Rust parity, and BG1-C S8 chronological retrieval); fails_when=automatic slot tagging skips BG1-C changing predicates or non-person entities, leaks private/retired/non-entity pages, breaks scoped lead/vendor isolation or derived valid_to windows, drifts TS/Rust NAME_KEY_PAGE_DIRS parity, or regresses BG1-C S8 history retrieval; seam=gbrain PGLiteEngine + tagSlots + runExtractConversationFactsCore + readSlotHistory + query/recall + applySlotEnds; no_claim=paid provider extraction recall or full-benchmark accuracy
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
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
import { NAME_KEY_PAGE_DIRS } from '../../node_modules/gbrain/src/core/entities/basename-dirs.ts';
import { isFactEntityPage } from '../../node_modules/gbrain/src/core/entities/resolve.ts';
import {
  SCOPED_SLOT_BASES,
  SLOT_DIMENSION_ALIASES,
  SLOT_DIMENSIONS,
  SLOT_SCOPE_ALIASES,
  deriveSlotEnds,
  isSlotDimension,
  normalizeSlot,
  normalizeSlotScope,
  slotBaseDimension,
} from '../../node_modules/gbrain/src/core/facts/slots.ts';
import {
  SLOT_TAG_SYSTEM,
  TAGGED_SLOT_DIMENSIONS,
  tagSlots,
} from '../../node_modules/gbrain/src/core/facts/slot-tagging.ts';
import { runExtractConversationFactsCore } from '../../node_modules/gbrain/src/commands/extract-conversation-facts.ts';
import { isCurrentValueQuery } from '../../node_modules/gbrain/src/core/search/facts-arm.ts';
import { __resetPrivateVisibilityCacheForTests } from '../../node_modules/gbrain/src/core/search/private-visibility.ts';
import { applySlotEnds } from '../../node_modules/gbrain/src/core/search/slot-ends.ts';
import {
  isTemporalHistoryQuery,
  readSlotHistory,
  slotHistoryDimensions,
  slotWindows,
} from '../../node_modules/gbrain/src/core/search/slot-history.ts';
import { dispatchToolCall } from '../../node_modules/gbrain/src/mcp/dispatch.ts';
import { handleToolCall } from '../../node_modules/gbrain/src/mcp/server.ts';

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

let savedEnv: Record<string, string | undefined> = {};

const stubReply = (text: string): ChatResult => ({
  text,
  blocks: [{ type: 'text', text }],
  stopReason: 'end',
  model: 'test:stub',
  providerId: 'test',
  usage: { input_tokens: 16, output_tokens: 16, cache_read_tokens: 0, cache_creation_tokens: 0 },
}) as ChatResult;

const silentLogger = { info() {}, warn() {}, error() {} };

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

function convoPage(date: string, title: string, line: string): string {
  return [
    '---',
    `title: ${title}`,
    'type: conversation',
    `date: ${date}`,
    '---',
    '',
    `**user** (${date} 9:00 AM): ${line}`,
    `**assistant** (${date} 9:01 AM): Noted.`,
  ].join('\n');
}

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

function loadDevWorldQuestions(worldId: string): Bg1QuestionRow[] {
  const path = join(import.meta.dir, '../../eval/data/changing-facts-v1/dev/worlds', worldId, 'questions.json');
  return JSON.parse(readFileSync(path, 'utf8')) as Bg1QuestionRow[];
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

describe('gbrain v0.60.797.0 #10901: widened slot vocabulary, scoped slots, and TS/Rust NAME_KEY_PAGE_DIRS parity', () => {
  test('SLOT_DIMENSIONS and TAGGED_SLOT_DIMENSIONS cover all 10 single-valued slots plus scoped lead and vendor', () => {
    const expected = [
      'location', 'employer', 'role',
      'team', 'manager', 'compensation', 'status', 'plan', 'valuation', 'budget',
      'lead', 'vendor',
    ];
    expect([...TAGGED_SLOT_DIMENSIONS] as string[]).toEqual(expected);
    expect([...SLOT_DIMENSIONS].sort()).toEqual([...expected].sort());
    expect([...SCOPED_SLOT_BASES].sort()).toEqual(['lead', 'vendor']);

    // HQ aliases -> location
    expect(SLOT_DIMENSION_ALIASES.hq).toBe('location');
    expect(SLOT_DIMENSION_ALIASES.headquarters).toBe('location');
    expect(SLOT_DIMENSION_ALIASES.head_office).toBe('location');
    expect(normalizeSlot('hq', 'Valencia', 'companies/vantor-biotech')).toEqual({ dimension: 'location', value: 'Valencia' });
    expect(normalizeSlot('headquarters', 'Adelaide', 'companies/vantor-biotech')).toEqual({ dimension: 'location', value: 'Adelaide' });
    expect(normalizeSlot('head_office', 'Oslo', 'companies/vantor-biotech')).toEqual({ dimension: 'location', value: 'Oslo' });

    // Scoped lead:<scope> and vendor:<scope> canonicalization + idempotency
    expect(SLOT_SCOPE_ALIASES.operations).toBe('ops');
    expect(SLOT_SCOPE_ALIASES.shipping).toBe('logistics');
    expect(SLOT_SCOPE_ALIASES.cloud_hosting).toBe('cloud');

    for (const candidate of [
      normalizeSlot('ops_lead', 'Soren Yeboah', 'companies/vantor-biotech'),
      normalizeSlot('operations_lead', 'Soren Yeboah', 'companies/vantor-biotech'),
      normalizeSlot('head_of_operations', 'Soren Yeboah', 'companies/vantor-biotech'),
      normalizeSlot('lead:operations', 'Soren Yeboah', 'companies/vantor-biotech'),
      normalizeSlot('lead', 'Soren Yeboah', 'companies/vantor-biotech', 'operations'),
      normalizeSlot('lead', 'Soren Yeboah', 'companies/vantor-biotech', 'ops lead'),
      normalizeSlot('lead:ops', 'Soren Yeboah', 'companies/vantor-biotech'),
    ]) {
      expect(candidate).toEqual({ dimension: 'lead:ops', value: 'Soren Yeboah' });
    }

    expect(normalizeSlot('vendor', 'Copperleaf Systems', 'projects/project-halyard')).toEqual({
      dimension: 'vendor',
      value: 'Copperleaf Systems',
    });
    expect(normalizeSlot('supplier', 'Copperleaf Systems', 'projects/project-halyard')).toEqual({
      dimension: 'vendor',
      value: 'Copperleaf Systems',
    });
    expect(normalizeSlot('cloud_vendor', 'NimbusCloud', 'companies/vantor-biotech')).toEqual({
      dimension: 'vendor:cloud',
      value: 'NimbusCloud',
    });
    expect(normalizeSlot('vendor', 'ShipFast', 'companies/vantor-biotech', 'shipping')).toEqual({
      dimension: 'vendor:logistics',
      value: 'ShipFast',
    });

    expect(isSlotDimension('lead:ops')).toBe(true);
    expect(isSlotDimension('vendor:logistics')).toBe(true);
    expect(slotBaseDimension('lead:ops')).toBe('lead');
    expect(normalizeSlotScope('operations', 'lead')).toBe('ops');

    // Non-scoped dimensions fail closed on colon scopes; malformed scopes and multi-valued attributes fail closed
    expect(normalizeSlot('location:hq', 'Valencia', 'companies/vantor-biotech')).toBeNull();
    expect(normalizeSlot('lead:ops:extra', 'Soren Yeboah', 'companies/vantor-biotech')).toBeNull();
    expect(normalizeSlot('lead', 'Soren Yeboah', 'companies/vantor-biotech', 'bad scope!')).toBeNull();
    for (const multiValued of ['pricing', 'address', 'policy', 'advisor', 'board', 'project', 'owner', 'education', 'relation', 'deadline']) {
      expect(SLOT_DIMENSIONS.has(multiValued)).toBe(false);
      expect(normalizeSlot(multiValued, 'value', 'companies/vantor-biotech')).toBeNull();
    }
  });

  test('NAME_KEY_PAGE_DIRS maintains exact 13-directory parity between TypeScript and Rust store privacy', () => {
    const expectedDirs = [
      'people', 'companies', 'hosts', 'projects', 'concepts',
      'funds', 'orgs', 'organizations', 'deals', 'teams', 'products', 'services', 'vendors',
    ];
    expect([...NAME_KEY_PAGE_DIRS] as string[]).toEqual(expectedDirs);

    const rustPrivacyPath = join(import.meta.dir, '../../node_modules/gbrain/rust/crates/gbrain-store/src/facts/privacy.rs');
    const rustSource = readFileSync(rustPrivacyPath, 'utf8');
    const match = /const NAME_KEY_PAGE_DIRS:\s*\[&str;\s*(\d+)\]\s*=\s*\[([\s\S]*?)\];/.exec(rustSource);
    expect(match).not.toBeNull();
    const rustLen = Number(match![1]);
    const rustDirs = [...match![2]!.matchAll(/"([^"]+)"/g)].map(m => m[1]!);
    expect(rustLen).toBe(NAME_KEY_PAGE_DIRS.length);
    expect(rustDirs).toEqual([...NAME_KEY_PAGE_DIRS]);
  });

  test('deriveSlotEnds isolates concurrent scoped lead and vendor slots while closing superseded stints on change cues', () => {
    const ends = deriveSlotEnds([
      {
        id: 1,
        source_id: 'default',
        entity_slug: 'companies/vantor-biotech',
        dimension: 'lead:ops',
        value_hash: valueHash('Wanjiru Tanaka'),
        valid_from: '2026-02-15',
        source_markdown_slug: 'conversations/2026-02-15/s024',
        fact: 'Wanjiru Tanaka is the ops lead at Vantor Biotech.',
      },
      {
        id: 2,
        source_id: 'default',
        entity_slug: 'companies/vantor-biotech',
        dimension: 'lead:security',
        value_hash: valueHash('Clara Chen'),
        valid_from: '2026-03-01',
        source_markdown_slug: 'conversations/2026-03-01/s030',
        fact: 'Clara Chen took over as security lead at Vantor Biotech.',
      },
      {
        id: 3,
        source_id: 'default',
        entity_slug: 'companies/vantor-biotech',
        dimension: 'lead:ops',
        value_hash: valueHash('Hiro Vance'),
        valid_from: '2026-05-01',
        source_markdown_slug: 'conversations/2026-05-01/s073',
        fact: 'Hiro Vance took over as ops lead at Vantor Biotech.',
      },
      {
        id: 4,
        source_id: 'default',
        entity_slug: 'companies/vantor-biotech',
        dimension: 'vendor:logistics',
        value_hash: valueHash('FreightCo'),
        valid_from: '2026-01-10',
        source_markdown_slug: 'conversations/2026-01-10/s011',
        fact: 'Vantor Biotech uses FreightCo as its logistics vendor.',
      },
      {
        id: 5,
        source_id: 'default',
        entity_slug: 'companies/vantor-biotech',
        dimension: 'vendor:payroll',
        value_hash: valueHash('PayStream'),
        valid_from: '2026-04-01',
        source_markdown_slug: 'conversations/2026-04-01/s050',
        fact: 'Vantor Biotech switched its payroll vendor to PayStream.',
      },
      {
        id: 6,
        source_id: 'default',
        entity_slug: 'companies/vantor-biotech',
        dimension: 'vendor:logistics',
        value_hash: valueHash('ShipFast'),
        valid_from: '2026-08-20',
        source_markdown_slug: 'conversations/2026-08-20/s124',
        fact: 'Vantor Biotech switched its logistics vendor to ShipFast.',
      },
    ]);

    expect(ends.get(1)?.toISOString().slice(0, 10)).toBe('2026-05-01');
    expect(ends.has(2)).toBe(false);
    expect(ends.has(3)).toBe(false);
    expect(ends.get(4)?.toISOString().slice(0, 10)).toBe('2026-08-20');
    expect(ends.has(5)).toBe(false);
    expect(ends.has(6)).toBe(false);
  });
});

describe('gbrain v0.60.797.0 #10901: automatic slot tagging across all 12 dimensions and non-person entities', () => {
  test('tagSlots auto-tags all 12 SLOT_DIMENSIONS across people, companies, orgs, projects, teams, products, deals, funds, and unbacked keys while skipping notes, retired, and private pages', async () => {
    const engine = await openMemoryBrain();
    try {
      const entityPages: Array<[string, string]> = [
        ['people/alice-okafor', '---\ntype: person\ntitle: Alice Okafor\n---\n\n# Alice Okafor\nEngineer.'],
        ['companies/vantor-biotech', '---\ntype: company\ntitle: Vantor Biotech\n---\n\n# Vantor Biotech\nBiotech.'],
        ['orgs/northstar-consortium', '---\ntype: organization\ntitle: Northstar Consortium\n---\n\n# Northstar Consortium\nIndustry group.'],
        ['projects/project-halyard', '---\ntype: project\ntitle: Project Halyard\n---\n\n# Project Halyard\nPlatform project.'],
        ['teams/platform-team', '---\ntype: team\ntitle: Platform Team\n---\n\n# Platform Team\nCore team.'],
        ['products/atlas-suite', '---\ntype: product\ntitle: Atlas Suite\n---\n\n# Atlas Suite\nAnalytics product.'],
        ['deals/wexley-renewal', '---\ntype: deal\ntitle: Wexley Renewal\n---\n\n# Wexley Renewal\nEnterprise deal.'],
        ['funds/harbor-seed', '---\ntype: fund\ntitle: Harbor Seed\n---\n\n# Harbor Seed\nVenture fund.'],
        ['notes/meeting-scratch', '---\ntype: note\ntitle: Meeting Scratch\n---\n\n# Meeting Scratch\nScratch note.'],
        ['teams/platform-team/weekly-sync', '---\ntype: meeting\ntitle: Platform Weekly Sync\n---\n\n# Platform Weekly Sync\nSync notes.'],
        ['companies/retired-alias', '---\ntype: company\ntitle: Retired Alias Co\ncanonical: false\n---\n\n# Retired Alias Co\nAlias.'],
        ['companies/secret-stealth', '---\ntype: company\ntitle: Secret Stealth Co\nvisibility: private\n---\n\n# Secret Stealth Co\nPrivate.'],
      ];
      for (const [slug, content] of entityPages) {
        await dispatchToolCall(engine, 'put_page', { slug, content }, { remote: false });
      }

      expect(isFactEntityPage('companies/vantor-biotech', 'company')).toBe(true);
      expect(isFactEntityPage('projects/project-halyard', 'project')).toBe(true);
      expect(isFactEntityPage('teams/platform-team', 'team')).toBe(true);
      expect(isFactEntityPage('products/atlas-suite', 'product')).toBe(true);
      expect(isFactEntityPage('deals/wexley-renewal', 'deal')).toBe(true);
      expect(isFactEntityPage('funds/harbor-seed', 'fund')).toBe(true);
      expect(isFactEntityPage('notes/meeting-scratch', 'note')).toBe(false);
      expect(isFactEntityPage('teams/platform-team/weekly-sync', 'meeting')).toBe(false);

      // Batch 1: 8 facts covering 8 dimensions across non-person + person + unbacked entities + 4 excluded pages
      const seenPrompts: string[] = [];
      __setChatTransportForTests(async (opts: ChatOpts) => {
        expect(opts.system).toBe(SLOT_TAG_SYSTEM);
        const prompt = String(opts.messages[0]?.content ?? '');
        seenPrompts.push(prompt);
        if (seenPrompts.length === 1) {
          return stubReply(JSON.stringify({
            slots: [
              { i: 1, dimension: 'location', value: 'Valencia' },
              { i: 2, dimension: 'lead', scope: 'operations', value: 'Soren Yeboah' },
              { i: 3, dimension: 'vendor', scope: 'logistics', value: 'Copperleaf Systems' },
              { i: 4, dimension: 'budget', value: '$400k' },
              { i: 5, dimension: 'plan', value: 'Enterprise' },
              { i: 6, dimension: 'status', value: 'Closed-Won' },
              { i: 7, dimension: 'valuation', value: '$120M' },
              { i: 8, dimension: 'lead', value: 'Nadia Holm' },
            ],
          }));
        }
        return stubReply(JSON.stringify({
          slots: [
            { i: 1, dimension: 'employer', value: 'Vantor Biotech' },
            { i: 2, dimension: 'role', value: 'Principal Architect' },
            { i: 3, dimension: 'team', value: 'Platform' },
            { i: 4, dimension: 'manager', value: 'Devon Brooks' },
            { i: 5, dimension: 'compensation', value: '$220k' },
          ],
        }));
      });

      const batch1Rows = [
        { fact: 'Vantor Biotech relocated its headquarters to Valencia.', kind: 'event', entity_slug: 'companies/vantor-biotech', visibility: 'world' },
        { fact: 'Soren Yeboah took over as operations lead at Vantor Biotech.', kind: 'event', entity_slug: 'companies/vantor-biotech', visibility: 'world' },
        { fact: 'Project Halyard switched its logistics vendor to Copperleaf Systems.', kind: 'event', entity_slug: 'projects/project-halyard', visibility: 'world' },
        { fact: 'Platform Team raised its budget to $400k.', kind: 'event', entity_slug: 'teams/platform-team', visibility: 'world' },
        { fact: 'Atlas Suite moved to the Enterprise plan.', kind: 'event', entity_slug: 'products/atlas-suite', visibility: 'world' },
        { fact: 'Wexley Renewal reached Closed-Won status.', kind: 'event', entity_slug: 'deals/wexley-renewal', visibility: 'world' },
        { fact: 'Harbor Seed valuation rose to $120M.', kind: 'event', entity_slug: 'funds/harbor-seed', visibility: 'world' },
        { fact: 'Nadia Holm took over as lead of Project Lodestar.', kind: 'event', entity_slug: 'project-lodestar', visibility: 'world' },
        // Excluded rows: non-entity note, meeting, retired page, world fact on private page
        { fact: 'Meeting Scratch status changed to Draft.', kind: 'event', entity_slug: 'notes/meeting-scratch', visibility: 'world' },
        { fact: 'Platform Weekly Sync status changed to Paused.', kind: 'event', entity_slug: 'teams/platform-team/weekly-sync', visibility: 'world' },
        { fact: 'Retired Alias Co moved its headquarters to Lisbon.', kind: 'event', entity_slug: 'companies/retired-alias', visibility: 'world' },
        { fact: 'Secret Stealth Co moved its headquarters to Zurich.', kind: 'event', entity_slug: 'companies/secret-stealth', visibility: 'world' },
      ];
      const unbacked1 = new Map<number, string>([[7, 'Project Lodestar']]);
      const exact1 = batch1Rows.map((_, i) => i !== 7);

      const res1 = await tagSlots(engine, 'default', batch1Rows, exact1, undefined, unbacked1);
      expect(res1.called).toBe(true);
      expect(res1.failed).toBe(false);

      // Verify prompt includes entity types and unbacked name, and never leaks excluded/private page titles
      expect(seenPrompts[0]).toContain('[Vantor Biotech (company)]');
      expect(seenPrompts[0]).toContain('[Project Halyard (project)]');
      expect(seenPrompts[0]).toContain('[Platform Team (team)]');
      expect(seenPrompts[0]).toContain('[Atlas Suite (product)]');
      expect(seenPrompts[0]).toContain('[Wexley Renewal (deal)]');
      expect(seenPrompts[0]).toContain('[Harbor Seed (fund)]');
      expect(seenPrompts[0]).toContain('[Project Lodestar]');
      expect(seenPrompts[0]).not.toContain('Meeting Scratch');
      expect(seenPrompts[0]).not.toContain('Platform Weekly Sync');
      expect(seenPrompts[0]).not.toContain('Retired Alias Co');
      expect(seenPrompts[0]).not.toContain('Secret Stealth Co');

      expect(res1.rows.slice(0, 8).map(r => (r as { dimension?: string }).dimension)).toEqual([
        'location',
        'lead:ops',
        'vendor:logistics',
        'budget',
        'plan',
        'status',
        'valuation',
        'lead',
      ]);
      for (const excludedIdx of [8, 9, 10, 11]) {
        expect((res1.rows[excludedIdx] as { dimension?: string }).dimension).toBeUndefined();
      }

      // Batch 2: remaining 5 person dimensions -> all 12 TAGGED_SLOT_DIMENSIONS verified
      const batch2Rows = [
        { fact: 'Alice Okafor joined Vantor Biotech.', kind: 'event', entity_slug: 'people/alice-okafor', visibility: 'world' },
        { fact: 'Alice Okafor was promoted to Principal Architect.', kind: 'event', entity_slug: 'people/alice-okafor', visibility: 'world' },
        { fact: 'Alice Okafor moved to the Platform team.', kind: 'event', entity_slug: 'people/alice-okafor', visibility: 'world' },
        { fact: 'Alice Okafor now reports to Devon Brooks.', kind: 'event', entity_slug: 'people/alice-okafor', visibility: 'world' },
        { fact: 'Alice Okafor salary increased to $220k.', kind: 'event', entity_slug: 'people/alice-okafor', visibility: 'world' },
      ];
      const res2 = await tagSlots(engine, 'default', batch2Rows, [true, true, true, true, true]);
      expect(res2.called).toBe(true);
      expect(res2.failed).toBe(false);
      expect(res2.rows.map(r => (r as { dimension?: string }).dimension)).toEqual([
        'employer', 'role', 'team', 'manager', 'compensation',
      ]);

      const coveredBaseDims = new Set([
        ...res1.rows.slice(0, 8).map(r => slotBaseDimension((r as { dimension?: string }).dimension ?? '')),
        ...res2.rows.map(r => slotBaseDimension((r as { dimension?: string }).dimension ?? '')),
      ]);
      expect([...coveredBaseDims].sort()).toEqual([...TAGGED_SLOT_DIMENSIONS].sort());

      // When only excluded pages are passed, tagSlots makes zero model calls
      const callsBefore = seenPrompts.length;
      const excludedOnly = await tagSlots(engine, 'default', batch1Rows.slice(8), [true, true, true, true]);
      expect(excludedOnly.called).toBe(false);
      expect(seenPrompts.length).toBe(callsBefore);
    } finally {
      await engine.disconnect();
    }
  });
});

describe('gbrain v0.60.797.0 #10901: end-to-end BG1-C S8 keyless verification on dev worlds', () => {
  test('runExtractConversationFactsCore auto-tags BG1-C ops_lead, hq, vendor, and lead on unbacked conversation-only worlds and surfaces derived history in readSlotHistory, query, and recall', async () => {
    const dev01Questions = loadDevWorldQuestions('bg1-dev-01');
    const dev02Questions = loadDevWorldQuestions('bg1-dev-02');
    const opsQ = dev01Questions.find(q => q.bg1.stratum === 's8_history' && q.bg1.slot === 'company-01.ops_lead')!;
    const hqQ = dev01Questions.find(q => q.bg1.stratum === 's8_history' && q.bg1.slot === 'company-01.hq')!;
    const vendorQ = dev01Questions.find(q => q.bg1.stratum === 's8_history' && q.bg1.slot === 'project-02.vendor')!;
    const leadQ = dev02Questions.find(q => q.bg1.stratum === 's8_history' && q.bg1.slot === 'project-01.lead')!;
    const halcyonHqQ = dev02Questions.find(q => q.bg1.stratum === 's8_history' && q.bg1.slot === 'company-01.hq')!;
    const s1OpsQ = dev01Questions.find(q => q.bg1.stratum === 's1_updated' && q.bg1.slot === 'company-01.ops_lead')!;
    const s1HqQ = dev01Questions.find(q => q.bg1.stratum === 's1_updated' && q.bg1.slot === 'company-01.hq')!;

    expect(opsQ.bg1.gold_values).toEqual(['Wanjiru Tanaka', 'Hiro Vance', 'Soren Yeboah']);
    expect(hqQ.bg1.gold_values).toEqual(['Adelaide', 'Valencia']);
    expect(vendorQ.bg1.gold_values).toEqual(['Jasperwood Furniture', 'Copperleaf Systems']);
    expect(leadQ.bg1.gold_values).toEqual(['Talia Pires', 'Nnamdi Holm']);
    expect(halcyonHqQ.bg1.gold_values).toEqual(['Helsinki', 'Tampere', 'Vilnius', 'Porto']);

    const engine = await openMemoryBrain();
    try {
      // Entity-backed company page beside unbacked conversation-only entities (proving both live non-person pages and unbacked keys)
      await dispatchToolCall(engine, 'put_page', {
        slug: 'companies/halcyon-freight',
        content: '---\ntype: company\ntitle: Halcyon Freight\n---\n\n# Halcyon Freight\nFreight logistics.',
      }, { remote: false });

      // Conversation-only ingest for Vantor Biotech / Project Halyard / Project Lodestar (mirroring gbrain-defaults BG1-C shim)
      const slugs = [
        'conversations/2026-01-15/s011',
        'conversations/2026-05-01/s073',
        'conversations/2026-09-10/s136',
      ];
      await dispatchToolCall(engine, 'put_page', {
        slug: slugs[0]!,
        content: convoPage('2026-01-15', 'BG1 Baseline', 'BG1-baseline-turn'),
      }, { remote: false });
      await dispatchToolCall(engine, 'put_page', {
        slug: slugs[1]!,
        content: convoPage('2026-05-01', 'BG1 Mid-year Update', 'BG1-midyear-turn'),
      }, { remote: false });
      await dispatchToolCall(engine, 'put_page', {
        slug: slugs[2]!,
        content: convoPage('2026-09-10', 'BG1 Late Update', 'BG1-late-turn'),
      }, { remote: false });

      const extractionScript: Record<string, Array<{ fact: string; kind: string; entity: string; valid_from: string }>> = {
        'BG1-baseline-turn': [
          { fact: 'Wanjiru Tanaka runs operations at Vantor Biotech.', kind: 'fact', entity: 'Vantor Biotech', valid_from: '2026-01-15' },
          { fact: 'Clara Chen leads security at Vantor Biotech.', kind: 'fact', entity: 'Vantor Biotech', valid_from: '2026-01-15' },
          { fact: 'Vantor Biotech is headquartered in Adelaide.', kind: 'fact', entity: 'Vantor Biotech', valid_from: '2026-01-15' },
          { fact: 'Project Halyard uses Jasperwood Furniture as its vendor.', kind: 'fact', entity: 'Project Halyard', valid_from: '2026-01-15' },
          { fact: 'Talia Pires leads Project Lodestar.', kind: 'fact', entity: 'Project Lodestar', valid_from: '2026-01-15' },
          { fact: 'Halcyon Freight is headquartered in Helsinki.', kind: 'fact', entity: 'companies/halcyon-freight', valid_from: '2026-01-15' },
        ],
        'BG1-midyear-turn': [
          { fact: 'Hiro Vance took over operations at Vantor Biotech.', kind: 'event', entity: 'Vantor Biotech', valid_from: '2026-05-01' },
          { fact: 'Project Halyard switched its vendor to Copperleaf Systems.', kind: 'event', entity: 'Project Halyard', valid_from: '2026-05-01' },
          { fact: 'Nnamdi Holm took over as lead of Project Lodestar.', kind: 'event', entity: 'Project Lodestar', valid_from: '2026-05-01' },
          { fact: 'Halcyon Freight relocated its headquarters to Tampere.', kind: 'event', entity: 'companies/halcyon-freight', valid_from: '2026-05-01' },
        ],
        'BG1-late-turn': [
          { fact: 'Soren Yeboah replaced Hiro Vance as operations lead at Vantor Biotech.', kind: 'event', entity: 'Vantor Biotech', valid_from: '2026-09-10' },
          { fact: 'Vantor Biotech moved its headquarters to Valencia.', kind: 'event', entity: 'Vantor Biotech', valid_from: '2026-09-10' },
          { fact: 'Halcyon Freight moved its headquarters to Porto.', kind: 'event', entity: 'companies/halcyon-freight', valid_from: '2026-09-10' },
        ],
      };

      let extractCalls = 0;
      let slotTagCalls = 0;
      __setChatTransportForTests(async (opts: ChatOpts) => {
        const content = String(opts.messages[0]?.content ?? '');
        if (opts.system === SLOT_TAG_SYSTEM) {
          slotTagCalls++;
          const slots: Array<{ i: number; dimension: string; value: string; scope?: string }> = [];
          content.split('\n').forEach((line, idx) => {
            const i = idx + 1;
            if (line.includes('Wanjiru Tanaka')) slots.push({ i, dimension: 'lead', scope: 'operations', value: 'Wanjiru Tanaka' });
            else if (line.includes('Hiro Vance took over')) slots.push({ i, dimension: 'lead', scope: 'ops', value: 'Hiro Vance' });
            else if (line.includes('Soren Yeboah')) slots.push({ i, dimension: 'lead', scope: 'ops', value: 'Soren Yeboah' });
            else if (line.includes('Clara Chen')) slots.push({ i, dimension: 'lead', scope: 'security', value: 'Clara Chen' });
            else if (line.includes('Adelaide')) slots.push({ i, dimension: 'location', value: 'Adelaide' });
            else if (line.includes('Valencia')) slots.push({ i, dimension: 'location', value: 'Valencia' });
            else if (line.includes('Jasperwood Furniture')) slots.push({ i, dimension: 'vendor', value: 'Jasperwood Furniture' });
            else if (line.includes('Copperleaf Systems')) slots.push({ i, dimension: 'vendor', value: 'Copperleaf Systems' });
            else if (line.includes('Talia Pires')) slots.push({ i, dimension: 'lead', value: 'Talia Pires' });
            else if (line.includes('Nnamdi Holm')) slots.push({ i, dimension: 'lead', value: 'Nnamdi Holm' });
            else if (line.includes('Helsinki')) slots.push({ i, dimension: 'location', value: 'Helsinki' });
            else if (line.includes('Tampere')) slots.push({ i, dimension: 'location', value: 'Tampere' });
            else if (line.includes('Porto')) slots.push({ i, dimension: 'location', value: 'Porto' });
          });
          return stubReply(JSON.stringify({ slots }));
        }
        extractCalls++;
        const key = Object.keys(extractionScript).find(k => content.includes(k));
        const facts = (key ? extractionScript[key]! : []).map(f => ({ ...f, confidence: 1, notability: 'high' }));
        return stubReply(JSON.stringify({ facts }));
      });

      const stderrSpy = spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        const res = await runExtractConversationFactsCore(engine, {
          sourceId: 'default',
          slugs,
          sleepMs: 0,
          overrideDisabled: true,
        });
        expect(res.pages_failed).toBe(0);
        expect(res.slot_tagging_failed).toBeUndefined();
      } finally {
        stderrSpy.mockRestore();
      }

      expect(extractCalls).toBe(3);
      expect(slotTagCalls).toBe(3);

      // Verify persisted unbacked keys & normalized slot dimensions in facts table
      const stored = await engine.executeRaw<{ entity_slug: string; dimension: string | null; value: string | null }>(
        `SELECT entity_slug, dimension, value FROM facts
         WHERE source_id = 'default' AND expired_at IS NULL AND fact NOT LIKE 'EXTRACTION_%'
         ORDER BY valid_from, id`,
        [],
      );
      expect(stored).toEqual([
        { entity_slug: 'vantor-biotech', dimension: 'lead:ops', value: 'Wanjiru Tanaka' },
        { entity_slug: 'vantor-biotech', dimension: 'lead:security', value: 'Clara Chen' },
        { entity_slug: 'vantor-biotech', dimension: 'location', value: 'Adelaide' },
        { entity_slug: 'project-halyard', dimension: 'vendor', value: 'Jasperwood Furniture' },
        { entity_slug: 'project-lodestar', dimension: 'lead', value: 'Talia Pires' },
        { entity_slug: 'companies/halcyon-freight', dimension: 'location', value: 'Helsinki' },
        { entity_slug: 'vantor-biotech', dimension: 'lead:ops', value: 'Hiro Vance' },
        { entity_slug: 'project-halyard', dimension: 'vendor', value: 'Copperleaf Systems' },
        { entity_slug: 'project-lodestar', dimension: 'lead', value: 'Nnamdi Holm' },
        { entity_slug: 'companies/halcyon-freight', dimension: 'location', value: 'Tampere' },
        { entity_slug: 'vantor-biotech', dimension: 'lead:ops', value: 'Soren Yeboah' },
        { entity_slug: 'vantor-biotech', dimension: 'location', value: 'Valencia' },
        { entity_slug: 'companies/halcyon-freight', dimension: 'location', value: 'Porto' },
      ]);

      const scope = { sourceId: 'default', worldOnly: false, excludePrivate: false };
      const readScope = { sourceId: 'default', excludePrivate: false };

      // 1. readSlotHistory on BG1-C ops_lead (isolates lead:ops from lead:security), hq, and vendor
      const opsHistory = await readSlotHistory(engine, opsQ.question, scope, readScope, '2026-11-09');
      expect(opsHistory).not.toBeNull();
      expect(opsHistory!.rows.map(r => r.fact)).toEqual([
        'Soren Yeboah replaced Hiro Vance as operations lead at Vantor Biotech.',
        'Hiro Vance took over operations at Vantor Biotech.',
        'Wanjiru Tanaka runs operations at Vantor Biotech.',
      ]);

      const hqHistory = await readSlotHistory(engine, hqQ.question, scope, readScope, '2026-11-09');
      expect(hqHistory).not.toBeNull();
      expect(hqHistory!.rows.map(r => r.fact)).toEqual([
        'Vantor Biotech moved its headquarters to Valencia.',
        'Vantor Biotech is headquartered in Adelaide.',
      ]);

      const vendorHistory = await readSlotHistory(engine, vendorQ.question, scope, readScope, '2026-11-09');
      expect(vendorHistory).not.toBeNull();
      expect(vendorHistory!.rows.map(r => r.fact)).toEqual([
        'Project Halyard switched its vendor to Copperleaf Systems.',
        'Project Halyard uses Jasperwood Furniture as its vendor.',
      ]);

      // Project Lodestar lead (both explicit lead history phrasing and BG1-C dev-02 paraphrase)
      const leadHistory = await readSlotHistory(engine, 'Who has been the lead of Project Lodestar, oldest first?', scope, readScope, '2026-11-09');
      expect(leadHistory).not.toBeNull();
      expect(leadHistory!.rows.map(r => r.fact)).toEqual([
        'Nnamdi Holm took over as lead of Project Lodestar.',
        'Talia Pires leads Project Lodestar.',
      ]);
      const bg1LeadHistory = await readSlotHistory(engine, leadQ.question, scope, readScope, '2026-11-09');
      expect(bg1LeadHistory).not.toBeNull();
      expect(bg1LeadHistory!.rows.map(r => r.fact).join('\n')).toContain('Talia Pires');
      expect(bg1LeadHistory!.rows.map(r => r.fact).join('\n')).toContain('Nnamdi Holm');

      // 2. query (facts block) surfaces chronological order with derived valid_to windows
      const queryFacts = async (query: string) =>
        (await handleToolCall(engine, 'query', { query, expand: false, use_cache: false, source_id: 'default', limit: 50, token_budget: 5500 }) as Array<{ result_type?: string; chunk_text?: string }>)
          .filter(r => r.result_type === 'fact')
          .map(r => r.chunk_text ?? '');
      const headerOf = (rows: string[], needle: string) => rows.find(r => r.includes(needle))?.split('\n')[0];

      const opsQueryRows = await queryFacts(opsQ.question);
      expect(headerOf(opsQueryRows, 'Wanjiru Tanaka')).toBe('[observed 2026-01-15; valid 2026-01-15 to 2026-05-01]');
      expect(headerOf(opsQueryRows, 'Hiro Vance took over')).toBe('[observed 2026-05-01; valid 2026-05-01 to 2026-09-10]');
      expect(headerOf(opsQueryRows, 'Soren Yeboah')).toBe('[observed 2026-09-10; valid 2026-09-10 to unknown]');
      expect(opsQueryRows.findIndex(r => r.includes('Wanjiru Tanaka'))).toBeLessThan(opsQueryRows.findIndex(r => r.includes('Hiro Vance took over')));
      expect(opsQueryRows.findIndex(r => r.includes('Hiro Vance took over'))).toBeLessThan(opsQueryRows.findIndex(r => r.includes('Soren Yeboah')));

      const hqQueryRows = await queryFacts(hqQ.question);
      expect(headerOf(hqQueryRows, 'Adelaide')).toBe('[observed 2026-01-15; valid 2026-01-15 to 2026-09-10]');
      expect(headerOf(hqQueryRows, 'Valencia')).toBe('[observed 2026-09-10; valid 2026-09-10 to unknown]');

      // Entity-backed company page (companies/halcyon-freight) HQ history & derived valid_to
      const halcyonRows = await queryFacts(halcyonHqQ.question);
      expect(headerOf(halcyonRows, 'Helsinki')).toBe('[observed 2026-01-15; valid 2026-01-15 to 2026-05-01]');
      expect(headerOf(halcyonRows, 'Tampere')).toBe('[observed 2026-05-01; valid 2026-05-01 to 2026-09-10]');
      expect(headerOf(halcyonRows, 'Porto')).toBe('[observed 2026-09-10; valid 2026-09-10 to unknown]');

      const vendorQueryRows = await queryFacts(vendorQ.question);
      expect(headerOf(vendorQueryRows, 'Jasperwood Furniture')).toBe('[observed 2026-01-15; valid 2026-01-15 to 2026-05-01]');
      expect(headerOf(vendorQueryRows, 'Copperleaf Systems')).toBe('[observed 2026-05-01; valid 2026-05-01 to unknown]');

      // 3. recall MCP tool & applySlotEnds: include_expired=true returns full derived history, default drops superseded stints while preserving concurrent lead:security
      const recallActiveRes = await dispatchToolCall(engine, 'recall', { entity: 'vantor-biotech', include_expired: false }, { remote: false });
      const recallActiveText = recallActiveRes.content.map(c => (c as { text?: string }).text ?? '').join('\n');
      expect(recallActiveText).toContain('Soren Yeboah');
      expect(recallActiveText).toContain('Valencia');
      expect(recallActiveText).toContain('Clara Chen');
      expect(recallActiveText).not.toContain('Wanjiru Tanaka');
      expect(recallActiveText).not.toContain('Hiro Vance took over');
      expect(recallActiveText).not.toContain('Adelaide');

      const recallAllRes = await dispatchToolCall(engine, 'recall', { entity: 'vantor-biotech', include_expired: true }, { remote: false });
      const recallAllText = recallAllRes.content.map(c => (c as { text?: string }).text ?? '').join('\n');
      for (const gold of ['Wanjiru Tanaka', 'Hiro Vance', 'Soren Yeboah', 'Adelaide', 'Valencia', 'Clara Chen']) {
        expect(recallAllText).toContain(gold);
      }

      // Direct applySlotEnds verification (unknown dimension mode as entity-facts/entity-card call it)
      const vantorRows = await engine.executeRaw<{ id: number; source_id: string; entity_slug: string; fact: string; valid_until: Date | null }>(
        `SELECT id, source_id, entity_slug, fact, valid_until FROM facts
         WHERE source_id = 'default' AND entity_slug = 'vantor-biotech' AND expired_at IS NULL AND fact NOT LIKE 'EXTRACTION_%'
         ORDER BY valid_from, id`,
        [],
      );
      const withEnds = await applySlotEnds(engine, scope, vantorRows.map(r => ({ ...r, id: Number(r.id) })), { activeOnly: false });
      expect(withEnds.find(r => r.fact.includes('Wanjiru Tanaka'))?.valid_until?.toISOString().slice(0, 10)).toBe('2026-05-01');
      expect(withEnds.find(r => r.fact.includes('Hiro Vance took over'))?.valid_until?.toISOString().slice(0, 10)).toBe('2026-09-10');
      expect(withEnds.find(r => r.fact.includes('Soren Yeboah'))?.valid_until).toBeNull();
      expect(withEnds.find(r => r.fact.includes('Clara Chen'))?.valid_until).toBeNull();
      expect(withEnds.find(r => r.fact.includes('Adelaide'))?.valid_until?.toISOString().slice(0, 10)).toBe('2026-09-10');

      // 4. Current-value veto on BG1-C S1 questions
      expect(isCurrentValueQuery(s1OpsQ.question)).toBe(true);
      expect(isCurrentValueQuery(s1HqQ.question)).toBe(true);
      expect(await readSlotHistory(engine, s1OpsQ.question, scope, readScope, '2026-11-09')).toBeNull();
      expect(await readSlotHistory(engine, s1HqQ.question, scope, readScope, '2026-11-09')).toBeNull();

      // 5. Bare-key adoption & NAME_KEY_PAGE_DIRS privacy: creating a private teams/ page hides bare key's facts from remote callers,
      //    and creating companies/vantor-biotech lets slotWindows link bare + canonical keys across a rename/adoption boundary
      await dispatchToolCall(engine, 'put_page', {
        slug: 'companies/vantor-biotech',
        content: '---\ntype: company\ntitle: Vantor Biotech\n---\n\n# Vantor Biotech\nBiotech company.',
      }, { remote: false });
      const adoptedIds = await engine.executeRaw<{ id: number }>(
        `SELECT id FROM facts WHERE source_id = 'default' AND entity_slug = 'vantor-biotech' AND value = 'Adelaide' LIMIT 1`,
        [],
      );
      const adoptedId = Number(adoptedIds[0]!.id);
      const windowsAfterAdopt = await slotWindows(engine, scope, readScope, [{
        id: adoptedId,
        source_id: 'default',
        entity_slug: 'vantor-biotech',
        fact: 'Vantor Biotech is headquartered in Adelaide.',
        kind: 'fact',
        source: 'cli:extract-conversation-facts',
        claim_metric: null,
        claim_period: null,
        dimension: 'location',
        value_hash: valueHash('Adelaide'),
        valid_from: '2026-01-15T00:00:00Z',
        valid_until: null,
        created_at: '2026-01-15T00:00:00Z',
        source_markdown_slug: slugs[0]!,
        entity: true,
      }], null);
      expect(windowsAfterAdopt.get(adoptedId)?.toISOString().slice(0, 10)).toBe('2026-09-10');

      // Remote caller privacy on newly added NAME_KEY_PAGE_DIRS dir ('teams')
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status)
         VALUES ('default', 'crimson-squad', 'Crimson Squad budget is $750k.', 'fact', 'cli:extract-conversation-facts', 'world', 1, '2026-04-01T00:00:00Z'::timestamptz, 'budget', '$750k', $1, 'active')`,
        [valueHash('$750k')],
      );
      const auth = { token: 't', clientId: 'v797-remote', scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
      __resetPrivateVisibilityCacheForTests();
      const beforePrivate = await dispatchToolCall(
        engine,
        'query',
        { query: "How has Crimson Squad's budget changed over time?", expand: false, use_cache: false, limit: 20, token_budget: 4000 },
        { remote: true, transport: 'stdio', sourceId: 'default', auth, config: { engine: engine.kind } as never, logger: silentLogger },
      );
      expect(beforePrivate.content.map(c => (c as { text?: string }).text ?? '').join('\n')).toContain('$750k');

      await dispatchToolCall(engine, 'put_page', {
        slug: 'teams/crimson-squad',
        content: '---\ntype: team\ntitle: Crimson Squad\nvisibility: private\n---\n\n# Crimson Squad\nPrivate.',
      }, { remote: false });
      __resetPrivateVisibilityCacheForTests();
      const afterPrivate = await dispatchToolCall(
        engine,
        'query',
        { query: "How has Crimson Squad's budget changed over time?", expand: false, use_cache: false, limit: 20, token_budget: 4000 },
        { remote: true, transport: 'stdio', sourceId: 'default', auth, config: { engine: engine.kind } as never, logger: silentLogger },
      );
      expect(afterPrivate.content.map(c => (c as { text?: string }).text ?? '').join('\n')).not.toContain('$750k');
    } finally {
      await engine.disconnect();
    }
  }, 30_000);

  test('BG1-C dev20 corpus routing: 100% of S8 questions trigger temporal history, 0% of S1 current-value questions leak into history, and covered S8 slot forms route to slotHistoryDimensions', () => {
    const devDir = join(import.meta.dir, '../../eval/data/changing-facts-v1/dev/worlds');
    const worlds = readdirSync(devDir).filter(w => /^bg1-dev-\d+$/.test(w)).sort();
    expect(worlds.length).toBe(20);

    let s8Total = 0;
    let s8Hist = 0;
    let s8Slotted = 0;
    let s1Total = 0;
    let s1Current = 0;
    let s1HistLeak = 0;
    const expectedDimsBySlotForm: Record<string, string> = {
      'person-NN.city|exact': 'location',
      'person-NN.city|paraphrase': 'location',
      'person-NN.employer|exact': 'employer',
      'person-NN.employer|paraphrase': 'employer',
      'person-NN.role|exact': 'role',
      'person-NN.role|paraphrase': 'role',
      'company-NN.hq|exact': 'location',
      'company-NN.hq|paraphrase': 'location',
      'company-NN.ops_lead|paraphrase': 'lead',
      'project-NN.vendor|exact': 'vendor',
    };

    for (const w of worlds) {
      for (const q of loadDevWorldQuestions(w)) {
        if (q.bg1.stratum === 's8_history') {
          s8Total++;
          if (isTemporalHistoryQuery(q.question, '2026-11-09')) s8Hist++;
          const dims = slotHistoryDimensions(q.question, '2026-11-09');
          if (dims.length > 0) s8Slotted++;
          const key = `${q.bg1.slot.replace(/\d+/g, 'NN')}|${q.bg1.form}`;
          if (key in expectedDimsBySlotForm) {
            expect(dims).toContain(expectedDimsBySlotForm[key]!);
          }
        } else if (q.bg1.stratum === 's1_updated') {
          s1Total++;
          if (isCurrentValueQuery(q.question)) s1Current++;
          if (isTemporalHistoryQuery(q.question, '2026-11-09')) s1HistLeak++;
        }
      }
    }

    expect(s8Total).toBe(160);
    expect(s8Hist).toBe(160);
    expect(s8Slotted).toBeGreaterThanOrEqual(126);
    expect(s1Total).toBe(160);
    expect(s1Current).toBe(160);
    expect(s1HistLeak).toBe(0);
  });
});
