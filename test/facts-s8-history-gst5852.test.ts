/**
 * GST-5852: Zero-LLM s8_history multi-version retrieval fixes (Fixes 1-6) across
 * facts-arm.ts, slot-history.ts, and fact-relevance.ts. Keyless, no network, no model calls.
 *
 * Covers:
 * - Fix 1: Chronological range endpoint exemptions in isCurrentValueQuery / hasHistoryCue.
 * - Fix 2: Guarded un-dated history, ordering, and plural-dimension cues + 40 negative controls.
 * - Fix 3: Distinct slotted heads and tier1 stints ahead of same-value restatements when !windows.length.
 * - Fix 4: Bounded Tier-2 fallback (<= 8) on unbounded multi-stint chains, honoring narrowedScopes & s6/s7 stability.
 * - Fix 5: Unbacked-key fallback in collectFactCandidates.entityFacts (single unambiguous key).
 * - Fix 6: General-history cross-entity recovery, custody verb/noun cues, and unbounded sibling dims (lead<->role, location<->address).
 * - Strict read-policy & privacy isolation across Fixes 4, 5, and 6 (worldOnly, excludePrivate, member-scoped,
 *   minTrust, suppressFlagged, withdrawn/superseded/expired, quarantined, cross-source).
 *
 * PGLite (repo-less) and Postgres through test/e2e/facts-s8-history-gst5852-postgres.test.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { valueHash } from '../src/core/chronicle/ontology.ts';
import { applyFactsBlock, hasHistoryCue, isCurrentValueQuery, MAX_FACTS_BLOCK_ROWS, matchQueryFacts, QUERY_FACTS_BLOCK_SHARE } from '../src/core/search/facts-arm.ts';
import { collectFactCandidates } from '../src/core/search/fact-relevance.ts';
import { isTemporalHistoryQuery, readSlotHistory, slotHistoryDimension } from '../src/core/search/slot-history.ts';
import { resultTokens } from '../src/core/search/token-budget.ts';
import { __resetPrivateVisibilityCacheForTests, withCallerAccess } from '../src/core/search/private-visibility.ts';
import { withTrustPromotion } from '../src/core/persistence/context.ts';
import type { TrustTier } from '../src/core/trust/tier.ts';
import { persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { newSource, page, putPage } from './helpers/pinned-questions-fixture.ts';

type Row = { result_type?: string; chunk_text?: string; fact_row?: { id: number } };
const CONVERSATION = 'cli:extract-conversation-facts:v1';
const AS_OF = '2026-12-10';

describe('GST-5852 Fix 1 & Fix 2: chronological range endpoints, un-dated history cues, and 40 negative controls', () => {
  test('Fix 1: chronological range endpoints and reverse-order phrases are exempted from isCurrentValueQuery and activate history', () => {
    const rangePositives = [
      "List Ana Example's cities from oldest to newest.",
      "List Ana Example's cities, oldest to newest.",
      "List Ana Example's roles from earliest to latest.",
      "Trace Acme Freight's HQ earliest to most recent.",
      'Give every vendor Project Alpha used from first to current.',
      'List the operations leads at Acme Freight from first to the current one.',
      'Starting with the oldest and ending with the most recent, list her roles.',
      'Starting with the earliest through the latest, name her employers.',
      "List Ana Example's jobs, most recent first.",
      "List Ana Example's jobs from newest to oldest.",
      "List Ana Example's jobs from most recent to earliest.",
      "Order Acme Freight's offices oldest-to-newest.",
      "List Ana Example's employers from her first job to her current job.",
      'From the beginning to now, who led Project Alpha?',
      'From start to present, list the vendors Project Alpha used.',
      'List every lead from current back to earliest.',
    ];
    for (const q of rangePositives) {
      expect(isCurrentValueQuery(q)).toBe(false);
      expect(hasHistoryCue(q, AS_OF)).toBe(true);
      expect(isTemporalHistoryQuery(q, AS_OF)).toBe(true);
    }
  });

  test('Fix 2: guarded un-dated history, ordering, progression, and plural-dimension cues activate across all BG1 kinds', () => {
    const undatedPositives = [
      "From the start, where has Ana Example lived?",
      "From the beginning, list Acme Freight's headquarters.",
      "Start to finish, what roles has Ana Example had?",
      "Beginning to end, who has led Project Alpha?",
      "Step by step, show Ana Example's employers.",
      "One by one, list the cities Ana Example lived in.",
      "Over the course of Project Alpha, who led it?",
      "What is the succession of operations leads at Acme Freight?",
      "List the successive vendors for Project Alpha.",
      "Show Ana Example's career track record.",
      "List Ana Example's employers in chronological order.",
      "List Ana Example's cities in date order.",
      "List Acme Freight's offices in time order.",
      "List Project Alpha's vendors in reverse order.",
      "Starting with the oldest, name Acme Freight's headquarters.",
      "Trace the history of Acme Freight's headquarters.",
      "Trace who has led Project Alpha.",
      "Walk through every vendor Project Alpha has used.",
      "Walk me through Ana Example's roles.",
      "Name all vendors Project Alpha has used.",
      "List every supplier Acme Freight contracted with.",
      "Name all the people who have led Project Alpha.",
      "List every person who has run operations at Acme Freight.",
      "Which vendors has Project Alpha used?",
      "What suppliers did Acme Freight contract with?",
      "List the head offices Acme Freight has had.",
      "Name the leaders who ran operations at Acme Freight.",
      "Which workplaces has Ana Example worked at?",
      "List the firms Ana Example has been employed by.",
      "Where has Ana Example resided from oldest to newest?",
    ];
    for (const q of undatedPositives) {
      expect(isCurrentValueQuery(q)).toBe(false);
      expect(isTemporalHistoryQuery(q, AS_OF)).toBe(true);
    }
  });

  test('Fix 1 & 2 negative controls: all 40 strict current-value, S1-S5, and technical queries stay false (0 ended-fact leakage)', () => {
    const negativeControls = [
      // Section 6.2 explicit controls (9)
      "What is Acme Example's current refund policy after the changes?",
      "What is Acme Example's latest valuation?",
      'Who is the oldest employee at Acme Example?',
      'What is the oldest open PR?',
      'Show the stack trace for the login error.',
      'Walk through setup for local PGLite.',
      'Which managers work at Acme Example?',
      'Which vendors support SSO?',
      'Where is the Acme Example offsite being held?',
      // S1-S5 non-history PUBLIC_PHRASING-style controls (14)
      'Where does Ana Example live?',
      'Where does Ana Example currently live?',
      'Where does Ana Example work?',
      "Who is Ana Example's current employer?",
      "What is Ana Example's role?",
      "What is Ana Example's current job title?",
      'Where is Acme Freight headquartered?',
      "Where is Acme Freight's HQ now?",
      'Who leads Project Alpha?',
      'Who is the current operations lead at Acme Freight?',
      'Who runs operations at Acme Freight?',
      'Who supplies Project Alpha?',
      'Which vendor does Project Alpha use?',
      'What is the current renewal price of the Cinder Deal?',
      // Additional GST-4534 / GST-4795 / GST-5061 / technical controls (17)
      "What is Acme Example's latest pricing since the changes?",
      'What is her current title?',
      'What is Acme Example 2026 plan?',
      'How many customers does Acme Example have, 2000 or more?',
      'Is $2020 the price of the annual plan?',
      "What are Acme Example's plans?",
      "What are Acme Example's prices?",
      "What are Acme Example's policies?",
      "What are Alice Example's projects?",
      "Who are Acme Example's advisors?",
      "Who are Acme Example's managers?",
      "Who are Acme Example's leads?",
      "Who are Acme Example's vendors?",
      'What does Alice Example do every day?',
      "After the policy changed, what is Acme Example's refund window now?",
      'What is the most recent first quarter report?',
      'What do I need in order to deploy gbrain?',
      'What is the first step to current compliance?',
      'Walk through the installation steps.',
      'Trace the bug in auth.ts.',
      // Red-team negative controls: infinitive 'to start' current-value & procedural 'step by step' / 'one by one' / 'in order'
      'Who is the latest to start at Acme Example?',
      'Who is the newest to start on the team?',
      'Which vendor is the most recent to start?',
      'Explain step by step how to configure the backup.',
      'Explain step by step how to configure logging in Postgres.',
      'Run the migration scripts one by one.',
      'Check the HTTP headers in order.',
      'Walk me through what to install on Linux.',
      'Why did the build fail step by step?',
      'Move the config files in order.',
      // Pass 3 cross-family negative controls: present-tense walk-through/have & hyphenated/noun-modifier first
      'Walk me through where Ana Example lives.',
      'Walk me through who leads Project Alpha.',
      'Which vendors have access to Project Alpha?',
      'Which managers have direct reports?',
      'What is the latest first-quarter revenue for Acme?',
      "What is Acme's most recent first-half revenue?",
      "Who is Acme's most recent first-time hire?",
      "Who is Acme's most recent first hire?",
      'What is the most recent first responder headcount?',
    ];
    expect(negativeControls.length).toBeGreaterThanOrEqual(39);
    for (const q of negativeControls) {
      expect(hasHistoryCue(q, AS_OF)).toBe(false);
      expect(isTemporalHistoryQuery(q, AS_OF)).toBe(false);
      expect(slotHistoryDimension(q, AS_OF)).toBeNull();
    }
    // Procedural how-to veto keeps hasHistoryCue false even when a domain noun appears
    expect(hasHistoryCue('Explain step by step how to configure roles in Postgres.', AS_OF)).toBe(false);
    // Past-auxiliary 'did X <verb>' questions keep history=true with step by step / one by one / in order
    for (const q of [
      'Where did she work, in order?',
      'Where did Bob live in order?',
      'Who did Acme Example hire, one by one?',
      'Which teams did he join, in order?',
      'What did she study, step by step?',
    ]) {
      expect(hasHistoryCue(q, AS_OF)).toBe(true);
    }
    // EVERY_PAST_VERBS String.raw fix: singular noun + 'has overseen' / 'has ever run'
    expect(isTemporalHistoryQuery('List every department Ana Example has overseen.', AS_OF)).toBe(true);
    expect(isTemporalHistoryQuery('Name every team Ana Example has ever run.', AS_OF)).toBe(true);
    // Past/perfect walk-through interrogative stays true while present-tense stays false above
    expect(hasHistoryCue('Walk me through where Ana Example has lived.', AS_OF)).toBe(true);
    expect(hasHistoryCue('Walk me through who led Project Alpha.', AS_OF)).toBe(true);
  });
});

for (const backend of testBackends()) {
  describe(`GST-5852 (${backend})`, () => {
    let engine: BrainEngine;
    let sourceId: string;
    let otherSource: string;
    let close: (() => Promise<void>) | undefined;
    let dispose: (() => Promise<void>) | undefined;

    async function insertFact(
      text: string,
      entity: string,
      validFrom: string,
      opts: {
        slot?: [string, string];
        kind?: 'fact' | 'event';
        visibility?: 'world' | 'private';
        page?: string;
        source?: string;
        factSource?: string;
        validUntil?: string;
        dimStatus?: string;
        trustTier?: TrustTier;
      } = {},
    ): Promise<number> {
      const [row] = await engine.executeRaw<{ id: number }>(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, valid_until, source_markdown_slug, dimension, value, value_hash, dim_status) ' +
        'VALUES ($1, $2, $3, $4, $5, $6, 1, $7::timestamptz, $8::timestamptz, $9, $10, $11, $12, $13) RETURNING id',
        [
          opts.source ?? sourceId,
          entity,
          text,
          opts.kind ?? 'fact',
          opts.factSource ?? CONVERSATION,
          opts.visibility ?? 'world',
          validFrom + 'T00:00:00Z',
          opts.validUntil ? opts.validUntil + 'T00:00:00Z' : null,
          opts.page ?? null,
          opts.slot?.[0] ?? null,
          opts.slot?.[1] ?? null,
          opts.slot ? valueHash(opts.slot[1]) : null,
          opts.dimStatus ?? (opts.slot ? 'active' : null),
        ],
      );
      const id = Number(row!.id);
      if (opts.trustTier) {
        await engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed',
          () => tx.executeRaw('UPDATE facts SET trust_tier = $1 WHERE id = $2', [opts.trustTier, id])));
      }
      return id;
    }

    const scopeLocal = () => ({ sourceIds: [sourceId], worldOnly: false, excludePrivate: false });
    const readScopeLocal = () => ({ sourceIds: [sourceId], excludePrivate: false });
    const scopeRemote = () => ({ sourceIds: [sourceId], worldOnly: true, excludePrivate: true });
    const readScopeRemote = () => ({ sourceIds: [sourceId], excludePrivate: true });

    const blockFacts = async (query: string, opts: { remote?: boolean; budget?: number; rowCap?: number; sourceIds?: string[]; minTrust?: TrustTier; suppressFlagged?: boolean } = {}) => {
      const budget = opts.budget ?? 5500;
      const rowCap = opts.rowCap ?? 50;
      const remote = opts.remote ?? false;
      const sourceIds = opts.sourceIds ?? [sourceId];
      const rows = (await applyFactsBlock(engine, query, [], {
        sourceIds,
        remote,
        minTrust: opts.minTrust,
        suppressFlagged: opts.suppressFlagged,
        readScope: { sourceIds, excludePrivate: remote, minTrust: opts.minTrust, suppressFlagged: opts.suppressFlagged },
        budget,
        tokenBudget: budget,
        rowCap: async () => rowCap,
      })) as Row[];
      return rows.filter(r => r.result_type === 'fact');
    };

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
      sourceId = await newSource(engine);
      otherSource = await newSource(engine);

      // Member-scoped & private provenance pages for read-policy guards
      await putPage(engine, sourceId, 'memory/members/alice-example', page('note', 'Alice Member Notes', 'Private member notes.', 'readable_by: [alice-example]\n'));
      await putPage(engine, sourceId, 'notes/private-memo', page('note', 'Private Memo', 'Restricted memo.', 'visibility: private\n'));
      await putPage(engine, sourceId, 'notes/quarantined-scrape', page('note', 'Quarantined Scrape', 'Scraped junk.'));
      await engine.executeRaw(
        `UPDATE pages SET frontmatter = COALESCE(frontmatter, '{}'::jsonb) || '{"quarantine": {"reason": "junk_pattern", "detail": "test"}}'::jsonb WHERE source_id = $1 AND slug = 'notes/quarantined-scrape'`,
        [sourceId],
      );

      // 1. Unbacked 4-stint entity: ana-example (Fix 1, 2, 5, 6b)
      await insertFact('Ana Example moved to Kyoto.', 'ana-example', '2021-02-01', { slot: ['location', 'Kyoto'], kind: 'event' });
      await insertFact('Ana Example relocated to Tallinn.', 'ana-example', '2022-05-01', { slot: ['location', 'Tallinn'], kind: 'event' });
      await insertFact('Ana Example moved to Lisbon.', 'ana-example', '2023-09-01', { slot: ['location', 'Lisbon'], kind: 'event' });
      await insertFact('Ana Example resided in Porto.', 'ana-example', '2025-01-15');
      await insertFact('Acme Freight hired Ana Example.', 'ana-example', '2022-01-10', { kind: 'event' });
      await insertFact('Northstar Labs recruited Ana Example.', 'ana-example', '2024-03-01', { kind: 'event' });
      // Same unbacked key in otherSource for ambiguity/source-isolation checks
      await insertFact('Ana Example moved to Reykjavik.', 'ana-example', '2024-06-01', { slot: ['location', 'Reykjavik'], source: otherSource });

      // 2. Fix 3 restatement crowding: project-alpha (24 varied slotted mentions of Northstar Systems + 1 cross-entity Cobalt Cloud)
      await putPage(engine, sourceId, 'projects/project-alpha', page('project', 'Project Alpha', 'Core data project.'));
      await insertFact('Project Alpha uses Northstar Systems for cloud hosting.', 'projects/project-alpha', '2022-01-10', { slot: ['vendor:cloud', 'Northstar Systems'] });
      for (let i = 1; i <= 23; i++) {
        const m = String(((i - 1) % 12) + 1).padStart(2, '0');
        const d = String(((i - 1) % 25) + 1).padStart(2, '0');
        await insertFact(
          `Status memo #${i} confirms Project Alpha still relies on Northstar Systems for cloud hosting operations.`,
          'projects/project-alpha',
          `2023-${m}-${d}`,
          { slot: ['vendor:cloud', 'Northstar Systems'] },
        );
      }
      // Cross-entity stint stored under another slug (Cobalt Cloud) + Diego Park at the helm
      await insertFact('Cobalt Cloud contracted with Project Alpha for cloud hosting in 2025.', 'cobalt-cloud', '2025-02-01', { kind: 'event' });
      await insertFact('Diego Park was at the helm of Project Alpha.', 'diego-park', '2022-03-01', { kind: 'fact' });
      await insertFact('Diego Park handed over Project Alpha to Maya Lin.', 'diego-park', '2024-04-01', { kind: 'event' });
      // Extended-name distractor (must never leak into Project Alpha)
      await insertFact('Victor Example took over Project Alpha Two.', 'projects/project-alpha-two', '2024-05-01', { kind: 'event' });

      // 3. Fix 4 partial-chain fallback & Fix 6b/6c: acme-freight (2 slotted HQ + 1 cue-matched + 1 unslotted non-cue + 1 sibling address + 10 older chatter + ops lead)
      await putPage(engine, sourceId, 'companies/acme-freight', page('company', 'Acme Freight', 'Global freight carrier.'));
      await insertFact('Acme Freight is headquartered in Austin.', 'companies/acme-freight', '2021-01-10', { slot: ['location', 'Austin'] });
      await insertFact('Acme Freight moved its headquarters to Denver.', 'companies/acme-freight', '2022-06-01', { slot: ['location', 'Denver'], kind: 'event' });
      await insertFact('Acme Freight relocated to Zurich.', 'companies/acme-freight', '2023-08-01', { kind: 'event' });
      await insertFact('Acme Freight established an outpost in Osaka.', 'companies/acme-freight', '2024-09-01');
      await insertFact('Acme Freight office at 450 Namba Street, Kyoto Annex.', 'companies/acme-freight', '2024-11-01', { slot: ['address', '450 Namba Street'] });
      for (let i = 1; i <= 10; i++) {
        await insertFact(`Acme Freight held routine fleet briefing ${i}.`, 'companies/acme-freight', `2020-01-${String(i).padStart(2, '0')}`);
      }
      // Ops lead with custody verb ("directed operations") + mis-tagged role sibling + unrelated role distractor
      await insertFact('Nora Example is the ops lead at Acme Freight.', 'companies/acme-freight', '2021-04-01', { slot: ['lead:ops', 'Nora Example'] });
      await insertFact('Marco Silva directed operations at Acme Freight.', 'marco-silva', '2023-02-01', { kind: 'event' });
      await insertFact('Elena Vance became VP of Operations at Acme Freight.', 'companies/acme-freight', '2024-07-01', { slot: ['role', 'VP of Operations'], kind: 'event' });
      await insertFact('Bob Example is a Staff Engineer at Acme Freight.', 'companies/acme-freight', '2024-07-15', { slot: ['role', 'Staff Engineer'] });
      await insertFact('Acme Freight purchased hosting from Cobalt Cloud.', 'companies/acme-freight', '2023-05-01', { kind: 'event' });
      await insertFact('Acme Freight contracted with Relay Logistics for freight.', 'companies/acme-freight', '2024-02-01', { kind: 'event' });

      // 4. Privacy & read-policy isolation fixtures across Fixes 4, 5, and 6
      // 4a. Unbacked private-only entity (Fix 5)
      await insertFact('Clara Shadow moved to Vienna.', 'clara-shadow', '2024-01-01', { visibility: 'private' });
      // 4b. Unbacked mixed entity with private, member-scoped, withdrawn, superseded, expired, quarantined, low-trust, flagged rows (Fixes 4, 5)
      await insertFact('Vega Example lives in Madrid.', 'vega-example', '2022-01-01', { slot: ['location', 'Madrid'], trustTier: 'operator_curated' });
      await insertFact('Vega Example moved to Seville.', 'vega-example', '2023-01-01', { slot: ['location', 'Seville'], trustTier: 'operator_curated' });
      await insertFact('Vega Example established a studio in Bilbao.', 'vega-example', '2024-01-01', { trustTier: 'operator_curated' });
      await insertFact('Vega Example keeps a secret hideout in Monaco.', 'vega-example', '2024-02-01', { visibility: 'private' });
      await insertFact('Vega Example opened a private memo office in Geneva.', 'vega-example', '2024-03-01', { page: 'notes/private-memo' });
      await insertFact('Vega Example set up a member workspace in Antwerp.', 'vega-example', '2024-04-01', { visibility: 'private', page: 'memory/members/alice-example' });
      await insertFact('Vega Example scraped bogus office in Atlantis.', 'vega-example', '2024-05-01', { page: 'notes/quarantined-scrape' });
      await insertFact('Vega Example quarantined tag in Narnia.', 'vega-example', '2024-05-15', { factSource: 'manual', slot: ['zodiac', 'Aries'], dimStatus: 'quarantined' });
      const vegaForgot = await insertFact('Vega Example briefly stayed in Bruges.', 'vega-example', '2024-06-01');
      const vegaSuperseded = await insertFact('Vega Example briefly stayed in Ghent.', 'vega-example', '2024-06-15');
      const vegaSuccessor = await insertFact('Vega Example stayed in Valencia.', 'vega-example', '2024-07-01', { trustTier: 'operator_curated' });
      const vegaExpired = await insertFact('Vega Example expired rumor in Naples.', 'vega-example', '2024-07-15');
      await insertFact('Vega Example untrusted claim in Mars.', 'vega-example', '2024-08-01', { trustTier: 'external_untrusted' });
      const vegaFlagged = await insertFact('Vega Example flagged injection in Mordor.', 'vega-example', '2024-08-15', { trustTier: 'agent_written' });

      const forgotRes = await dispatchToolCall(engine, 'forget_fact', { id: vegaForgot }, { remote: false, sourceId });
      expect(forgotRes.isError).toBeFalsy();
      await engine.executeRaw('UPDATE facts SET superseded_by = $2, expired_at = now() WHERE id = $1', [vegaSuperseded, vegaSuccessor]);
      await engine.executeRaw(
        "INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ($1, 'world', 'vega-example', gbrain_fact_fingerprint('Vega Example briefly stayed in Ghent.'))",
        [sourceId],
      );
      await engine.executeRaw('UPDATE facts SET expired_at = now() WHERE id = $1', [vegaExpired]);
      await engine.executeRaw(
        "INSERT INTO write_gate_receipts (source_id, target_table, target_id, content_hash, tier, detector_version, verdict, reason_families) VALUES ($1, 'facts', $2, 'h1', 'agent_written', 1, 'flag', ARRAY['standing_instruction']::text[])",
        [sourceId, String(vegaFlagged)],
      );

      // 4c. Cross-entity privacy & eligibility rows mentioning Project Alpha (Fix 6 general-history cross-entity)
      await insertFact('Secret Person took over Project Alpha in private.', 'secret-person', '2024-09-01', { visibility: 'private', kind: 'event' });
      await insertFact('Memo Person took over Project Alpha from private memo.', 'memo-person', '2024-09-05', { page: 'notes/private-memo', kind: 'event' });
      await insertFact('Member Person took over Project Alpha for Alice.', 'member-person', '2024-09-10', { visibility: 'private', page: 'memory/members/alice-example', kind: 'event' });
      await insertFact('Quarantined Person took over Project Alpha.', 'quarantined-person', '2024-09-15', { page: 'notes/quarantined-scrape', kind: 'event' });
      const crossForgot = await insertFact('Forgotten Person took over Project Alpha.', 'forgotten-person', '2024-09-20', { kind: 'event' });
      await dispatchToolCall(engine, 'forget_fact', { id: crossForgot }, { remote: false, sourceId });
      await insertFact('Untrusted Person took over Project Alpha.', 'untrusted-person', '2024-09-25', { kind: 'event', trustTier: 'external_untrusted' });
      const crossFlagged = await insertFact('Flagged Person took over Project Alpha.', 'flagged-person', '2024-09-28', { kind: 'event', trustTier: 'agent_written' });
      await engine.executeRaw(
        "INSERT INTO write_gate_receipts (source_id, target_table, target_id, content_hash, tier, detector_version, verdict, reason_families) VALUES ($1, 'facts', $2, 'h2', 'agent_written', 1, 'flag', ARRAY['override']::text[])",
        [sourceId, String(crossFlagged)],
      );
      await insertFact('OtherSource Person took over Project Alpha.', 'other-person', '2024-10-01', { kind: 'event', source: otherSource });

      // 4d. Private page claiming an unbacked key (Fix 5)
      await insertFact('Sable Example moved to Prague.', 'sable-example', '2024-01-01');
      await putPage(engine, sourceId, 'people/sable-example', page('person', 'Sable Example', 'Confidential dossier.', 'visibility: private\n'));
    }, 300_000);

    afterAll(async () => {
      await close?.();
      await dispose?.();
      if (backend === 'pglite') await engine?.disconnect();
    }, 60_000);

    test('Fix 1 & 2 E2E: unbacked 4-stint entity exposes 4/4 cities on range endpoints & un-dated cues and 0 ended facts on current-value query', async () => {
      for (const q of [
        "List Ana Example's cities from oldest to newest.",
        "List Ana Example's cities, earliest to latest.",
        'Starting with the oldest, where has Ana Example resided?',
      ]) {
        const rows = await blockFacts(q);
        const text = rows.map(r => r.chunk_text ?? '').join('\n');
        const order = ['Kyoto', 'Tallinn', 'Lisbon', 'Porto'].map(c => rows.findIndex(r => (r.chunk_text ?? '').includes(c)));
        expect(order.every(i => i >= 0)).toBe(true);
        expect([...order].sort((a, b) => a - b)).toEqual(order);
        expect(text).not.toContain('Reykjavik');
      }

      // Strict current-value query returns null from readSlotHistory
      expect(await readSlotHistory(engine, 'Where does Ana Example currently live?', scopeLocal(), readScopeLocal(), AS_OF)).toBeNull();
    });

    test('Fix 3: distinct slotted heads and cross-entity tier1 appear before same-value restatements inside Arm P 22% budget', async () => {
      const q = 'List all cloud vendors Project Alpha has used from oldest to newest.';
      const hist = await readSlotHistory(engine, q, scopeLocal(), readScopeLocal(), AS_OF);
      expect(hist).not.toBeNull();
      const facts = hist!.rows.map(r => r.fact);
      const cobaltIdx = facts.findIndex(f => f.includes('Cobalt Cloud'));
      expect(cobaltIdx).toBeGreaterThanOrEqual(0);
      expect(cobaltIdx).toBeLessThan(3);

      // Under exact BG1 Arm P budget (5500 * 0.22 = 1210 tokens), both distinct stints survive!
      const budget = 5500;
      const rows = await blockFacts(q, { budget, rowCap: 50 });
      const text = rows.map(r => r.chunk_text ?? '').join('\n');
      expect(text).toContain('Northstar Systems');
      expect(text).toContain('Cobalt Cloud');
      expect(rows.length).toBeLessThanOrEqual(MAX_FACTS_BLOCK_ROWS);
      expect(rows.reduce((sum, r) => sum + resultTokens(r as never), 0)).toBeLessThanOrEqual(Math.floor(budget * QUERY_FACTS_BLOCK_SHARE));

      // Return stint A -> (unslotted B) -> A is classified as a distinct head ahead of Tier-1, never a restatement
      await insertFact('Nora Example works at Apex Corp.', 'nora-example', '2020-01-10', { slot: ['employer', 'Apex Corp'] });
      await insertFact('Nora Example left Apex Corp and joined Beacon Labs.', 'nora-example', '2021-06-01', { kind: 'event' });
      await insertFact('Nora Example returned to Apex Corp as principal.', 'nora-example', '2023-03-01', { slot: ['employer', 'Apex Corp'] });
      const returnHist = await readSlotHistory(engine, 'List every employer Nora Example has worked for from oldest to newest.', scopeLocal(), readScopeLocal(), AS_OF);
      expect(returnHist).not.toBeNull();
      const returnFacts = returnHist!.rows.map(r => r.fact);
      const returnIdx = returnFacts.findIndex(f => f.includes('returned to Apex Corp'));
      const beaconIdx = returnFacts.findIndex(f => f.includes('joined Beacon Labs'));
      expect(returnIdx).toBeGreaterThanOrEqual(0);
      expect(beaconIdx).toBeGreaterThanOrEqual(0);
      expect(returnIdx).toBeLessThan(beaconIdx);

      // s6_as_of bounded ordering (windows.length > 0) stays intact
      const bounded = await readSlotHistory(engine, 'Which cloud vendor did Project Alpha use in 2023?', scopeLocal(), readScopeLocal(), AS_OF);
      expect(bounded).not.toBeNull();
      expect(bounded!.rows[0]?.fact).toContain('Northstar Systems');
      expect(bounded!.fallbackRows ?? []).toHaveLength(0);
    });

    test('Fix 4: bounded Tier-2 fallback (<= 8) recovers unslotted non-cue stint on unbounded partial chain while preserving s6/s7 and narrowedScopes', async () => {
      const q = "List Acme Freight's headquarters from oldest to newest.";
      const hist = await readSlotHistory(engine, q, scopeLocal(), readScopeLocal(), AS_OF);
      expect(hist).not.toBeNull();
      const fb = hist!.fallbackRows ?? [];
      expect(fb.length).toBeGreaterThan(0);
      expect(fb.length).toBeLessThanOrEqual(8);
      expect(fb.map(r => r.fact).join('\n')).toContain('Osaka');

      const rows = await blockFacts(q);
      const text = rows.map(r => r.chunk_text ?? '').join('\n');
      for (const city of ['Austin', 'Denver', 'Zurich', 'Osaka']) {
        expect(text).toContain(city);
      }

      // Bounded s6_as_of query keeps fallbackRows empty
      const bounded = await readSlotHistory(engine, "Where was Acme Freight's headquarters in 2022?", scopeLocal(), readScopeLocal(), AS_OF);
      expect(bounded).not.toBeNull();
      expect(bounded!.fallbackRows ?? []).toHaveLength(0);

      // Scoped query (lead:ops) strictly honors narrowedScopes in fallbackRows (no fleet briefings, no unrelated Staff Engineer)
      const opsHist = await readSlotHistory(engine, 'Who has run operations at Acme Freight from oldest to newest?', scopeLocal(), readScopeLocal(), AS_OF);
      expect(opsHist).not.toBeNull();
      const opsAll = [...opsHist!.rows, ...(opsHist!.fallbackRows ?? [])].map(r => r.fact).join('\n');
      expect(opsAll).toContain('Nora Example');
      expect(opsAll).toContain('Marco Silva');
      expect(opsAll).toContain('Elena Vance');
      expect(opsAll).not.toContain('Staff Engineer');
      expect(opsAll).not.toContain('fleet briefing');
    });

    test('Fix 5: collectFactCandidates.entityFacts falls back to unambiguous unbacked key and fails closed on ambiguity', async () => {
      const pool = await collectFactCandidates(
        engine,
        'What is the latest update about Ana Example?',
        scopeLocal(),
        null,
        { depth: { keyword: 10, cosine: 10, entity: 20 } },
      );
      const entityHits = pool.candidates.filter(c => c.entity && c.entity_slug === 'ana-example');
      expect(entityHits.length).toBeGreaterThanOrEqual(4);

      // Ambiguous across two sources -> 0 entity hits (fail closed)
      const ambigSource = await collectFactCandidates(
        engine,
        'What is the latest update about Ana Example?',
        { sourceIds: [sourceId, otherSource], worldOnly: false, excludePrivate: false },
        null,
        { depth: { keyword: 10, cosine: 10, entity: 20 } },
      );
      expect(ambigSource.candidates.filter(c => c.entity)).toHaveLength(0);

      // Two unbacked keys in one query -> 0 entity hits (fail closed)
      const twoKeys = await collectFactCandidates(
        engine,
        'Compare Ana Example and Vega Example updates.',
        scopeLocal(),
        null,
        { depth: { keyword: 10, cosine: 10, entity: 20 } },
      );
      expect(twoKeys.candidates.filter(c => c.entity)).toHaveLength(0);

      // Filtered poolUnbackedKeys ignores out-of-filter keys so they never cause false ambiguity
      const filteredPool = await collectFactCandidates(
        engine,
        'What is the latest update about Ana Example?',
        { sourceIds: [sourceId, otherSource], worldOnly: false, excludePrivate: false },
        null,
        { depth: { keyword: 10, cosine: 10, entity: 20 }, filters: { since: new Date('2025-01-01T00:00:00Z') } },
      );
      expect(filteredPool.candidates.some(c => c.entity && c.entity_slug === 'ana-example' && c.source_id === sourceId)).toBe(true);

      // History mode resolves ended-only unbacked keys (valid_until in past) while ignoring forgotten/expired-without-successor keys
      await insertFact('Zed Example moved to Oslo.', 'zed-example', '2020-01-01', { validUntil: '2021-01-01' });
      const expiredZedLabsId = await insertFact('Zed Example Labs moved to Bern.', 'zed-example-labs', '2020-02-01');
      await engine.executeRaw('UPDATE facts SET expired_at = now() WHERE id = $1', [expiredZedLabsId]);
      const histZed = await collectFactCandidates(
        engine,
        'Where has Zed Example Labs or Zed Example lived over time?',
        scopeLocal(),
        null,
        { depth: { keyword: 10, cosine: 10, entity: 20 }, history: true },
      );
      expect(histZed.candidates.some(c => c.entity && c.entity_slug === 'zed-example')).toBe(true);
      expect(histZed.candidates.some(c => c.entity_slug === 'zed-example-labs')).toBe(false);
      // Current-value mode (history:false) does not resolve ended-only unbacked keys
      const curZed = await collectFactCandidates(
        engine,
        'Where does Zed Example live?',
        scopeLocal(),
        null,
        { depth: { keyword: 10, cosine: 10, entity: 20 } },
      );
      expect(curZed.candidates.some(c => c.entity && c.entity_slug === 'zed-example')).toBe(false);

      // Unbacked entity also admitted by matchQueryFacts when verb differs
      const matched = await matchQueryFacts(engine, 'Summarize Ana Example status.', { sourceIds: [sourceId], remote: false });
      expect(matched.length).toBeGreaterThan(0);
    });

    test('Fix 6: custody cues, general-history cross-entity recovery, and unbounded sibling dims (lead<->role, location<->address)', async () => {
      // 6a. General-history (isGeneral=true, allDims=[]) recovers cross-entity transition for Project Alpha without extended-name leak
      const gen = await readSlotHistory(engine, "Trace the full history of Project Alpha from start to finish.", scopeLocal(), readScopeLocal(), AS_OF);
      expect(gen).not.toBeNull();
      const genText = gen!.rows.map(r => r.fact).join('\n');
      expect(genText).toContain('Diego Park handed over Project Alpha');
      expect(genText).not.toContain('Project Alpha Two');

      // Topic-specific general-history query does NOT promote zero-topic cross-entity transitions into Tier-1
      const topicGen = await readSlotHistory(engine, "Trace Project Alpha's patent history from start to finish.", scopeLocal(), readScopeLocal(), AS_OF);
      expect(topicGen?.rows.map(r => r.fact).join('\n') ?? '').not.toContain('Diego Park handed over Project Alpha');

      // 6b. Custody cues: at the helm (lead), active-voice hired/recruited (employer), purchased from / contracted with (vendor)
      const helm = await readSlotHistory(engine, 'Who has been at the helm of Project Alpha from oldest to newest?', scopeLocal(), readScopeLocal(), AS_OF);
      expect(helm).not.toBeNull();
      expect(helm!.rows.map(r => r.fact).join('\n')).toContain('Diego Park was at the helm of Project Alpha.');

      const emp = await readSlotHistory(engine, 'Which companies has Ana Example worked for from start to finish?', scopeLocal(), readScopeLocal(), AS_OF);
      expect(emp).not.toBeNull();
      const empText = emp!.rows.map(r => r.fact).join('\n');
      expect(empText).toContain('Acme Freight hired Ana Example.');
      expect(empText).toContain('Northstar Labs recruited Ana Example.');

      const vendors = await readSlotHistory(engine, 'Which vendors has Acme Freight purchased from or contracted with over time?', scopeLocal(), readScopeLocal(), AS_OF);
      expect(vendors).not.toBeNull();
      const vendorText = vendors!.rows.map(r => r.fact).join('\n');
      expect(vendorText).toContain('Cobalt Cloud');
      expect(vendorText).toContain('Relay Logistics');

      // 6c. Sibling dimension pairs on unbounded history: location <-> address
      const hqUnbounded = await readSlotHistory(engine, "List Acme Freight's headquarters from oldest to newest.", scopeLocal(), readScopeLocal(), AS_OF);
      expect(hqUnbounded).not.toBeNull();
      expect(hqUnbounded!.rows.map(r => r.fact).join('\n')).toContain('450 Namba Street');

      // Bounded s6_as_of excludes sibling address dimension
      const hqBounded = await readSlotHistory(engine, "Where was Acme Freight's headquarters in 2024?", scopeLocal(), readScopeLocal(), AS_OF);
      expect(hqBounded).not.toBeNull();
      expect(hqBounded!.rows.map(r => r.fact).join('\n')).not.toContain('450 Namba Street');

      // Reverse sibling pair (role <-> lead): unbounded role history recovers a lead:ops-tagged stint on the same entity
      await insertFact('Nora Example started as Operations Analyst.', 'nora-career', '2021-01-01', { slot: ['role', 'Operations Analyst'] });
      await insertFact('Nora Example became ops lead.', 'nora-career', '2023-06-01', { slot: ['lead:ops', 'Nora Example'], kind: 'event' });
      const noraRoles = await readSlotHistory(engine, "List Nora Career's roles from oldest to newest.", scopeLocal(), readScopeLocal(), AS_OF);
      expect(noraRoles).not.toBeNull();
      const noraText = noraRoles!.rows.map(r => r.fact).join('\n');
      expect(noraText).toContain('Operations Analyst');
      expect(noraText).toContain('became ops lead');

      // Comma-clause guard: "bought X, and moved from Y" must not falsely route to vendor
      expect(slotHistoryDimension('What did Acme Freight buy, and where did it move from over time?', AS_OF)).not.toBe('vendor');
    });

    test('Read-policy & privacy isolation: Fixes 4, 5, and 6 enforce worldOnly, excludePrivate, member-scope, minTrust, suppressFlagged, withdrawn, quarantined, and source isolation', async () => {
      // Fix 5: remote caller never discovers private-only unbacked entity or private-page-claimed unbacked entity
      __resetPrivateVisibilityCacheForTests();
      const remoteClara = await collectFactCandidates(engine, 'Where does Clara Shadow live?', scopeRemote(), null, { depth: { keyword: 10, cosine: 10, entity: 20 } });
      expect(remoteClara.candidates.filter(c => c.entity || c.entity_slug === 'clara-shadow' || c.fact.includes('Vienna'))).toHaveLength(0);

      const remoteSable = await collectFactCandidates(engine, 'Where does Sable Example live?', scopeRemote(), null, { depth: { keyword: 10, cosine: 10, entity: 20 } });
      expect(remoteSable.candidates.map(c => c.fact).join('\n')).not.toContain('Prague');

      // Fix 4 + Fix 5 on vega-example: remote caller sees world rows only (never private, private-memo, member-scoped, quarantined, withdrawn, superseded, expired)
      const vegaQ = "List Vega Example's cities from oldest to newest.";
      const remoteVegaHist = await readSlotHistory(engine, vegaQ, scopeRemote(), readScopeRemote(), AS_OF);
      expect(remoteVegaHist).not.toBeNull();
      const remoteVegaAll = [...remoteVegaHist!.rows, ...(remoteVegaHist!.fallbackRows ?? [])].map(r => r.fact).join('\n');
      expect(remoteVegaAll).toContain('Madrid');
      expect(remoteVegaAll).toContain('Seville');
      expect(remoteVegaAll).toContain('Bilbao');
      for (const forbidden of ['Monaco', 'Geneva', 'Antwerp', 'Atlantis', 'Narnia', 'Bruges', 'Ghent', 'Naples']) {
        expect(remoteVegaAll).not.toContain(forbidden);
      }

      // Fix 5 entityFacts directly on vega-example under remote + minTrust + suppressFlagged
      const strictScope = { sourceIds: [sourceId], worldOnly: true, excludePrivate: true, minTrust: 'unknown' as TrustTier, suppressFlagged: true };
      const strictPool = await collectFactCandidates(engine, vegaQ, strictScope, null, { depth: { keyword: 20, cosine: 20, entity: 40 }, history: true });
      const strictPoolText = strictPool.candidates.map(c => c.fact).join('\n');
      expect(strictPoolText).toContain('Madrid');
      for (const forbidden of ['Monaco', 'Geneva', 'Antwerp', 'Atlantis', 'Bruges', 'Ghent', 'Naples', 'Mars', 'Mordor']) {
        expect(strictPoolText).not.toContain(forbidden);
      }

      // Fix 4 under minTrust + suppressFlagged
      const strictHist = await readSlotHistory(engine, vegaQ, strictScope, { sourceIds: [sourceId], excludePrivate: true, minTrust: 'unknown', suppressFlagged: true }, AS_OF);
      expect(strictHist).not.toBeNull();
      const strictHistAll = [...strictHist!.rows, ...(strictHist!.fallbackRows ?? [])].map(r => r.fact).join('\n');
      expect(strictHistAll).toContain('Bilbao');
      for (const forbidden of ['Monaco', 'Geneva', 'Antwerp', 'Atlantis', 'Narnia', 'Bruges', 'Ghent', 'Naples', 'Mars', 'Mordor']) {
        expect(strictHistAll).not.toContain(forbidden);
      }

      // Member-scoped isolation on Fix 4 & Fix 5 (alice sees Antwerp, bob does not)
      __resetPrivateVisibilityCacheForTests();
      const aliceVega = await withCallerAccess({ identity: ['member:alice-example'] }, () =>
        blockFacts(vegaQ, { remote: true }));
      expect(aliceVega.map(r => r.chunk_text ?? '').join('\n')).toContain('Antwerp');

      __resetPrivateVisibilityCacheForTests();
      const bobVega = await withCallerAccess({ identity: ['member:bob-example'] }, () =>
        blockFacts(vegaQ, { remote: true }));
      expect(bobVega.map(r => r.chunk_text ?? '').join('\n')).not.toContain('Antwerp');

      // Fix 6: general-history cross-entity recovery under remote + minTrust + suppressFlagged + member-scope
      const alphaGenQ = 'Trace the full history of Project Alpha from start to finish.';
      __resetPrivateVisibilityCacheForTests();
      const remoteAlpha = await readSlotHistory(engine, alphaGenQ, strictScope, { sourceIds: [sourceId], excludePrivate: true, minTrust: 'unknown', suppressFlagged: true }, AS_OF);
      expect(remoteAlpha).not.toBeNull();
      const remoteAlphaAll = [...remoteAlpha!.rows, ...(remoteAlpha!.fallbackRows ?? [])].map(r => r.fact).join('\n');
      expect(remoteAlphaAll).toContain('Diego Park handed over Project Alpha');
      for (const forbidden of ['Secret Person', 'Memo Person', 'Member Person', 'Quarantined Person', 'Forgotten Person', 'Untrusted Person', 'Flagged Person', 'OtherSource Person', 'Project Alpha Two']) {
        expect(remoteAlphaAll).not.toContain(forbidden);
      }

      // Member-scoped isolation on Fix 6 general-history cross-entity (alice sees Member Person, bob does not)
      __resetPrivateVisibilityCacheForTests();
      const aliceAlpha = await withCallerAccess({ identity: ['member:alice-example'] }, () =>
        readSlotHistory(engine, alphaGenQ, scopeRemote(), readScopeRemote(), AS_OF));
      expect(aliceAlpha!.rows.map(r => r.fact).join('\n')).toContain('Member Person');

      __resetPrivateVisibilityCacheForTests();
      const bobAlpha = await withCallerAccess({ identity: ['member:bob-example'] }, () =>
        readSlotHistory(engine, alphaGenQ, scopeRemote(), readScopeRemote(), AS_OF));
      expect(bobAlpha!.rows.map(r => r.fact).join('\n')).not.toContain('Member Person');
    });
  });
}
