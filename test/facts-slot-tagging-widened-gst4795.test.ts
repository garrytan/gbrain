/**
 * GST-4795: end-to-end widened slot tagging across all single-valued dimensions (including scoped lead/vendor and HQ)
 * and non-person entity pages (company, organization, project, team, product).
 * Keyless, stubbed chat transport (zero live API calls), zero schema migrations.
 * PGLite (repo-less) and Postgres through test/e2e/facts-slot-tagging-widened-gst4795-postgres.test.ts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import { __setChatTransportForTests, resetGateway, type ChatOpts, type ChatResult } from '../src/core/ai/gateway.ts';
import { valueHash } from '../src/core/chronicle/ontology.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { isFactEntityPage } from '../src/core/entities/resolve.ts';
import { CHANGE_CUE, deriveSlotEnds, normalizeSlot, SLOT_DIMENSIONS, type SlotRow } from '../src/core/facts/slots.ts';
import { SLOT_TAG_SYSTEM, TAGGED_SLOT_DIMENSIONS, tagSlots } from '../src/core/facts/slot-tagging.ts';
import { textClaims } from '../src/core/paragraphs.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { applySlotEnds } from '../src/core/search/slot-ends.ts';
import { isTemporalHistoryQuery, readSlotHistory, slotHistoryDimension, slotHistoryDimensions, slotWindows } from '../src/core/search/slot-history.ts';
import { handleToolCall } from '../src/mcp/server.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { newSource, page, putPage } from './helpers/pinned-questions-fixture.ts';

const reply = (text: string): ChatResult => ({
  text,
  blocks: [{ type: 'text', text }],
  stopReason: 'end',
  model: 'test:stub',
  providerId: 'test',
  usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 },
}) as ChatResult;

const logger = { info() {}, warn() {}, error() {} };

describe('GST-4795 widened slot vocabulary, aliases, scopes, and deriveSlotEnds', () => {
  test('SLOT_DIMENSIONS and TAGGED_SLOT_DIMENSIONS cover all 10 single-valued slots plus scoped lead and vendor', () => {
    const expected = [
      'location', 'employer', 'role',
      'team', 'manager', 'compensation', 'status', 'plan', 'valuation', 'budget',
      'lead', 'vendor',
    ];
    for (const d of expected) {
      expect(SLOT_DIMENSIONS.has(d)).toBe(true);
    }
    expect([...TAGGED_SLOT_DIMENSIONS] as string[]).toEqual(expected);
  });

  test('normalizeSlot maps HQ aliases to location, normalizes scoped lead/vendor idempotently, and rejects multi-valued dims', () => {
    const co = 'companies/acme-example';
    const proj = 'projects/project-apollo';

    // HQ / headquarters -> location
    expect(normalizeSlot('hq', 'Denver', co)).toEqual({ dimension: 'location', value: 'Denver' });
    expect(normalizeSlot('headquarters', 'Austin', co)).toEqual({ dimension: 'location', value: 'Austin' });
    expect(normalizeSlot('head_office', 'Zurich', co)).toEqual({ dimension: 'location', value: 'Zurich' });
    // Non-scoped dims ignore extra scope argument
    expect(normalizeSlot('location', 'Denver', co, 'hq')).toEqual({ dimension: 'location', value: 'Denver' });

    // Functional leads collapse synonyms onto canonical scoped dimensions
    for (const res of [
      normalizeSlot('ops_lead', 'Dana Example', co),
      normalizeSlot('operations_lead', 'Dana Example', co),
      normalizeSlot('head_of_operations', 'Dana Example', co),
      normalizeSlot('lead:operations', 'Dana Example', co),
      normalizeSlot('lead', 'Dana Example', co, 'operations'),
      normalizeSlot('lead', 'Dana Example', co, 'ops lead'),
      normalizeSlot('lead:ops', 'Dana Example', co),
    ]) {
      expect(res).toEqual({ dimension: 'lead:ops', value: 'Dana Example' });
      // Idempotent when conversation-publication.ts re-runs normalizeSlot(row.dimension, row.value, entity)
      expect(normalizeSlot(res!.dimension, res!.value, co)).toEqual(res);
    }
    expect(normalizeSlot('eng_lead', 'Priya Example', co)).toEqual({ dimension: 'lead:engineering', value: 'Priya Example' });
    expect(normalizeSlot('lead', 'Priya Example', co, 'engineering')).toEqual({ dimension: 'lead:engineering', value: 'Priya Example' });

    // Entity-level lead and vendor (unscoped / generic scope)
    expect(normalizeSlot('lead', 'Marcus Example', proj)).toEqual({ dimension: 'lead', value: 'Marcus Example' });
    expect(normalizeSlot('lead', 'Marcus Example', proj, 'overall')).toEqual({ dimension: 'lead', value: 'Marcus Example' });
    expect(normalizeSlot('vendor', 'FreightCo', co)).toEqual({ dimension: 'vendor', value: 'FreightCo' });
    expect(normalizeSlot('primary_vendor', 'FreightCo', co)).toEqual({ dimension: 'vendor', value: 'FreightCo' });
    expect(normalizeSlot('supplier', 'FreightCo', co)).toEqual({ dimension: 'vendor', value: 'FreightCo' });

    // Scoped vendors stay isolated per category/function
    expect(normalizeSlot('vendor', 'AWS', co, 'cloud hosting')).toEqual({ dimension: 'vendor:cloud', value: 'AWS' });
    expect(normalizeSlot('cloud_vendor', 'AWS', co)).toEqual({ dimension: 'vendor:cloud', value: 'AWS' });
    expect(normalizeSlot('payroll_provider', 'Gusto', co)).toEqual({ dimension: 'vendor:payroll', value: 'Gusto' });
    expect(normalizeSlot('vendor', 'FreightCo', co, 'shipping')).toEqual({ dimension: 'vendor:logistics', value: 'FreightCo' });
    expect(normalizeSlot('vendor:logistics', 'ShipFast', co)).toEqual({ dimension: 'vendor:logistics', value: 'ShipFast' });

    // Invalid overly-long scope fails closed (never collapses into unscoped lead/vendor)
    expect(normalizeSlot('lead', 'Dana Example', co, 'x'.repeat(40))).toBeNull();
    expect(normalizeSlot('vendor:bad:extra', 'ShipFast', co)).toBeNull();

    // Multi-valued attributes remain excluded
    for (const multi of ['owner', 'address', 'office_address', 'home_address', 'policy', 'pricing', 'advisor', 'board', 'project', 'education', 'relation', 'deadline']) {
      expect(normalizeSlot(multi, 'some value', co)).toBeNull();
    }
  });

  test('deriveSlotEnds closes same-scope lead/vendor/HQ transitions without auto-ending concurrent functions', () => {
    const row = (id: number, dim: string, val: string, from: string, slug: string, fact: string): SlotRow => ({
      id, source_id: 's', entity_slug: 'companies/acme-example', dimension: dim, value_hash: valueHash(val),
      valid_from: from + 'T00:00:00Z', source_markdown_slug: slug, fact,
    });
    const ends = deriveSlotEnds([
      // HQ transitions via location
      row(1, 'location', 'Austin', '2023-01-01', 'c/1', 'Acme Example headquarters is in Austin.'),
      row(2, 'location', 'Denver', '2024-06-01', 'c/2', 'Acme Example relocated its HQ to Denver.'),
      // ops lead transitions
      row(3, 'lead:ops', 'Dana Example', '2023-01-01', 'c/1', 'Dana Example is operations lead at Acme Example.'),
      row(4, 'lead:ops', 'Eli Example', '2024-07-01', 'c/2', 'Eli Example took over as operations lead at Acme Example.'),
      // concurrent engineering lead must NOT end ops lead or be ended by ops lead
      row(5, 'lead:engineering', 'Priya Example', '2023-01-01', 'c/1', 'Priya Example is engineering lead at Acme Example.'),
      row(6, 'lead:engineering', 'Sam Example', '2025-02-01', 'c/3', 'Sam Example was named engineering lead at Acme Example.'),
      // concurrent scoped vendors must stay isolated
      row(7, 'vendor:logistics', 'FreightCo', '2023-01-01', 'c/1', 'Acme Example uses FreightCo as its logistics vendor.'),
      row(8, 'vendor:logistics', 'ShipFast', '2024-09-01', 'c/2', 'Acme Example transitioned its logistics vendor to ShipFast.'),
      row(9, 'vendor:payroll', 'Gusto', '2023-01-01', 'c/1', 'Acme Example uses Gusto as its payroll vendor.'),
    ]);
    expect(ends.get(1)?.toISOString().slice(0, 10)).toBe('2024-06-01');
    expect(ends.has(2)).toBe(false);
    expect(ends.get(3)?.toISOString().slice(0, 10)).toBe('2024-07-01');
    expect(ends.has(4)).toBe(false);
    expect(ends.get(5)?.toISOString().slice(0, 10)).toBe('2025-02-01');
    expect(ends.has(6)).toBe(false);
    expect(ends.get(7)?.toISOString().slice(0, 10)).toBe('2024-09-01');
    expect(ends.has(8)).toBe(false);
    expect(ends.has(9)).toBe(false);
  });

  test('slotHistoryDimension and isTemporalHistoryQuery recognize HQ, lead/ops_lead, and vendor without firing on present-tense queries', () => {
    const AS_OF = '2026-12-01';
    expect(slotHistoryDimension("How has Acme Example's HQ changed over time?", AS_OF)).toBe('location');
    expect(slotHistoryDimension("Where was Acme Example's headquarters in Q1 2024?", AS_OF)).toBe('location');
    expect(slotHistoryDimension("Who has been Acme Example's ops lead over time?", AS_OF)).toBe('lead');
    expect(slotHistoryDimension("Who was the operations lead at Acme Example in Q1 2025?", AS_OF)).toBe('lead');
    expect(slotHistoryDimension("Who was Acme Example's team lead before 2025?", AS_OF)).toBe('lead');
    expect(slotHistoryDimension("Who led Project Apollo before 2025?", AS_OF)).toBe('lead');
    expect(slotHistoryDimension("What vendors has Acme Example used over time?", AS_OF)).toBe('vendor');
    expect(slotHistoryDimension("Who was Acme Example's logistics vendor in Q1 2024?", AS_OF)).toBe('vendor');
    expect(slotHistoryDimension("Every cloud supplier Acme Example has used", AS_OF)).toBe('vendor');

    // Present-tense & current-value queries must NOT fire history
    expect(slotHistoryDimension("Where is Acme Example's headquarters?", AS_OF)).toBeNull();
    expect(isTemporalHistoryQuery("Where is Acme Example's headquarters?", AS_OF)).toBe(false);
    expect(slotHistoryDimension("Where is Acme Example's HQ now?", AS_OF)).toBeNull();
    expect(isTemporalHistoryQuery("Where is Acme Example's HQ now?", AS_OF)).toBe(false);
    expect(slotHistoryDimension("Who is Acme Example's current ops lead?", AS_OF)).toBeNull();
    expect(isTemporalHistoryQuery("Who is Acme Example's current ops lead?", AS_OF)).toBe(false);
    expect(slotHistoryDimension("Who are Acme Example's leads?", AS_OF)).toBeNull();
    expect(isTemporalHistoryQuery("Who are Acme Example's leads?", AS_OF)).toBe(false);
    expect(slotHistoryDimension("Who are Acme Example's vendors?", AS_OF)).toBeNull();
    expect(isTemporalHistoryQuery("Who are Acme Example's vendors?", AS_OF)).toBe(false);
    // Causation ("led to"), "lead time", and plural CRM "sales leads" must NOT match the lead slot
    expect(slotHistoryDimension("What led to Acme Example's 2024 outage?", AS_OF)).toBeNull();
    expect(slotHistoryDimension("How has Acme Example's lead time changed over time?", AS_OF)).toBeNull();
    expect(slotHistoryDimension("How did Acme Example sales leads change over time?", AS_OF)).toBeNull();
    expect(slotHistoryDimension("Who was Acme Example's sales lead in 2024?", AS_OF)).toBe('lead');
  });

  test('GST-4871 DIMENSION_CUES matches run/ran/running operations, plural who have led/run, and supplied/supplies without S1 false positives', () => {
    const AS_OF = '2026-12-01';
    expect(slotHistoryDimension('Who has run operations at Acme Example over time?', AS_OF)).toBe('lead');
    expect(slotHistoryDimension('Who ran operations for Acme Example before 2025?', AS_OF)).toBe('lead');
    expect(slotHistoryDimension('Which executives were running operations of Acme Example over time?', AS_OF)).toBe('lead');
    expect(slotHistoryDimension('Who have led Project Apollo over time?', AS_OF)).toBe('lead');
    expect(slotHistoryDimension('Who has run Project Apollo over time?', AS_OF)).toBe('lead');
    expect(slotHistoryDimension('Who have run Project Apollo over time?', AS_OF)).toBe('lead');
    expect(slotHistoryDimension('Who ran Project Apollo before 2025?', AS_OF)).toBe('lead');
    expect(slotHistoryDimension('Who has ever led Project Apollo?', AS_OF)).toBe('lead');
    expect(slotHistoryDimension('Who has overseen operations at Acme Example over time?', AS_OF)).toBe('lead');
    expect(slotHistoryDimension('Who has supplied Project Apollo over time?', AS_OF)).toBe('vendor');
    expect(slotHistoryDimension('Who have supplied Acme Example over time?', AS_OF)).toBe('vendor');
    expect(slotHistoryDimension('Which firms supplied Acme Example before 2025?', AS_OF)).toBe('vendor');
    expect(slotHistoryDimension('Every partner that supplies Acme Example over time', AS_OF)).toBe('vendor');
    expect(slotHistoryDimension('Where did Acme Example relocate in 2024?', AS_OF)).toBe('location');
    expect(slotHistoryDimension('What has Alice Example worked as over time?', AS_OF)).toBe('role');

    // Non-temporal S1, current-value, and unrelated verb/noun phrasings must NOT fire
    expect(slotHistoryDimension('Who runs operations at Acme Example?', AS_OF)).toBeNull();
    expect(isTemporalHistoryQuery('Who runs operations at Acme Example?', AS_OF)).toBe(false);
    expect(slotHistoryDimension('Who runs Project Apollo?', AS_OF)).toBeNull();
    expect(isTemporalHistoryQuery('Who runs Project Apollo?', AS_OF)).toBe(false);
    expect(slotHistoryDimension('Who leads Project Apollo?', AS_OF)).toBeNull();
    expect(isTemporalHistoryQuery('Who leads Project Apollo?', AS_OF)).toBe(false);
    expect(slotHistoryDimension('Who supplies Project Apollo?', AS_OF)).toBeNull();
    expect(isTemporalHistoryQuery('Who supplies Project Apollo?', AS_OF)).toBe(false);
    expect(slotHistoryDimension('Who currently runs operations at Acme Example?', AS_OF)).toBeNull();
    expect(slotHistoryDimension('Who runs operations at Acme Example now?', AS_OF)).toBeNull();
    expect(slotHistoryDimension('Who ran into outages at Acme Example in 2024?', AS_OF)).toBeNull();
    expect(slotHistoryDimension('Who ran out of runway at Acme Example in 2024?', AS_OF)).toBeNull();
    expect(slotHistoryDimension('Who has run the tests for Beacon Example over time?', AS_OF)).toBeNull();
    expect(slotHistoryDimension('Who ran engineering tests at Acme Example in 2024?', AS_OF)).toBeNull();
    expect(slotHistoryDimension('Who ran product design tests at Acme Example in 2024?', AS_OF)).toBeNull();
    expect(slotHistoryDimension('Who ran engineering unit regression tests at Acme Example in 2024?', AS_OF)).toBeNull();
    expect(slotHistoryDimension('Who ran the marathon at Beacon Example before 2020?', AS_OF)).toBeNull();
    expect(slotHistoryDimension('Who was heading to Austin before 2024?', AS_OF)).toBeNull();
    expect(slotHistoryDimension("How long did Acme Example's benchmark run in 2024?", AS_OF)).toBeNull();
    expect(slotHistoryDimension('How has Acme Example run operations over time?', AS_OF)).toBeNull();
    expect(slotHistoryDimension('What supplies did Acme Example buy in 2024?', AS_OF)).toBeNull();
    expect(slotHistoryDimension("How have Acme Example's supplies changed over time?", AS_OF)).toBeNull();
    expect(slotHistoryDimension("How has Acme Example's office supplies budget changed over time?", AS_OF)).toBe('budget');
  });

  test('GST-4871 CHANGE_CUE matches natural role transitions and explicit corrections while keeping static biography open', () => {
    const positives = [
      'Dana Example took on the operations lead role at Acme Example.',
      'Eli Example stepped into the VP of Engineering role at Acme Example.',
      'Alice Example started a new job at Beta Example.',
      'Alice Example started her new role as Principal Engineer.',
      'Alice Example started the operations lead role at Acme Example.',
      "Scratch the earlier location — Acme Example's headquarters is in Denver.",
      'Actually, scratch FreightCo; Acme Example uses ShipFast.',
      'Actually, scratch that; Acme Example uses ShipFast.',
      'Actually, scratch the previous vendor — Acme Example uses ShipFast.',
      'We tried FreightCo; scratch that, Acme Example uses ShipFast.',
      'Alice Example does not live in Austin. In fact, she lives in Denver.',
      'Acme Example is not headquartered in Austin, but in Zurich.',
      'Alice Example is not the CEO, but the CTO.',
      'The CEO is not Bob Example, but rather Alice Example.',
      'Acme Example chose ShipFast instead of FreightCo.',
      'Acme Example adopted ShipFast rather than FreightCo.',
      'Alice Example is now based in Lisbon rather than Berlin.',
      'Alice Example is now the CTO at Acme Example.',
      "Correction: Acme Example's headquarters is in Zurich.",
      "Acme Example's headquarters was corrected to Zurich.",
    ];
    for (const fact of positives) {
      expect(CHANGE_CUE.test(fact)).toBe(true);
    }

    const negatives = [
      'Alice Example lives in Denver.',
      'Alice Example works at Beta Example as a software engineer.',
      'Alice Example holds the operations lead role at Acme Example.',
      'Acme Example built its scheduler from scratch in Denver.',
      'Alice Example built the parser from  scratch.',
      'Alice Example keeps notes on a scratch pad in Austin.',
      'Alice Example also works at Scratch Labs.',
      'Scratch Studio is headquartered in Denver.',
      'Scratch Studio — founded in 2020 — is headquartered in Denver.',
      'Scratch Games — a small studio — is headquartered in Denver.',
      'Actually, Scratch Studio is headquartered in Denver.',
      'Actually, Scratch supports Linux; Acme Example is headquartered in Denver.',
      'Acme Example built a scheduler from scratch that runs in Denver.',
      'Alice Example works at Acme Example, which is not a bank, but a tech firm.',
      'Scratch is the coding platform the school uses.',
      'The school uses Scratch to teach kids.',
      'The phone ships with an anti-scratch coating.',
      'Alice Example works at Beta Example, which is not public, but profitable.',
      'Bob Example is not here, but Alice Example is.',
      'Alice Example started looking for a job.',
      'Alice Example took on more responsibility in her role.',
      'Alice Example is not just the CEO, but also the chair.',
      'In fact, Alice Example has always lived in Denver.',
      'Actually, Alice Example has always lived in Denver.',
      'Not sure, but Alice Example lives in Berlin.',
      'Alice Example does not travel much, but in Berlin she leads the platform team.',
      'The plan is not final, but the team expects approval soon.',
      'Alice Example started the job search in March.',
      'Acme Example is now hiring engineers.',
      'Alice Example has a job at Beta Example.',
      'Alice Example is not interested in relocating to Denver.',
      'Alice Example gave the correct answer during the review.',
      'Alice Example took on a difficult benchmark challenge.',
      'Alice Example is not only an engineer, but also a mentor.',
      'Alice Example prefers Python rather than Go.',
      'Acme Example is not a big company, but it is profitable.',
      'Alice Example is the CTO; in fact she cofounded Acme Example.',
      'Acme Example uses tabs instead of spaces in Go code.',
      'Alice Example made a correction to the doc.',
    ];
    for (const fact of negatives) {
      expect(CHANGE_CUE.test(fact)).toBe(false);
    }

    const row = (id: number, dim: string, val: string, from: string, slug: string, fact: string): SlotRow => ({
      id, source_id: 's', entity_slug: 'companies/acme-example', dimension: dim, value_hash: valueHash(val),
      valid_from: from + 'T00:00:00Z', source_markdown_slug: slug, fact,
    });
    const ends = deriveSlotEnds([
      row(1, 'lead:ops', 'Dana Example', '2023-01-01', 'c/1', 'Dana Example is the operations lead at Acme Example.'),
      row(2, 'lead:ops', 'Eli Example', '2024-03-01', 'c/2', 'Eli Example took on the operations lead role at Acme Example.'),
      row(3, 'employer', 'Acme Example', '2023-01-01', 'c/1', 'Alice Example works at Acme Example.'),
      row(4, 'employer', 'Beta Example', '2024-05-01', 'c/2', 'Alice Example started a new job at Beta Example.'),
      row(5, 'location', 'Austin', '2023-01-01', 'c/1', 'Acme Example is headquartered in Austin.'),
      row(6, 'location', 'Denver', '2024-06-01', 'c/2', 'Scratch that — Acme Example is headquartered in Denver.'),
      row(7, 'location', 'Zurich', '2025-01-01', 'c/3', 'Acme Example is not in Denver. In fact, its HQ is in Zurich.'),
      row(8, 'role', 'Engineer', '2023-01-01', 'c/1', 'Alice Example works as an Engineer.'),
      row(9, 'role', 'Architect', '2024-02-01', 'c/2', 'Alice Example built the platform from scratch as an Architect.'),
      row(10, 'vendor:cloud', 'NimbusCloud', '2023-01-01', 'c/1', 'Acme Example uses NimbusCloud for production hosting.'),
      row(11, 'vendor:cloud', 'StratusCloud', '2024-04-01', 'c/2', 'Acme Example prefers StratusCloud rather than legacy hosting for analytics.'),
      row(12, 'location', 'Boston', '2025-06-01', 'c/4', 'Actually, Scratch Studio is headquartered in Denver.'),
    ]);
    expect(ends.get(1)?.toISOString().slice(0, 10)).toBe('2024-03-01');
    expect(ends.get(3)?.toISOString().slice(0, 10)).toBe('2024-05-01');
    expect(ends.get(5)?.toISOString().slice(0, 10)).toBe('2024-06-01');
    expect(ends.get(6)?.toISOString().slice(0, 10)).toBe('2025-01-01');
    expect(ends.has(7)).toBe(false);
    expect(ends.has(8)).toBe(false);
    expect(ends.has(10)).toBe(false);

    const staticClaim = textClaims('Alice Example is based in Denver; in fact she cofounded Acme Example.', ['Alice Example']);
    expect(staticClaim.some(c => c.value === 'denver')).toBe(true);
    expect(staticClaim.every(c => !c.change_cue)).toBe(true);
    const correctedClaim = textClaims('Correction: Alice Example is based in Lisbon.', ['Alice Example']);
    expect(correctedClaim.some(c => c.value === 'lisbon' && c.change_cue)).toBe(true);
  });

  test('isFactEntityPage honors explicit document types and rejects nested docs under new entity dirs', () => {
    expect(isFactEntityPage('teams/atlas-example/weekly-sync', 'meeting')).toBe(false);
    expect(isFactEntityPage('teams/atlas-example/weekly-sync', 'note')).toBe(false);
    expect(isFactEntityPage('teams/atlas-example/weekly-sync', null)).toBe(false);
    expect(isFactEntityPage('projects/example/status-notes', 'note')).toBe(false);
    expect(isFactEntityPage('projects/atlas-example/standup', 'meeting')).toBe(false);
    expect(isFactEntityPage('companies/acme-example', 'note')).toBe(true);
    expect(isFactEntityPage('notes/random-note', 'note')).toBe(false);
    expect(isFactEntityPage('teams/atlas-example', 'team')).toBe(true);
    expect(isFactEntityPage('teams/atlas-example', 'note')).toBe(true);
    expect(isFactEntityPage('teams/atlas-example', null)).toBe(true);
    expect(isFactEntityPage('products/atlas-product', 'product')).toBe(true);
    expect(isFactEntityPage('vendors/freightco', 'vendor')).toBe(true);
    expect(isFactEntityPage('hosts/hive', 'host')).toBe(true);
    expect(isFactEntityPage('hosts/hive', null)).toBe(true);
  });

  test('GST-4949 CHANGE_CUE closes verbatim self-corrections (Scratch <VAL>, that was my mistake;) with zero false positives', () => {
    const positives = [
      'Scratch $78,000, that was my mistake; Alice Example earns $92,000.',
      'Scratch $1.5M, that was my mistake; Acme Example budget is $2.1M.',
      'Scratch Denver, that was my mistake; Alice Example lives in Lisbon.',
      'Scratch Northgate Cloud Services, that was my mistake; Acme Example uses ShipFast.',
      'Scratch VP of Engineering, that was my mistake; Alice Example is CTO.',
      'Scratch St. Louis, that was my mistake; Alice Example lives in Portland.',
      'Scratch Acme Inc., that was my mistake; Alice Example works at Beta Example.',
      'Scratch FreightCo — my mistake; Acme Example uses ShipFast.',
      'Wait, scratch $78,000, I misspoke; Alice Example earns $92,000.',
      'Scratch Portland, that was wrong; Alice Example lives in Seattle.',
      'Actually, scratch $78,000; Alice Example earns $92,000.',
      'Actually, scratch Northgate Cloud Services; Acme Example uses ShipFast.',
      'Actually, scratch VP of Engineering; Alice Example is CTO.',
    ];
    for (const fact of positives) {
      expect(CHANGE_CUE.test(fact)).toBe(true);
    }

    const negatives = [
      'Alice Example built the scheduler from scratch, that was my mistake.',
      'Alice Example built it from scratch in Denver, that was my mistake.',
      'Scratch Studio failed. Wait, that was my mistake.',
      'Scratch Studio is headquartered in Denver.',
      'Actually, Scratch supports Linux; Acme Example is headquartered in Denver.',
      'Actually, scratch pads cost $5; Alice Example lives in Denver.',
      'Alice Example works at Scratch Labs, that was my mistake.',
      'Alice Example works at Beta Example and earns $92,000.',
      'Alice Example made a mistake in the draft report.',
    ];
    for (const fact of negatives) {
      expect(CHANGE_CUE.test(fact)).toBe(false);
    }

    const row = (id: number, dim: string, val: string, from: string, slug: string, fact: string): SlotRow => ({
      id, source_id: 's', entity_slug: 'people/alice-example', dimension: dim, value_hash: valueHash(val),
      valid_from: from + 'T00:00:00Z', source_markdown_slug: slug, fact,
    });
    const ends = deriveSlotEnds([
      row(1, 'compensation', '$78,000', '2026-01-10', 'c/1', 'Alice Example earns $78,000.'),
      row(2, 'compensation', '$92,000', '2026-02-15', 'c/2', 'Scratch $78,000, that was my mistake; Alice Example earns $92,000.'),
      row(3, 'employer', 'Northgate Cloud Services', '2026-01-10', 'c/1', 'Alice Example works at Northgate Cloud Services.'),
      row(4, 'employer', 'Meridian Labs', '2026-03-01', 'c/3', 'Scratch Northgate Cloud Services, that was my mistake; Alice Example works at Meridian Labs.'),
      row(5, 'location', 'Austin', '2026-01-10', 'c/1', 'Alice Example lives in Austin.'),
      row(6, 'location', 'Denver', '2026-04-01', 'c/4', 'Scratch Studio failed. Wait, that was my mistake.'),
    ]);
    expect(ends.get(1)?.toISOString().slice(0, 10)).toBe('2026-02-15');
    expect(ends.has(2)).toBe(false);
    expect(ends.get(3)?.toISOString().slice(0, 10)).toBe('2026-03-01');
    expect(ends.has(4)).toBe(false);
    expect(ends.has(5)).toBe(false);
  });

  test('GST-4949 DIMENSION_CUES matches as-of/as-known employer work queries and epistemic who-led/running clauses without false positives', () => {
    const AS_OF = '2026-12-01';
    // Employer: "Where did <Person> work on <Date>?" and epistemic "where had I been told <Person> worked?"
    expect(slotHistoryDimension('Where did Alice Example work on 2026-06-15?', AS_OF)).toBe('employer');
    expect(slotHistoryDimension('Where did Alice Example work on June 15, 2026?', AS_OF)).toBe('employer');
    expect(slotHistoryDimension('On 2026-06-15, where had I been told Alice Example worked?', AS_OF)).toBe('employer');
    expect(slotHistoryDimension('On June 15, 2026, where had I been told Alice Example worked?', AS_OF)).toBe('employer');
    expect(slotHistoryDimension('As of 2026-06-15, where did I think Alice Example was working?', AS_OF)).toBe('employer');
    expect(slotHistoryDimension('Where was Alice Example employed on 2026-06-15?', AS_OF)).toBe('employer');

    // Employer negative guards: present tense, possessive/noun "work", phrasal "work out"
    expect(slotHistoryDimension('Where does Alice Example work?', AS_OF)).toBeNull();
    expect(isTemporalHistoryQuery('Where does Alice Example work?', AS_OF)).toBe(false);
    expect(slotHistoryDimension('Where does Alice Example work now?', AS_OF)).toBeNull();
    expect(slotHistoryDimension("Where was Alice Example's work published in 2024?", AS_OF)).toBeNull();
    expect(slotHistoryDimension('Where did the work take place in 2024?', AS_OF)).toBeNull();
    expect(slotHistoryDimension('Where did Alice Example work out in 2024?', AS_OF)).toBeNull();
    expect(slotHistoryDimension('Where did Alice Example work from in 2021?', AS_OF)).toBe('location');
    expect(slotHistoryDimensions('Where was the remote work policy stored in 2024?', AS_OF)).not.toContain('employer');

    // Lead: epistemic clauses breaking "who ... led" / "who ... running"
    expect(slotHistoryDimension('On 2026-06-15, who had I been told led Project Apollo?', AS_OF)).toBe('lead');
    expect(slotHistoryDimension('On June 15, 2026, who had I been told led Project Apollo?', AS_OF)).toBe('lead');
    expect(slotHistoryDimension('As of 2026-06-15, who did I think was running Project Apollo?', AS_OF)).toBe('lead');
    expect(slotHistoryDimension('As of June 15, 2026, who did I think was running Project Apollo?', AS_OF)).toBe('lead');
    expect(slotHistoryDimension('Who did I think was running Project Apollo on 2026-06-15?', AS_OF)).toBe('lead');
    expect(slotHistoryDimension('On 2026-06-15, who was I told was leading Project Apollo?', AS_OF)).toBe('lead');
    expect(slotHistoryDimension('As of 2026-06-15, who had I been told ran Project Apollo?', AS_OF)).toBe('lead');
    expect(slotHistoryDimension('On 2026-06-15, who did my notes say led Project Apollo?', AS_OF)).toBe('lead');
    expect(slotHistoryDimension('On 2026-06-15, who was believed to be running Project Apollo?', AS_OF)).toBe('lead');
    expect(slotHistoryDimension('On 2026-06-15, who had I been told is running Project Apollo?', AS_OF)).toBe('lead');

    // Lead epistemic negative guards
    expect(slotHistoryDimension('Who do I think runs Project Apollo?', AS_OF)).toBeNull();
    expect(isTemporalHistoryQuery('Who do I think runs Project Apollo?', AS_OF)).toBe(false);
    expect(slotHistoryDimension('Who do I think is running Project Apollo now?', AS_OF)).toBeNull();
    expect(slotHistoryDimension('On 2026-06-15, who did I think was running tests on Project Apollo?', AS_OF)).toBeNull();
    expect(slotHistoryDimension('On 2026-06-15, who did I think was heading to Denver?', AS_OF)).toBeNull();
    expect(slotHistoryDimensions('On 2026-06-15, who was led to believe Acme Example moved?', AS_OF)).not.toContain('lead');
    expect(slotHistoryDimension('What did I think led to the 2024 outage?', AS_OF)).toBeNull();
  });

  test('GST-4949 LIST_CUE ignores passive event venue "being held" while preserving historical stint "held"', () => {
    const AS_OF = '2026-12-01';
    expect(isTemporalHistoryQuery('Where is the Acme Example team offsite being held?', AS_OF)).toBe(false);
    expect(isTemporalHistoryQuery('Where will the Acme Example team offsite be held?', AS_OF)).toBe(false);
    expect(isTemporalHistoryQuery('When is the Acme Example board meeting being held?', AS_OF)).toBe(false);
    expect(isTemporalHistoryQuery('Where is the Acme Example team offsite held?', AS_OF)).toBe(false);
    expect(isTemporalHistoryQuery('What held up the Acme Example release?', AS_OF)).toBe(false);

    // Legitimate historical stint "held" and list cues still fire
    expect(isTemporalHistoryQuery('What roles has Alice Example held?', AS_OF)).toBe(true);
    expect(slotHistoryDimension('What roles has Alice Example held?', AS_OF)).toBe('role');
    expect(isTemporalHistoryQuery('Which titles were held by Alice Example?', AS_OF)).toBe(true);
    expect(slotHistoryDimension('List every position Alice Example held.', AS_OF)).toBe('role');
    expect(isTemporalHistoryQuery('List the cities Alice Example lived in, oldest first.', AS_OF)).toBe(true);
    // Red-team regression guards: "held on the board" and "held over her career" remain historical stints, while "held onto" stays vetoed
    expect(isTemporalHistoryQuery('Which position has Alice Example held on the board?', AS_OF)).toBe(true);
    expect(slotHistoryDimensions('Which position has Alice Example held on the board?', AS_OF)).toContain('role');
    expect(isTemporalHistoryQuery('Which role has Alice Example held over her career?', AS_OF)).toBe(true);
    expect(slotHistoryDimension('Which role has Alice Example held over her career?', AS_OF)).toBe('role');
    expect(isTemporalHistoryQuery('What has Alice Example held onto?', AS_OF)).toBe(false);
  });

  test('GST-5061 DIMENSION_CUES guards idiomatic work-as phrases and present-tense deal renewal queries', () => {
    const AS_OF = '2026-12-01';
    expect(slotHistoryDimension('What did Maya Example work as on August 1, 2025?', AS_OF)).toBe('role');
    expect(slotHistoryDimension('What did Maya Example work as before 2025?', AS_OF)).toBe('role');
    expect(slotHistoryDimension('What was Maya Example working as before the reorg?', AS_OF)).toBe('role');
    expect(slotHistoryDimension('Did Project Heron work as expected in 2025?', AS_OF)).toBeNull();
    expect(slotHistoryDimension('Was the integration working as intended in 2025?', AS_OF)).toBeNull();
    expect(slotHistoryDimension('Who led Project Heron on August 1, 2025?', AS_OF)).toBe('lead');
    expect(isTemporalHistoryQuery('As of August 1, 2025, what did I think the Cinder Deal renewed for each year?', AS_OF)).toBe(true);
    expect(isTemporalHistoryQuery('What does the Cinder Deal renew for each year?', AS_OF)).toBe(false);
    expect(isTemporalHistoryQuery('How much does the Cinder Deal cost now?', AS_OF)).toBe(false);
  });
});

for (const backend of testBackends()) {
  describe(backend, () => {
    let engine: BrainEngine;
    let sourceId: string;
    let close: (() => Promise<void>) | undefined;
    let dispose: (() => Promise<void>) | undefined;

    beforeAll(async () => {
      if (backend === 'postgres') {
        const template = await persistencePostgresTemplate(requirePostgresTestDatabase());
        const c = await template.clone();
        engine = c.engine; close = c.close; dispose = template.dispose;
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
      }
      await engine.setConfig('facts.extraction_enabled', 'true');
      await engine.setConfig('facts.default_visibility', 'world');
      await engine.setConfig('conversation_parser.llm_fallback_enabled', 'false');
      sourceId = await newSource(engine);

      await putPage(engine, sourceId, 'people/alice-example', page('person', 'Alice Example', 'Engineer.'));
      await putPage(engine, sourceId, 'people/erin-private', page('person', 'Erin Private', 'Private profile.', 'visibility: private\n'));
      await putPage(engine, sourceId, 'companies/acme-example', page('company', 'Acme Example', 'Logistics software company.'));
      await putPage(engine, sourceId, 'projects/project-apollo', page('project', 'Project Apollo', 'Core platform project.'));
      await putPage(engine, sourceId, 'teams/platform-team', page('team', 'Platform Team', 'Core infrastructure team.'));
      await putPage(engine, sourceId, 'orgs/northstar-org', page('organization', 'Northstar Org', 'Industry consortium.'));
      await putPage(engine, sourceId, 'products/atlas-product', page('product', 'Atlas Product', 'Analytics product.'));
      await putPage(engine, sourceId, 'notes/random-note', page('note', 'Random Note', 'Not an entity page.'));
      await putPage(engine, sourceId, 'projects/derived-secret', page('project', 'Derived Secret Project', 'Derived from a private page.', 'derived_from:\n  - people/erin-private\n'));
      await putPage(engine, sourceId, 'teams/platform-team/weekly-sync', page('meeting', 'Platform Weekly Sync', 'Weekly sync notes.'));
    }, 60_000);

    afterAll(async () => {
      __setChatTransportForTests(null);
      resetGateway();
      if (close) await close();
      else await engine.disconnect();
      if (dispose) await dispose();
    });

    afterEach(() => {
      __setChatTransportForTests(null);
      resetGateway();
    });

    test('tagSlots batches person, company, project, team, and unbacked entities with types in one call while skipping notes and world-on-private', async () => {
      const seen: ChatOpts[] = [];
      __setChatTransportForTests(async opts => {
        seen.push(opts);
        return reply(JSON.stringify({
          slots: [
            { i: 1, dimension: 'compensation', value: '$210,000' },
            { i: 2, dimension: 'location', value: 'Denver' },
            { i: 3, dimension: 'lead', scope: 'operations', value: 'Eli Example' },
            { i: 4, dimension: 'vendor', scope: 'logistics', value: 'ShipFast' },
            { i: 5, dimension: 'status', value: 'GA' },
            { i: 6, dimension: 'budget', value: '$400k' },
            { i: 7, dimension: 'plan', value: 'Enterprise' },
          ],
        }));
      });

      const rows = [
        { fact: 'Alice Example salary increased to $210,000.', kind: 'fact', entity_slug: 'people/alice-example', visibility: 'world' },
        { fact: 'Acme Example relocated its headquarters to Denver.', kind: 'fact', entity_slug: 'companies/acme-example', visibility: 'world' },
        { fact: 'Eli Example took over as operations lead at Acme Example.', kind: 'fact', entity_slug: 'companies/acme-example', visibility: 'world' },
        { fact: 'Acme Example switched its logistics vendor to ShipFast.', kind: 'fact', entity_slug: 'companies/acme-example', visibility: 'world' },
        { fact: 'Project Apollo reached GA status.', kind: 'event', entity_slug: 'projects/project-apollo', visibility: 'world' },
        { fact: 'Platform Team budget increased to $400k.', kind: 'fact', entity_slug: 'teams/platform-team', visibility: 'world' },
        { fact: 'Beta Labs upgraded to the Enterprise plan.', kind: 'fact', entity_slug: 'beta-labs', visibility: 'world' },
        // Excluded: note page (not an entity)
        { fact: 'Random Note status changed to Draft.', kind: 'fact', entity_slug: 'notes/random-note', visibility: 'world' },
        // Excluded: world fact pointing to a private page
        { fact: 'Erin Private moved to Oslo.', kind: 'fact', entity_slug: 'people/erin-private', visibility: 'world' },
      ];
      const unbacked = new Map<number, string>([[6, 'Beta Labs']]);
      const out = await tagSlots(engine, sourceId, rows, [true, true, true, true, true, true, false, true, true], undefined, unbacked);

      expect(out.called).toBe(true);
      expect(out.failed).toBe(false);
      expect(seen).toHaveLength(1);
      expect(seen[0]!.system).toBe(SLOT_TAG_SYSTEM);
      const promptText = String(seen[0]!.messages[0]!.content);
      expect(promptText).toContain('1. [Alice Example (person)]');
      expect(promptText).toContain('2. [Acme Example (company)]');
      expect(promptText).toContain('5. [Project Apollo (project)]');
      expect(promptText).toContain('6. [Platform Team (team)]');
      expect(promptText).toContain('7. [Beta Labs]');
      expect(promptText).not.toContain('Random Note');
      expect(promptText).not.toContain('Erin Private');

      expect(out.rows[0]).toMatchObject({ dimension: 'compensation', value: '$210,000' });
      expect(out.rows[1]).toMatchObject({ dimension: 'location', value: 'Denver' });
      expect(out.rows[2]).toMatchObject({ dimension: 'lead:ops', value: 'Eli Example' });
      expect(out.rows[3]).toMatchObject({ dimension: 'vendor:logistics', value: 'ShipFast' });
      expect(out.rows[4]).toMatchObject({ dimension: 'status', value: 'GA' });
      expect(out.rows[5]).toMatchObject({ dimension: 'budget', value: '$400k' });
      expect(out.rows[6]).toMatchObject({ dimension: 'plan', value: 'Enterprise' });
      expect((out.rows[7] as { dimension?: string }).dimension).toBeUndefined();
      expect((out.rows[8] as { dimension?: string }).dimension).toBeUndefined();
    });

    test('tagSlots accepts all 10 base SLOT_DIMENSIONS across person/org/product/private-on-private and honors SLOT_TAG_MAX_FACTS', async () => {
      const seen: ChatOpts[] = [];
      __setChatTransportForTests(async opts => {
        seen.push(opts);
        return reply(JSON.stringify({
          slots: [
            { i: 1, dimension: 'location', value: 'Oslo' },
            { i: 2, dimension: 'employer', value: 'Acme Example' },
            { i: 3, dimension: 'role', value: 'Staff Engineer' },
            { i: 4, dimension: 'team', value: 'Platform' },
            { i: 5, dimension: 'manager', value: 'Dana Example' },
            { i: 6, dimension: 'compensation', value: '$240,000' },
            { i: 7, dimension: 'status', value: 'Active' },
            { i: 8, dimension: 'plan', value: 'Enterprise' },
            { i: 9, dimension: 'valuation', value: '$500M' },
            { i: 10, dimension: 'budget', value: '$1M' },
          ],
        }));
      });

      const rows = [
        // Private fact targeting a private page IS eligible for owner extraction
        { fact: 'Erin Private moved to Oslo.', kind: 'event', entity_slug: 'people/erin-private', visibility: 'private' },
        { fact: 'Alice Example joined Acme Example.', kind: 'event', entity_slug: 'people/alice-example', visibility: 'world' },
        { fact: 'Alice Example became Staff Engineer.', kind: 'event', entity_slug: 'people/alice-example', visibility: 'world' },
        { fact: 'Alice Example switched to the Platform team.', kind: 'event', entity_slug: 'people/alice-example', visibility: 'world' },
        { fact: 'Alice Example now reports to Dana Example.', kind: 'fact', entity_slug: 'people/alice-example', visibility: 'world' },
        { fact: 'Alice Example salary raised to $240,000.', kind: 'event', entity_slug: 'people/alice-example', visibility: 'world' },
        { fact: 'Atlas Product entered Active status.', kind: 'event', entity_slug: 'products/atlas-product', visibility: 'world' },
        { fact: 'Northstar Org upgraded to Enterprise plan.', kind: 'event', entity_slug: 'orgs/northstar-org', visibility: 'world' },
        { fact: 'Acme Example valuation reached $500M.', kind: 'event', entity_slug: 'companies/acme-example', visibility: 'world' },
        { fact: 'Northstar Org annual budget is $1M.', kind: 'fact', entity_slug: 'orgs/northstar-org', visibility: 'world' },
        // 11th eligible fact must be clipped by SLOT_TAG_MAX_FACTS (10)
        { fact: 'Acme Example switched vendor to ShipFast.', kind: 'event', entity_slug: 'companies/acme-example', visibility: 'world' },
      ];
      const out = await tagSlots(engine, sourceId, rows, rows.map(() => true));
      expect(out.called).toBe(true);
      expect(out.failed).toBe(false);
      expect(seen).toHaveLength(1);
      const sentLines = String(seen[0]!.messages[0]!.content).split('\n');
      expect(sentLines).toHaveLength(10);
      expect(sentLines[0]).toContain('[Erin Private (person)]');
      expect(sentLines[6]).toContain('[Atlas Product (product)]');
      expect(sentLines[7]).toContain('[Northstar Org (organization)]');
      expect(out.rows.slice(0, 10).map(r => (r as { dimension?: string }).dimension)).toEqual([
        'location', 'employer', 'role', 'team', 'manager', 'compensation', 'status', 'plan', 'valuation', 'budget',
      ]);
      expect((out.rows[10] as { dimension?: string }).dimension).toBeUndefined();
    });

    test('end-to-end extraction, readSlotHistory, point-in-time queries, and applySlotEnds across non-person entities and scoped predicates', async () => {
      const convoBody = (date: string, text: string) => [
        '---',
        `title: Ops Sync ${date}`,
        'type: conversation',
        `date: ${date}`,
        '---',
        `**user** (${date} 9:00 AM): ${text}`,
        `**assistant** (${date} 9:01 AM): Noted.`,
      ].join('\n');

      await putPage(engine, sourceId, 'conversations/2024-01-15/ops-q1', convoBody('2024-01-15', 'Baseline company state.'));
      await putPage(engine, sourceId, 'conversations/2025-02-10/ops-q1-25', convoBody('2025-02-10', 'Q1 2025 transition update.'));
      await putPage(engine, sourceId, 'conversations/2025-09-20/ops-q3-25', convoBody('2025-09-20', 'Q3 2025 transition update.'));

      const mainMap: Record<string, Array<{ fact: string; kind: string; entity: string; valid_from?: string }>> = {
        'Baseline company state.': [
          { fact: 'Acme Example headquarters is in Austin.', kind: 'fact', entity: 'companies/acme-example', valid_from: '2024-01-15' },
          { fact: 'Dana Example is the operations lead at Acme Example.', kind: 'fact', entity: 'companies/acme-example', valid_from: '2024-01-15' },
          { fact: 'Priya Example is the engineering lead at Acme Example.', kind: 'fact', entity: 'companies/acme-example', valid_from: '2024-01-15' },
          { fact: 'Acme Example uses FreightCo as its logistics vendor.', kind: 'fact', entity: 'companies/acme-example', valid_from: '2024-01-15' },
          { fact: 'Acme Example uses Gusto as its payroll vendor.', kind: 'fact', entity: 'companies/acme-example', valid_from: '2024-01-15' },
          { fact: 'Marcus Example is the lead for Project Apollo.', kind: 'fact', entity: 'projects/project-apollo', valid_from: '2024-01-15' },
          { fact: 'Platform Team annual budget is $200k.', kind: 'fact', entity: 'teams/platform-team', valid_from: '2024-01-15' },
        ],
        'Q1 2025 transition update.': [
          { fact: 'Acme Example relocated its headquarters to Denver.', kind: 'event', entity: 'companies/acme-example', valid_from: '2025-02-10' },
          { fact: 'Eli Example took over as operations lead at Acme Example.', kind: 'event', entity: 'companies/acme-example', valid_from: '2025-02-10' },
          { fact: 'Acme Example switched its logistics vendor to ShipFast.', kind: 'event', entity: 'companies/acme-example', valid_from: '2025-02-10' },
          { fact: 'Nora Example took over as lead for Project Apollo.', kind: 'event', entity: 'projects/project-apollo', valid_from: '2025-02-10' },
          { fact: 'Platform Team increased its annual budget to $400k.', kind: 'event', entity: 'teams/platform-team', valid_from: '2025-02-10' },
        ],
        'Q3 2025 transition update.': [
          { fact: 'Acme Example moved its HQ to Zurich.', kind: 'event', entity: 'companies/acme-example', valid_from: '2025-09-20' },
          { fact: 'Fay Example succeeded Eli Example as operations lead at Acme Example.', kind: 'event', entity: 'companies/acme-example', valid_from: '2025-09-20' },
        ],
      };

      __setChatTransportForTests(async opts => {
        const content = String(opts.messages[0]?.content ?? '');
        if (opts.system === SLOT_TAG_SYSTEM) {
          const slots: Array<{ i: number; dimension: string; value: string; scope?: string }> = [];
          const lines = content.split('\n');
          lines.forEach((line, idx) => {
            const i = idx + 1;
            if (line.includes('Austin')) slots.push({ i, dimension: 'location', value: 'Austin' });
            else if (line.includes('Denver')) slots.push({ i, dimension: 'location', value: 'Denver' });
            else if (line.includes('Zurich')) slots.push({ i, dimension: 'location', value: 'Zurich' });
            else if (line.includes('Dana Example is the operations lead')) slots.push({ i, dimension: 'lead', scope: 'operations', value: 'Dana Example' });
            else if (line.includes('Eli Example took over as operations lead')) slots.push({ i, dimension: 'lead', scope: 'ops', value: 'Eli Example' });
            else if (line.includes('Fay Example succeeded')) slots.push({ i, dimension: 'lead', scope: 'ops', value: 'Fay Example' });
            else if (line.includes('Priya Example is the engineering lead')) slots.push({ i, dimension: 'lead', scope: 'engineering', value: 'Priya Example' });
            else if (line.includes('FreightCo')) slots.push({ i, dimension: 'vendor', scope: 'logistics', value: 'FreightCo' });
            else if (line.includes('ShipFast')) slots.push({ i, dimension: 'vendor', scope: 'logistics', value: 'ShipFast' });
            else if (line.includes('Gusto')) slots.push({ i, dimension: 'vendor', scope: 'payroll', value: 'Gusto' });
            else if (line.includes('Marcus Example is the lead')) slots.push({ i, dimension: 'lead', value: 'Marcus Example' });
            else if (line.includes('Nora Example took over as lead')) slots.push({ i, dimension: 'lead', value: 'Nora Example' });
            else if (line.includes('$200k')) slots.push({ i, dimension: 'budget', value: '$200k' });
            else if (line.includes('$400k')) slots.push({ i, dimension: 'budget', value: '$400k' });
          });
          return reply(JSON.stringify({ slots }));
        }
        const key = Object.keys(mainMap).find(k => content.includes(k));
        const facts = (key ? mainMap[key]! : []).map(f => ({ ...f, confidence: 1, notability: 'high' }));
        return reply(JSON.stringify({ facts }));
      });

      const spy = spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        const res = await runExtractConversationFactsCore(engine, {
          sourceId,
          slugs: ['conversations/2024-01-15/ops-q1', 'conversations/2025-02-10/ops-q1-25', 'conversations/2025-09-20/ops-q3-25'],
          sleepMs: 0,
          overrideDisabled: true,
        });
        expect(res.pages_failed).toBe(0);
        expect(res.slot_tagging_failed).toBeUndefined();
      } finally {
        spy.mockRestore();
      }

      const local = async (query: string) =>
        (await handleToolCall(engine, 'query', { query, expand: false, use_cache: false, source_id: sourceId, limit: 50, token_budget: 5500 }) as Array<{ result_type?: string; chunk_text?: string }>)
          .filter(r => r.result_type === 'fact').map(r => r.chunk_text ?? '');
      const headOf = (rows: string[], needle: string) => rows.find(r => r.includes(needle))?.split('\n')[0];

      // 1. HQ history (all 3 stints oldest-first with read-time windows)
      const hqRows = await local("How has Acme Example's headquarters changed over time?");
      expect(headOf(hqRows, 'Austin')).toBe('[observed 2024-01-15; valid 2024-01-15 to 2025-02-10]');
      expect(headOf(hqRows, 'Denver')).toBe('[observed 2025-02-10; valid 2025-02-10 to 2025-09-20]');
      expect(headOf(hqRows, 'Zurich')).toBe('[observed 2025-09-20; valid 2025-09-20 to unknown]');

      const scope = { sourceIds: [sourceId], worldOnly: false, excludePrivate: false };
      const readScope = { sourceIds: [sourceId], excludePrivate: false };

      // 2. Ops lead history: readSlotHistory isolates lead:ops from lead:engineering, and tight-cap query packs only ops stints
      const opsHistory = await readSlotHistory(engine, "Who has been Acme Example's ops lead over time?", scope, readScope, '2026-12-01');
      expect(opsHistory).not.toBeNull();
      expect(opsHistory!.rows).toHaveLength(3);
      expect(opsHistory!.rows[0]!.fact).toContain('Fay Example');
      expect(opsHistory!.rows[1]!.fact).toContain('Eli Example');
      expect(opsHistory!.rows[2]!.fact).toContain('Dana Example');

      const opsRows = await local("Who has been Acme Example's ops lead over time?");
      expect(headOf(opsRows, 'Dana Example')).toBe('[observed 2024-01-15; valid 2024-01-15 to 2025-02-10]');
      expect(headOf(opsRows, 'Eli Example')).toBe('[observed 2025-02-10; valid 2025-02-10 to 2025-09-20]');
      expect(headOf(opsRows, 'Fay Example')).toBe('[observed 2025-09-20; valid 2025-09-20 to unknown]');
      // Concurrent engineering lead is never falsely ended by ops lead transitions
      expect(headOf(opsRows, 'Priya Example')).toBe('[observed 2024-01-15; valid 2024-01-15 to unknown]');

      const opsTight = (await handleToolCall(engine, 'query', { query: "Who has been Acme Example's ops lead over time?", expand: false, use_cache: false, source_id: sourceId, limit: 3, token_budget: 5500 }) as Array<{ result_type?: string; chunk_text?: string }>)
        .filter(r => r.result_type === 'fact').map(r => r.chunk_text ?? '').join('\n');
      expect(opsTight).toContain('Dana Example');
      expect(opsTight).toContain('Eli Example');
      expect(opsTight).toContain('Fay Example');
      expect(opsTight).not.toContain('Priya Example');

      // 3. Point-in-time Q1 2025 / Q1 2024 queries (including underscore ops_lead)
      const pitOps = await readSlotHistory(engine, "Who was Acme Example's ops lead in Q1 2025?", scope, readScope, '2026-12-01');
      expect(pitOps).not.toBeNull();
      expect(pitOps!.rows[0]?.fact).toContain('Eli Example');

      const pitOpsUnderscore = await readSlotHistory(engine, "Who was Acme Example's ops_lead in Q1 2025?", scope, readScope, '2026-12-01');
      expect(pitOpsUnderscore).not.toBeNull();
      expect(pitOpsUnderscore!.rows[0]?.fact).toContain('Eli Example');

      const pitHq = await readSlotHistory(engine, "Where was Acme Example's HQ in Q1 2024?", scope, readScope, '2026-12-01');
      expect(pitHq).not.toBeNull();
      expect(pitHq!.rows[0]?.fact).toContain('Austin');

      const pitVendor = await readSlotHistory(engine, "Who was Acme Example's logistics vendor in Q1 2024?", scope, readScope, '2026-12-01');
      expect(pitVendor).not.toBeNull();
      expect(pitVendor!.rows[0]?.fact).toContain('FreightCo');

      // 4. Scoped vendor history isolates logistics from payroll, while unscoped vendor query returns all vendor families
      const logHistory = await readSlotHistory(engine, "What logistics vendors has Acme Example used over time?", scope, readScope, '2026-12-01');
      expect(logHistory).not.toBeNull();
      expect(logHistory!.rows).toHaveLength(2);
      expect(logHistory!.rows[0]!.fact).toContain('ShipFast');
      expect(logHistory!.rows[1]!.fact).toContain('FreightCo');

      const allVendorsHistory = await readSlotHistory(engine, "What vendors has Acme Example used over time?", scope, readScope, '2026-12-01');
      expect(allVendorsHistory).not.toBeNull();
      const allVendorText = allVendorsHistory!.rows.map(r => r.fact).join('\n');
      expect(allVendorText).toContain('FreightCo');
      expect(allVendorText).toContain('ShipFast');
      expect(allVendorText).toContain('Gusto');

      const logRows = await local("What logistics vendors has Acme Example used over time?");
      expect(headOf(logRows, 'FreightCo')).toBe('[observed 2024-01-15; valid 2024-01-15 to 2025-02-10]');
      expect(headOf(logRows, 'ShipFast')).toBe('[observed 2025-02-10; valid 2025-02-10 to unknown]');
      expect(headOf(logRows, 'Gusto')).toBe('[observed 2024-01-15; valid 2024-01-15 to unknown]');

      // Unslotted functional scope query (security lead) is never drowned out by unrelated lead:ops / lead:engineering rows
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from)
         VALUES ($1, 'companies/acme-example', 'Tessa Example became security lead at Acme Example.', 'event', 'cli:extract-facts', 'world', 1, '2024-05-01T00:00:00Z'::timestamptz)`,
        [sourceId],
      );
      const secHistory = await readSlotHistory(engine, "Who was Acme Example's security lead in 2024?", scope, readScope, '2026-12-01');
      expect(secHistory).not.toBeNull();
      expect(secHistory!.rows[0]?.fact).toContain('Tessa Example');
      expect(secHistory!.rows.map(r => r.fact).join('\n')).not.toContain('Dana Example');

      // Current-value queries never trigger readSlotHistory
      expect(await readSlotHistory(engine, "Where is Acme Example's HQ now?", scope, readScope, '2026-12-01')).toBeNull();
      expect(await readSlotHistory(engine, "Who is Acme Example's current ops lead?", scope, readScope, '2026-12-01')).toBeNull();

      // 5. Non-person entity types: project lead & team budget
      const projRows = await local("Who has led Project Apollo over time?");
      expect(headOf(projRows, 'Marcus Example')).toBe('[observed 2024-01-15; valid 2024-01-15 to 2025-02-10]');
      expect(headOf(projRows, 'Nora Example')).toBe('[observed 2025-02-10; valid 2025-02-10 to unknown]');

      const teamRows = await local("How has Platform Team's budget changed over time?");
      expect(headOf(teamRows, '$200k')).toBe('[observed 2024-01-15; valid 2024-01-15 to 2025-02-10]');
      expect(headOf(teamRows, '$400k')).toBe('[observed 2025-02-10; valid 2025-02-10 to unknown]');

      // 6. applySlotEnds({ activeOnly: true }) with unknown dimensions (as entity-facts/entity-card call it):
      // drops ended HQ, ops_lead, logistics vendor while preserving concurrent engineering lead and payroll vendor!
      const acmeFacts = await engine.executeRaw<{ id: number; source_id: string; entity_slug: string; fact: string; valid_until: Date | null }>(
        `SELECT id, source_id, entity_slug, fact, valid_until FROM facts
         WHERE source_id = $1 AND entity_slug = 'companies/acme-example' AND expired_at IS NULL AND fact NOT LIKE 'EXTRACTION_%' ORDER BY id`,
        [sourceId],
      );
      const activeOnly = await applySlotEnds(engine, scope, acmeFacts.map(r => ({ ...r, id: Number(r.id) })), { activeOnly: true });
      const activeText = activeOnly.map(r => r.fact).join('\n');
      expect(activeText).toContain('Zurich');
      expect(activeText).not.toContain('Austin');
      expect(activeText).not.toContain('Denver');
      expect(activeText).toContain('Fay Example');
      expect(activeText).not.toContain('Dana Example');
      expect(activeText).not.toContain('Eli Example took over');
      expect(activeText).toContain('Priya Example'); // concurrent engineering lead stays active!
      expect(activeText).toContain('ShipFast');
      expect(activeText).not.toContain('FreightCo');
      expect(activeText).toContain('Gusto'); // concurrent payroll vendor stays active!

      // 7. Remote privacy check: a private lead:ops transition never leaks to or closes stints for remote callers
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status)
         VALUES ($1, 'companies/acme-example', 'Zara Private took over as operations lead at Acme Example.', 'event', 'cli:extract-conversation-facts:v1', 'private', 1, '2026-01-01T00:00:00Z'::timestamptz, 'lead:ops', 'Zara Private', $2, 'active')`,
        [sourceId, valueHash('Zara Private')],
      );
      __resetPrivateVisibilityCacheForTests();
      const auth = { token: 't', clientId: 'gst4795-remote', scopes: ['read'], sourceId, allowedSources: [sourceId] };
      const remoteRes = await dispatchToolCall(engine, 'query', { query: "Who has been Acme Example's ops lead over time?", expand: false, use_cache: false, limit: 50, token_budget: 5500 },
        { remote: true, transport: 'stdio', sourceId, auth, config: { engine: engine.kind } as never, logger });
      const remoteText = remoteRes.content.map(c => (c as { text?: string }).text ?? '').join('\n');
      expect(remoteText).toContain('Fay Example');
      expect(remoteText).toContain('[observed 2025-09-20; valid 2025-09-20 to unknown]');
      expect(remoteText).not.toContain('Zara Private');

      // 8. Inherited derived_from privacy & nested meeting rejection in tagSlots: zero model calls for world facts
      let leakCalls = 0;
      __setChatTransportForTests(async () => {
        leakCalls++;
        return reply(JSON.stringify({ slots: [] }));
      });
      const derivedOut = await tagSlots(engine, sourceId, [
        { fact: 'Derived Secret Project reached GA status.', kind: 'fact', entity_slug: 'projects/derived-secret', visibility: 'world' },
        { fact: 'Platform Weekly Sync changed its status to paused.', kind: 'fact', entity_slug: 'teams/platform-team/weekly-sync', visibility: 'world' },
      ], [true, true]);
      expect(derivedOut.called).toBe(false);
      expect(leakCalls).toBe(0);

      // 9. Rejected flat vendor row never leaks back via unslottedPool for a scoped vendor query
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status)
         VALUES ($1, 'companies/acme-example', 'Acme Example contracted PrintWorks as its printing vendor.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-03-01T00:00:00Z'::timestamptz, 'vendor', 'PrintWorks', $2, 'active'),
                ($1, 'companies/acme-example', 'Acme Example switched its cloud vendor to NimbusCloud.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-06-01T00:00:00Z'::timestamptz, 'vendor:cloud', 'NimbusCloud', $3, 'active')`,
        [sourceId, valueHash('PrintWorks'), valueHash('NimbusCloud')],
      );
      const cloudVendors = await readSlotHistory(engine, 'Which cloud vendors did Acme Example use over time?', scope, readScope, '2026-12-01');
      expect(cloudVendors).not.toBeNull();
      const cloudText = cloudVendors!.rows.map(r => r.fact).join('\n');
      expect(cloudText).toContain('NimbusCloud');
      expect(cloudText).not.toContain('PrintWorks');

      // 10. Multiword scope alias ("people ops" -> lead:hr) does not leak trailing "ops" (lead:ops)
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status)
         VALUES ($1, 'companies/acme-example', 'Hannah Example became people ops lead at Acme Example.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-04-01T00:00:00Z'::timestamptz, 'lead:hr', 'Hannah Example', $2, 'active')`,
        [sourceId, valueHash('Hannah Example')],
      );
      const peopleOps = await readSlotHistory(engine, 'Who were the people ops leads at Acme Example over time?', scope, readScope, '2026-12-01');
      expect(peopleOps).not.toBeNull();
      const peopleOpsText = peopleOps!.rows.map(r => r.fact).join('\n');
      expect(peopleOpsText).toContain('Hannah Example');
      expect(peopleOpsText).not.toContain('Dana Example');
      expect(peopleOpsText).not.toContain('Fay Example');

      // 11. Legacy dri/owner-dimension dated facts are still returned for DRI history queries
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status)
         VALUES ($1, 'projects/project-apollo', 'Sam Example was DRI for Project Apollo.', 'fact', 'cli:extract-facts', 'world', 1, '2023-06-01T00:00:00Z'::timestamptz, 'dri', 'Sam Example', $2, 'active')`,
        [sourceId, valueHash('Sam Example')],
      );
      const driHistory = await readSlotHistory(engine, 'Who were the DRIs for Project Apollo over time?', scope, readScope, '2026-12-01');
      expect(driHistory).not.toBeNull();
      expect(driHistory!.rows.map(r => r.fact).join('\n')).toContain('Sam Example');

      // 12. Coordinated qualifiers ("cloud and payroll vendors") and separated unmatched qualifier ("vendor ... for insurance")
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status)
         VALUES ($1, 'companies/acme-example', 'Acme Example uses BillMaster as its billing vendor.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-02-01T00:00:00Z'::timestamptz, 'vendor:billing', 'BillMaster', $2, 'active')`,
        [sourceId, valueHash('BillMaster')],
      );
      const coordVendors = await readSlotHistory(engine, 'Which cloud and payroll vendors did Acme Example use in 2024?', scope, readScope, '2026-12-01');
      expect(coordVendors).not.toBeNull();
      const coordText = coordVendors!.rows.map(r => r.fact).join('\n');
      expect(coordText).toContain('NimbusCloud');
      expect(coordText).toContain('Gusto');
      expect(coordText).not.toContain('BillMaster');

      const unmatchedVendor = await readSlotHistory(engine, 'Which vendor did Acme Example use for insurance in 2024?', scope, readScope, '2026-12-01');
      const unmatchedText = (unmatchedVendor?.rows ?? []).map(r => r.fact).join('\n');
      expect(unmatchedText).not.toContain('NimbusCloud');
      expect(unmatchedText).not.toContain('Gusto');
      expect(unmatchedText).not.toContain('BillMaster');

      // 13. Restricted team page adopting a bare name key hides that bare key's world fact from remote callers (NAME_KEY_PAGE_DIRS)
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status)
         VALUES ($1, 'shadow-squad', 'Shadow Squad budget is $900k.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-06-01T00:00:00Z'::timestamptz, 'budget', '$900k', $2, 'active')`,
        [sourceId, valueHash('$900k')],
      );
      __resetPrivateVisibilityCacheForTests();
      const beforeAdopt = await dispatchToolCall(engine, 'query', { query: "How has Shadow Squad's budget changed over time?", expand: false, use_cache: false, limit: 50, token_budget: 5500 },
        { remote: true, transport: 'stdio', sourceId, auth, config: { engine: engine.kind } as never, logger });
      expect(beforeAdopt.content.map(c => (c as { text?: string }).text ?? '').join('\n')).toContain('$900k');

      await putPage(engine, sourceId, 'teams/shadow-squad', page('team', 'Shadow Squad', 'Private team.', 'visibility: private\n'));
      __resetPrivateVisibilityCacheForTests();
      const afterAdopt = await dispatchToolCall(engine, 'query', { query: "How has Shadow Squad's budget changed over time?", expand: false, use_cache: false, limit: 50, token_budget: 5500 },
        { remote: true, transport: 'stdio', sourceId, auth, config: { engine: engine.kind } as never, logger });
      expect(afterAdopt.content.map(c => (c as { text?: string }).text ?? '').join('\n')).not.toContain('$900k');

      // 14. Explicit "product lead" preserves canonical scope 'product' and excludes 'lead:engineering'
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status)
         VALUES ($1, 'companies/acme-example', 'Maya Example became product lead at Acme Example.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-07-01T00:00:00Z'::timestamptz, 'lead:product', 'Maya Example', $2, 'active')`,
        [sourceId, valueHash('Maya Example')],
      );
      const prodLeadHistory = await readSlotHistory(engine, 'Show the history of the product lead at Acme Example.', scope, readScope, '2026-12-01');
      expect(prodLeadHistory).not.toBeNull();
      const prodLeadText = prodLeadHistory!.rows.map(r => r.fact).join('\n');
      expect(prodLeadText).toContain('Maya Example');
      expect(prodLeadText).not.toContain('Priya Example');
      expect(prodLeadText).not.toContain('Dana Example');

      // 15. Untagged fact (dimension IS NULL) about an unrelated vendor never pins into a scoped cloud vendor query
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from)
         VALUES ($1, 'companies/acme-example', 'Acme Example switched payroll provider to ADP as its payroll vendor.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-08-01T00:00:00Z'::timestamptz)`,
        [sourceId],
      );
      const cloudOnly = await readSlotHistory(engine, 'Which cloud vendors did Acme Example use over time?', scope, readScope, '2026-12-01');
      expect(cloudOnly).not.toBeNull();
      const cloudOnlyText = cloudOnly!.rows.map(r => r.fact).join('\n');
      expect(cloudOnlyText).toContain('NimbusCloud');
      expect(cloudOnlyText).not.toContain('ADP');

      // 16. Reverse bare-key adoption in entityKeys/slotWindows closes an old bare-key fact against a products/ replacement
      const bareOldRows = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status, source_markdown_slug)
         VALUES ($1, 'atlas-product', 'Atlas Product was in beta status.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-01-10T00:00:00Z'::timestamptz, 'status', 'beta', $2, 'active', 'conversations/2024-01-15/ops-q1')
         RETURNING id`,
        [sourceId, valueHash('beta')],
      );
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status, source_markdown_slug)
         VALUES ($1, 'products/atlas-product', 'Atlas Product changed status to GA.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-03-01T00:00:00Z'::timestamptz, 'status', 'GA', $2, 'active', 'conversations/2024-01-15/ops-q1')`,
        [sourceId, valueHash('GA')],
      );
      const oldBareId = Number(bareOldRows[0]!.id);
      const bareWindows = await slotWindows(engine, scope, readScope, [{
        id: oldBareId, source_id: sourceId, entity_slug: 'atlas-product', fact: 'Atlas Product was in beta status.',
        kind: 'fact', source: 'cli:extract-conversation-facts:v1', claim_metric: null, claim_period: null,
        dimension: 'status', value_hash: valueHash('beta'), valid_from: '2024-01-10T00:00:00Z',
        valid_until: null, created_at: '2024-01-10T00:00:00Z', source_markdown_slug: 'conversations/2024-01-15/ops-q1',
        entity: true,
      }], null);
      expect(bareWindows.get(oldBareId)?.toISOString().slice(0, 10)).toBe('2025-03-01');

      // 17. Multi-dimension query (budget + cloud vendor) preserves chronological newest-first order in readSlotHistory
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status)
         VALUES ($1, 'orgs/northstar-org', 'Northstar Org used SkyCloud as its cloud vendor.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2020-01-01T00:00:00Z'::timestamptz, 'vendor:cloud', 'SkyCloud', $2, 'active'),
                ($1, 'orgs/northstar-org', 'Northstar Org budget was $1M.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2021-01-01T00:00:00Z'::timestamptz, 'budget', '$1M', $3, 'active'),
                ($1, 'orgs/northstar-org', 'Northstar Org raised its budget to $2M.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2022-01-01T00:00:00Z'::timestamptz, 'budget', '$2M', $4, 'active')`,
        [sourceId, valueHash('SkyCloud'), valueHash('$1M'), valueHash('$2M')],
      );
      const multiDim = await readSlotHistory(engine, "How have Northstar Org's budget and cloud vendors changed over time?", scope, readScope, '2026-12-01');
      expect(multiDim).not.toBeNull();
      expect(multiDim!.rows).toHaveLength(3);
      expect(multiDim!.rows[0]!.fact).toContain('$2M');
      expect(multiDim!.rows[1]!.fact).toContain('$1M');
      expect(multiDim!.rows[2]!.fact).toContain('SkyCloud');

      // 18. Explicit "product lead" on a page whose title contains "Product" still isolates lead:product from lead:engineering
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status)
         VALUES ($1, 'products/atlas-product', 'Vera Example became product lead on Atlas Product.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-02-01T00:00:00Z'::timestamptz, 'lead:product', 'Vera Example', $2, 'active'),
                ($1, 'products/atlas-product', 'Omar Example became engineering lead on Atlas Product.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-05-01T00:00:00Z'::timestamptz, 'lead:engineering', 'Omar Example', $3, 'active')`,
        [sourceId, valueHash('Vera Example'), valueHash('Omar Example')],
      );
      const atlasProdLead = await readSlotHistory(engine, 'Show the product lead history at Atlas Product.', scope, readScope, '2026-12-01');
      expect(atlasProdLead).not.toBeNull();
      const atlasProdText = atlasProdLead!.rows.map(r => r.fact).join('\n');
      expect(atlasProdText).toContain('Vera Example');
      expect(atlasProdText).not.toContain('Omar Example');

      // 19. Untagged row sharing a generic adjective ("primary") never pins into a scoped "primary cloud vendors" query
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from)
         VALUES ($1, 'companies/acme-example', 'The primary payroll vendor for Acme Example was PayCo.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-09-01T00:00:00Z'::timestamptz)`,
        [sourceId],
      );
      const primaryCloud = await readSlotHistory(engine, 'Which primary cloud vendors did Acme Example use over time?', scope, readScope, '2026-12-01');
      expect(primaryCloud).not.toBeNull();
      const primaryCloudText = primaryCloud!.rows.map(r => r.fact).join('\n');
      expect(primaryCloudText).toContain('NimbusCloud');
      expect(primaryCloudText).not.toContain('PayCo');

      // 20. Generic phrase "service providers" stays unscoped and returns all vendor families
      const serviceProviders = await readSlotHistory(engine, 'Which service providers did Acme Example use over time?', scope, readScope, '2026-12-01');
      expect(serviceProviders).not.toBeNull();
      const spText = serviceProviders!.rows.map(r => r.fact).join('\n');
      expect(spText).toContain('NimbusCloud');
      expect(spText).toContain('Gusto');

      // 21. HR lead query does not treat flat "ops lead" as HR evidence via split people_ops alias
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status)
         VALUES ($1, 'companies/acme-example', 'Carl Example was the ops lead at Acme Example.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-03-01T00:00:00Z'::timestamptz, 'lead', 'Carl Example', $2, 'active')`,
        [sourceId, valueHash('Carl Example')],
      );
      const hrOnly = await readSlotHistory(engine, 'Who was the HR lead at Acme Example over time?', scope, readScope, '2026-12-01');
      expect(hrOnly).not.toBeNull();
      const hrText = hrOnly!.rows.map(r => r.fact).join('\n');
      expect(hrText).toContain('Hannah Example');
      expect(hrText).not.toContain('Carl Example');

      // 22. Independently requested "owners" beside scoped "engineering lead" keeps owner rows intact
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status)
         VALUES ($1, 'companies/acme-example', 'Nadia Example was the owner of Acme Example.', 'fact', 'cli:extract-facts', 'world', 1, '2024-02-15T00:00:00Z'::timestamptz, 'owner', 'Nadia Example', $2, 'active')`,
        [sourceId, valueHash('Nadia Example')],
      );
      const engAndOwners = await readSlotHistory(engine, 'Who was the engineering lead, and who were the owners at Acme Example over time?', scope, readScope, '2026-12-01');
      expect(engAndOwners).not.toBeNull();
      const engOwnersText = engAndOwners!.rows.map(r => r.fact).join('\n');
      expect(engOwnersText).toContain('Priya Example');
      expect(engOwnersText).toContain('Nadia Example');

      // 23. Non-aliased scope word overlapping entity title ("payroll vendors" on "Atlas Payroll") isolates vendor:payroll
      await putPage(engine, sourceId, 'companies/atlas-payroll', page('company', 'Atlas Payroll', 'Payroll platform company.'));
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status)
         VALUES ($1, 'companies/atlas-payroll', 'Atlas Payroll used Gusto for payroll.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-01-10T00:00:00Z'::timestamptz, 'vendor:payroll', 'Gusto', $2, 'active'),
                ($1, 'companies/atlas-payroll', 'Atlas Payroll used NimbusCloud for cloud hosting.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-02-10T00:00:00Z'::timestamptz, 'vendor:cloud', 'NimbusCloud', $3, 'active')`,
        [sourceId, valueHash('Gusto'), valueHash('NimbusCloud')],
      );
      const atlasPayroll = await readSlotHistory(engine, 'Which payroll vendors did Atlas Payroll use over time?', scope, readScope, '2026-12-01');
      expect(atlasPayroll).not.toBeNull();
      const atlasPayrollText = atlasPayroll!.rows.map(r => r.fact).join('\n');
      expect(atlasPayrollText).toContain('Gusto');
      expect(atlasPayrollText).not.toContain('NimbusCloud');

      // 24. Untagged row with claim_metric sharing generic adjective ("primary_payroll_cost") stays out of "primary cloud vendors"
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, claim_metric, claim_value)
         VALUES ($1, 'companies/acme-example', 'Monthly payroll fee for PayMetric was $4k.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-10-01T00:00:00Z'::timestamptz, 'primary_payroll_cost', 4000)`,
        [sourceId],
      );
      const primaryCloud2 = await readSlotHistory(engine, 'Which primary cloud vendors did Acme Example use over time?', scope, readScope, '2026-12-01');
      expect(primaryCloud2).not.toBeNull();
      const primaryCloud2Text = primaryCloud2!.rows.map(r => r.fact).join('\n');
      expect(primaryCloud2Text).toContain('NimbusCloud');
      expect(primaryCloud2Text).not.toContain('PayMetric');

      // 25. Multi-word scope containing "service" ("food service vendors") stays scoped to vendor:food_service
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status)
         VALUES ($1, 'companies/acme-example', 'Acme Example used FreshBite as its food service vendor.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-08-01T00:00:00Z'::timestamptz, 'vendor:food_service', 'FreshBite', $2, 'active')`,
        [sourceId, valueHash('FreshBite')],
      );
      const foodService = await readSlotHistory(engine, 'Which food service vendors did Acme Example use over time?', scope, readScope, '2026-12-01');
      expect(foodService).not.toBeNull();
      const foodServiceText = foodService!.rows.map(r => r.fact).join('\n');
      expect(foodServiceText).toContain('FreshBite');
      expect(foodServiceText).not.toContain('NimbusCloud');

      // 26. Owner alias point_of_contact survives beside scoped engineering lead when owners are explicitly requested
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status)
         VALUES ($1, 'companies/acme-example', 'Samira Example was the point of contact for Acme Example.', 'fact', 'cli:extract-facts', 'world', 1, '2024-03-01T00:00:00Z'::timestamptz, 'point_of_contact', 'Samira Example', $2, 'active')`,
        [sourceId, valueHash('Samira Example')],
      );
      const engAndOwners2 = await readSlotHistory(engine, 'Who was the engineering lead, and who were the owners at Acme Example over time?', scope, readScope, '2026-12-01');
      expect(engAndOwners2).not.toBeNull();
      const engOwners2Text = engAndOwners2!.rows.map(r => r.fact).join('\n');
      expect(engOwners2Text).toContain('Priya Example');
      expect(engOwners2Text).toContain('Nadia Example');
      expect(engOwners2Text).toContain('Samira Example');

      // 27. Metric co-grouping never pulls an untagged non-cloud row into a narrowed cloud-vendor query
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, claim_metric, claim_value)
         VALUES ($1, 'companies/acme-example', 'Cloud migration raised primary payroll cost to $5k.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-11-01T00:00:00Z'::timestamptz, 'primary_payroll_cost', 5000)`,
        [sourceId],
      );
      const primaryCloud3 = await readSlotHistory(engine, 'Which primary cloud vendors did Acme Example use over time?', scope, readScope, '2026-12-01');
      expect(primaryCloud3).not.toBeNull();
      const primaryCloud3Text = primaryCloud3!.rows.map(r => r.fact).join('\n');
      expect(primaryCloud3Text).toContain('NimbusCloud');
      expect(primaryCloud3Text).not.toContain('PayMetric');

      // 28. "cloud service providers" matches vendor:cloud while "food service vendors" still isolates vendor:food_service
      const cloudServiceProviders = await readSlotHistory(engine, 'Which cloud service providers did Acme Example use over time?', scope, readScope, '2026-12-01');
      expect(cloudServiceProviders).not.toBeNull();
      const cloudSpText = cloudServiceProviders!.rows.map(r => r.fact).join('\n');
      expect(cloudSpText).toContain('NimbusCloud');
      expect(cloudSpText).not.toContain('FreshBite');

      // 29. Possessive generic "Acme Example's service providers" stays unscoped even when a vendor:service row exists
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status)
         VALUES ($1, 'companies/acme-example', 'Acme Example used ServiceDesk as its service vendor.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-06-01T00:00:00Z'::timestamptz, 'vendor:service', 'ServiceDesk', $2, 'active')`,
        [sourceId, valueHash('ServiceDesk')],
      );
      const possessiveSp = await readSlotHistory(engine, "How have Acme Example's service providers changed over time?", scope, readScope, '2026-12-01');
      expect(possessiveSp).not.toBeNull();
      const possessiveSpText = possessiveSp!.rows.map(r => r.fact).join('\n');
      expect(possessiveSpText).toContain('NimbusCloud');
      expect(possessiveSpText).toContain('Gusto');
      expect(possessiveSpText).toContain('ServiceDesk');
    }, 60_000);

    test('GST-4871 Gap 1 & Gap 2: run-operations / who-have-led / who-has-supplied stay on Tier 1 past 16 newer facts, and entity dir words never leak into extractTopicStems', async () => {
      const scope = { sourceIds: [sourceId], worldOnly: false, excludePrivate: false };
      const readScope = { sourceIds: [sourceId], excludePrivate: false };

      // Gap 1a: company with 3 lead:ops stints + 1 concurrent lead:engineering + 16 newer unrelated dated facts
      await putPage(engine, sourceId, 'companies/beacon-example', page('company', 'Beacon Example', 'Industrial robotics company.'));
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status) VALUES ' +
        "($1, 'companies/beacon-example', 'Quinn Example is the ops lead at Beacon Example.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2021-01-10T00:00:00Z'::timestamptz, 'lead:ops', 'Quinn Example', $2, 'active'), " +
        "($1, 'companies/beacon-example', 'Rosa Example took over as ops lead at Beacon Example.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2022-06-15T00:00:00Z'::timestamptz, 'lead:ops', 'Rosa Example', $3, 'active'), " +
        "($1, 'companies/beacon-example', 'Tariq Example succeeded Rosa Example as ops lead at Beacon Example.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-09-01T00:00:00Z'::timestamptz, 'lead:ops', 'Tariq Example', $4, 'active'), " +
        "($1, 'companies/beacon-example', 'Uma Example is the engineering lead at Beacon Example.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2021-03-01T00:00:00Z'::timestamptz, 'lead:engineering', 'Uma Example', $5, 'active')",
        [sourceId, valueHash('Quinn Example'), valueHash('Rosa Example'), valueHash('Tariq Example'), valueHash('Uma Example')],
      );
      for (let i = 1; i <= 16; i++) {
        const day = '2024-' + String(Math.floor((i - 1) / 2) + 1).padStart(2, '0') + '-' + (i % 2 === 1 ? '05' : '20');
        await engine.executeRaw(
          "INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ($1, 'companies/beacon-example', $2, 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, $3::timestamptz)",
          [sourceId, 'Beacon Example completed quarterly safety audit number ' + i + '.', day + 'T00:00:00Z'],
        );
      }

      const opsRun = await readSlotHistory(engine, 'Who has run operations at Beacon Example over time?', scope, readScope, '2026-12-01');
      expect(opsRun).not.toBeNull();
      expect(opsRun!.rows.map(r => r.fact)).toEqual([
        'Tariq Example succeeded Rosa Example as ops lead at Beacon Example.',
        'Rosa Example took over as ops lead at Beacon Example.',
        'Quinn Example is the ops lead at Beacon Example.',
      ]);
      expect(opsRun!.fallbackRows ?? []).toHaveLength(0);

      const opsPossessive = await readSlotHistory(engine, "Who has run Beacon Example's operations over time?", scope, readScope, '2026-12-01');
      expect(opsPossessive).not.toBeNull();
      expect(opsPossessive!.rows.map(r => r.fact)).toEqual(opsRun!.rows.map(r => r.fact));

      // Gap 1b + Gap 2a: "Project Orion Example" with 3 lead stints, 3 vendor stints, 2 status stints, 2 topic facts, and 16 unrelated unslotted facts
      await putPage(engine, sourceId, 'projects/project-orion-example', page('project', 'Project Orion Example', 'Distributed storage initiative.'));
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status) VALUES ' +
        "($1, 'projects/project-orion-example', 'Marcus Example is the lead of Project Orion Example.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2021-01-10T00:00:00Z'::timestamptz, 'lead', 'Marcus Example', $2, 'active'), " +
        "($1, 'projects/project-orion-example', 'Nora Example took over leadership of Project Orion Example.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2022-04-01T00:00:00Z'::timestamptz, 'lead', 'Nora Example', $3, 'active'), " +
        "($1, 'projects/project-orion-example', 'Owen Example became the lead of Project Orion Example.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-07-01T00:00:00Z'::timestamptz, 'lead', 'Owen Example', $4, 'active'), " +
        "($1, 'projects/project-orion-example', 'PackCo is the vendor for Project Orion Example.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2021-02-01T00:00:00Z'::timestamptz, 'vendor', 'PackCo', $5, 'active'), " +
        "($1, 'projects/project-orion-example', 'Project Orion Example switched its vendor to CrateCo.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2022-05-01T00:00:00Z'::timestamptz, 'vendor', 'CrateCo', $6, 'active'), " +
        "($1, 'projects/project-orion-example', 'Project Orion Example switched its vendor to BoxCo.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-08-01T00:00:00Z'::timestamptz, 'vendor', 'BoxCo', $7, 'active'), " +
        "($1, 'projects/project-orion-example', 'Project Orion Example was in Alpha status.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2021-03-01T00:00:00Z'::timestamptz, 'status', 'Alpha', $8, 'active'), " +
        "($1, 'projects/project-orion-example', 'Project Orion Example moved to Beta status.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2022-09-01T00:00:00Z'::timestamptz, 'status', 'Beta', $9, 'active')",
        [
          sourceId,
          valueHash('Marcus Example'), valueHash('Nora Example'), valueHash('Owen Example'),
          valueHash('PackCo'), valueHash('CrateCo'), valueHash('BoxCo'),
          valueHash('Alpha'), valueHash('Beta'),
        ],
      );
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ' +
        "($1, 'projects/project-orion-example', 'Project Orion Example originally used Memcached for its caching layer.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2021-05-01T00:00:00Z'::timestamptz), " +
        "($1, 'projects/project-orion-example', 'Project Orion Example migrated its caching layer to Valkey.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-10-01T00:00:00Z'::timestamptz)",
        [sourceId],
      );
      for (let i = 1; i <= 16; i++) {
        const day = '2024-' + String(Math.floor((i - 1) / 2) + 1).padStart(2, '0') + '-' + (i % 2 === 1 ? '04' : '19');
        await engine.executeRaw(
          "INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ($1, 'projects/project-orion-example', $2, 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, $3::timestamptz)",
          [sourceId, 'Project Orion Example shipped milestone build ' + i + '.', day + 'T00:00:00Z'],
        );
      }

      const haveLed = await readSlotHistory(engine, 'Who have led Project Orion Example over time?', scope, readScope, '2026-12-01');
      expect(haveLed).not.toBeNull();
      expect(haveLed!.rows).toHaveLength(3);
      expect(haveLed!.rows.map(r => r.fact).join('\n')).toContain('Marcus Example');
      expect(haveLed!.rows.map(r => r.fact).join('\n')).toContain('Nora Example');
      expect(haveLed!.rows.map(r => r.fact).join('\n')).toContain('Owen Example');

      const hasRun = await readSlotHistory(engine, 'Who has run Project Orion Example over time?', scope, readScope, '2026-12-01');
      expect(hasRun).not.toBeNull();
      expect(hasRun!.rows).toHaveLength(3);
      expect(hasRun!.rows.map(r => r.fact).join('\n')).toContain('Marcus Example');
      expect(hasRun!.rows.map(r => r.fact).join('\n')).toContain('Owen Example');

      const hasSupplied = await readSlotHistory(engine, 'Who has supplied Project Orion Example over time?', scope, readScope, '2026-12-01');
      expect(hasSupplied).not.toBeNull();
      expect(hasSupplied!.rows).toHaveLength(3);
      expect(hasSupplied!.rows.map(r => r.fact).join('\n')).toContain('PackCo');
      expect(hasSupplied!.rows.map(r => r.fact).join('\n')).toContain('CrateCo');
      expect(hasSupplied!.rows.map(r => r.fact).join('\n')).toContain('BoxCo');

    }, 60_000);

    test('GST-4871 Gap 2: entity directory words (project, company) never leak into extractTopicStems while preserving genuine non-entity topic stems', async () => {
      const scope = { sourceIds: [sourceId], worldOnly: false, excludePrivate: false };
      const readScope = { sourceIds: [sourceId], excludePrivate: false };

      // Self-contained "Project Solaris Example" with 2 status stints, 2 caching facts, and 16 unrelated unslotted facts containing "Project Solaris Example"
      await putPage(engine, sourceId, 'projects/project-solaris-example', page('project', 'Project Solaris Example', 'Telemetry pipeline project.'));
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status) VALUES ' +
        "($1, 'projects/project-solaris-example', 'Project Solaris Example was in Alpha status.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2021-03-01T00:00:00Z'::timestamptz, 'status', 'Alpha', $2, 'active'), " +
        "($1, 'projects/project-solaris-example', 'Project Solaris Example moved to Beta status.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2022-09-01T00:00:00Z'::timestamptz, 'status', 'Beta', $3, 'active')",
        [sourceId, valueHash('Alpha'), valueHash('Beta')],
      );
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ' +
        "($1, 'projects/project-solaris-example', 'Project Solaris Example originally used Memcached for its caching layer.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2021-05-01T00:00:00Z'::timestamptz), " +
        "($1, 'projects/project-solaris-example', 'Project Solaris Example migrated its caching layer to Valkey.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-10-01T00:00:00Z'::timestamptz)",
        [sourceId],
      );
      for (let i = 1; i <= 16; i++) {
        const day = '2024-' + String(Math.floor((i - 1) / 2) + 1).padStart(2, '0') + '-' + (i % 2 === 1 ? '04' : '19');
        await engine.executeRaw(
          "INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ($1, 'projects/project-solaris-example', $2, 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, $3::timestamptz)",
          [sourceId, 'Project Solaris Example shipped milestone build ' + i + '.', day + 'T00:00:00Z'],
        );
      }

      // Status and topic queries on "Project Solaris Example" must NOT promote the 16 unrelated "Project Solaris Example ..." facts into tier1
      const solarisStatus = await readSlotHistory(engine, "What has Project Solaris Example's status been over time?", scope, readScope, '2026-12-01');
      expect(solarisStatus).not.toBeNull();
      expect(solarisStatus!.rows).toHaveLength(2);
      expect(solarisStatus!.rows.map(r => r.fact).join('\n')).not.toContain('milestone build');

      const solarisCache = await readSlotHistory(engine, "How has Project Solaris Example's caching layer changed over time?", scope, readScope, '2026-12-01');
      expect(solarisCache).not.toBeNull();
      expect(solarisCache!.rows).toHaveLength(2);
      expect(solarisCache!.rows.map(r => r.fact).join('\n')).toContain('Memcached');
      expect(solarisCache!.rows.map(r => r.fact).join('\n')).toContain('Valkey');
      expect(solarisCache!.rows.map(r => r.fact).join('\n')).not.toContain('milestone build');

      // Company-prefixed entity ("Company Delta Example") also must NOT leak 'company' into extractTopicStems
      await putPage(engine, sourceId, 'companies/company-delta-example', page('company', 'Company Delta Example', 'Supply chain analytics firm.'));
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status) VALUES ' +
        "($1, 'companies/company-delta-example', 'Company Delta Example was at Seed status.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2022-01-01T00:00:00Z'::timestamptz, 'status', 'Seed', $2, 'active'), " +
        "($1, 'companies/company-delta-example', 'Company Delta Example moved to Series A status.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-06-01T00:00:00Z'::timestamptz, 'status', 'Series A', $3, 'active')",
        [sourceId, valueHash('Seed'), valueHash('Series A')],
      );
      await engine.executeRaw(
        "INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ($1, 'companies/company-delta-example', 'Company Delta Example hosted an autumn customer workshop.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-10-01T00:00:00Z'::timestamptz)",
        [sourceId],
      );
      const deltaStatus = await readSlotHistory(engine, "What has Company Delta Example's status been over time?", scope, readScope, '2026-12-01');
      expect(deltaStatus).not.toBeNull();
      expect(deltaStatus!.rows).toHaveLength(2);
      expect(deltaStatus!.rows.map(r => r.fact).join('\n')).not.toContain('autumn customer workshop');

      // Gap 2b: directory-word prefixed query on a non-prefixed project title ("Project Zephyr Example" -> projects/zephyr-example)
      await putPage(engine, sourceId, 'projects/zephyr-example', page('project', 'Zephyr Example', 'Edge telemetry project.'));
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status) VALUES ' +
        "($1, 'projects/zephyr-example', 'Zephyr Example was in Pilot status.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2022-01-01T00:00:00Z'::timestamptz, 'status', 'Pilot', $2, 'active'), " +
        "($1, 'projects/zephyr-example', 'Zephyr Example moved to GA status.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-06-01T00:00:00Z'::timestamptz, 'status', 'GA', $3, 'active')",
        [sourceId, valueHash('Pilot'), valueHash('GA')],
      );
      await engine.executeRaw(
        "INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ($1, 'projects/zephyr-example', 'Project Zephyr Example passed thermal bench test 1.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-02-01T00:00:00Z'::timestamptz)",
        [sourceId],
      );
      const zephyrStatus = await readSlotHistory(engine, "What has Project Zephyr Example's status been over time?", scope, readScope, '2026-12-01');
      expect(zephyrStatus).not.toBeNull();
      expect(zephyrStatus!.rows).toHaveLength(2);
      expect(zephyrStatus!.rows.map(r => r.fact).join('\n')).not.toContain('thermal bench test');

      const zephyrSuffix = await readSlotHistory(engine, "How has the Zephyr Example project's status changed over time?", scope, readScope, '2026-12-01');
      expect(zephyrSuffix).not.toBeNull();
      expect(zephyrSuffix!.rows).toHaveLength(2);
      expect(zephyrSuffix!.rows.map(r => r.fact).join('\n')).not.toContain('thermal bench test');

      // Unbacked project-prefixed key (no page) also strips entity dir word cleanly
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status) VALUES ' +
        "($1, 'project-nova-example', 'Project Nova Example budget was $100k.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2022-01-01T00:00:00Z'::timestamptz, 'budget', '$100k', $2, 'active'), " +
        "($1, 'project-nova-example', 'Project Nova Example raised budget to $250k.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-06-01T00:00:00Z'::timestamptz, 'budget', '$250k', $3, 'active')",
        [sourceId, valueHash('$100k'), valueHash('$250k')],
      );
      await engine.executeRaw(
        "INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ($1, 'project-nova-example', 'Project Nova Example passed acoustic lab check.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-03-01T00:00:00Z'::timestamptz)",
        [sourceId],
      );
      const novaBudget = await readSlotHistory(engine, "How has Project Nova Example's budget changed over time?", scope, readScope, '2026-12-01');
      expect(novaBudget).not.toBeNull();
      expect(novaBudget!.rows).toHaveLength(2);
      expect(novaBudget!.rows.map(r => r.fact).join('\n')).not.toContain('acoustic lab check');

      // Gap 2c: positive guard — real non-entity project topic on a person still matches into tier1
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ' +
        "($1, 'people/alice-example', 'Alice Example worked on the Helios project in 2022.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2022-05-01T00:00:00Z'::timestamptz), " +
        "($1, 'people/alice-example', 'Alice Example prefers dark roast coffee.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-05-01T00:00:00Z'::timestamptz)",
        [sourceId],
      );
      const aliceProjects = await readSlotHistory(engine, 'What projects has Alice Example worked on over time?', scope, readScope, '2026-12-01');
      expect(aliceProjects).not.toBeNull();
      const aliceProjText = aliceProjects!.rows.map(r => r.fact).join('\n');
      expect(aliceProjText).toContain('Helios project');
      expect(aliceProjText).not.toContain('dark roast coffee');

      // Compound verb-phrased scopes ("who ran product design", "who led security operations") must NOT shrink to the head word
      await putPage(engine, sourceId, 'companies/compound-scope-example', page('company', 'Compound Scope Example', 'Multi-function organization.'));
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status) VALUES ' +
        "($1, 'companies/compound-scope-example', 'Lina Example ran product design at Compound Scope Example.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2022-01-01T00:00:00Z'::timestamptz, 'lead:product_design', 'Lina Example', $2, 'active'), " +
        "($1, 'companies/compound-scope-example', 'Taro Example took over product design at Compound Scope Example.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-02-01T00:00:00Z'::timestamptz, 'lead:product_design', 'Taro Example', $3, 'active'), " +
        "($1, 'companies/compound-scope-example', 'Carol Example ran product at Compound Scope Example.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-03-01T00:00:00Z'::timestamptz, 'lead:product', 'Carol Example', $4, 'active'), " +
        "($1, 'companies/compound-scope-example', 'Nadia Example led security operations at Compound Scope Example.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2022-06-01T00:00:00Z'::timestamptz, 'lead:security_operations', 'Nadia Example', $5, 'active'), " +
        "($1, 'companies/compound-scope-example', 'Owen Example led security at Compound Scope Example.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-07-01T00:00:00Z'::timestamptz, 'lead:security', 'Owen Example', $6, 'active'), " +
        "($1, 'companies/compound-scope-example', 'Hector Example ran operations globally at Compound Scope Example.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-08-01T00:00:00Z'::timestamptz, 'lead:ops', 'Hector Example', $7, 'active')",
        [sourceId, valueHash('Lina Example'), valueHash('Taro Example'), valueHash('Carol Example'), valueHash('Nadia Example'), valueHash('Owen Example'), valueHash('Hector Example')],
      );

      const pdHistory = await readSlotHistory(engine, 'Who ran product design at Compound Scope Example over the years?', scope, readScope, '2026-12-01');
      expect(pdHistory).not.toBeNull();
      const pdText = pdHistory!.rows.map(r => r.fact).join('\n');
      expect(pdText).toContain('Lina Example');
      expect(pdText).toContain('Taro Example');
      expect(pdText).not.toContain('Carol Example');

      const secOpsHistory = await readSlotHistory(engine, 'Who has led security operations at Compound Scope Example since 2020?', scope, readScope, '2026-12-01');
      expect(secOpsHistory).not.toBeNull();
      const secOpsText = secOpsHistory!.rows.map(r => r.fact).join('\n');
      expect(secOpsText).toContain('Nadia Example');
      expect(secOpsText).not.toContain('Owen Example');

      const globalOpsHistory = await readSlotHistory(engine, 'Who ran operations globally at Compound Scope Example over the years?', scope, readScope, '2026-12-01');
      expect(globalOpsHistory).not.toBeNull();
      const globalOpsText = globalOpsHistory!.rows.map(r => r.fact).join('\n');
      expect(globalOpsText).toContain('Hector Example');
      expect(globalOpsText).not.toContain('Carol Example');

      // Coordinated verb-phrased scopes ("operations and finance") and prepositions ("ops after the merger")
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status) VALUES ' +
        "($1, 'companies/compound-scope-example', 'Priya Example led finance at Compound Scope Example.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-09-01T00:00:00Z'::timestamptz, 'lead:finance', 'Priya Example', $2, 'active'), " +
        "($1, 'companies/compound-scope-example', 'Compound Scope Example used ShipFast as its logistics vendor.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2022-05-01T00:00:00Z'::timestamptz, 'vendor:logistics', 'ShipFast', $3, 'active')",
        [sourceId, valueHash('Priya Example'), valueHash('ShipFast')],
      );
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ' +
        "($1, 'companies/compound-scope-example', 'Compound Scope Example supplied RetailCo with sensors in 2023.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-05-01T00:00:00Z'::timestamptz)",
        [sourceId],
      );

      const opsAndFin = await readSlotHistory(engine, 'Who has led operations and finance at Compound Scope Example over time?', scope, readScope, '2026-12-01');
      expect(opsAndFin).not.toBeNull();
      const opsAndFinText = opsAndFin!.rows.map(r => r.fact).join('\n');
      expect(opsAndFinText).toContain('Hector Example');
      expect(opsAndFinText).toContain('Priya Example');
      expect(opsAndFinText).not.toContain('Carol Example');

      const opsAfterMerger = await readSlotHistory(engine, 'Who ran ops after the merger at Compound Scope Example over the years?', scope, readScope, '2026-12-01');
      expect(opsAfterMerger).not.toBeNull();
      const opsAfterText = opsAfterMerger!.rows.map(r => r.fact).join('\n');
      expect(opsAfterText).toContain('Hector Example');
      expect(opsAfterText).not.toContain('Carol Example');

      // Coordinated aliased + unaliased scopes ("engineering and sales") preserve both leads
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status) VALUES ' +
        "($1, 'companies/compound-scope-example', 'Dana Example led engineering at Compound Scope Example.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-01-01T00:00:00Z'::timestamptz, 'lead:engineering', 'Dana Example', $2, 'active'), " +
        "($1, 'companies/compound-scope-example', 'Eli Example led sales at Compound Scope Example.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-02-01T00:00:00Z'::timestamptz, 'lead:sales', 'Eli Example', $3, 'active')",
        [sourceId, valueHash('Dana Example'), valueHash('Eli Example')],
      );
      const engAndSales = await readSlotHistory(engine, 'Who has led engineering and sales at Compound Scope Example over time?', scope, readScope, '2026-12-01');
      expect(engAndSales).not.toBeNull();
      const engAndSalesText = engAndSales!.rows.map(r => r.fact).join('\n');
      expect(engAndSalesText).toContain('Dana Example');
      expect(engAndSalesText).toContain('Eli Example');
      expect(engAndSalesText).not.toContain('Carol Example');

      // Reverse supply direction (both active "Who has <Entity> supplied" and passive agent "supplied by <Entity>") asks for customers, NOT vendors
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ' +
        "($1, 'companies/compound-scope-example', 'MarketCo was supplied by Compound Scope Example in 2023.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-05-15T00:00:00Z'::timestamptz), " +
        "($1, 'companies/compound-scope-example', 'Compound Scope Example regularly supplied OutboundCo with sensors in 2023.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-05-20T00:00:00Z'::timestamptz), " +
        "($1, 'companies/compound-scope-example', 'Two manufacturers supply Compound Scope Example with precision lenses in 2023.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-05-25T00:00:00Z'::timestamptz), " +
        "($1, 'companies/compound-scope-example', 'Two co-ops supply Compound Scope Example with mounting brackets in 2023.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-05-26T00:00:00Z'::timestamptz), " +
        "($1, 'companies/compound-scope-example', 'Compound Scope Example restocked office supplies in March 2023.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-03-01T00:00:00Z'::timestamptz), " +
        "($1, 'companies/compound-scope-example', 'Compound Scope Example faced a supply chain shortage in 2023.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-04-01T00:00:00Z'::timestamptz), " +
        "($1, 'companies/compound-scope-example', 'Compound Scope Example kept a six-month supply of sensors in 2023.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-04-10T00:00:00Z'::timestamptz), " +
        "($1, 'companies/compound-scope-example', 'Compound Scope Example migration was running late in 2023.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-04-15T00:00:00Z'::timestamptz)",
        [sourceId],
      );
      const suppliedCustomers = await readSlotHistory(engine, 'Who has Compound Scope Example supplied over time?', scope, readScope, '2026-12-01');
      expect(suppliedCustomers).not.toBeNull();
      const suppliedCustText = suppliedCustomers!.rows.map(r => r.fact).join('\n');
      expect(suppliedCustText).toContain('RetailCo');
      expect(suppliedCustText).not.toContain('ShipFast');

      const passiveAgentCustomers = await readSlotHistory(engine, 'Which customers were supplied by Compound Scope Example in 2023?', scope, readScope, '2026-12-01');
      expect(passiveAgentCustomers).not.toBeNull();
      const passiveAgentText = passiveAgentCustomers!.rows.map(r => r.fact).join('\n');
      expect(passiveAgentText).toContain('RetailCo');
      expect(passiveAgentText).not.toContain('ShipFast');

      // Inbound vendor query must NOT promote outbound supply facts or office supplies / supply chain into Tier 1
      const inboundVendors = await readSlotHistory(engine, 'Which vendors did Compound Scope Example use over time?', scope, readScope, '2026-12-01');
      expect(inboundVendors).not.toBeNull();
      const inboundVendorText = inboundVendors!.rows.map(r => r.fact).join('\n');
      expect(inboundVendorText).toContain('ShipFast');
      expect(inboundVendorText).toContain('precision lenses');
      expect(inboundVendorText).toContain('mounting brackets');
      expect(inboundVendorText).not.toContain('RetailCo');
      expect(inboundVendorText).not.toContain('MarketCo');
      expect(inboundVendorText).not.toContain('OutboundCo');
      expect(inboundVendorText).not.toContain('office supplies');
      expect(inboundVendorText).not.toContain('supply chain');
      expect(inboundVendorText).not.toContain('six-month supply');

      // Passive supply ("Was <Entity> supplied in 2022?") still maps to vendor
      const passiveSupplied = await readSlotHistory(engine, 'Who was Compound Scope Example supplied by in 2022?', scope, readScope, '2026-12-01');
      expect(passiveSupplied).not.toBeNull();
      expect(passiveSupplied!.rows.map(r => r.fact).join('\n')).toContain('ShipFast');
      const passiveNoBy = await readSlotHistory(engine, 'How was Compound Scope Example supplied in 2022?', scope, readScope, '2026-12-01');
      expect(passiveNoBy).not.toBeNull();
      expect(passiveNoBy!.rows.map(r => r.fact).join('\n')).toContain('ShipFast');

      // Prototype-key slug directory ("constructor/...") never throws during entityKindWordsFor lookup
      await putPage(engine, sourceId, 'constructor/proto-safe-example', page('project', 'Proto Safe Example', 'Custom directory project.'));
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status) VALUES ' +
        "($1, 'constructor/proto-safe-example', 'Proto Safe Example was in Draft status.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-01-01T00:00:00Z'::timestamptz, 'status', 'Draft', $2, 'active')",
        [sourceId, valueHash('Draft')],
      );
      const protoHistory = await readSlotHistory(engine, "What has Proto Safe Example's status been over time?", scope, readScope, '2026-12-01');
      expect(protoHistory).not.toBeNull();
      expect(protoHistory!.rows).toHaveLength(1);
    }, 60_000);

    test('GST-4949 live readSlotHistory: 20-distractor non-eviction for S6/S7 employer & lead, in-charge-of scope isolation, fact cues, and being-held veto', async () => {
      const scope = { sourceIds: [sourceId], worldOnly: false, excludePrivate: false };
      const readScope = { sourceIds: [sourceId], excludePrivate: false };
      const AS_OF = '2026-12-01';

      // 1. S6/S7 employer: unslotted "is employed by" + "started a new job at" survive 20 dated distractors
      await putPage(engine, sourceId, 'people/morgan-example', page('person', 'Morgan Example', 'Engineer.'));
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ' +
        "($1, 'people/morgan-example', 'Morgan Example is employed by Northgate Corp.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2026-01-10T00:00:00Z'::timestamptz), " +
        "($1, 'people/morgan-example', 'Morgan Example started a new job at Meridian Labs.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2026-07-01T00:00:00Z'::timestamptz)",
        [sourceId],
      );
      for (let d = 1; d <= 20; d++) {
        const day = String(d).padStart(2, '0');
        await engine.executeRaw(
          "INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ($1, 'people/morgan-example', $2, 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, $3::timestamptz)",
          [sourceId, `Morgan Example completed sprint review ${d}.`, `2026-06-${day}T12:00:00Z`],
        );
      }

      for (const q of [
        'Where did Morgan Example work on 2026-06-15?',
        'Where did Morgan Example work on June 15, 2026?',
        'On 2026-06-15, where had I been told Morgan Example worked?',
        'On June 15, 2026, where had I been told Morgan Example worked?',
      ]) {
        const res = await readSlotHistory(engine, q, scope, readScope, AS_OF);
        expect(res).not.toBeNull();
        const text = res!.rows.map(r => r.fact).join('\n');
        expect(text).toContain('Northgate Corp');
        expect(text).toContain('Meridian Labs');
        expect(text).not.toContain('sprint review');
        expect(res!.fallbackRows ?? []).toHaveLength(0);
      }

      // 1b. Slotted employer ("joined") also stays pinned ahead of 20 dated distractors
      await putPage(engine, sourceId, 'people/riley-example', page('person', 'Riley Example', 'Designer.'));
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status) VALUES ' +
        "($1, 'people/riley-example', 'Riley Example joined Northgate Corp.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2026-01-10T00:00:00Z'::timestamptz, 'employer', 'Northgate Corp', $2, 'active')",
        [sourceId, valueHash('Northgate Corp')],
      );
      for (let d = 1; d <= 20; d++) {
        const day = String(d).padStart(2, '0');
        await engine.executeRaw(
          "INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ($1, 'people/riley-example', $2, 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, $3::timestamptz)",
          [sourceId, `Riley Example reviewed design mock ${d}.`, `2026-06-${day}T12:00:00Z`],
        );
      }
      const rileyRes = await readSlotHistory(engine, 'Where did Riley Example work on 2026-06-15?', scope, readScope, AS_OF);
      expect(rileyRes).not.toBeNull();
      expect(rileyRes!.rows.map(r => r.fact)).toEqual(['Riley Example joined Northgate Corp.']);
      expect(rileyRes!.fallbackRows ?? []).toHaveLength(0);

      // 2. S6/S7 project.lead: epistemic clauses retrieve slotted lead AND unslotted active past "led <Project>" without eviction by 20 distractors
      await putPage(engine, sourceId, 'projects/project-cobalt', page('project', 'Project Cobalt', 'Core initiative.'));
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status) VALUES ' +
        "($1, 'projects/project-cobalt', 'Nadia Example led Project Cobalt.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2026-01-15T00:00:00Z'::timestamptz, 'lead', 'Nadia Example', $2, 'active')",
        [sourceId, valueHash('Nadia Example')],
      );
      for (let d = 1; d <= 20; d++) {
        const day = String(d).padStart(2, '0');
        await engine.executeRaw(
          "INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ($1, 'projects/project-cobalt', $2, 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, $3::timestamptz)",
          [sourceId, `Project Cobalt passed milestone check ${d}.`, `2026-06-${day}T12:00:00Z`],
        );
      }
      for (const q of [
        'On 2026-06-15, who had I been told led Project Cobalt?',
        'As of 2026-06-15, who did I think was running Project Cobalt?',
        'Who did I think was running Project Cobalt on 2026-06-15?',
        'Who did I think was running Project Cobalt on June 15, 2026?',
      ]) {
        const res = await readSlotHistory(engine, q, scope, readScope, AS_OF);
        expect(res).not.toBeNull();
        expect(res!.rows.map(r => r.fact)).toEqual(['Nadia Example led Project Cobalt.']);
        expect(res!.fallbackRows ?? []).toHaveLength(0);
      }

      // 2b. Unslotted active past "led <Project>" matches DIMENSION_FACT_CUES['lead'], while ungrouped ran/runs/LED/led-to distractors stay out
      await putPage(engine, sourceId, 'projects/project-quartz', page('project', 'Project Quartz', 'Hardware initiative.'));
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ' +
        "($1, 'projects/project-quartz', 'Taro Example led Project Quartz.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2026-01-15T00:00:00Z'::timestamptz), " +
        "($1, 'projects/project-quartz', 'Project Quartz ran benchmark tests overnight.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2026-06-05T00:00:00Z'::timestamptz), " +
        "($1, 'projects/project-quartz', 'Project Quartz migration ran late.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2026-06-06T00:00:00Z'::timestamptz), " +
        "($1, 'projects/project-quartz', 'The nightly script runs at midnight for Project Quartz.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2026-06-07T00:00:00Z'::timestamptz), " +
        "($1, 'projects/project-quartz', 'A power fault led to a delay on Project Quartz.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2026-06-08T00:00:00Z'::timestamptz), " +
        "($1, 'projects/project-quartz', 'Project Quartz installed LED status lights.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2026-06-09T00:00:00Z'::timestamptz)",
        [sourceId],
      );
      for (let d = 10; d <= 29; d++) {
        await engine.executeRaw(
          "INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ($1, 'projects/project-quartz', $2, 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, $3::timestamptz)",
          [sourceId, `Project Quartz logged bench sample ${d}.`, `2026-06-${String(d).padStart(2, '0')}T12:00:00Z`],
        );
      }
      const quartzRes = await readSlotHistory(engine, 'On 2026-06-15, who had I been told led Project Quartz?', scope, readScope, AS_OF);
      expect(quartzRes).not.toBeNull();
      const quartzText = quartzRes!.rows.map(r => r.fact).join('\n');
      expect(quartzText).toContain('Taro Example led Project Quartz.');
      expect(quartzText).not.toContain('ran benchmark tests');
      expect(quartzText).not.toContain('ran late');
      expect(quartzText).not.toContain('runs at midnight');
      expect(quartzText).not.toContain('led to a delay');
      expect(quartzText).not.toContain('LED status lights');
      expect(quartzText).not.toContain('bench sample');

      // Also verify "in charge of Project Quartz on June 15, 2026" stays unscoped (does not falsely extract "june" as a scope)
      const quartzInCharge = await readSlotHistory(engine, 'Who was in charge of Project Quartz on June 15, 2026?', scope, readScope, AS_OF);
      expect(quartzInCharge).not.toBeNull();
      expect(quartzInCharge!.rows.map(r => r.fact).join('\n')).toContain('Taro Example led Project Quartz.');

      // 3. EXPLICIT_SCOPE_RE['lead'] "in charge of <scope>" isolates unslotted ops lead from security lead (0 scope leaks)
      await putPage(engine, sourceId, 'companies/beacon-ridge-example', page('company', 'Beacon Ridge Example', 'Logistics firm.'));
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ' +
        "($1, 'companies/beacon-ridge-example', 'Dana Example was in charge of operations at Beacon Ridge Example.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2026-01-10T00:00:00Z'::timestamptz), " +
        "($1, 'companies/beacon-ridge-example', 'Sam Example took over operations at Beacon Ridge Example.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2026-05-01T00:00:00Z'::timestamptz), " +
        "($1, 'companies/beacon-ridge-example', 'Clara Example leads security at Beacon Ridge Example.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2026-01-15T00:00:00Z'::timestamptz), " +
        "($1, 'companies/beacon-ridge-example', 'Beacon Ridge Example ran security drills in May.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2026-05-15T00:00:00Z'::timestamptz)",
        [sourceId],
      );
      for (const q of [
        'On 2026-06-15, who was in charge of operations at Beacon Ridge Example?',
        "Who has been in charge of Beacon Ridge Example's operations over time?",
        "Who was in charge of Beacon Ridge Example's operations early in 2025?",
      ]) {
        const res = await readSlotHistory(engine, q, scope, readScope, AS_OF);
        expect(res).not.toBeNull();
        const text = res!.rows.map(r => r.fact).join('\n');
        expect(text).toContain('Dana Example');
        expect(text).toContain('Sam Example');
        expect(text).not.toContain('Clara Example');
        expect(text).not.toContain('security drills');
      }

      // 4. DIMENSION_FACT_CUES['vendor'] matches unslotted "buys from" and "moved its contract"
      await putPage(engine, sourceId, 'companies/harbor-ridge-example', page('company', 'Harbor Ridge Example', 'Manufacturing firm.'));
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ' +
        "($1, 'companies/harbor-ridge-example', 'Harbor Ridge Example buys from FreightCo.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2026-01-10T00:00:00Z'::timestamptz), " +
        "($1, 'companies/harbor-ridge-example', 'Harbor Ridge Example moved its contract to ShipFast.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2026-05-10T00:00:00Z'::timestamptz)",
        [sourceId],
      );
      for (let d = 1; d <= 20; d++) {
        await engine.executeRaw(
          "INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ($1, 'companies/harbor-ridge-example', $2, 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, $3::timestamptz)",
          [sourceId, `Harbor Ridge Example archived invoice ${d}.`, `2026-06-${String(d).padStart(2, '0')}T12:00:00Z`],
        );
      }
      const vendorRes = await readSlotHistory(engine, 'Which vendors has Harbor Ridge Example used over time?', scope, readScope, AS_OF);
      expect(vendorRes).not.toBeNull();
      const vendorText = vendorRes!.rows.map(r => r.fact).join('\n');
      expect(vendorText).toContain('buys from FreightCo');
      expect(vendorText).toContain('moved its contract to ShipFast');
      expect(vendorText).not.toContain('archived invoice');

      // 5. LIST_CUE: "Where is the <Company> team offsite being held?" never enters readSlotHistory
      expect(await readSlotHistory(engine, 'Where is the Acme Example team offsite being held?', scope, readScope, AS_OF)).toBeNull();

      // 6. Red-team regression guards:
      // 6a. Stripped entity boundary prevents "in charge of <Entity> early in 2021?" from treating "early" as a department scope
      await putPage(engine, sourceId, 'companies/summit-crest-example', page('company', 'Summit Crest Example', 'Industrial firm.'));
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status) VALUES ' +
        "($1, 'companies/summit-crest-example', 'Nora Example led Summit Crest Example.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2021-01-10T00:00:00Z'::timestamptz, 'lead', 'Nora Example', $2, 'active'), " +
        "($1, 'companies/summit-crest-example', 'Owen Example became lead of Summit Crest Example.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-03-01T00:00:00Z'::timestamptz, 'lead', 'Owen Example', $3, 'active')",
        [sourceId, valueHash('Nora Example'), valueHash('Owen Example')],
      );
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ' +
        "($1, 'companies/summit-crest-example', 'Mina Example ran Summit Crest Example.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2020-01-15T00:00:00Z'::timestamptz), " +
        "($1, 'companies/summit-crest-example', 'Mina Example ran Summit Crest Example benchmark tests.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-05-01T00:00:00Z'::timestamptz)",
        [sourceId],
      );
      const earlyInCharge = await readSlotHistory(engine, 'Who was in charge of Summit Crest Example early in 2021?', scope, readScope, AS_OF);
      expect(earlyInCharge).not.toBeNull();
      expect(earlyInCharge!.rows.map(r => r.fact).join('\n')).toContain('Nora Example');

      // 6a2. Relative-duration phrase "two years ago" after entity does not become a department scope; scoped "operations two years ago" still isolates operations
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status) VALUES ' +
        "($1, 'companies/summit-crest-example', 'Lina Example led operations at Summit Crest Example.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-06-01T00:00:00Z'::timestamptz, 'lead:ops', 'Lina Example', $2, 'active')",
        [sourceId, valueHash('Lina Example')],
      );
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ' +
        "($1, 'companies/summit-crest-example', 'Summit Crest Example ran a customer-led survey in 2025.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-04-01T00:00:00Z'::timestamptz), " +
        "($1, 'companies/summit-crest-example', 'Summit Crest Example hosted instructor-led training in 2025.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-05-01T00:00:00Z'::timestamptz)",
        [sourceId],
      );
      const twoYearsAgoInCharge = await readSlotHistory(engine, 'Who was in charge of Summit Crest Example two years ago?', scope, readScope, AS_OF);
      expect(twoYearsAgoInCharge).not.toBeNull();
      const twoYearsAgoText = twoYearsAgoInCharge!.rows.map(r => r.fact).join('\n');
      expect(twoYearsAgoText).toContain('Nora Example');
      expect(twoYearsAgoText).toContain('Lina Example');
      expect(twoYearsAgoText).not.toContain('customer-led survey');
      expect(twoYearsAgoText).not.toContain('instructor-led training');

      const inCharge2022 = await readSlotHistory(engine, 'Who was in charge of Summit Crest Example in 2022?', scope, readScope, AS_OF);
      expect(inCharge2022).not.toBeNull();
      const inCharge2022Text = inCharge2022!.rows.map(r => r.fact).join('\n');
      expect(inCharge2022Text).toContain('Nora Example');
      expect(inCharge2022Text).not.toContain('customer-led survey');
      expect(inCharge2022Text).not.toContain('instructor-led training');

      const opsTwoYearsAgo = await readSlotHistory(engine, "Who was in charge of Summit Crest Example's operations two years ago?", scope, readScope, AS_OF);
      expect(opsTwoYearsAgo).not.toBeNull();
      const opsTwoYearsAgoText = opsTwoYearsAgo!.rows.map(r => r.fact).join('\n');
      expect(opsTwoYearsAgoText).toContain('Lina Example');
      expect(opsTwoYearsAgoText).not.toContain('Owen Example');

      // 6b. "Who ran <Company> before 2024?" retains active/passive entity-object leads while excluding hyphenated compounds & passive prepositional mentions
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ' +
        "($1, 'companies/summit-crest-example', 'Summit Crest Example was run by Pia Example.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2019-06-01T00:00:00Z'::timestamptz), " +
        "($1, 'companies/summit-crest-example', 'We ran Summit Crest Example-specific benchmarks.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-06-01T00:00:00Z'::timestamptz), " +
        "($1, 'companies/summit-crest-example', 'A proposal for Summit Crest Example was run by legal counsel for approval.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-07-01T00:00:00Z'::timestamptz)",
        [sourceId],
      );
      const ranEntity = await readSlotHistory(engine, 'Who ran Summit Crest Example before 2024?', scope, readScope, AS_OF);
      expect(ranEntity).not.toBeNull();
      const ranEntityText = ranEntity!.rows.map(r => r.fact).join('\n');
      expect(ranEntityText).toContain('Mina Example ran Summit Crest Example.');
      expect(ranEntityText).toContain('Summit Crest Example was run by Pia Example.');
      expect(ranEntityText).toContain('Nora Example');
      expect(ranEntityText).not.toContain('benchmark tests');
      expect(ranEntityText).not.toContain('Example-specific benchmarks');
      expect(ranEntityText).not.toContain('legal counsel for approval');

      // 6c. Domain modifier "early intervention" stays intact (not stripped to "intervention"), and "suppliers of <Entity> hardware" keeps explicit hardware scope
      await putPage(engine, sourceId, 'companies/harbor-care-example', page('company', 'Harbor Care Example', 'Clinic group.'));
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status) VALUES ' +
        "($1, 'companies/harbor-care-example', 'Harbor Care Example used EarlyCare Example for early intervention.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2022-01-10T00:00:00Z'::timestamptz, 'vendor:early_intervention', 'EarlyCare Example', $2, 'active'), " +
        "($1, 'companies/harbor-care-example', 'Harbor Care Example used GeneralInt Example for intervention.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2022-02-10T00:00:00Z'::timestamptz, 'vendor:intervention', 'GeneralInt Example', $3, 'active'), " +
        "($1, 'companies/harbor-care-example', 'Harbor Care Example used SwiftMove Example for logistics.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2022-03-10T00:00:00Z'::timestamptz, 'vendor:logistics', 'SwiftMove Example', $4, 'active'), " +
        "($1, 'companies/harbor-care-example', 'Harbor Care Example used PayFast Example for payroll.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2022-04-10T00:00:00Z'::timestamptz, 'vendor:payroll', 'PayFast Example', $5, 'active')",
        [sourceId, valueHash('EarlyCare Example'), valueHash('GeneralInt Example'), valueHash('SwiftMove Example'), valueHash('PayFast Example')],
      );
      const earlyInt = await readSlotHistory(engine, 'Which early intervention providers did Harbor Care Example use before 2024?', scope, readScope, AS_OF);
      expect(earlyInt).not.toBeNull();
      const earlyIntText = earlyInt!.rows.map(r => r.fact).join('\n');
      expect(earlyIntText).toContain('EarlyCare Example');
      expect(earlyIntText).not.toContain('GeneralInt Example');

      const hardwareSuppliers = await readSlotHistory(engine, 'Who were the suppliers of Harbor Care Example hardware before 2024?', scope, readScope, AS_OF);
      expect(hardwareSuppliers).not.toBeNull();
      expect(hardwareSuppliers!.rows).toHaveLength(0);

      // 6d. Option B structural guards:
      // - "Where did <Person> work from in 2021?" keeps work-location facts instead of narrowing to employer
      await putPage(engine, sourceId, 'people/devon-example', page('person', 'Devon Example', 'Engineer.'));
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status) VALUES ' +
        "($1, 'people/devon-example', 'Devon Example joined Beacon Example.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2020-01-01T00:00:00Z'::timestamptz, 'employer', 'Beacon Example', $2, 'active'), " +
        "($1, 'people/devon-example', 'Devon Example worked from the Denver office.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2020-02-01T00:00:00Z'::timestamptz, 'location', 'Denver', $3, 'active')",
        [sourceId, valueHash('Beacon Example'), valueHash('Denver')],
      );
      const workFrom = await readSlotHistory(engine, 'Where did Devon Example work from in 2021?', scope, readScope, AS_OF);
      expect(workFrom).not.toBeNull();
      expect(workFrom!.rows.map(r => r.fact).join('\n')).toContain('Denver office');

      // - Pre-date adverbs ("exactly two years ago", "shortly before 2024") do not become explicit scopes;
      //   "ran the startup" matches LEAD_ORG_OBJECTS; unrelated "led its industry" / "led visitors" are excluded
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ' +
        "($1, 'companies/summit-crest-example', 'Tara Example ran the startup until 2022.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2019-01-01T00:00:00Z'::timestamptz), " +
        "($1, 'companies/summit-crest-example', 'Summit Crest Example led its industry in revenue.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-05-01T00:00:00Z'::timestamptz), " +
        "($1, 'companies/summit-crest-example', 'The guide led visitors through the factory.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-05-02T00:00:00Z'::timestamptz)",
        [sourceId],
      );
      for (const q of [
        'Who was in charge of Summit Crest Example exactly two years ago?',
        'Who was in charge of Summit Crest Example shortly before 2024?',
      ]) {
        const res = await readSlotHistory(engine, q, scope, readScope, AS_OF);
        expect(res).not.toBeNull();
        const text = res!.rows.map(r => r.fact).join('\n');
        expect(text).toContain('Nora Example');
        expect(text).toContain('Tara Example ran the startup until 2022.');
        expect(text).not.toContain('led its industry');
        expect(text).not.toContain('led visitors');
      }
    }, 60_000);

    test('GST-5061 Gap 1: stripping entity between led/leading/headed/ran and temporal prepositions preserves lead routing with false-positive guards', async () => {
      const scope = { sourceIds: [sourceId], worldOnly: false, excludePrivate: false };
      const readScope = { sourceIds: [sourceId], excludePrivate: false };
      const AS_OF = '2026-12-01';

      // Slotted project lead behind 20 dated distractors (phrased without the verb "led" so lexical fallback cannot mask a dropped lead dimension)
      await putPage(engine, sourceId, 'projects/project-heron', page('project', 'Project Heron', 'Core platform initiative.'));
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status) VALUES ' +
        "($1, 'projects/project-heron', 'Tessa Example is the lead of Project Heron.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-01-10T00:00:00Z'::timestamptz, 'lead', 'Tessa Example', $2, 'active'), " +
        "($1, 'projects/project-heron', 'Rohan Example took over as lead of Project Heron.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-10-01T00:00:00Z'::timestamptz, 'lead', 'Rohan Example', $3, 'active')",
        [sourceId, valueHash('Tessa Example'), valueHash('Rohan Example')],
      );
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ' +
        "($1, 'projects/project-heron', 'Project Heron passed the safety audit.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-07-22T00:00:00Z'::timestamptz), " +
        "($1, 'projects/project-heron', 'Project Heron team flew to Denver.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-07-23T00:00:00Z'::timestamptz), " +
        "($1, 'projects/project-heron', 'Project Heron benchmark tests finished in 12s.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-07-24T00:00:00Z'::timestamptz)",
        [sourceId],
      );
      for (let d = 1; d <= 20; d++) {
        await engine.executeRaw(
          "INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ($1, 'projects/project-heron', $2, 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, $3::timestamptz)",
          [sourceId, `Project Heron logged checkpoint ${d}.`, `2025-07-${String(d).padStart(2, '0')}T12:00:00Z`],
        );
      }

      for (const q of [
        'Who led Project Heron on August 1, 2025?',
        'Who led Project Heron on 2025-08-01?',
        'Who was leading Project Heron on August 1, 2025?',
        'Who led Project Heron up to August 1, 2025?',
        'Who headed Project Heron over the course of 2025?',
        'Who headed Project Heron back in 2025?',
        'Who was head of Project Heron on August 1, 2025?',
        'Who ran Project Heron on August 1, 2025?',
        'Who ran Project Heron until August 1, 2025?',
      ]) {
        const res = await readSlotHistory(engine, q, scope, readScope, AS_OF);
        expect(res).not.toBeNull();
        const text = res!.rows.map(r => r.fact).join('\n');
        expect(text).toContain('Tessa Example is the lead of Project Heron.');
        expect(text).not.toContain('logged checkpoint');
        expect(res!.fallbackRows ?? []).toHaveLength(0);
      }

      // Unslotted project lead behind 20 dated distractors (no literal "led" token in facts)
      await putPage(engine, sourceId, 'projects/project-kestrel', page('project', 'Project Kestrel', 'Search initiative.'));
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ' +
        "($1, 'projects/project-kestrel', 'Bram Example was in charge of Project Kestrel.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-01-15T00:00:00Z'::timestamptz), " +
        "($1, 'projects/project-kestrel', 'Kira Example took over Project Kestrel.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-11-01T00:00:00Z'::timestamptz)",
        [sourceId],
      );
      for (let d = 1; d <= 20; d++) {
        await engine.executeRaw(
          "INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ($1, 'projects/project-kestrel', $2, 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, $3::timestamptz)",
          [sourceId, `Project Kestrel synced build ${d}.`, `2025-07-${String(d).padStart(2, '0')}T12:00:00Z`],
        );
      }
      const kestrelRes = await readSlotHistory(engine, 'Who led Project Kestrel on August 1, 2025?', scope, readScope, AS_OF);
      expect(kestrelRes).not.toBeNull();
      expect(kestrelRes!.rows.map(r => r.fact)).toEqual([
        'Bram Example was in charge of Project Kestrel.',
        'Kira Example took over Project Kestrel.',
      ]);
      expect(kestrelRes!.fallbackRows ?? []).toHaveLength(0);

      // Kind-word prefix expansion ("Project Albatross" -> projects/albatross) also preserves lead routing
      await putPage(engine, sourceId, 'projects/albatross', page('project', 'Albatross', 'Storage initiative.'));
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status) VALUES ' +
        "($1, 'projects/albatross', 'Nora Example is the lead of Albatross.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-02-01T00:00:00Z'::timestamptz, 'lead', 'Nora Example', $2, 'active')",
        [sourceId, valueHash('Nora Example')],
      );
      for (let d = 1; d <= 20; d++) {
        await engine.executeRaw(
          "INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ($1, 'projects/albatross', $2, 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, $3::timestamptz)",
          [sourceId, `Albatross archived snapshot ${d}.`, `2025-07-${String(d).padStart(2, '0')}T12:00:00Z`],
        );
      }
      const albatrossRes = await readSlotHistory(engine, 'Who led Project Albatross on August 1, 2025?', scope, readScope, AS_OF);
      expect(albatrossRes).not.toBeNull();
      expect(albatrossRes!.rows.map(r => r.fact)).toEqual(['Nora Example is the lead of Albatross.']);
      expect(albatrossRes!.fallbackRows ?? []).toHaveLength(0);

      // False-positive guards: real phrasal verbs, artifact objects, entity-name cues, and present tense stay guarded
      const phrasalAudit = await readSlotHistory(engine, 'Who led on the safety audit for Project Heron on August 1, 2025?', scope, readScope, AS_OF);
      expect(phrasalAudit).not.toBeNull();
      expect(phrasalAudit!.rows.map(r => r.fact).join('\n')).toContain('safety audit');
      expect(phrasalAudit!.rows.map(r => r.fact).join('\n')).not.toContain('Tessa Example');

      const headedDenver = await readSlotHistory(engine, 'Who headed to Denver for Project Heron on August 1, 2025?', scope, readScope, AS_OF);
      expect(headedDenver).not.toBeNull();
      expect(headedDenver!.rows.map(r => r.fact).join('\n')).toContain('flew to Denver');
      expect(headedDenver!.rows.map(r => r.fact).join('\n')).not.toContain('Tessa Example');

      const ranBenchmarks = await readSlotHistory(engine, 'Who ran Project Heron benchmark tests before August 1, 2025?', scope, readScope, AS_OF);
      expect(ranBenchmarks).not.toBeNull();
      expect(ranBenchmarks!.rows.map(r => r.fact).join('\n')).toContain('benchmark tests');
      expect(ranBenchmarks!.rows.map(r => r.fact).join('\n')).not.toContain('Tessa Example');

      await putPage(engine, sourceId, 'companies/lead-works-example', page('company', 'Lead Works Example', 'Materials company.'));
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status) VALUES ' +
        "($1, 'companies/lead-works-example', 'Lead Works Example headquarters is in Boise.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-01-01T00:00:00Z'::timestamptz, 'location', 'Boise', $2, 'active'), " +
        "($1, 'companies/lead-works-example', 'Sam Example led Lead Works Example.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-01-02T00:00:00Z'::timestamptz, 'lead', 'Sam Example', $3, 'active')",
        [sourceId, valueHash('Boise'), valueHash('Sam Example')],
      );
      const leadWorksHq = await readSlotHistory(engine, 'Where was Lead Works Example headquartered on August 1, 2025?', scope, readScope, AS_OF);
      expect(leadWorksHq).not.toBeNull();
      expect(leadWorksHq!.rows.map(r => r.fact)).toEqual(['Lead Works Example headquarters is in Boise.']);

      expect(await readSlotHistory(engine, 'Who leads Project Heron?', scope, readScope, AS_OF)).toBeNull();
    }, 60_000);

    test('GST-5061 Gap 2: unslotted role cues match works/working/work as while vetoing idiomatic works-as-expected phrases', async () => {
      const scope = { sourceIds: [sourceId], worldOnly: false, excludePrivate: false };
      const readScope = { sourceIds: [sourceId], excludePrivate: false };
      const AS_OF = '2026-12-01';

      await putPage(engine, sourceId, 'people/maya-example', page('person', 'Maya Example', 'Data scientist.'));
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ' +
        "($1, 'people/maya-example', 'Maya Example works as Staff Data Scientist.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-01-10T00:00:00Z'::timestamptz), " +
        "($1, 'people/maya-example', 'Maya Example is working as Principal Researcher.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-04-01T00:00:00Z'::timestamptz), " +
        "($1, 'people/maya-example', 'Maya Example works as Counsel as of May 2025.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-05-01T00:00:00Z'::timestamptz), " +
        "($1, 'people/maya-example', 'Maya Example used to work as Quantitative Specialist.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-03-01T00:00:00Z'::timestamptz), " +
        "($1, 'people/maya-example', 'Maya Example prototype works as expected.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-07-01T00:00:00Z'::timestamptz), " +
        "($1, 'people/maya-example', 'Maya Example integration is working as intended.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-07-02T00:00:00Z'::timestamptz), " +
        "($1, 'people/maya-example', 'Maya Example workflow works as designed.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-07-03T00:00:00Z'::timestamptz), " +
        "($1, 'people/maya-example', 'Maya Example rollout works as planned.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-07-04T00:00:00Z'::timestamptz), " +
        "($1, 'people/maya-example', 'Maya Example works as fast as possible on reviews.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-07-05T00:00:00Z'::timestamptz), " +
        "($1, 'people/maya-example', 'Maya Example is working as part of the incident crew.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-07-06T00:00:00Z'::timestamptz)",
        [sourceId],
      );
      for (let d = 1; d <= 20; d++) {
        await engine.executeRaw(
          "INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ($1, 'people/maya-example', $2, 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, $3::timestamptz)",
          [sourceId, `Maya Example attended standup ${d}.`, `2025-06-${String(d).padStart(2, '0')}T12:00:00Z`],
        );
      }

      for (const q of [
        'What role did Maya Example hold on August 1, 2025?',
        'What did Maya Example work as on August 1, 2025?',
        'What roles has Maya Example held over time?',
      ]) {
        const res = await readSlotHistory(engine, q, scope, readScope, AS_OF);
        expect(res).not.toBeNull();
        const text = res!.rows.map(r => r.fact).join('\n');
        expect(text).toContain('works as Staff Data Scientist');
        expect(text).toContain('is working as Principal Researcher');
        expect(text).toContain('works as Counsel as of May 2025');
        expect(text).toContain('used to work as Quantitative Specialist');
        expect(text).not.toContain('works as expected');
        expect(text).not.toContain('working as intended');
        expect(text).not.toContain('works as designed');
        expect(text).not.toContain('works as planned');
        expect(text).not.toContain('works as fast as possible');
        expect(text).not.toContain('working as part of');
        expect(text).not.toContain('attended standup');
        expect(res!.fallbackRows ?? []).toHaveLength(0);
      }
    }, 60_000);

    test('GST-5061 Gap 3: deal renewal price paraphrases route to pricing and match renewal stems without duration/date/in-charge false positives', async () => {
      const scope = { sourceIds: [sourceId], worldOnly: false, excludePrivate: false };
      const readScope = { sourceIds: [sourceId], excludePrivate: false };
      const AS_OF = '2026-12-01';

      // 3a. Unslotted deal renewal pricing behind 20 dated distractors
      await putPage(engine, sourceId, 'deals/cinder-deal', page('deal', 'Cinder Deal', 'Enterprise contract.'));
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ' +
        "($1, 'deals/cinder-deal', 'The Cinder Deal annual renewal is $85,000.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-03-01T00:00:00Z'::timestamptz), " +
        "($1, 'deals/cinder-deal', 'The Cinder Deal renewal increased to $110,000 per year.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-03-01T00:00:00Z'::timestamptz), " +
        "($1, 'deals/cinder-deal', 'The Cinder Deal renewed for $135,000/yr.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2026-03-01T00:00:00Z'::timestamptz), " +
        "($1, 'deals/cinder-deal', 'The Cinder Deal was renewed for 2 years.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-07-22T00:00:00Z'::timestamptz), " +
        "($1, 'deals/cinder-deal', 'The Cinder Deal was billed as the flagship rollout.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-07-23T00:00:00Z'::timestamptz), " +
        "($1, 'deals/cinder-deal', 'The Cinder Deal team charged ahead on launch.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-07-24T00:00:00Z'::timestamptz)",
        [sourceId],
      );
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status) VALUES ' +
        "($1, 'deals/cinder-deal', 'The Cinder Deal renewal date was September 1.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-02-01T00:00:00Z'::timestamptz, 'renewal_date', 'September 1', $2, 'active')",
        [sourceId, valueHash('September 1')],
      );
      for (let d = 1; d <= 20; d++) {
        await engine.executeRaw(
          "INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ($1, 'deals/cinder-deal', $2, 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, $3::timestamptz)",
          [sourceId, `The Cinder Deal quarterly check-in ${d} completed.`, `2025-07-${String(d).padStart(2, '0')}T12:00:00Z`],
        );
      }

      for (const q of [
        'As of August 1, 2025, what did I think the Cinder Deal renewed for each year?',
        'As of 2025-08-01, what did I think the Cinder Deal renewed for?',
        'How much did the Cinder Deal renew for per year in 2025?',
        'What did the Cinder Deal renew at in 2025?',
        'How much did the Cinder Deal cost each year as of August 1, 2025?',
        'What was the Cinder Deal renewal cost as of August 1, 2025?',
      ]) {
        const res = await readSlotHistory(engine, q, scope, readScope, AS_OF);
        expect(res).not.toBeNull();
        const text = res!.rows.map(r => r.fact).join('\n');
        expect(text).toContain('$85,000');
        expect(text).toContain('$110,000');
        expect(text).toContain('$135,000');
        expect(text).not.toContain('quarterly check-in');
        expect(text).not.toContain('flagship rollout');
        expect(text).not.toContain('charged ahead');
        expect(res!.fallbackRows ?? []).toHaveLength(0);
      }
      // Cost query (no "renew" topic term) must not pull the 2-year duration fact as pricing
      const costOnly = await readSlotHistory(engine, 'How much did the Cinder Deal cost each year as of August 1, 2025?', scope, readScope, AS_OF);
      expect(costOnly).not.toBeNull();
      expect(costOnly!.rows.map(r => r.fact).join('\n')).not.toContain('renewed for 2 years');

      // 3b. Tagged multi-valued price/pricing on deals/linden (title without "Deal") + 20 distractors mentioning "deal"
      await putPage(engine, sourceId, 'deals/linden', page('deal', 'Linden', 'Annual platform contract.'));
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status) VALUES ' +
        "($1, 'deals/linden', 'Linden base tier is $40,000.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-01-15T00:00:00Z'::timestamptz, 'price', '$40,000', $2, 'active'), " +
        "($1, 'deals/linden', 'Linden annual renewal rose to $52,000.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-01-15T00:00:00Z'::timestamptz, 'pricing', '$52,000', $3, 'active')",
        [sourceId, valueHash('$40,000'), valueHash('$52,000')],
      );
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ' +
        "($1, 'deals/linden', 'Linden renewal was priced at €48,000.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-05-01T00:00:00Z'::timestamptz), " +
        "($1, 'deals/linden', 'Linden security compliance drove the 2-year extension.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-07-25T00:00:00Z'::timestamptz)",
        [sourceId],
      );
      for (let d = 1; d <= 20; d++) {
        await engine.executeRaw(
          "INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ($1, 'deals/linden', $2, 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, $3::timestamptz)",
          [sourceId, `Linden deal review ${d} finished.`, `2025-07-${String(d).padStart(2, '0')}T12:00:00Z`],
        );
      }

      const lindenPrice = await readSlotHistory(engine, 'As of August 1, 2025, what did I think the Linden deal renewed for each year?', scope, readScope, AS_OF);
      expect(lindenPrice).not.toBeNull();
      const lindenText = lindenPrice!.rows.map(r => r.fact).join('\n');
      expect(lindenText).toContain('$40,000');
      expect(lindenText).toContain('$52,000');
      expect(lindenText).toContain('€48,000');
      expect(lindenText).not.toContain('deal review');
      expect(lindenPrice!.fallbackRows ?? []).toHaveLength(0);

      // 3c. Non-currency renewal fact matches via renewal -> renew stemming
      await putPage(engine, sourceId, 'deals/cedar-deal', page('deal', 'Cedar Deal', 'Partner agreement.'));
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ' +
        "($1, 'deals/cedar-deal', 'The Cedar Deal renewal was waived for existing seats.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-02-10T00:00:00Z'::timestamptz)",
        [sourceId],
      );
      for (let d = 1; d <= 20; d++) {
        await engine.executeRaw(
          "INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ($1, 'deals/cedar-deal', $2, 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, $3::timestamptz)",
          [sourceId, `The Cedar Deal support ticket ${d} closed.`, `2025-07-${String(d).padStart(2, '0')}T12:00:00Z`],
        );
      }
      const cedarRes = await readSlotHistory(engine, 'As of August 1, 2025, what did I think the Cedar Deal renewed for each year?', scope, readScope, AS_OF);
      expect(cedarRes).not.toBeNull();
      expect(cedarRes!.rows.map(r => r.fact)).toEqual(['The Cedar Deal renewal was waived for existing seats.']);

      // 3d. False-positive guards: present tense, renewal date, duration/time clauses, in-charge-of, and transitive "what cost X the Y"
      expect(await readSlotHistory(engine, 'What does the Cinder Deal renew for each year?', scope, readScope, AS_OF)).toBeNull();
      expect(await readSlotHistory(engine, 'How much does the Cinder Deal cost now?', scope, readScope, AS_OF)).toBeNull();
      expect(await readSlotHistory(engine, 'What is the current renewal cost of the Cinder Deal?', scope, readScope, AS_OF)).toBeNull();

      // Renewal date routes to deadline, not pricing (price-only rows stay out)
      const renewalDate = await readSlotHistory(engine, 'What was the renewal date for the Cinder Deal as of August 1, 2025?', scope, readScope, AS_OF);
      expect(renewalDate).not.toBeNull();
      expect(renewalDate!.rows[0]?.fact).toContain('September 1');

      // Renewal duration / time-endpoint queries must NOT route to pricing (the tagged price-only "$40,000" row without "renew" must stay out)
      for (const nonPriceQ of [
        'What caused the Linden deal to be renewed for 2 years in 2025?',
        'What happened when the Linden deal renewed for another year in 2025?',
        'What happened when the Linden deal renewed at the end of 2025?',
      ]) {
        const res = await readSlotHistory(engine, nonPriceQ, scope, readScope, AS_OF);
        expect(res).not.toBeNull();
        expect(res!.rows.map(r => r.fact).join('\n')).not.toContain('base tier is $40,000');
      }

      // "in charge of" and transitive "what cost <Entity> the partnership" must NOT route to pricing
      const inChargeTeam = await readSlotHistory(engine, 'What team was Linden in charge of in 2025?', scope, readScope, AS_OF);
      expect(inChargeTeam).not.toBeNull();
      expect(inChargeTeam!.rows.map(r => r.fact).join('\n')).not.toContain('base tier is $40,000');

      const costPartnership = await readSlotHistory(engine, 'What cost Linden the partnership in 2025?', scope, readScope, AS_OF);
      expect(costPartnership).not.toBeNull();
      expect(costPartnership!.rows.map(r => r.fact).join('\n')).not.toContain('base tier is $40,000');

      // 3e. Transitive "renew <Deal> for" and "bill <Deal> for" also route to pricing and exclude deadline rows
      for (const transitiveQ of [
        'On August 1, 2025, what did we renew the Cinder Deal for each year?',
        'On August 1, 2025, what did we bill the Cinder Deal for each year?',
      ]) {
        const res = await readSlotHistory(engine, transitiveQ, scope, readScope, AS_OF);
        expect(res).not.toBeNull();
        const text = res!.rows.map(r => r.fact).join('\n');
        expect(text).toContain('$85,000');
        expect(text).toContain('$110,000');
        expect(text).not.toContain('September 1');
        expect(res!.fallbackRows ?? []).toHaveLength(0);
      }
    }, 60_000);

    test('GST-5061 review regression guards: role work-as-before, determiner+entity team/project/employer parity, and employer/location work-stem filtering', async () => {
      const scope = { sourceIds: [sourceId], worldOnly: false, excludePrivate: false };
      const readScope = { sourceIds: [sourceId], excludePrivate: false };
      const AS_OF = '2026-12-01';

      // 1. "work as before 2025" still routes to slotted role history; fact "works as before" remains vetoed;
      //    employer ("Where did X work on ...") and location ("Where did X work from on ...") exclude unrelated work-verb distractors
      await putPage(engine, sourceId, 'people/elena-example', page('person', 'Elena Example', 'Engineer.'));
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status) VALUES ' +
        "($1, 'people/elena-example', 'Elena Example became Staff Engineer.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-01-10T00:00:00Z'::timestamptz, 'role', 'Staff Engineer', $2, 'active'), " +
        "($1, 'people/elena-example', 'Elena Example was promoted to Director.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-09-01T00:00:00Z'::timestamptz, 'role', 'Director', $3, 'active'), " +
        "($1, 'people/elena-example', 'Elena Example joined Northgate Corp.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-02-01T00:00:00Z'::timestamptz, 'employer', 'Northgate Corp', $4, 'active'), " +
        "($1, 'people/elena-example', 'Elena Example moved to Austin.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-03-01T00:00:00Z'::timestamptz, 'location', 'Austin', $5, 'active')",
        [sourceId, valueHash('Staff Engineer'), valueHash('Director'), valueHash('Northgate Corp'), valueHash('Austin')],
      );
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ' +
        "($1, 'people/elena-example', 'Elena Example worked from Denver in 2023.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-03-01T00:00:00Z'::timestamptz), " +
        "($1, 'people/elena-example', 'Elena Example worked from scratch on the parser.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-05-01T00:00:00Z'::timestamptz), " +
        "($1, 'people/elena-example', 'Elena Example worked from 9am to 5pm.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-06-01T00:00:00Z'::timestamptz), " +
        "($1, 'people/elena-example', 'Elena Example prototype works as before.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-07-01T00:00:00Z'::timestamptz), " +
        "($1, 'people/elena-example', 'Elena Example prototype works as expected.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-07-02T00:00:00Z'::timestamptz), " +
        "($1, 'people/elena-example', 'Elena Example worked on the migration sprint.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-07-03T00:00:00Z'::timestamptz)",
        [sourceId],
      );

      for (const roleQ of [
        'What did Elena Example work as before 2025?',
        'What was Elena Example working as before the reorg in 2025?',
      ]) {
        const res = await readSlotHistory(engine, roleQ, scope, readScope, AS_OF);
        expect(res).not.toBeNull();
        const text = res!.rows.map(r => r.fact).join('\n');
        expect(text).toContain('Staff Engineer');
        expect(text).not.toContain('works as before');
        expect(text).not.toContain('works as expected');
        expect(text).not.toContain('migration sprint');
      }

      const empRes = await readSlotHistory(engine, 'Where did Elena Example work on August 1, 2025?', scope, readScope, AS_OF);
      expect(empRes).not.toBeNull();
      const empText = empRes!.rows.map(r => r.fact).join('\n');
      expect(empText).toContain('Northgate Corp');
      expect(empText).not.toContain('works as expected');
      expect(empText).not.toContain('migration sprint');

      const locRes = await readSlotHistory(engine, 'Where did Elena Example work from on August 1, 2025?', scope, readScope, AS_OF);
      expect(locRes).not.toBeNull();
      const locText = locRes!.rows.map(r => r.fact).join('\n');
      expect(locText).toContain('Austin');
      expect(locText).toContain('worked from Denver in 2023');
      expect(locText).not.toContain('worked from scratch');
      expect(locText).not.toContain('9am to 5pm');
      expect(locText).not.toContain('works as expected');
      expect(locText).not.toContain('migration sprint');

      const loc2023 = await readSlotHistory(engine, 'Where did Elena Example work from in 2023?', scope, readScope, AS_OF);
      expect(loc2023).not.toBeNull();
      const loc2023Text = loc2023!.rows.map(r => r.fact).join('\n');
      expect(loc2023!.rows[0]?.fact).toContain('worked from Denver in 2023');
      expect(loc2023Text).not.toContain('worked from scratch');
      expect(loc2023Text).not.toContain('9am to 5pm');
      expect(loc2023Text).not.toContain('migration sprint');

      // 2. Determiner + entity + noun parity for team, project, and employer noun-work veto
      await putPage(engine, sourceId, 'companies/ridgeway-example', page('company', 'Ridgeway Example', 'Cloud vendor.'));
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status) VALUES ' +
        "($1, 'companies/ridgeway-example', 'Ridgeway Example operated under Core Infra.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-01-15T00:00:00Z'::timestamptz, 'team', 'Core Infra', $2, 'active'), " +
        "($1, 'companies/ridgeway-example', 'Ridgeway Example shipped Harbor Search.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-04-01T00:00:00Z'::timestamptz, 'project', 'Harbor Search', $3, 'active')",
        [sourceId, valueHash('Core Infra'), valueHash('Harbor Search')],
      );
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ' +
        "($1, 'companies/ridgeway-example', 'Ridgeway Example work was archived in cold storage.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-05-01T00:00:00Z'::timestamptz)",
        [sourceId],
      );
      for (let d = 1; d <= 18; d++) {
        await engine.executeRaw(
          "INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ($1, 'companies/ridgeway-example', $2, 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, $3::timestamptz)",
          [sourceId, `Ridgeway Example logged status ping ${d}.`, `2024-06-${String(d).padStart(2, '0')}T12:00:00Z`],
        );
      }

      for (const teamQ of [
        'What was the Ridgeway Example team in 2024?',
        'Which Ridgeway Example team was active in 2024?',
      ]) {
        const res = await readSlotHistory(engine, teamQ, scope, readScope, AS_OF);
        expect(res).not.toBeNull();
        expect(res!.rows.map(r => r.fact).join('\n')).toContain('Core Infra');
        expect(res!.rows.map(r => r.fact).join('\n')).not.toContain('status ping');
      }

      const projRes = await readSlotHistory(engine, 'What Ridgeway Example project shipped in 2024?', scope, readScope, AS_OF);
      expect(projRes).not.toBeNull();
      expect(projRes!.rows.map(r => r.fact).join('\n')).toContain('Harbor Search');
      expect(projRes!.rows.map(r => r.fact).join('\n')).not.toContain('status ping');

      const nounWorkRes = await readSlotHistory(engine, 'Where was the Ridgeway Example work stored in 2024?', scope, readScope, AS_OF);
      expect(nounWorkRes).not.toBeNull();
      expect(nounWorkRes!.rows.map(r => r.fact).join('\n')).toContain('archived in cold storage');

      // 3. Employer possessive lookbehind parity with entity placeholder ("Bob's Ridgeway Example work")
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status) VALUES ' +
        "($1, 'companies/ridgeway-example', 'Ridgeway Example work archive entered Glacier status.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2024-05-15T00:00:00Z'::timestamptz, 'status', 'Glacier', $2, 'active')",
        [sourceId, valueHash('Glacier')],
      );
      const possWorkRes = await readSlotHistory(engine, "Where was Bob's Ridgeway Example work archived in 2024?", scope, readScope, AS_OF);
      expect(possWorkRes).not.toBeNull();
      const possWorkText = possWorkRes!.rows.map(r => r.fact).join('\n');
      expect(possWorkText).toContain('archived in cold storage');
      expect(possWorkText).toContain('Glacier status');

      // 4. Work-modality adverbs and "out of" / "remotely in" stay on Tier 1 for unslotted location, employer, and role facts
      await putPage(engine, sourceId, 'people/mira-example', page('person', 'Mira Example', 'Product designer.'));
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status) VALUES ' +
        "($1, 'people/mira-example', 'Mira Example moved to Tokyo.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-02-01T00:00:00Z'::timestamptz, 'location', 'Tokyo', $2, 'active'), " +
        "($1, 'people/mira-example', 'Mira Example joined Beta Labs.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-02-01T00:00:00Z'::timestamptz, 'employer', 'Beta Labs', $3, 'active'), " +
        "($1, 'people/mira-example', 'Mira Example became VP of Design.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-02-01T00:00:00Z'::timestamptz, 'role', 'VP of Design', $4, 'active')",
        [sourceId, valueHash('Tokyo'), valueHash('Beta Labs'), valueHash('VP of Design')],
      );
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ' +
        "($1, 'people/mira-example', 'Mira Example worked remotely from Austin.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-03-01T00:00:00Z'::timestamptz), " +
        "($1, 'people/mira-example', 'Mira Example worked out of the London office.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-06-01T00:00:00Z'::timestamptz), " +
        "($1, 'people/mira-example', 'Mira Example worked remotely in Lisbon.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-09-01T00:00:00Z'::timestamptz), " +
        "($1, 'people/mira-example', 'Mira Example worked out of necessity during the outage.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-10-01T00:00:00Z'::timestamptz), " +
        "($1, 'people/mira-example', 'Mira Example worked remotely for Northstar Corp.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-04-01T00:00:00Z'::timestamptz), " +
        "($1, 'people/mira-example', 'Mira Example worked part-time at Delta Studio.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-08-01T00:00:00Z'::timestamptz), " +
        "($1, 'people/mira-example', 'Mira Example worked part-time as a design consultant.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-05-01T00:00:00Z'::timestamptz), " +
        "($1, 'people/mira-example', 'Mira Example badge works as of March 2025.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-03-15T00:00:00Z'::timestamptz)",
        [sourceId],
      );

      const miraLoc = await readSlotHistory(engine, 'Where did Mira Example work from in 2023?', scope, readScope, AS_OF);
      expect(miraLoc).not.toBeNull();
      const miraLocText = miraLoc!.rows.map(r => r.fact).join('\n');
      expect(miraLocText).toContain('remotely from Austin');
      expect(miraLocText).toContain('out of the London office');
      expect(miraLocText).toContain('remotely in Lisbon');
      expect(miraLocText).not.toContain('out of necessity');

      const miraEmp = await readSlotHistory(engine, 'Where did Mira Example work in 2023?', scope, readScope, AS_OF);
      expect(miraEmp).not.toBeNull();
      const miraEmpText = miraEmp!.rows.map(r => r.fact).join('\n');
      expect(miraEmpText).toContain('remotely for Northstar Corp');
      expect(miraEmpText).toContain('part-time at Delta Studio');

      const miraRole = await readSlotHistory(engine, 'What did Mira Example work as in 2023?', scope, readScope, AS_OF);
      expect(miraRole).not.toBeNull();
      const miraRoleText = miraRole!.rows.map(r => r.fact).join('\n');
      expect(miraRoleText).toContain('part-time as a design consultant');
      expect(miraRoleText).not.toContain('badge works as of March 2025');

      const miraRoleAsOf = await readSlotHistory(engine, 'What did Mira Example work as as of August 1, 2025?', scope, readScope, AS_OF);
      expect(miraRoleAsOf).not.toBeNull();
      const miraRoleAsOfText = miraRoleAsOf!.rows.map(r => r.fact).join('\n');
      expect(miraRoleAsOfText).toContain('VP of Design');
      expect(miraRoleAsOfText).not.toContain('badge works as of March 2025');

      // 5. "work as of <date>" must NOT misroute to role and filter out non-role slotted or unslotted work facts
      await putPage(engine, sourceId, 'projects/kestrel-sync', page('project', 'Kestrel Sync', 'Data sync tool.'));
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status) VALUES ' +
        "($1, 'projects/kestrel-sync', 'Kestrel Sync reached Beta status.', 'event', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-05-01T00:00:00Z'::timestamptz, 'status', 'Beta', $2, 'active')",
        [sourceId, valueHash('Beta')],
      );
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from) VALUES ' +
        "($1, 'projects/kestrel-sync', 'Kestrel Sync used batch SQL polling to work with partner APIs.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2025-06-01T00:00:00Z'::timestamptz)",
        [sourceId],
      );
      const howWorkAsOf = await readSlotHistory(engine, 'How did Kestrel Sync work as of August 1, 2025?', scope, readScope, AS_OF);
      expect(howWorkAsOf).not.toBeNull();
      const howWorkAsOfText = howWorkAsOf!.rows.map(r => r.fact).join('\n');
      const howWorkAsOfAll = [...howWorkAsOf!.rows, ...(howWorkAsOf!.fallbackRows ?? [])].map(r => r.fact).join('\n');
      expect(howWorkAsOfText).toContain('batch SQL polling');
      expect(howWorkAsOfAll).toContain('Beta status');

      // 6. Short entity placeholder never inflates dimQuery past PAST_REFERENCE_CUE's {1,32} window
      await putPage(engine, sourceId, 'companies/nova', page('company', 'Nova', 'Cloud firm.'));
      await engine.executeRaw(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status) VALUES ' +
        "($1, 'companies/nova', 'Nova used Stratos Cloud as its cloud vendor.', 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, '2023-06-01T00:00:00Z'::timestamptz, 'vendor:cloud', 'Stratos Cloud', $2, 'active')",
        [sourceId, valueHash('Stratos Cloud')],
      );
      const latestBefore = await readSlotHistory(engine, 'What was the latest cloud vendor deal for Nova before 2024?', scope, readScope, AS_OF);
      expect(latestBefore).not.toBeNull();
      expect(latestBefore!.rows.map(r => r.fact).join('\n')).toContain('Stratos Cloud');
    }, 60_000);
  });
}
