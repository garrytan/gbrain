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
import { deriveSlotEnds, normalizeSlot, SLOT_DIMENSIONS, type SlotRow } from '../src/core/facts/slots.ts';
import { SLOT_TAG_SYSTEM, TAGGED_SLOT_DIMENSIONS, tagSlots } from '../src/core/facts/slot-tagging.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { applySlotEnds } from '../src/core/search/slot-ends.ts';
import { isTemporalHistoryQuery, readSlotHistory, slotHistoryDimension, slotWindows } from '../src/core/search/slot-history.ts';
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
  });
}
