/**
 * GST-5166: BG1-C SOTA regression tests covering:
 *   1. Buried off-topic entity-update prioritization in fact extraction prompt + deterministic cap selection.
 *   2. Cross-entity entity_slug split recovery in readSlotHistory (with strict near-name, scope, privacy, and withdrawal isolation).
 *   3. Unslotted / attributed_to='other' state-change closure in deriveSlotEnds / slotWindows / applySlotEnds,
 *      plus thinking:'off' and assistant exclusion in tagSlots.
 *
 * Uses fresh synthetic placeholders only. Keyless, no network, PGLite with no git repository.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { REQUESTED_TEXT } from '../src/core/facts/exclusions.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { __setChatTransportForTests, configureGateway, resetGateway, type ChatOpts, type ChatResult } from '../src/core/ai/gateway.ts';
import { buildExtractorSystem, extractFactsFromTurnWithOutcome, selectCandidatesWithinCap } from '../src/core/facts/extract.ts';
import { SLOT_TAG_SYSTEM, tagSlots } from '../src/core/facts/slot-tagging.ts';
import { deriveSlotEnds, type SlotRow, type UnslottedTransitionRow } from '../src/core/facts/slots.ts';
import { valueHash } from '../src/core/chronicle/ontology.ts';
import { readSlotHistory, slotWindows } from '../src/core/search/slot-history.ts';
import { applySlotEnds } from '../src/core/search/slot-ends.ts';
import { readUnslottedTransitionRows } from '../src/core/search/fact-relevance.ts';
import { conversationRunEstimate } from '../src/core/facts/conversation-budget.ts';
import { thinkingOffOutputCap } from '../src/core/ai/gateway.ts';
import { handleToolCall } from '../src/mcp/server.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';

const reply = (text: string): ChatResult => ({
  text,
  blocks: [{ type: 'text', text }],
  stopReason: 'end',
  model: 'anthropic:claude-haiku-5-5',
  providerId: 'anthropic',
  usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 },
}) as ChatResult;

describe('Bug 1: extractor prompt priority and deterministic cap selection', () => {
  afterEach(() => {
    __setChatTransportForTests(null);
    resetGateway();
  });

  test('buildExtractorSystem prioritizes durable named-entity updates ahead of routine hobby/assistant chatter while staying slot-free', () => {
    for (const admitsLow of [true, false]) {
      const prompt = buildExtractorSystem(admitsLow, { dateGrounding: true, attribution: true });
      expect(prompt).not.toContain('slot');
      expect(prompt).toMatch(/prioritize durable state changes/i);
      expect(prompt).toMatch(/off-topic/i);
      expect(prompt).toMatch(/named entities/i);
    }
    const admitLines = buildExtractorSystem(true).split('\n');
    const skipLines = buildExtractorSystem(false).split('\n');
    expect(admitLines.length).toBe(skipLines.length);
    const diffs = admitLines.filter((line, i) => line !== skipLines[i]);
    expect(diffs).toHaveLength(1);
  });

  test('selectCandidatesWithinCap keeps buried named-entity state updates past index cap while preserving relative order', () => {
    const candidates = [
      ...Array.from({ length: 10 }, (_, i) => ({
        fact: `Assistant recommended routine hobby step ${i + 1}.`,
        kind: 'fact',
        entity: null,
        notability: 'low',
        attributed_to: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      })),
      {
        fact: 'Alice Example moved to City B.',
        kind: 'event',
        entity: 'Alice Example',
        notability: 'medium',
        attributed_to: 'user' as const,
      },
      {
        fact: 'Project Alpha switched its vendor to Vendor B.',
        kind: 'event',
        entity: 'Project Alpha',
        notability: 'low',
        attributed_to: 'user' as const,
      },
    ];

    const selected = selectCandidatesWithinCap(candidates, 10);
    expect(selected).toHaveLength(10);
    expect(selected.map(c => c.fact)).toContain('Alice Example moved to City B.');
    expect(selected.map(c => c.fact)).toContain('Project Alpha switched its vendor to Vendor B.');
    // Relative order of kept items is preserved (both buried updates remain after the kept earlier items).
    const idxAlice = selected.findIndex(c => c.fact === 'Alice Example moved to City B.');
    const idxProject = selected.findIndex(c => c.fact === 'Project Alpha switched its vendor to Vendor B.');
    expect(idxAlice).toBeLessThan(idxProject);
  });

  test('extractFactsFromTurnWithOutcome preserves buried entity updates when model emits >cap candidates', async () => {
    configureGateway({ chat_model: 'anthropic:claude-haiku-5-5', env: { ANTHROPIC_API_KEY: 'sk-ant-test' } });
    const rawFacts = [
      ...Array.from({ length: 10 }, (_, i) => ({
        fact: `User noted routine household check ${i + 1}.`,
        kind: 'fact',
        entity: null,
        confidence: 0.9,
        notability: 'low',
        metric: null,
        value: null,
        unit: null,
        period: null,
        valid_from: '2026-02-09',
        attributed_to: i >= 6 ? 'assistant' : 'user',
      })),
      {
        fact: 'Alice Example moved to City B.',
        kind: 'event',
        entity: 'Alice Example',
        confidence: 0.95,
        notability: 'medium',
        metric: null,
        value: null,
        unit: null,
        period: null,
        valid_from: '2026-02-09',
        attributed_to: 'user',
      },
    ];
    __setChatTransportForTests(async () => reply(JSON.stringify({ facts: rawFacts })));
    const outcome = await extractFactsFromTurnWithOutcome({ maySend: REQUESTED_TEXT,
      turnText: 'user (2026-02-09T10:00:00Z): Household chat with Alice Example moved to City B.',
      source: 'cli:extract-conversation-facts',
      embedding: null,
      maxFactsPerTurn: 10,
      variant: { dateGrounding: true, attribution: true },
      observationDate: { date: '2026-02-09', source: 'caller' },
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.facts).toHaveLength(10);
    expect(outcome.facts.some(f => f.fact === 'Alice Example moved to City B.')).toBe(true);
  });
});

describe('Bug 3 (pure deriveSlotEnds): unslotted and attributed_to="other" transitions', () => {
  const row = (
    id: number,
    dimension: string,
    value: string,
    day: string,
    fact: string,
    extra: Partial<SlotRow> = {},
  ): SlotRow => ({
    id,
    source_id: 'default',
    entity_slug: 'alice-example',
    dimension,
    value,
    value_hash: valueHash(value),
    valid_from: new Date(`${day}T00:00:00Z`),
    source_markdown_slug: `conversations/${day}/chat`,
    fact,
    attributed_to: 'user',
    ...extra,
  });

  const unslotted = (
    id: number,
    day: string,
    fact: string,
    extra: Partial<UnslottedTransitionRow> = {},
  ): UnslottedTransitionRow => ({
    id,
    source_id: 'default',
    entity_slug: 'alice-example',
    valid_from: new Date(`${day}T00:00:00Z`),
    source_markdown_slug: `conversations/${day}/chat`,
    fact,
    attributed_to: 'other',
    kind: 'event',
    ...extra,
  });

  test('closes prior employer stint when an unslotted attributed_to="other" job-change update sits between two slotted stints', () => {
    const slottedRows: SlotRow[] = [
      row(1, 'employer', 'Org A', '2025-06-06', 'Alice Example works at Org A.'),
      row(2, 'employer', 'Org B', '2025-12-30', "User's cousin reported that Alice Example started a new job at Org B."),
      row(4, 'employer', 'Org D', '2026-06-15', 'Alice Example started a new job at Org D.'),
    ];
    const transitions: UnslottedTransitionRow[] = [
      unslotted(3, '2026-03-30', 'User heard in office chatter on 2026-03-30 that Alice Example started a new job at Org C.'),
    ];

    const ends = deriveSlotEnds(slottedRows, transitions);
    expect(ends.get(1)?.toISOString().slice(0, 10)).toBe('2025-12-30');
    expect(ends.get(2)?.toISOString().slice(0, 10)).toBe('2026-03-30');
    expect(ends.has(4)).toBe(false);
  });

  test('closes an open trailing stint when an unslotted location/role/employer update follows it', () => {
    const slottedRows: SlotRow[] = [
      row(10, 'location', 'City A', '2025-07-08', 'Alice Example lives in City A.'),
      row(20, 'role', 'Senior Engineer', '2025-07-08', 'Alice Example works as Senior Engineer.'),
    ];
    const transitions: UnslottedTransitionRow[] = [
      unslotted(11, '2026-02-09', 'Alice Example moved to City B.', { attributed_to: 'user' }),
      unslotted(21, '2026-07-15', 'Alice Example was promoted to Principal Architect.', { attributed_to: 'user' }),
    ];
    const ends = deriveSlotEnds(slottedRows, transitions);
    expect(ends.get(10)?.toISOString().slice(0, 10)).toBe('2026-02-09');
    expect(ends.get(20)?.toISOString().slice(0, 10)).toBe('2026-07-15');
  });

  test('preserves genuine third-party hearsay/speculation/quote separation, assistant exclusion, G4 static conflicts, same-value restatements, and scope boundaries', () => {
    const slottedRows: SlotRow[] = [
      row(1, 'employer', 'Org B', '2025-12-30', 'Alice Example joined Org B.'),
      row(2, 'location', 'City A', '2025-07-08', 'Alice Example lives in City A.'),
      row(3, 'lead:ops', 'Bob Example', '2025-06-16', 'Bob Example runs operations at Harbor Retail.', { entity_slug: 'harbor-retail' }),
    ];
    const nonClosing: UnslottedTransitionRow[] = [
      // Assistant recommendation never closes a user slot
      unslotted(101, '2026-02-01', 'Assistant recommended Alice Example started a new job at Org C.', { attributed_to: 'assistant' }),
      // Speculation / rumour / third-party conjecture never closes a slot
      unslotted(102, '2026-02-02', 'Unconfirmed rumor: Alice Example might have started a new job at Org C.', { attributed_to: 'other' }),
      unslotted(103, '2026-02-03', 'Carol speculated that Alice Example joined Org C.', { attributed_to: 'other' }),
      unslotted(104, '2026-02-04', 'Dave thinks Alice Example moved to City B.', { attributed_to: 'other' }),
      // Static G4 statement with no change verb never closes a slot
      unslotted(105, '2026-02-05', 'Bob said Alice Example works at Org C.', { attributed_to: 'other' }),
      // Same-value restatement never closes Org B
      unslotted(106, '2026-02-06', 'Alice Example joined Org B in December and enjoys the office.', { attributed_to: 'user' }),
      // Non-relocation object movement never closes location
      unslotted(107, '2026-02-07', 'Alice Example moved her desk to the window where she lives.', { attributed_to: 'user' }),
      // Different-scope leadership change never closes lead:ops
      unslotted(108, '2026-02-08', 'Carol Example took over security at Harbor Retail.', { entity_slug: 'harbor-retail', attributed_to: 'user' }),
      // Preference/belief kind never closes a slot
      unslotted(109, '2026-02-09', 'Alice Example wants to move to City B.', { kind: 'preference', attributed_to: 'user' }),
    ];
    const ends = deriveSlotEnds(slottedRows, nonClosing);
    expect(ends.size).toBe(0);
  });

  test('team joins never close employer, month May is not speculation, and third-party/cross-entity subjects never close unrelated stints', () => {
    for (const teamFact of ['Alice Example joined the Security team.', 'Alice Example joined the Data Platform team.', 'Alice Example joined Project Alpha.']) {
      const teamEnds = deriveSlotEnds(
        [row(1, 'employer', 'Org A', '2025-01-01', 'Alice Example works at Org A.')],
        [unslotted(2, '2025-06-01', teamFact, { attributed_to: 'user', kind: 'event' })],
      );
      expect(teamEnds.size).toBe(0);
    }

    const mayEnds = deriveSlotEnds(
      [row(1, 'location', 'Paris', '2024-01-01', 'Alice Example lives in Paris.')],
      [unslotted(2, '2025-05-10', 'Alice moved to Berlin in May.', { attributed_to: 'user', kind: 'event' })],
    );
    expect(mayEnds.get(1)?.toISOString().slice(0, 10)).toBe('2025-05-10');

    const modalMayEnds = deriveSlotEnds(
      [row(1, 'location', 'Paris', '2024-01-01', 'Alice Example lives in Paris.')],
      [unslotted(2, '2025-05-10', 'Alice may move to Berlin soon.', { attributed_to: 'user', kind: 'event' })],
    );
    expect(modalMayEnds.size).toBe(0);

    const thirdPartyCases: Array<[SlotRow, UnslottedTransitionRow]> = [
      [row(1, 'location', 'San Francisco', '2024-01-01', 'Acme is based in San Francisco.', { entity_slug: 'companies/acme' }),
       unslotted(2, '2025-01-01', "Carol moved to Acme's Berlin office.", { entity_slug: 'companies/acme', attributed_to: 'user', kind: 'event' })],
      [row(1, 'location', 'San Francisco', '2024-01-01', 'Acme is based in San Francisco.', { entity_slug: 'companies/acme' }),
       unslotted(2, '2025-01-01', 'Carol relocated from Acme to Denver.', { entity_slug: 'companies/acme', attributed_to: 'user', kind: 'event' })],
      [row(1, 'lead', 'Bob Example', '2024-01-01', 'Bob Example leads Project Alpha.', { entity_slug: 'projects/project-alpha' }),
       unslotted(2, '2025-01-01', 'Carol Example left Project Alpha and now leads Project Beta.', { entity_slug: 'projects/project-alpha', attributed_to: 'user', kind: 'event' })],
      [row(1, 'vendor', 'Stripe', '2024-01-01', 'Acme uses Stripe.', { entity_slug: 'companies/acme' }),
       unslotted(2, '2025-01-01', 'Globex, an Acme partner, now uses Adyen.', { entity_slug: 'companies/acme', attributed_to: 'user', kind: 'event' })],
      [row(1, 'employer', 'Acme', '2024-01-01', 'Alice works at Acme.', { entity_slug: 'people/alice-example' }),
       unslotted(2, '2025-01-01', "Alice's husband joined Globex.", { entity_slug: 'people/alice-example', attributed_to: 'user', kind: 'event' })],
      [row(1, 'location', 'Paris', '2024-01-01', 'Alice lives in Paris.', { entity_slug: 'people/alice-example' }),
       unslotted(2, '2025-01-01', 'Alice helped her sister move; her sister moved to Berlin.', { entity_slug: 'people/alice-example', attributed_to: 'user', kind: 'event' })],
      [row(1, 'location', 'San Francisco', '2024-01-01', 'Acme is based in San Francisco.', { entity_slug: 'companies/acme' }),
       { ...unslotted(2, '2025-01-01', 'Acme moved its headquarters to Austin.', { entity_slug: 'companies/acme', attributed_to: 'user', kind: 'event' }), allowed_dimensions: ['lead'], cross_entity: true } as UnslottedTransitionRow],
    ];
    for (const [slotRow, transRow] of thirdPartyCases) {
      expect(deriveSlotEnds([slotRow], [transRow]).size).toBe(0);
    }
  });
});

describe('Bugs 2 & 3 (PGLite integration): cross-entity readSlotHistory, tagSlots thinking:"off", and DB slot windows', () => {
  let engine: PGLiteEngine;
  const scope = { sourceIds: ['default'], worldOnly: false, excludePrivate: false };
  const readScope = { sourceIds: ['default'], excludePrivate: false };
  const remoteScope = { sourceIds: ['default'], worldOnly: true, excludePrivate: true };
  const remoteReadScope = { sourceIds: ['default'], excludePrivate: true };

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 60_000);
  afterAll(async () => {
    await engine.disconnect();
  });
  beforeEach(async () => {
    await resetPgliteState(engine);
    configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: { ANTHROPIC_API_KEY: 'sk-ant-test' } });
    await engine.setConfig('facts.extraction_enabled', 'true');
    await engine.setConfig('facts.default_visibility', 'world');
  }, 60_000);
  afterEach(() => {
    __setChatTransportForTests(null);
    resetGateway();
  });

  async function seedFact(opts: {
    entity_slug: string | null;
    fact: string;
    day: string;
    kind?: string;
    visibility?: 'world' | 'private';
    dimension?: string | null;
    value?: string | null;
    attributed_to?: 'user' | 'assistant' | 'other' | null;
    source_markdown_slug?: string;
    expired_at?: string | null;
  }): Promise<number> {
    const slug = opts.source_markdown_slug ?? `conversations/${opts.day}/chat`;
    const exists = await engine.executeRaw('SELECT 1 FROM pages WHERE source_id = $1 AND slug = $2 LIMIT 1', ['default', slug]);
    if (exists.length === 0) {
      await engine.putPage(slug, {
        type: 'conversation' as never,
        title: `Chat ${opts.day}`,
        compiled_truth: `**user** (${opts.day} 10:00 AM): ${opts.fact}\n**assistant** (${opts.day} 10:01 AM): Noted.`,
        timeline: '',
        frontmatter: { date: opts.day, ...(opts.visibility === 'private' ? { visibility: 'private' } : {}) },
      });
    }
    const [inserted] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, confidence, notability, source, source_markdown_slug, valid_from, dimension, value, value_hash, dim_status, attributed_to, expired_at)
       VALUES ('default', $1, $2, $3, $4, 0.9, 'medium', 'cli:extract-conversation-facts', $5, $6::timestamptz, $7, $8, $9, $10, $11, $12::timestamptz)
       RETURNING id`,
      [
        opts.entity_slug,
        opts.fact,
        opts.kind ?? 'event',
        opts.visibility ?? 'world',
        slug,
        `${opts.day}T10:00:00Z`,
        opts.dimension ?? null,
        opts.value ?? null,
        opts.value ? valueHash(opts.value) : null,
        opts.dimension ? 'active' : null,
        opts.attributed_to ?? 'user',
        opts.expired_at ?? null,
      ],
    );
    return Number(inserted!.id);
  }

  test('Bug 2a: readSlotHistory recovers cross-entity lead facts filed under person slugs while excluding distractors, near-names, private, and withdrawn rows', async () => {
    await seedFact({ entity_slug: 'alice-example', fact: 'Alice Example leads Project Alpha.', day: '2025-06-18' });
    await seedFact({ entity_slug: 'project-alpha', fact: 'Bob Example took over as lead of Project Alpha.', day: '2025-09-29', dimension: 'lead', value: 'Bob Example' });
    await seedFact({ entity_slug: 'carol-example', fact: 'Carol Example became the lead on Project Alpha this week.', day: '2026-03-29', dimension: 'role', value: 'Lead on Project Alpha' });
    await seedFact({ entity_slug: 'dave-example', fact: 'Dave Example took over as lead of Project Alpha.', day: '2026-07-28' });
    // Distractors that MUST be excluded:
    await seedFact({ entity_slug: 'vendor-one', fact: 'Vendor One shipped the next batch for Project Alpha.', day: '2025-10-01' });
    await seedFact({ entity_slug: 'vendor-one', fact: 'Project Alpha had a review call with Vendor One.', day: '2025-11-01' });
    await seedFact({ entity_slug: 'erin-example', fact: 'Erin Example leads Project Alphabeta.', day: '2026-01-10' });
    await seedFact({ entity_slug: 'frank-example', fact: 'Frank Example secretly leads Project Alpha.', day: '2026-04-01', visibility: 'private' });
    await seedFact({ entity_slug: 'grace-example', fact: 'Grace Example took over as lead of Project Alpha.', day: '2026-05-01', expired_at: '2026-05-02T00:00:00Z' });

    const local = await readSlotHistory(engine, 'List the people who have led Project Alpha, oldest first.', scope, readScope, '2026-10-01');
    expect(local).not.toBeNull();
    const localTexts = local!.rows.map(r => r.fact);
    expect(localTexts).toContain('Alice Example leads Project Alpha.');
    expect(localTexts).toContain('Bob Example took over as lead of Project Alpha.');
    expect(localTexts).toContain('Carol Example became the lead on Project Alpha this week.');
    expect(localTexts).toContain('Dave Example took over as lead of Project Alpha.');
    expect(localTexts).not.toContain('Vendor One shipped the next batch for Project Alpha.');
    expect(localTexts).not.toContain('Project Alpha had a review call with Vendor One.');
    expect(localTexts).not.toContain('Erin Example leads Project Alphabeta.');
    expect(localTexts).not.toContain('Grace Example took over as lead of Project Alpha.');

    const remote = await readSlotHistory(engine, 'List the people who have led Project Alpha, oldest first.', remoteScope, remoteReadScope, '2026-10-01');
    expect(remote).not.toBeNull();
    const remoteTexts = remote!.rows.map(r => r.fact);
    expect(remoteTexts).toContain('Carol Example became the lead on Project Alpha this week.');
    expect(remoteTexts).not.toContain('Frank Example secretly leads Project Alpha.');
  });

  test('Bug 2b: readSlotHistory recovers scoped cross-entity ops leads under person slugs without leaking engineering leads', async () => {
    await seedFact({ entity_slug: 'harbor-retail', fact: 'Harbor Retail is headquartered in City A.', day: '2025-05-01', dimension: 'location', value: 'City A' });
    await seedFact({ entity_slug: 'alice-example', fact: 'Alice Example runs operations at Harbor Retail.', day: '2025-06-16' });
    await seedFact({ entity_slug: 'bob-example', fact: 'Bob Example took over operations at Harbor Retail.', day: '2025-10-06' });
    await seedFact({ entity_slug: 'carol-example', fact: 'Carol Example took over operations at Harbor Retail.', day: '2026-04-29' });
    await seedFact({ entity_slug: 'dave-example', fact: 'Dave Example runs engineering at Harbor Retail.', day: '2026-01-15' });

    const res = await readSlotHistory(engine, 'Who has run operations at Harbor Retail, oldest first?', scope, readScope, '2026-10-01');
    expect(res).not.toBeNull();
    const texts = res!.rows.map(r => r.fact);
    expect(texts).toContain('Alice Example runs operations at Harbor Retail.');
    expect(texts).toContain('Bob Example took over operations at Harbor Retail.');
    expect(texts).toContain('Carol Example took over operations at Harbor Retail.');
    expect(texts).not.toContain('Dave Example runs engineering at Harbor Retail.');
  });

  test('Bug 2c: single-word backed entity avoids compound proper-noun false positives ("Nova" vs "Nova Labs")', async () => {
    await engine.putPage('companies/nova', { type: 'company' as never, title: 'Nova', compiled_truth: '# Nova', timeline: '', frontmatter: {} });
    await seedFact({ entity_slug: 'alice-example', fact: 'Alice Example leads Nova.', day: '2025-06-01' });
    await seedFact({ entity_slug: 'bob-example', fact: 'Bob Example leads Nova Labs.', day: '2025-09-01' });

    const res = await readSlotHistory(engine, 'List the people who have led Nova, oldest first.', scope, readScope, '2026-10-01');
    expect(res).not.toBeNull();
    const texts = res!.rows.map(r => r.fact);
    expect(texts).toContain('Alice Example leads Nova.');
    expect(texts).not.toContain('Bob Example leads Nova Labs.');
  });

  test('Bug 2d: cross-entity vendor recovery respects supply-subject veto, and cross-entity lead transition closes prior slotted lead stint', async () => {
    const bobLeadId = await seedFact({ entity_slug: 'project-alpha', fact: 'Bob Example took over as lead of Project Alpha.', day: '2025-09-29', dimension: 'lead', value: 'Bob Example' });
    const carolLeadId = await seedFact({ entity_slug: 'carol-example', fact: 'Carol Example became the lead on Project Alpha this week.', day: '2026-03-29' });
    await seedFact({ entity_slug: 'vendor-two', fact: 'Project Alpha switched its vendor to Vendor Two.', day: '2026-02-15' });
    await seedFact({ entity_slug: 'customer-zeta', fact: 'Project Alpha supplies Customer Zeta with widgets.', day: '2026-03-01' });

    const vendors = await readSlotHistory(engine, 'List the vendors Project Alpha used, oldest first.', scope, readScope, '2026-10-01');
    expect(vendors).not.toBeNull();
    const vendorTexts = vendors!.rows.map(r => r.fact);
    expect(vendorTexts).toContain('Project Alpha switched its vendor to Vendor Two.');
    expect(vendorTexts).not.toContain('Project Alpha supplies Customer Zeta with widgets.');

    const leadEnds = await slotWindows(engine, scope, readScope, [
      { id: bobLeadId, source_id: 'default', entity_slug: 'project-alpha', dimension: 'lead', value: 'Bob Example', value_hash: valueHash('Bob Example'), valid_from: new Date('2025-09-29T10:00:00Z'), valid_until: null, claim_metric: null, claim_period: null, fact: 'Bob Example took over as lead of Project Alpha.', kind: 'event', source: 'cli:extract-conversation-facts', entity: true },
      { id: carolLeadId, source_id: 'default', entity_slug: 'carol-example', dimension: null, value: null, value_hash: null, valid_from: new Date('2026-03-29T10:00:00Z'), valid_until: null, claim_metric: null, claim_period: null, fact: 'Carol Example became the lead on Project Alpha this week.', kind: 'event', source: 'cli:extract-conversation-facts', entity: true },
    ], null);
    expect(leadEnds.get(bobLeadId)?.toISOString().slice(0, 10)).toBe('2026-03-29');

    const alphaLocId = await seedFact({ entity_slug: 'project-alpha', fact: 'Project Alpha is based in Austin.', day: '2025-01-10', dimension: 'location', value: 'Austin' });
    const crossMoveId = await seedFact({ entity_slug: 'carol-example', fact: "Carol moved to Project Alpha's Berlin office.", day: '2026-04-01' });
    const mixedEnds = await slotWindows(engine, scope, readScope, [
      { id: bobLeadId, source_id: 'default', entity_slug: 'project-alpha', dimension: 'lead', value: 'Bob Example', value_hash: valueHash('Bob Example'), valid_from: new Date('2025-09-29T10:00:00Z'), valid_until: null, claim_metric: null, claim_period: null, fact: 'Bob Example took over as lead of Project Alpha.', kind: 'event', source: 'cli:extract-conversation-facts', entity: true },
      { id: alphaLocId, source_id: 'default', entity_slug: 'project-alpha', dimension: 'location', value: 'Austin', value_hash: valueHash('Austin'), valid_from: new Date('2025-01-10T10:00:00Z'), valid_until: null, claim_metric: null, claim_period: null, fact: 'Project Alpha is based in Austin.', kind: 'fact', source: 'cli:extract-conversation-facts', entity: true },
      { id: crossMoveId, source_id: 'default', entity_slug: 'carol-example', dimension: null, value: null, value_hash: null, valid_from: new Date('2026-04-01T10:00:00Z'), valid_until: null, claim_metric: null, claim_period: null, fact: "Carol moved to Project Alpha's Berlin office.", kind: 'event', source: 'cli:extract-conversation-facts', entity: true },
    ], null);
    expect(mixedEnds.has(alphaLocId)).toBe(false);

    // Bound check: readUnslottedTransitionRows respects minValidFrom and limit
    await seedFact({ entity_slug: 'alice-example', fact: 'Alice Example moved to Old City.', day: '2024-01-01' });
    await seedFact({ entity_slug: 'alice-example', fact: 'Alice Example moved to New City.', day: '2026-05-01' });
    const bounded = await readUnslottedTransitionRows(engine, scope, [{ source_id: 'default', entity_slug: 'alice-example' }], { minValidFrom: '2025-01-01T00:00:00Z', limit: 1 });
    expect(bounded.map(r => r.fact)).toEqual(['Alice Example moved to New City.']);
  });

  test('Bug 3 (DB integration): slotWindows, query facts block, and applySlotEnds close Org B at unslotted attributed_to="other" Org C and respect private visibility', async () => {
    const idA = await seedFact({ entity_slug: 'alice-example', fact: 'Alice Example works at Org A.', day: '2025-06-06', dimension: 'employer', value: 'Org A' });
    const idB = await seedFact({ entity_slug: 'alice-example', fact: "User's cousin reported that Alice Example started a new job at Org B.", day: '2025-12-30', dimension: 'employer', value: 'Org B' });
    await seedFact({ entity_slug: 'alice-example', fact: 'User heard in office chatter on 2026-03-30 that Alice Example started a new job at Org C.', day: '2026-03-30', dimension: null, value: null, attributed_to: 'other' });
    const idD = await seedFact({ entity_slug: 'alice-example', fact: 'Alice Example started a new job at Org D.', day: '2026-06-15', dimension: 'employer', value: 'Org D' });

    const shownFacts = [
      { id: idA, source_id: 'default', entity_slug: 'alice-example', dimension: 'employer', value: 'Org A', value_hash: valueHash('Org A'), valid_from: new Date('2025-06-06T10:00:00Z'), valid_until: null, claim_metric: null, claim_period: null, fact: 'Alice Example works at Org A.', kind: 'event', source: 'cli:extract-conversation-facts', entity: true },
      { id: idB, source_id: 'default', entity_slug: 'alice-example', dimension: 'employer', value: 'Org B', value_hash: valueHash('Org B'), valid_from: new Date('2025-12-30T10:00:00Z'), valid_until: null, claim_metric: null, claim_period: null, fact: "User's cousin reported that Alice Example started a new job at Org B.", kind: 'event', source: 'cli:extract-conversation-facts', entity: true },
      { id: idD, source_id: 'default', entity_slug: 'alice-example', dimension: 'employer', value: 'Org D', value_hash: valueHash('Org D'), valid_from: new Date('2026-06-15T10:00:00Z'), valid_until: null, claim_metric: null, claim_period: null, fact: 'Alice Example started a new job at Org D.', kind: 'event', source: 'cli:extract-conversation-facts', entity: true },
    ];
    const ends = await slotWindows(engine, scope, readScope, shownFacts, null);
    expect(ends.get(idA)?.toISOString().slice(0, 10)).toBe('2025-12-30');
    expect(ends.get(idB)?.toISOString().slice(0, 10)).toBe('2026-03-30');
    expect(ends.has(idD)).toBe(false);

    // applySlotEnds agrees with slotWindows
    const ended = await applySlotEnds(engine, scope, shownFacts.map(f => ({ ...f, valid_until: null as Date | null })), { activeOnly: false });
    expect(ended.find(r => r.id === idB)?.valid_until?.toISOString().slice(0, 10)).toBe('2026-03-30');

    // Query facts block renders valid 2025-12-30 to 2026-03-30 (never spanning to 2026-06-15!)
    const queryRows = await handleToolCall(engine, 'query', {
      query: 'List the employers Alice Example has worked for, oldest first.',
      expand: false,
      use_cache: false,
      limit: 50,
      token_budget: 5500,
    }) as Array<{ result_type?: string; chunk_text?: string }>;
    const orgBRow = queryRows.find(r => r.result_type === 'fact' && r.chunk_text?.includes('Org B'));
    expect(orgBRow?.chunk_text).toContain('valid 2025-12-30 to 2026-03-30');
    expect(orgBRow?.chunk_text).not.toContain('2026-06-15');

    // As-of query in May 2026: Org B ended on 2026-03-30, so Org C leads the May 2026 window match.
    const asOf = await readSlotHistory(engine, 'Where did Alice Example work as of May 2026?', scope, readScope, '2026-10-01');
    expect(asOf).not.toBeNull();
    expect(asOf!.rows[0]!.fact).toContain('Org C');

    // Privacy check: if Org C is private, a remote caller must NOT see Org B closed at 2026-03-30
    await engine.executeRaw("UPDATE facts SET visibility = 'private' WHERE fact LIKE '%Org C%'");
    const remoteEnds = await slotWindows(engine, remoteScope, remoteReadScope, shownFacts, null);
    expect(remoteEnds.get(idB)?.toISOString().slice(0, 10)).toBe('2026-06-15');
  });

  test('Bug 3 (tagSlots): passes thinking:"off", keeps attributed_to="other" reported updates, and skips assistant recommendations', async () => {
    await engine.putPage('people/alice-example', { type: 'person' as never, title: 'Alice Example', compiled_truth: '# Alice Example', timeline: '', frontmatter: {} });
    const seen: ChatOpts[] = [];
    __setChatTransportForTests(async opts => {
      seen.push(opts);
      return reply(JSON.stringify({ slots: [{ i: 1, dimension: 'employer', value: 'Org C' }] }));
    });
    const rows = [
      { fact: 'User heard in office chatter on 2026-03-30 that Alice Example started a new job at Org C.', kind: 'event', entity_slug: 'people/alice-example', attributed_to: 'other' as const },
      { fact: 'Assistant recommended Alice Example join Org D.', kind: 'fact', entity_slug: 'people/alice-example', attributed_to: 'assistant' as const },
    ];
    const out = await tagSlots(engine, 'default', rows, [true, true]);
    expect(out.called).toBe(true);
    expect(out.failed).toBe(false);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.thinking).toBe('off');
    expect(seen[0]!.messages[0]!.content).toContain('Org C');
    expect(seen[0]!.messages[0]!.content).not.toContain('Org D');
    expect((out.rows[0] as { dimension?: string; value?: string }).dimension).toBe('employer');
    expect((out.rows[0] as { dimension?: string; value?: string }).value).toBe('Org C');
    expect((out.rows[1] as { dimension?: string }).dimension).toBeUndefined();
    expect(SLOT_TAG_SYSTEM).toMatch(/Reported/i);
    // Self-referential lead/vendor slot on the person/vendor entity itself is rejected.
    __setChatTransportForTests(async () => reply(JSON.stringify({ slots: [{ i: 1, dimension: 'lead', value: 'Alice Example' }] })));
    const selfOut = await tagSlots(engine, 'default', [{ fact: 'Alice Example became the lead on Project Alpha.', kind: 'event', entity_slug: 'people/alice-example' }], [true]);
    expect((selfOut.rows[0] as { dimension?: string }).dimension).toBeUndefined();
  });

  test('Step 11 blockers: pure deriveSlotEnds (return-to-value split, auxiliary negations, assistant-stint skip, non-location moved-to, comma-less time phrases, clause-scoped joined, short company stem)', () => {
    // #1: Move away (unslotted) and return to earlier value must split stints, NEVER end the return row before its start
    const returnEnds = deriveSlotEnds(
      [
        { id: 1, source_id: 's', entity_slug: 'people/alice-example', dimension: 'location', value: 'Paris', value_hash: valueHash('Paris'), valid_from: '2024-01-01', source_markdown_slug: null, fact: 'Alice lives in Paris.' },
        { id: 3, source_id: 's', entity_slug: 'people/alice-example', dimension: 'location', value: 'Paris', value_hash: valueHash('Paris'), valid_from: '2024-06-01', source_markdown_slug: null, fact: 'Alice moved back to Paris.' },
      ],
      [{ id: 2, source_id: 's', entity_slug: 'people/alice-example', valid_from: '2024-03-01', source_markdown_slug: null, fact: 'She moved to Berlin.', attributed_to: 'user', kind: 'event' }],
    );
    expect(returnEnds.get(1)?.toISOString().slice(0, 10)).toBe('2024-03-01');
    expect(returnEnds.has(3)).toBe(false);

    // #4: Auxiliary negations ('has not moved', 'is not moving', 'hasn\'t joined') must NOT close confirmed slots
    for (const neg of ['Alice has not moved to Berlin.', 'Alice hasn\'t moved to Berlin.', 'Alice is not moving to Berlin.', 'Alice has not joined Globex.']) {
      const negEnds = deriveSlotEnds(
        [
          { id: 1, source_id: 's', entity_slug: 'people/alice-example', dimension: 'location', value: 'Paris', value_hash: valueHash('Paris'), valid_from: '2024-01-01', source_markdown_slug: null, fact: 'Alice lives in Paris.' },
          { id: 2, source_id: 's', entity_slug: 'people/alice-example', dimension: 'employer', value: 'Acme', value_hash: valueHash('Acme'), valid_from: '2024-01-01', source_markdown_slug: null, fact: 'Alice works at Acme.' },
        ],
        [{ id: 3, source_id: 's', entity_slug: 'people/alice-example', valid_from: '2025-01-01', source_markdown_slug: null, fact: neg, attributed_to: 'user', kind: 'fact' }],
      );
      expect(negEnds.size).toBe(0);
    }

    // #7: Assistant stint between two user stints on same page must not block the later user stint from closing the first
    const skipAssistEnds = deriveSlotEnds([
      { id: 1, source_id: 's', entity_slug: 'people/alice-example', dimension: 'location', value: 'Paris', value_hash: valueHash('Paris'), valid_from: '2024-01-01', source_markdown_slug: 'chat/a', fact: 'Alice lives in Paris.', attributed_to: 'user' },
      { id: 2, source_id: 's', entity_slug: 'people/alice-example', dimension: 'location', value: 'London', value_hash: valueHash('London'), valid_from: '2024-02-01', source_markdown_slug: 'chat/a', fact: 'Assistant suggested London.', attributed_to: 'assistant' },
      { id: 3, source_id: 's', entity_slug: 'people/alice-example', dimension: 'location', value: 'Tokyo', value_hash: valueHash('Tokyo'), valid_from: '2024-03-01', source_markdown_slug: 'chat/a', fact: 'Alice moved to Tokyo.', attributed_to: 'user' },
    ]);
    expect(skipAssistEnds.get(1)?.toISOString().slice(0, 10)).toBe('2024-03-01');
    expect(skipAssistEnds.has(3)).toBe(false);

    // #8: Non-location destination ('moved to Data Platform team') must NOT close location stint
    const nonPlaceEnds = deriveSlotEnds(
      [{ id: 1, source_id: 's', entity_slug: 'people/alice-example', dimension: 'location', value: 'Paris', value_hash: valueHash('Paris'), valid_from: '2024-01-01', source_markdown_slug: null, fact: 'Alice lives in Paris.' }],
      [{ id: 2, source_id: 's', entity_slug: 'people/alice-example', valid_from: '2025-01-01', source_markdown_slug: null, fact: 'Alice moved to Data Platform team.', attributed_to: 'user', kind: 'event' }],
    );
    expect(nonPlaceEnds.size).toBe(0);

    // Pass 2 red-team#1 & #2: comma-less leading date phrases, clause-scoped non-org join, short company stem
    for (const datedMove of ['In March she moved to City B.', 'Last week she moved to City B.', 'On Monday she moved to City B.', 'In 2026 the user moved to City B.']) {
      const mEnds = deriveSlotEnds(
        [{ id: 1, source_id: 's', entity_slug: 'people/alice-example', dimension: 'location', value: 'City A', value_hash: valueHash('City A'), valid_from: '2024-01-01', source_markdown_slug: null, fact: 'Alice lives in City A.' }],
        [{ id: 2, source_id: 's', entity_slug: 'people/alice-example', valid_from: '2026-03-05', source_markdown_slug: null, fact: datedMove, attributed_to: 'user', kind: 'event' }],
      );
      expect(mEnds.get(1)?.toISOString().slice(0, 10)).toBe('2026-03-05');
    }
    const clauseJoinEnds = deriveSlotEnds(
      [{ id: 1, source_id: 's', entity_slug: 'people/alice-example', dimension: 'employer', value: 'Org A', value_hash: valueHash('Org A'), valid_from: '2024-01-01', source_markdown_slug: null, fact: 'Alice works at Org A.' }],
      [{ id: 2, source_id: 's', entity_slug: 'people/alice-example', valid_from: '2026-03-05', source_markdown_slug: null, fact: 'In March she joined Stripe and joined the book club.', attributed_to: 'user', kind: 'event' }],
    );
    expect(clauseJoinEnds.get(1)?.toISOString().slice(0, 10)).toBe('2026-03-05');
    const shortOrgEnds = deriveSlotEnds(
      [{ id: 1, source_id: 's', entity_slug: 'companies/acme-corp', dimension: 'location', value: 'City A', value_hash: valueHash('City A'), valid_from: '2024-01-01', source_markdown_slug: null, fact: 'Acme Corp is based in City A.' }],
      [{ id: 2, source_id: 's', entity_slug: 'companies/acme-corp', valid_from: '2026-03-05', source_markdown_slug: null, fact: 'Acme moved its headquarters to City B.', attributed_to: 'user', kind: 'event' }],
    );
    expect(shortOrgEnds.get(1)?.toISOString().slice(0, 10)).toBe('2026-03-05');
  });

  test('Step 11 blockers (DB & extraction): high-only admission before cap, money cap parity on gemini-2.5-pro, per-entity SQL transition filter, superseded exclusion, clause participation, single-word slotWindows, hyphenated ILIKE, auxiliary read resilience', async () => {
    // #2: High-notability personal fact survives under high-only admission even behind 10 medium named-company facts
    const mixedFacts = [
      { fact: 'User decided to bootstrap the company.', kind: 'decision', entity: null, confidence: 0.9, notability: 'high', attributed_to: 'user' },
      ...Array.from({ length: 10 }, (_, i) => ({ fact: `Acme Corp updated partner ${i}.`, kind: 'fact', entity: 'Acme Corp', confidence: 0.9, notability: 'medium', attributed_to: 'user' })),
    ];
    __setChatTransportForTests(async () => reply(JSON.stringify({ facts: mixedFacts })));
    const highOnlyRes = await extractFactsFromTurnWithOutcome({ maySend: REQUESTED_TEXT,
      turnText: 'User decided to bootstrap the company and mentioned Acme Corp updates.',
      source: 'test:gst5166',
      engine,
      model: 'anthropic:claude-haiku-5-5',
      maxFactsPerTurn: 10,
      embedding: null,
      notabilityAdmission: { allowed: ['high'], invalid: 'drop' },
    });
    expect(highOnlyRes.ok).toBe(true);
    if (highOnlyRes.ok) {
      expect(highOnlyRes.facts).toHaveLength(1);
      expect(highOnlyRes.facts[0]!.fact).toContain('bootstrap');
    }

    // #12 (money): conversationRunEstimate prices slot tagging at thinkingOffOutputCap(model, 400) for gemini-2.5-pro
    await engine.setConfig('facts.extraction_model', 'google:gemini-2.5-pro');
    const gemCap = thinkingOffOutputCap('google:gemini-2.5-pro', 400);
    expect(gemCap).toBeGreaterThan(400);
    const gemEst = await conversationRunEstimate(engine, 1);
    expect(gemEst.output_tokens).toBe(2000 + gemCap);
    await engine.setConfig('facts.extraction_model', 'anthropic:claude-haiku-5-5');

    // #3: Unrelated non-transition chatter after a move never evicts the move from readUnslottedTransitionRows, and per-entity partition stops chatty entities starving others
    const parisId = await seedFact({ entity_slug: 'people/alice-example', fact: 'Alice Example lives in Paris.', day: '2024-01-01', dimension: 'location', value: 'Paris' });
    await seedFact({ entity_slug: 'people/alice-example', fact: 'Alice Example moved to Berlin.', day: '2024-03-01' });
    const valuesSql = Array.from({ length: 210 }, (_, i) => `('default','people/alice-example','Alice Example enjoyed coffee number ${i}.','fact','world',0.9,'low','cli:extract-conversation-facts','conversations/2024-01-01/chat','2025-01-01T10:00:00Z'::timestamptz + interval '${i} hours',NULL,NULL,NULL,NULL,'user',NULL)`).join(',');
    await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, confidence, notability, source, source_markdown_slug, valid_from, dimension, value, value_hash, dim_status, attributed_to, expired_at) VALUES ${valuesSql}`);
    const activeLoc = await applySlotEnds(engine, scope, [{ id: parisId, source_id: 'default', entity_slug: 'people/alice-example', dimension: 'location', valid_until: null as Date | null }], { activeOnly: true });
    expect(activeLoc).toHaveLength(0);
    // Per-entity partition: 3 newer moves on Entity A with limit=2 never starve Entity B's earlier move
    await seedFact({ entity_slug: 'people/chatty-a', fact: 'Chatty A moved to City 1.', day: '2026-01-01' });
    await seedFact({ entity_slug: 'people/chatty-a', fact: 'Chatty A moved to City 2.', day: '2026-02-01' });
    await seedFact({ entity_slug: 'people/chatty-a', fact: 'Chatty A moved to City 3.', day: '2026-03-01' });
    await seedFact({ entity_slug: 'people/quiet-b', fact: 'Quiet B moved to Lisbon.', day: '2025-02-01' });
    const perEntity = await readUnslottedTransitionRows(engine, scope, [{ source_id: 'default', entity_slug: 'people/chatty-a' }, { source_id: 'default', entity_slug: 'people/quiet-b' }], { minValidFrom: '2024-01-01T00:00:00Z', limit: 2 });
    expect(perEntity.filter(r => r.entity_slug === 'people/quiet-b')).toHaveLength(1);
    expect(perEntity.filter(r => r.entity_slug === 'people/chatty-a')).toHaveLength(2);

    // #5: Superseded cross-entity fact must NOT close current active lead stint
    await engine.putPage('projects/project-omega', { type: 'project' as never, title: 'Project Omega', compiled_truth: '# Project Omega', timeline: '', frontmatter: {} });
    const aliceLeadId = await seedFact({ entity_slug: 'projects/project-omega', fact: 'Alice Example leads Project Omega.', day: '2025-01-01', dimension: 'lead', value: 'Alice Example' });
    await seedFact({ entity_slug: 'people/bob-example', fact: 'Bob Example now leads Project Omega.', day: '2025-06-01', expired_at: '2025-06-02T00:00:00Z' });
    const omegaHist = await readSlotHistory(engine, 'Who has led Project Omega, oldest first?', scope, readScope, '2026-10-01');
    expect(omegaHist).not.toBeNull();
    const omegaEnds = await slotWindows(engine, scope, readScope, omegaHist!.rows, omegaHist!.keys);
    expect(omegaEnds.has(aliceLeadId)).toBe(false);

    // #6: Unrelated lead clause ('Carol leads Project Beta and mentors Project Omega') must NOT match Project Omega lead history
    await seedFact({ entity_slug: 'people/carol-example', fact: 'Carol Example leads Project Beta and mentors Project Omega.', day: '2025-07-01' });
    const omegaHist2 = await readSlotHistory(engine, 'Who has led Project Omega, oldest first?', scope, readScope, '2026-10-01');
    expect(omegaHist2!.rows.map(r => r.fact)).not.toContain('Carol Example leads Project Beta and mentors Project Omega.');

    // #9 & #10: Single-word backed entity ('companies/nova') closes in slotWindows without page title AND hyphenated 'Project-Omega' matches SQL prefilter
    await engine.putPage('companies/nova', { type: 'company' as never, title: 'Nova', compiled_truth: '# Nova', timeline: '', frontmatter: {} });
    const novaLead1 = await seedFact({ entity_slug: 'companies/nova', fact: 'Alice Example leads Nova.', day: '2025-01-01', dimension: 'lead', value: 'Alice Example' });
    const novaLead2 = await seedFact({ entity_slug: 'people/bob-example', fact: 'Bob Example now leads Nova.', day: '2025-08-01' });
    const novaEnds = await slotWindows(engine, scope, readScope, [
      { id: novaLead1, source_id: 'default', entity_slug: 'companies/nova', dimension: 'lead', value: 'Alice Example', value_hash: valueHash('Alice Example'), valid_from: new Date('2025-01-01T10:00:00Z'), valid_until: null, claim_metric: null, claim_period: null, fact: 'Alice Example leads Nova.', kind: 'event', source: 'cli:extract-conversation-facts', entity: true },
      { id: novaLead2, source_id: 'default', entity_slug: 'people/bob-example', dimension: null, value: null, value_hash: null, valid_from: new Date('2025-08-01T10:00:00Z'), valid_until: null, claim_metric: null, claim_period: null, fact: 'Bob Example now leads Nova.', kind: 'event', source: 'cli:extract-conversation-facts', entity: true },
    ], null);
    expect(novaEnds.get(novaLead1)?.toISOString().slice(0, 10)).toBe('2025-08-01');

    await seedFact({ entity_slug: 'people/dan-example', fact: 'Dan Example now leads Project-Omega.', day: '2025-09-01' });
    const omegaHyphen = await readSlotHistory(engine, 'Who has led Project Omega, oldest first?', scope, readScope, '2026-10-01');
    expect(omegaHyphen!.rows.map(r => r.fact)).toContain('Dan Example now leads Project-Omega.');

    // #11: Auxiliary readUnslottedTransitionRows failure in applySlotEnds preserves already-fetched slotted ends
    const loc1 = await seedFact({ entity_slug: 'people/dana-example', fact: 'Dana lives in Rome.', day: '2025-01-01', dimension: 'location', value: 'Rome', source_markdown_slug: 'conversations/2025-01-01/dana' });
    const loc2 = await seedFact({ entity_slug: 'people/dana-example', fact: 'Dana moved to Milan.', day: '2025-05-01', dimension: 'location', value: 'Milan', source_markdown_slug: 'conversations/2025-01-01/dana' });
    const origExec = engine.executeRaw.bind(engine);
    const flakyEngine = Object.create(engine) as PGLiteEngine;
    flakyEngine.executeRaw = (async (sql: string, params?: unknown[]) => {
      if (sql.includes('f.dimension IS NULL')) throw new Error('auxiliary timeout');
      return origExec(sql, params);
    }) as typeof engine.executeRaw;
    const resilient = await applySlotEnds(flakyEngine, scope, [
      { id: loc1, source_id: 'default', entity_slug: 'people/dana-example', dimension: 'location', valid_until: null as Date | null },
      { id: loc2, source_id: 'default', entity_slug: 'people/dana-example', dimension: 'location', valid_until: null as Date | null },
    ], { activeOnly: true });
    expect(resilient.map(r => r.id)).toEqual([loc2]);

    // Astra verification: slotWindows also isolates auxiliary transition read timeouts while preserving slotted ends
    const swResilient = await slotWindows(flakyEngine, scope, readScope, [
      { id: loc1, source_id: 'default', entity_slug: 'people/dana-example', dimension: 'location', value: 'Rome', value_hash: valueHash('Rome'), valid_from: new Date('2025-01-01T10:00:00Z'), valid_until: null, claim_metric: null, claim_period: null, fact: 'Dana lives in Rome.', kind: 'fact', source: 'cli:extract-conversation-facts', entity: true },
      { id: loc2, source_id: 'default', entity_slug: 'people/dana-example', dimension: 'location', value: 'Milan', value_hash: valueHash('Milan'), valid_from: new Date('2025-05-01T10:00:00Z'), valid_until: null, claim_metric: null, claim_period: null, fact: 'Dana moved to Milan.', kind: 'fact', source: 'cli:extract-conversation-facts', entity: true },
    ], null);
    expect(swResilient.get(loc1)?.toISOString().slice(0, 10)).toBe('2025-05-01');

    // Astra verification: SQL word-boundary regex rejects 'artwork' matching 'work', and valid_until IS NOT NULL rows are excluded
    await seedFact({ entity_slug: 'people/art-example', fact: 'Art Example likes artwork.', day: '2025-01-01' });
    const endedMoveId = await seedFact({ entity_slug: 'people/art-example', fact: 'Art Example moved to Vienna.', day: '2025-02-01' });
    await engine.executeRaw(`UPDATE facts SET valid_until = '2025-03-01T00:00:00Z'::timestamptz WHERE id = $1`, [endedMoveId]);
    const artTransitions = await readUnslottedTransitionRows(engine, scope, [{ source_id: 'default', entity_slug: 'people/art-example' }], { minValidFrom: '2024-01-01T00:00:00Z' });
    expect(artTransitions).toHaveLength(0);

    // Astra verification: inherited subject in crossEntityClauseMatches never accepts object of preceding verb ('mentored Project Omega and now leads Project Beta')
    await seedFact({ entity_slug: 'people/erin-example', fact: 'Erin Example mentored Project Omega and now leads Project Beta.', day: '2025-07-02' });
    const omegaHist3 = await readSlotHistory(engine, 'Who has led Project Omega, oldest first?', scope, readScope, '2026-10-01');
    expect(omegaHist3!.rows.map(r => r.fact)).not.toContain('Erin Example mentored Project Omega and now leads Project Beta.');
  });

  test('Astra verification: pure deriveSlotEnds precision (not been hired, clause-scoped scope, assistant repeat, Sprint 4/API v2, second joined clause, Quartz Labs vs Quartz Corp)', () => {
    // Negated passive hiring
    expect(deriveSlotEnds(
      [{ id: 1, source_id: 's', entity_slug: 'people/alice-example', dimension: 'employer', value: 'Org A', value_hash: valueHash('Org A'), valid_from: '2024-01-01', source_markdown_slug: null, fact: 'Alice works at Org A.' }],
      [{ id: 2, source_id: 's', entity_slug: 'people/alice-example', valid_from: '2025-01-01', source_markdown_slug: null, fact: 'Alice has not been hired by Globex.', attributed_to: 'user', kind: 'fact' }],
    ).size).toBe(0);

    // Scoped lead checked on matched clause only ('leads Project Omega engineering and oversees ops at Project Beta' must NOT end Project Omega lead:ops)
    expect(deriveSlotEnds(
      [{ id: 1, source_id: 's', entity_slug: 'projects/project-omega', dimension: 'lead:ops', value: 'Alice Example', value_hash: valueHash('Alice Example'), valid_from: '2024-01-01', source_markdown_slug: null, fact: 'Alice leads ops on Project Omega.' }],
      [{ id: 2, source_id: 's', entity_slug: 'projects/project-omega', valid_from: '2025-05-01', source_markdown_slug: null, fact: 'Bob now leads Project Omega engineering and oversees ops at Project Beta.', attributed_to: 'user', kind: 'event', cross_entity: true, allowed_dimensions: ['lead'], entity_phrases: ['Project Omega'] }],
    ).size).toBe(0);

    // Assistant repeat of same value must NOT prematurely terminate the walk before a later user update
    const repeatAssist = deriveSlotEnds([
      { id: 1, source_id: 's', entity_slug: 'people/alice-example', dimension: 'location', value: 'Paris', value_hash: valueHash('Paris'), valid_from: '2024-01-01', source_markdown_slug: 'chat/a', fact: 'Alice lives in Paris.', attributed_to: 'user' },
      { id: 2, source_id: 's', entity_slug: 'people/alice-example', dimension: 'location', value: 'London', value_hash: valueHash('London'), valid_from: '2024-02-01', source_markdown_slug: 'chat/a', fact: 'Assistant mentioned London.', attributed_to: 'assistant' },
      { id: 3, source_id: 's', entity_slug: 'people/alice-example', dimension: 'location', value: 'Paris', value_hash: valueHash('Paris'), valid_from: '2024-03-01', source_markdown_slug: 'chat/a', fact: 'Assistant mentioned Paris.', attributed_to: 'assistant' },
      { id: 4, source_id: 's', entity_slug: 'people/alice-example', dimension: 'location', value: 'Rome', value_hash: valueHash('Rome'), valid_from: '2024-04-01', source_markdown_slug: 'chat/a', fact: 'Alice lives in Rome.', attributed_to: 'user' },
    ]);
    expect(repeatAssist.get(1)?.toISOString().slice(0, 10)).toBe('2024-04-01');

    // Capitalized non-places ('Sprint 4', 'API v2', 'V2 API') must NOT close location
    for (const nonPlace of ['Alice moved to Sprint 4.', 'Alice moved to API v2.', 'Alice moved to V2 API.']) {
      expect(deriveSlotEnds(
        [{ id: 1, source_id: 's', entity_slug: 'people/alice-example', dimension: 'location', value: 'Paris', value_hash: valueHash('Paris'), valid_from: '2024-01-01', source_markdown_slug: null, fact: 'Alice lives in Paris.' }],
        [{ id: 2, source_id: 's', entity_slug: 'people/alice-example', valid_from: '2025-01-01', source_markdown_slug: null, fact: nonPlace, attributed_to: 'user', kind: 'event' }],
      ).size).toBe(0);
    }

    // Second joined clause still matches when first joined clause is non-org
    const secondJoined = deriveSlotEnds(
      [{ id: 1, source_id: 's', entity_slug: 'people/alice-example', dimension: 'employer', value: 'Org A', value_hash: valueHash('Org A'), valid_from: '2024-01-01', source_markdown_slug: null, fact: 'Alice works at Org A.' }],
      [{ id: 2, source_id: 's', entity_slug: 'people/alice-example', valid_from: '2025-03-01', source_markdown_slug: null, fact: 'Alice joined the Chess Club and joined Globex.', attributed_to: 'user', kind: 'event' }],
    );
    expect(secondJoined.get(1)?.toISOString().slice(0, 10)).toBe('2025-03-01');

    // Short company stem must NOT match a different company ('Quartz Labs') or generic noun phrase ('General counsel')
    expect(deriveSlotEnds(
      [{ id: 1, source_id: 's', entity_slug: 'companies/quartz-corp', dimension: 'location', value: 'Boston', value_hash: valueHash('Boston'), valid_from: '2024-01-01', source_markdown_slug: null, fact: 'Quartz Corp is based in Boston.' }],
      [{ id: 2, source_id: 's', entity_slug: 'companies/quartz-corp', valid_from: '2025-04-01', source_markdown_slug: null, fact: 'Quartz Corp heard that Quartz Labs moved its headquarters to London.', attributed_to: 'user', kind: 'event' }],
    ).size).toBe(0);
    expect(deriveSlotEnds(
      [{ id: 1, source_id: 's', entity_slug: 'companies/general-partners', dimension: 'location', value: 'Boston', value_hash: valueHash('Boston'), valid_from: '2024-01-01', source_markdown_slug: null, fact: 'General Partners is based in Boston.' }],
      [{ id: 2, source_id: 's', entity_slug: 'companies/general-partners', valid_from: '2025-04-01', source_markdown_slug: null, fact: 'General counsel moved to Denver.', attributed_to: 'user', kind: 'event' }],
    ).size).toBe(0);
  });
});
