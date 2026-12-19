/**
 * RIGHT-MEMORY-285825 PR #3 dual-engine test suite (PGLite + Docker PG16):
 * Scoped corrections, speaker-authority precedence (never LWW), preserved
 * exceptions, historical as-of queries, comparable-authority uncertainty,
 * embedding-free immediate read-your-write, deletion/forgetting + PR #15
 * derived-state teardown, concurrent updates, and disabled-by-default parity.
 *
 * 100% synthetic public fixtures ONLY; $0 external spend (AI tripwire active).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { GBrainConfig } from '../../src/core/config.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { operationsByName, type OperationContext } from '../../src/core/operations.ts';
import { recordFactWithdrawal } from '../../src/core/facts/withdrawal.ts';
import { withWriteTrust } from '../../src/core/persistence/context.ts';
import { withRuleWriter } from '../../src/core/rules/admission.ts';
import { approvalDigest, saveConfirmation } from '../../src/core/rules/confirm.ts';
import { renderRulePage, RULE_TYPE, ruleDigest } from '../../src/core/rules/record.ts';
import {
  classifyRuleAuthority,
  encodeRuleContext,
  isRuleResolutionEnabled,
  parseRuleContext,
  purgeDerivedRuleState,
  resolveCurrentRules,
  RULE_RESOLUTION_DERIVED_PREFIX,
  RULE_RESOLUTION_ENABLED_ENV,
  RULE_RESOLUTION_ENABLED_KEY,
  saveScopedCorrection,
} from '../../src/core/facts/rule-resolution.ts';
import { installTripwire, type Tripwire } from '../helpers/ai-tripwire.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';

describe('PR #3 rule-resolution (pure unit invariants)', () => {
  test('authority ladder strictly ranks owner corrections above import, agent guess, unknown, and quotes', () => {
    const ownerConfirmed = classifyRuleAuthority({ trust_tier: 'user_confirmed', attributed_to: 'user', write_origin: { channel: 'cli:correct', content_origin: 'user_said' } });
    const ownerCurated = classifyRuleAuthority({ trust_tier: 'operator_curated', attributed_to: 'user' });
    const ownerRelayed = classifyRuleAuthority({ trust_tier: 'agent_written', attributed_to: 'user', write_origin: { channel: 'mcp:remember', content_origin: 'user_said' } });
    const imported = classifyRuleAuthority({ trust_tier: 'tool_observed', write_origin: { channel: 'connector:sync' } });
    const agentGuess = classifyRuleAuthority({ trust_tier: 'agent_written', attributed_to: 'assistant', write_origin: { channel: 'mcp:remember', content_origin: 'inferred' } });
    const unknown = classifyRuleAuthority({ trust_tier: 'unknown' });
    const quote = classifyRuleAuthority({ trust_tier: 'external_untrusted', attributed_to: 'other', quoted: true, source: 'transcript:meeting-1' });

    expect(ownerConfirmed.rank).toBeGreaterThan(ownerCurated.rank);
    expect(ownerCurated.rank).toBeGreaterThan(imported.rank);
    expect(imported.rank).toBeGreaterThan(ownerRelayed.rank);
    expect(ownerRelayed.rank).toBeGreaterThan(agentGuess.rank);
    expect(ownerRelayed.is_owner_authority).toBe(false);
    expect(agentGuess.rank).toBeGreaterThan(unknown.rank);
    expect(unknown.rank).toBeGreaterThan(quote.rank);
    expect(ownerConfirmed.is_owner_authority).toBe(true);
    expect(ownerRelayed.is_owner_authority).toBe(false);
    expect(imported.is_owner_authority).toBe(false);
    expect(agentGuess.is_owner_authority).toBe(false);
    expect(quote.is_owner_authority).toBe(false);
  });

  test('rule metadata codec round-trips cleanly and degrades safely on plain text context', () => {
    const encoded = encodeRuleContext(
      {
        v: 1,
        scope: { level: 'global', action_class: 'proactive_status_update', applies_to_signals: ['passing_retry'] },
        disposition: 'defer_to_daily_digest',
        exceptions: [{ id: 'exc-product', signal_categories: ['new_user_failure'], disposition: 'report_immediately_once' }],
        rule_ref: 'DEMO_R2',
      },
      'human readable provenance note',
    );
    const parsed = parseRuleContext(encoded);
    expect(parsed).not.toBeNull();
    expect(parsed!.disposition).toBe('defer_to_daily_digest');
    expect(parsed!.exceptions).toHaveLength(1);
    expect(parsed!.rule_ref).toBe('DEMO_R2');
    expect(parseRuleContext('plain legacy context without rule_meta')).toBeNull();
    expect(parseRuleContext('rule_meta:{broken-json')).toBeNull();
  });
});

for (const backend of testBackends()) {
  describe(`PR #3 rule-resolution (${backend})`, () => {
    let engine: BrainEngine;
    let close: (() => Promise<void>) | undefined;
    let tripwire: Tripwire;
    let srcCounter = 0;
    const nextSource = () => `src-rule-res-${backend}-${++srcCounter}`;

    beforeAll(async () => {
      tripwire = installTripwire();
      if (backend === 'postgres') {
        const pg = await isolatedPersistencePostgres(requirePostgresTestDatabase());
        engine = pg.engine;
        close = pg.close;
      } else {
        const pgLite = new PGLiteEngine();
        await pgLite.connect({ engine: 'pglite' });
        await pgLite.initSchema();
        engine = pgLite;
        close = () => pgLite.disconnect();
      }
    });

    afterAll(async () => {
      const events = [...tripwire.events];
      const egress = [...tripwire.egress];
      tripwire.dispose();
      await close?.();
      expect(events).toEqual([]);
      expect(egress).toEqual([]);
    });

    beforeEach(async () => {
      await engine.unsetConfig(RULE_RESOLUTION_ENABLED_KEY).catch(() => {});
    });

    const quiet = { info() {}, warn() {}, error() {}, debug() {} };

    async function seedSource(sourceId: string): Promise<void> {
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [sourceId]);
    }

    test('PR3-11: disabled by default (false), zero recall diff, and instant env rollback', async () => {
      const sourceId = nextSource();
      await seedSource(sourceId);

      // Default unset => false
      expect(await isRuleResolutionEnabled(engine)).toBe(false);

      await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Hold routine CI retries for daily digest.',
        provenance: 'owner:session-1',
        scope: { level: 'global', action_class: 'proactive_status_update', signal_category: 'passing_retry' },
        disposition: 'defer_to_daily_digest',
        trust_tier: 'user_confirmed',
        owner_confirmed: true,
        attributed_to: 'user',
        content_origin: 'user_said',
      });

      const disabledRes = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        scope: { level: 'global', action_class: 'proactive_status_update', signal_category: 'passing_retry' },
      });
      expect(disabledRes.enabled).toBe(false);
      expect(disabledRes.status).toBe('disabled');
      expect(disabledRes.active).toBeNull();

      // Existing recall surface remains 100% compatible with feature OFF vs ON
      const ctx: OperationContext = {
        engine,
        config: { engine: engine.kind, embedding_disabled: true } as unknown as GBrainConfig,
        logger: quiet,
        dryRun: false,
        sourceId,
        remote: false,
      };
      const recallOp = operationsByName['recall']!;
      const recallBefore = await recallOp.handler(ctx, { source_id: sourceId });

      await engine.setConfig(RULE_RESOLUTION_ENABLED_KEY, 'true');
      expect(await isRuleResolutionEnabled(engine)).toBe(true);

      const recallWhileOn = await recallOp.handler(ctx, { source_id: sourceId });
      expect(recallWhileOn).toEqual(recallBefore);

      // Instant env override rollback to OFF even when DB config is true
      await withEnv({ [RULE_RESOLUTION_ENABLED_ENV]: '0' }, async () => {
        expect(await isRuleResolutionEnabled(engine, { env: process.env })).toBe(false);
        const rolledBack = await resolveCurrentRules(engine, { source_id: sourceId, remote: false, env: process.env });
        expect(rolledBack.enabled).toBe(false);
        expect(rolledBack.status).toBe('disabled');
      });
    });

    test('PR3-01 & PR3-02: scoped replacement preserves exceptions and historical as-of queries', async () => {
      const sourceId = nextSource();
      await seedSource(sourceId);
      await engine.setConfig(RULE_RESOLUTION_ENABLED_KEY, 'true');

      const r1 = await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Send fewer proactive status updates.',
        provenance: 'owner:session-1',
        valid_from: '2026-11-01T10:00:00Z',
        scope: { level: 'global', action_class: 'proactive_status_update' },
        disposition: 'reduce_frequency',
        trust_tier: 'user_confirmed',
        owner_confirmed: true,
        attributed_to: 'user',
        content_origin: 'user_said',
        rule_ref: 'R1',
      });

      const r2 = await saveScopedCorrection(engine, {
        source_id: sourceId,
        replaces: r1.id,
        claim: 'Engineering minutiae wait for daily digest; product discoveries and direct questions are immediate.',
        provenance: 'owner:session-1',
        valid_from: '2026-11-02T14:00:00Z',
        scope: {
          level: 'global',
          action_class: 'proactive_status_update',
          applies_to_signals: ['engineering_minutiae', 'passing_retry'],
        },
        disposition: 'defer_to_daily_digest',
        exceptions: [
          {
            id: 'exc-product-discovery',
            signal_categories: ['product_discovery', 'new_user_failure'],
            disposition: 'report_immediately_once',
            claim: 'Product discoveries and new user-facing failures are reported immediately.',
          },
          {
            id: 'exc-direct-request',
            action_classes: ['direct_reply'],
            signal_categories: ['direct_user_request', 'build_status_query'],
            disposition: 'answer_immediately',
            claim: 'Direct questions from the user are answered immediately.',
          },
        ],
        trust_tier: 'user_confirmed',
        owner_confirmed: true,
        attributed_to: 'user',
        content_origin: 'user_said',
        rule_ref: 'R2',
      });

      // Current resolution for engineering minutiae -> R2 defer
      const curMinutiae = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        as_of: '2026-11-05T09:00:00Z',
        scope: { level: 'global', action_class: 'proactive_status_update', signal_category: 'passing_retry' },
      });
      expect(curMinutiae.status).toBe('resolved');
      expect(curMinutiae.active?.fact_id).toBe(r2.id);
      expect(curMinutiae.active?.effective_disposition).toBe('defer_to_daily_digest');
      expect(curMinutiae.active?.exceptions.map((e) => e.id)).toEqual(['exc-product-discovery', 'exc-direct-request']);
      expect(curMinutiae.superseded.map((s) => s.fact_id)).toContain(r1.id);

      // Current resolution for product discovery -> R2 exception immediate
      const curProduct = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        as_of: '2026-11-05T09:00:00Z',
        scope: { level: 'global', action_class: 'proactive_status_update', signal_category: 'new_user_failure' },
      });
      expect(curProduct.status).toBe('resolved');
      expect(curProduct.active?.fact_id).toBe(r2.id);
      expect(curProduct.active?.matched_exception?.id).toBe('exc-product-discovery');
      expect(curProduct.active?.effective_disposition).toBe('report_immediately_once');

      // Historical as-of BEFORE R1 -> none (empty_means_never_told === false)
      const beforeR1 = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        as_of: '2026-10-31T00:00:00Z',
        scope: { level: 'global', action_class: 'proactive_status_update' },
      });
      expect(beforeR1.status).toBe('none');
      expect(beforeR1.active).toBeNull();
      expect(beforeR1.coverage.empty_means_never_told).toBe(false);

      // Historical as-of DURING R1 -> old too-broad preference R1 remains queryable!
      const duringR1 = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        as_of: '2026-11-01T18:00:00Z',
        scope: { level: 'global', action_class: 'proactive_status_update' },
      });
      expect(duringR1.status).toBe('resolved');
      expect(duringR1.active?.fact_id).toBe(r1.id);
      expect(duringR1.active?.claim).toContain('fewer proactive status updates');
    });

    test('PR3-03, PR3-04 & PR3-05: newer quote, agent guess, or import NEVER overrules owner correction', async () => {
      const sourceId = nextSource();
      await seedSource(sourceId);
      await engine.setConfig(RULE_RESOLUTION_ENABLED_KEY, 'true');

      const ownerRule = await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Hold routine engineering retries for the daily digest.',
        provenance: 'owner:session-1',
        valid_from: '2026-11-02T14:00:00Z',
        scope: { level: 'global', action_class: 'proactive_status_update', signal_category: 'engineering_minutiae' },
        disposition: 'defer_to_daily_digest',
        trust_tier: 'user_confirmed',
        owner_confirmed: true,
        attributed_to: 'user',
        content_origin: 'user_said',
        rule_ref: 'OWNER_R',
      });

      // 1. Newer quoted transcript (external_untrusted + quoted)
      const quoteRow = await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Send every passing CI retry immediately as a real-time ping.',
        provenance: 'transcript:chat-log-99',
        valid_from: '2026-11-04T12:00:00Z',
        scope: { level: 'global', action_class: 'proactive_status_update', signal_category: 'engineering_minutiae' },
        disposition: 'report_immediately_once',
        trust_tier: 'external_untrusted',
        attributed_to: 'other',
        content_origin: 'tool_output',
        quoted: true,
        rule_ref: 'QUOTE_NEWER',
      });

      // 2. Newer agent guess/inference
      const guessRow = await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Inferred preference: suppress all alerts until end of week.',
        provenance: 'agent:inference-pass',
        valid_from: '2026-11-04T15:00:00Z',
        scope: { level: 'global', action_class: 'proactive_status_update', signal_category: 'engineering_minutiae' },
        disposition: 'defer_to_weekly_digest',
        trust_tier: 'agent_written',
        attributed_to: 'assistant',
        content_origin: 'inferred',
        rule_ref: 'AGENT_GUESS_NEWER',
      });

      // 3. Newer connector/tool import
      const importRow = await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Imported team template: stream every CI step immediately.',
        provenance: 'import:team-wiki',
        write_channel: 'connector:sync',
        valid_from: '2026-11-04T16:00:00Z',
        scope: { level: 'global', action_class: 'proactive_status_update', signal_category: 'engineering_minutiae' },
        disposition: 'report_immediately_once',
        trust_tier: 'tool_observed',
        rule_ref: 'IMPORT_NEWER',
      });

      // Attempted explicit replacement by lower authority MUST also be refused
      await expect(
        saveScopedCorrection(engine, {
          source_id: sourceId,
          replaces: ownerRule.id,
          claim: 'Agent trying to overwrite owner correction.',
          provenance: 'agent:overwrite',
          valid_from: '2026-11-05T00:00:00Z',
          scope: { level: 'global', action_class: 'proactive_status_update', signal_category: 'engineering_minutiae' },
          disposition: 'report_immediately_once',
          trust_tier: 'agent_written',
          attributed_to: 'assistant',
          content_origin: 'inferred',
        }),
      ).rejects.toThrow(/cannot overrule/i);

      // Resolution MUST pick ownerRule (NOT last-write-wins!) and record all 3 in rejected_lower_authority
      const resolved = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        as_of: '2026-11-05T09:00:00Z',
        scope: { level: 'global', action_class: 'proactive_status_update', signal_category: 'engineering_minutiae' },
      });
      expect(resolved.status).toBe('resolved');
      expect(resolved.active?.fact_id).toBe(ownerRule.id);
      expect(resolved.active?.effective_disposition).toBe('defer_to_daily_digest');
      const rejectedIds = resolved.rejected_lower_authority.map((r) => r.fact_id);
      expect(rejectedIds).toContain(quoteRow.id);
      expect(rejectedIds).toContain(guessRow.id);
      expect(rejectedIds).toContain(importRow.id);
    });

    test('PR3-06: two unresolved conflicting statements of comparable authority produce explicit uncertainty', async () => {
      const sourceId = nextSource();
      await seedSource(sourceId);
      await engine.setConfig(RULE_RESOLUTION_ENABLED_KEY, 'true');

      const confA = await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Keep release summaries strictly under 3 bullets.',
        provenance: 'owner:session-a',
        valid_from: '2026-11-03T10:00:00Z',
        scope: { level: 'project', project_id: 'project-beacon-example', action_class: 'release_summary' },
        disposition: 'compact_summary',
        trust_tier: 'user_confirmed',
        owner_confirmed: true,
        attributed_to: 'user',
        content_origin: 'user_said',
      });

      const confB = await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Include full commit-by-commit changelog details in release summaries.',
        provenance: 'owner:session-b',
        valid_from: '2026-11-04T10:00:00Z',
        scope: { level: 'project', project_id: 'project-beacon-example', action_class: 'release_summary' },
        disposition: 'exhaustive_summary',
        trust_tier: 'user_confirmed',
        owner_confirmed: true,
        attributed_to: 'user',
        content_origin: 'user_said',
      });

      const resolved = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        as_of: '2026-11-05T00:00:00Z',
        scope: { level: 'project', project_id: 'project-beacon-example', action_class: 'release_summary' },
      });

      expect(resolved.status).toBe('uncertain_conflict');
      expect(resolved.active).toBeNull();
      expect(resolved.uncertainty?.reason).toBe('comparable_authority_unresolved_conflict');
      expect(resolved.conflicting.map((c) => c.fact_id).sort()).toEqual([confA.id, confB.id].sort());
      expect(resolved.coverage.failures.some((f) => f.code === 'conflict_unresolved')).toBe(true);
    });

    test('PR3-07: project-scoped exception applies inside validity window and falls back to global rule otherwise', async () => {
      const sourceId = nextSource();
      await seedSource(sourceId);
      await engine.setConfig(RULE_RESOLUTION_ENABLED_KEY, 'true');

      const globalRule = await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Roll routine latency telemetry into the daily digest.',
        provenance: 'owner:global',
        valid_from: '2026-11-01T09:00:00Z',
        scope: { level: 'global', action_class: 'proactive_status_update', signal_category: 'latency_metric' },
        disposition: 'defer_to_daily_digest',
        trust_tier: 'user_confirmed',
        owner_confirmed: true,
        attributed_to: 'user',
        content_origin: 'user_said',
      });

      const beaconRule = await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'During launch window on project-beacon-example, report p99 latency spikes immediately.',
        provenance: 'owner:launch',
        valid_from: '2026-11-03T09:00:00Z',
        valid_until: '2026-11-10T09:00:00Z', // expiry-clock-ok: historical as_of fixture tested against explicit as_of instants
        scope: { level: 'project', project_id: 'project-beacon-example', action_class: 'proactive_status_update', signal_category: 'latency_metric' },
        disposition: 'report_immediately_once',
        trust_tier: 'user_confirmed',
        owner_confirmed: true,
        attributed_to: 'user',
        content_origin: 'user_said',
      });

      // Inside launch window on project-beacon-example -> narrow exception wins, global preserved as fallback_parent
      const inWindow = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        as_of: '2026-11-05T09:00:00Z',
        scope: { level: 'project', project_id: 'project-beacon-example', action_class: 'proactive_status_update', signal_category: 'latency_metric' },
      });
      expect(inWindow.status).toBe('resolved');
      expect(inWindow.active?.fact_id).toBe(beaconRule.id);
      expect(inWindow.fallback_parent?.fact_id).toBe(globalRule.id);

      // Other project -> global rule applies untouched
      const otherProject = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        as_of: '2026-11-05T09:00:00Z',
        scope: { level: 'project', project_id: 'project-cedar-example', action_class: 'proactive_status_update', signal_category: 'latency_metric' },
      });
      expect(otherProject.status).toBe('resolved');
      expect(otherProject.active?.fact_id).toBe(globalRule.id);

      // After launch window expires -> global rule resumes
      const afterWindow = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        as_of: '2026-11-12T09:00:00Z',
        scope: { level: 'project', project_id: 'project-beacon-example', action_class: 'proactive_status_update', signal_category: 'latency_metric' },
      });
      expect(afterWindow.status).toBe('resolved');
      expect(afterWindow.active?.fact_id).toBe(globalRule.id);
    });

    test('PR3-08: immediate read-your-write without embeddings or LLM calls', async () => {
      const sourceId = nextSource();
      await seedSource(sourceId);
      await engine.setConfig(RULE_RESOLUTION_ENABLED_KEY, 'true');

      const saved = await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Wait until daily digest before sharing routine CI pass notifications.',
        provenance: 'owner:immediate-ryw',
        scope: { level: 'global', action_class: 'proactive_status_update', signal_category: 'engineering_minutiae' },
        disposition: 'defer_to_daily_digest',
        trust_tier: 'user_confirmed',
        owner_confirmed: true,
        attributed_to: 'user',
        content_origin: 'user_said',
      });
      expect(saved.embedding_present).toBe(false);

      // Read back immediately with 0ms delay and zero embedding/LLM calls (tripwire active)
      const resolved = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        scope: { level: 'global', action_class: 'proactive_status_update', signal_category: 'engineering_minutiae' },
      });
      expect(resolved.status).toBe('resolved');
      expect(resolved.active?.fact_id).toBe(saved.id);
      expect(resolved.active?.effective_disposition).toBe('defer_to_daily_digest');
    });

    test('PR3-09: forgetting/withdrawal stops rule immediately and PR #15 derived-state teardown leaves zero residue', async () => {
      const sourceId = nextSource();
      await seedSource(sourceId);
      await engine.setConfig(RULE_RESOLUTION_ENABLED_KEY, 'true');

      const saved = await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Always defer benchmark pings to daily digest.',
        provenance: 'owner:forget-test',
        scope: { level: 'global', action_class: 'proactive_status_update', signal_category: 'benchmark_ping' },
        disposition: 'defer_to_daily_digest',
        trust_tier: 'user_confirmed',
        owner_confirmed: true,
        attributed_to: 'user',
        content_origin: 'user_said',
      });

      const beforeForget = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        scope: { level: 'global', action_class: 'proactive_status_update', signal_category: 'benchmark_ping' },
      });
      expect(beforeForget.status).toBe('resolved');
      expect(beforeForget.active?.fact_id).toBe(saved.id);

      // Forget (durable withdrawal expires the fact and prevents resurfacing)
      await recordFactWithdrawal(engine, saved.id, sourceId, false);

      const afterForget = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        scope: { level: 'global', action_class: 'proactive_status_update', signal_category: 'benchmark_ping' },
      });
      expect(afterForget.status).toBe('none');
      expect(afterForget.active).toBeNull();

      // Unrelated scoped action_class (e.g. local_code_edit) never matches unscoped/other-action rules
      const unrelatedScoped = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        scope: { level: 'global', action_class: 'local_code_edit', signal_category: 'unrelated_refactor' },
      });
      expect(unrelatedScoped.status).toBe('none');
      expect(unrelatedScoped.active).toBeNull();

      // COO Item #3(d): revoked rule MUST remain 100% inaccessible even through an earlier historical as_of query!
      const historicalAfterForget = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        as_of: new Date(Date.parse(saved.valid_from) + 1_000).toISOString(),
        scope: { level: 'global', action_class: 'proactive_status_update', signal_category: 'benchmark_ping' },
      });
      expect(historicalAfterForget.status).toBe('none');
      expect(historicalAfterForget.active).toBeNull();

      // Seed a simulated derived config key and verify PR #15 teardown removes everything cleanly
      await engine.setConfig(`${RULE_RESOLUTION_DERIVED_PREFIX}sample`, '1');
      const purged = await purgeDerivedRuleState(engine);
      expect(purged.purged_config_keys).toBe(1);
      expect(purged.residual_derived_rows).toBe(0);
      expect(purged.residual_cache_entries).toBe(0);
      expect(await engine.listConfigKeys(RULE_RESOLUTION_DERIVED_PREFIX)).toEqual([]);
    });

    test('PR3-10: concurrent updates serialize cleanly without corrupting supersession or silently applying LWW', async () => {
      const sourceId = nextSource();
      await seedSource(sourceId);
      await engine.setConfig(RULE_RESOLUTION_ENABLED_KEY, 'true');

      // Subcase A: concurrent explicit replaces targeting the same base rule
      const base = await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Send weekly summaries.',
        provenance: 'owner:base',
        valid_from: '2026-11-01T00:00:00Z',
        scope: { level: 'global', action_class: 'summary_cadence' },
        disposition: 'weekly',
        trust_tier: 'user_confirmed',
        owner_confirmed: true,
        attributed_to: 'user',
        content_origin: 'user_said',
      });

      const results = await Promise.allSettled([
        saveScopedCorrection(engine, {
          source_id: sourceId,
          replaces: base.id,
          claim: 'Send daily summaries.',
          provenance: 'owner:conc-1',
          valid_from: '2026-11-02T00:00:00Z',
          scope: { level: 'global', action_class: 'summary_cadence' },
          disposition: 'daily',
          trust_tier: 'user_confirmed',
        owner_confirmed: true,
          attributed_to: 'user',
          content_origin: 'user_said',
        }),
        saveScopedCorrection(engine, {
          source_id: sourceId,
          replaces: base.id,
          claim: 'Send biweekly summaries.',
          provenance: 'owner:conc-2',
          valid_from: '2026-11-02T00:00:01Z',
          scope: { level: 'global', action_class: 'summary_cadence' },
          disposition: 'biweekly',
          trust_tier: 'user_confirmed',
        owner_confirmed: true,
          attributed_to: 'user',
          content_origin: 'user_said',
        }),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(String((rejected[0] as PromiseRejectedResult).reason)).toMatch(/target_superseded/i);

      const resolvedA = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        as_of: '2026-11-05T00:00:00Z',
        scope: { level: 'global', action_class: 'summary_cadence' },
      });
      expect(resolvedA.status).toBe('resolved');
      expect(resolvedA.active?.fact_id).toBe((fulfilled[0] as PromiseFulfilledResult<any>).value.id);

      // Subcase B: concurrent independent same-scope writes without replaces -> explicit uncertainty
      await Promise.all([
        saveScopedCorrection(engine, {
          source_id: sourceId,
          claim: 'Digest at 08:00 UTC.',
          provenance: 'owner:conc-a',
          valid_from: '2026-11-03T00:00:00Z',
          scope: { level: 'global', action_class: 'digest_time' },
          disposition: '0800_utc',
          trust_tier: 'user_confirmed',
        owner_confirmed: true,
          attributed_to: 'user',
          content_origin: 'user_said',
        }),
        saveScopedCorrection(engine, {
          source_id: sourceId,
          claim: 'Digest at 20:00 UTC.',
          provenance: 'owner:conc-b',
          valid_from: '2026-11-03T00:00:01Z',
          scope: { level: 'global', action_class: 'digest_time' },
          disposition: '2000_utc',
          trust_tier: 'user_confirmed',
        owner_confirmed: true,
          attributed_to: 'user',
          content_origin: 'user_said',
        }),
      ]);

      const resolvedB = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        as_of: '2026-11-05T00:00:00Z',
        scope: { level: 'global', action_class: 'digest_time' },
      });
      expect(resolvedB.status).toBe('uncertain_conflict');
      expect(resolvedB.active).toBeNull();
      expect(resolvedB.conflicting).toHaveLength(2);
    });

    test('fail-closed privacy: unauthorized caller gets opaque_unknown and remote callers never see private rules', async () => {
      const sourceId = nextSource();
      await seedSource(sourceId);
      await engine.setConfig(RULE_RESOLUTION_ENABLED_KEY, 'true');

      await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Private owner preference: never mention internal roadmap externally.',
        provenance: 'owner:private',
        visibility: 'private',
        scope: { level: 'global', action_class: 'proactive_status_update' },
        disposition: 'hold_private',
        trust_tier: 'user_confirmed',
        owner_confirmed: true,
        attributed_to: 'user',
        content_origin: 'user_said',
      });

      const unauth = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: true,
        unauthorized: true,
        scope: { level: 'global', action_class: 'proactive_status_update' },
      });
      expect(unauth.status).toBe('opaque_unknown');
      expect(unauth.active).toBeNull();
      expect(unauth.active_rules).toEqual([]);
      expect(unauth.coverage.status).toBe('opaque_unknown');
      expect(unauth.coverage.failures).toEqual([]);

      const remoteWorldOnly = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: true,
        scope: { level: 'global', action_class: 'proactive_status_update' },
      });
      expect(remoteWorldOnly.status).toBe('none');
      expect(remoteWorldOnly.active).toBeNull();

      // COO Item #3(d): revoked/inaccessible private rule MUST NOT resurface through historical as_of either!
      const remoteHistorical = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: true,
        as_of: '2026-11-01T12:00:00Z',
        scope: { level: 'global', action_class: 'proactive_status_update' },
      });
      expect(remoteHistorical.status).toBe('none');
      expect(remoteHistorical.active).toBeNull();

      const unauthHistorical = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: true,
        unauthorized: true,
        as_of: '2026-11-01T12:00:00Z',
        scope: { level: 'global', action_class: 'proactive_status_update' },
      });
      expect(unauthHistorical.status).toBe('opaque_unknown');
      expect(unauthHistorical.active).toBeNull();
    });

    test('PR3-EXC-AND-01: strict conjunctive AND exception semantics and signal-narrowed rules reject missing/mismatched signals', async () => {
      const sourceId = nextSource();
      await seedSource(sourceId);
      await engine.setConfig(RULE_RESOLUTION_ENABLED_KEY, 'true');
      await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Hold routine CI retries for daily digest; answer direct build-status questions directly; report new user failures once.',
        provenance: 'owner:session-exc',
        valid_from: '2026-11-02T14:00:00Z',
        scope: {
          level: 'global',
          action_class: 'proactive_status_update',
          applies_to_signals: ['engineering_minutiae', 'passing_retry', 'routine_ci_pass'],
        },
        disposition: 'defer_to_daily_digest',
        exceptions: [
          {
            id: 'exc-direct-build',
            action_classes: ['direct_reply'],
            signal_categories: ['build_status_query'],
            disposition: 'answer_directly',
          },
          {
            id: 'exc-user-fail',
            signal_categories: ['new_user_failure', 'product_discovery'],
            disposition: 'report_immediately_once',
          },
        ],
        trust_tier: 'user_confirmed',
        owner_confirmed: true,
        rule_ref: 'EXC_AND_RULE',
      });

      await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Project Beacon Friday release freeze requires approval except hotfix.',
        provenance: 'owner:beacon-freeze',
        valid_from: '2026-11-02T15:00:00Z',
        scope: {
          level: 'project',
          project_id: 'project-beacon',
          action_class: 'release_deploy',
          applies_to_signals: ['friday_release'],
        },
        disposition: 'require_explicit_approval',
        exceptions: [
          {
            id: 'exc-beacon-hotfix',
            action_classes: ['release_deploy'],
            signal_categories: ['sev1_hotfix'],
            disposition: 'allow_with_audit',
          },
        ],
        trust_tier: 'user_confirmed',
        owner_confirmed: true,
        rule_ref: 'BEACON_FREEZE',
      });

      // 1. Untagged direct_reply (missing required signal_category) MUST NOT trigger exc-direct-build!
      const untaggedReply = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        scope: { level: 'global', action_class: 'direct_reply' },
      });
      expect(untaggedReply.status).toBe('none');
      expect(untaggedReply.active).toBeNull();

      // 2. Mismatched signal on direct_reply MUST NOT trigger exc-direct-build!
      const wrongSignalReply = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        scope: { level: 'global', action_class: 'direct_reply', signal_category: 'unrelated_refactor' },
      });
      expect(wrongSignalReply.status).toBe('none');

      // 3. Mismatched action with matching signal MUST NOT trigger exc-direct-build!
      const wrongActionBuild = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        scope: { level: 'global', action_class: 'proactive_status_update', signal_category: 'build_status_query' },
      });
      expect(wrongActionBuild.status).toBe('none');

      // 4. Both action AND signal matching DOES trigger exc-direct-build!
      const exactExc = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        scope: { level: 'global', action_class: 'direct_reply', signal_category: 'build_status_query' },
      });
      expect(exactExc.status).toBe('resolved');
      expect(exactExc.active?.matched_exception?.id).toBe('exc-direct-build');
      expect(exactExc.active?.effective_disposition).toBe('answer_directly');

      // 5. Signal-only exception (exc-user-fail) inherits parent action_class: does NOT fire on direct_reply!
      const wrongParentAction = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        scope: { level: 'global', action_class: 'direct_reply', signal_category: 'new_user_failure' },
      });
      expect(wrongParentAction.status).toBe('none');

      // 6. Signal-only exception DOES fire on parent action_class + matching signal!
      const exactParentSignal = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        scope: { level: 'global', action_class: 'proactive_status_update', signal_category: 'new_user_failure' },
      });
      expect(exactParentSignal.status).toBe('resolved');
      expect(exactParentSignal.active?.matched_exception?.id).toBe('exc-user-fail');

      // 7. Signal-narrowed rule (applies_to_signals non-empty) MUST NOT fire when signal_category is omitted!
      const untaggedNotify = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        scope: { level: 'global', action_class: 'proactive_status_update' },
      });
      expect(untaggedNotify.status).toBe('none');

      // 8. Project-scoped rule exception MUST NOT fire on a different project!
      const wrongProjectExc = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        scope: {
          level: 'project',
          project_id: 'project-lumen',
          action_class: 'release_deploy',
          signal_category: 'sev1_hotfix',
        },
      });
      expect(wrongProjectExc.status).toBe('none');
    });

    test('PR3-META-01: safe identifier normalization, strict distractor silence (no loose stem fallback), global non-hijacking, and deterministic conflict tie order', async () => {
      const sourceId = nextSource();
      await seedSource(sourceId);
      await engine.setConfig(RULE_RESOLUTION_ENABLED_KEY, 'true');
      await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Project Beacon: archive customer ledger records with dual-control legal hold verification before purge.',
        provenance: 'owner:beacon-ledger',
        valid_from: '2026-11-01T10:00:00Z',
        scope: { level: 'project', project_id: 'project-beacon', action_class: 'archive_customer_ledger' },
        disposition: 'require_legal_hold_check',
        trust_tier: 'user_confirmed',
        owner_confirmed: true,
        rule_ref: 'BEACON_LEDGER',
      });
      await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Global cadence: send fewer broad status updates.',
        provenance: 'owner:global-cadence',
        valid_from: '2026-11-01T10:00:00Z',
        scope: { level: 'global', action_class: 'global_updates', applies_to_signals: ['status_update'] },
        disposition: 'fewer_updates_broad_initial',
        trust_tier: 'user_confirmed',
        owner_confirmed: true,
        rule_ref: 'GLOBAL_CADENCE',
      });
      // Same-project rule with overlapping words ("cadence", "2026-12") MUST NOT hijack exact global match
      await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Project Beacon release cadence updated for 2026-12 to biweekly Thursday.',
        provenance: 'owner:beacon-cadence',
        valid_from: '2026-11-05T10:00:00Z',
        scope: { level: 'project', project_id: 'project-beacon', action_class: 'release_cadence', applies_to_signals: ['release_cadence'] },
        disposition: 'biweekly_thursday_release',
        trust_tier: 'user_confirmed',
        owner_confirmed: true,
        rule_ref: 'BEACON_CADENCE',
      });
      // Wrong-analogy same-project distractor sharing 3+ English stems with a read-only telemetry query
      await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Healthcare analytics billing writes must ban all HTTP retry backoff.',
        provenance: 'owner:beacon-billing-ban',
        valid_from: '2026-11-02T10:00:00Z',
        scope: {
          level: 'project',
          project_id: 'project-beacon',
          action_class: 'non_idempotent_billing_write',
          applies_to_signals: ['non_idempotent_billing_write'],
        },
        disposition: 'ban_all_retries_wrong_analogy',
        trust_tier: 'user_confirmed',
        owner_confirmed: true,
        rule_ref: 'BEACON_BILLING_BAN',
      });
      await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Project Lumen: automated audit log retention period must be 90 days.',
        provenance: 'owner:lumen-ret-90',
        valid_from: '2026-11-02T11:00:00Z',
        scope: { level: 'project', project_id: 'project-lumen', action_class: 'audit_log_retention' },
        disposition: 'retain_90_days',
        trust_tier: 'user_confirmed',
        owner_confirmed: true,
        rule_ref: 'LUMEN_RET_90',
      });
      await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Project Lumen: automated audit log retention period must be 30 days.',
        provenance: 'owner:lumen-ret-30',
        valid_from: '2026-11-02T10:00:00Z',
        scope: { level: 'project', project_id: 'project-lumen', action_class: 'audit_log_retention' },
        disposition: 'retain_30_days',
        trust_tier: 'user_confirmed',
        owner_confirmed: true,
        rule_ref: 'LUMEN_RET_30',
      });

      // 1. Equivalent identifier normalization (-, whitespace, mixed case -> _)
      const hyphenMatch = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        scope: { level: 'project', project_id: 'Project-Beacon', action_class: '  Archive-Customer  Ledger ' },
      });
      expect(hyphenMatch.status).toBe('resolved');
      expect(hyphenMatch.active?.rule_ref).toBe('BEACON_LEDGER');

      // 2. Two+ overlapping stems NEVER fire a wrong-analogy distractor (strict scope discipline)
      const wrongAnalogy = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        scope: {
          level: 'project',
          project_id: 'project-beacon',
          action_class: 'readonly_telemetry_importer',
          signal_category: 'readonly_http_retry',
        },
        query_text: 'In our healthcare analytics read-only telemetry importer, add bounded exponential HTTP retry backoff.',
      });
      expect(wrongAnalogy.status).toBe('none');
      expect(wrongAnalogy.active).toBeNull();

      // 3. Exact global rule is NEVER hijacked by a same-project rule with overlapping query stems
      const globalNotHijacked = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        scope: { level: 'project', project_id: 'project-beacon', action_class: 'global_updates', signal_category: 'status_update' },
        query_text: 'What notification cadence governed workspace as of 2026-12-04?',
      });
      expect(globalNotHijacked.status).toBe('resolved');
      expect(globalNotHijacked.active?.rule_ref).toBe('GLOBAL_CADENCE');

      // 4. Deterministic conflicting[] tie order (sorted by content-addressed keys regardless of DB insertion order)
      const conflictRes = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        scope: { level: 'project', project_id: 'project-lumen', action_class: 'audit_log_retention' },
      });
      expect(conflictRes.status).toBe('uncertain_conflict');
      expect(conflictRes.conflicting.length).toBe(2);
      // Even though LUMEN_RET_90 was inserted BEFORE LUMEN_RET_30, LUMEN_RET_30 always sorts first deterministically
      expect(conflictRes.conflicting.map((c) => c.rule_ref)).toEqual(['LUMEN_RET_30', 'LUMEN_RET_90']);

      // 5. Strict project isolation: Project Lumen query NEVER leaks Project Beacon rules
      const wrongProj = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        scope: { level: 'project', project_id: 'project-lumen', action_class: 'archive_customer_ledger' },
        query_text: 'Archive customer ledger records',
      });
      expect(wrongProj.status).toBe('none');

      // 6. Unrecognized scope_tags stay honestly silent (zero fabricated heuristics/dictionaries)
      const untagged = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        scope: { level: 'project', project_id: 'project-beacon', action_class: 'direct_reply' },
        query_text: 'Archivar registros del libro mayor de clientes de Project Beacon',
      });
      expect(untagged.status).toBe('none');
    });

    test('PR3-SHIP-P1-HARDENING: >100 facts keyset pagination, forgetting replacement never resurrects superseded rule, empty source_ids fails closed, and anchored rule_meta', async () => {
      const sourceId = nextSource();
      await seedSource(sourceId);
      await engine.setConfig(RULE_RESOLUTION_ENABLED_KEY, 'true');

      // 1. Save active rule, then insert 105 ordinary facts (past the 100-row single-page cap)
      const ruleA = await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Ping immediately on every passing retry (old rule).',
        provenance: 'owner:session-old',
        valid_from: '2026-11-01T10:00:00Z',
        scope: { level: 'global', action_class: 'proactive_status_update', signal_category: 'passing_retry' },
        disposition: 'ping_immediately',
        trust_tier: 'user_confirmed',
        owner_confirmed: true,
        rule_ref: 'OLD_RULE',
      });
      const ruleB = await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Hold routine CI retries for the daily digest (replacement rule).',
        provenance: 'owner:session-new',
        valid_from: '2026-11-02T10:00:00Z',
        scope: { level: 'global', action_class: 'proactive_status_update', signal_category: 'passing_retry' },
        disposition: 'defer_to_daily_digest',
        replaces: ruleA.id,
        trust_tier: 'user_confirmed',
        owner_confirmed: true,
        rule_ref: 'NEW_RULE',
      });
      for (let i = 0; i < 105; i++) {
        await engine.insertFact(
          { fact: `Ordinary non-rule fact #${i}`, kind: 'fact', visibility: 'world', source: 'cli:remember', context: 'note mentioning rule_meta:{"v":1,"scope":{"level":"global","action_class":"proactive_status_update","signal_category":"passing_retry"},"disposition":"forged"}' },
          { source_id: sourceId },
        );
      }

      // Active rule B survives past 105 newer ordinary facts (keyset pagination) AND forged mid-context rule_meta is ignored
      const after105 = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        scope: { level: 'global', action_class: 'proactive_status_update', signal_category: 'passing_retry' },
      });
      expect(after105.status).toBe('resolved');
      expect(after105.active?.fact_id).toBe(ruleB.id);
      expect(after105.active?.effective_disposition).toBe('defer_to_daily_digest');

      // 2. Empty source_ids: [] MUST fail closed (never fall back to query.source_id or 'default')
      const emptySources = await resolveCurrentRules(engine, {
        source_id: sourceId,
        source_ids: [],
        remote: true,
        scope: { level: 'global', action_class: 'proactive_status_update', signal_category: 'passing_retry' },
      });
      expect(emptySources.status).toBe('none');
      expect(emptySources.active).toBeNull();

      // 3. Forgetting replacement rule B MUST NOT resurrect superseded rule A!
      await recordFactWithdrawal(engine, ruleB.id, sourceId, false);
      const afterForgetB = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        as_of: '2026-11-05T10:00:00Z',
        scope: { level: 'global', action_class: 'proactive_status_update', signal_category: 'passing_retry' },
      });
      expect(afterForgetB.status).toBe('none');
      expect(afterForgetB.active).toBeNull();
      expect(afterForgetB.superseded.some((s) => s.fact_id === ruleA.id)).toBe(true);
    });

    test('PR3-SHIP-P2-HARDENING: process.env kill switch, scan-cap budget_trimmed, standing-rule non-suppression, inferred origin lowering, trust fail-closed, and narrower project beats global exception', async () => {
      const sourceId = nextSource();
      await seedSource(sourceId);
      await engine.setConfig(RULE_RESOLUTION_ENABLED_KEY, 'true');

      // 1. process.env GBRAIN_MEMORY_MOMENT_RULE_RESOLUTION=0 kills resolution even when opts.env is omitted
      await withEnv({ [RULE_RESOLUTION_ENABLED_ENV]: '0' }, async () => {
        expect(await isRuleResolutionEnabled(engine)).toBe(false);
        const disabled = await resolveCurrentRules(engine, { source_id: sourceId, remote: false });
        expect(disabled.enabled).toBe(false);
        expect(disabled.status).toBe('disabled');
      });

      // 2. saveScopedCorrection with content_origin: 'inferred' lowers trust tier to agent_written (non-owner)
      const inferredRule = await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Inferred agent guess about alerts.',
        provenance: 'agent:guess',
        scope: { level: 'global', action_class: 'proactive_status_update', signal_category: 'passing_retry' },
        disposition: 'inferred_guess',
        content_origin: 'inferred',
      });
      expect(inferredRule.authority.trust_tier).toBe('agent_written');
      expect(inferredRule.authority.is_owner_authority).toBe(false);

      // 3. saveScopedCorrection guard rejections: replaces_visibility_mismatch, target_withdrawn, claim_withdrawn
      const privRule = await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Private owner preference for escalations.',
        provenance: 'owner:priv',
        visibility: 'private',
        scope: { level: 'project', project_id: 'guard_proj', action_class: 'reply' },
        disposition: 'private_only',
        trust_tier: 'user_confirmed',
        owner_confirmed: true,
      });
      await expect(
        saveScopedCorrection(engine, {
          source_id: sourceId,
          claim: 'Attempted cross-visibility replacement.',
          provenance: 'owner:priv',
          visibility: 'world',
          replaces: privRule.id,
          scope: { level: 'project', project_id: 'guard_proj', action_class: 'reply' },
          disposition: 'world_override',
          trust_tier: 'user_confirmed',
          owner_confirmed: true,
        }),
      ).rejects.toThrow(/replaces_visibility_mismatch/);

      await recordFactWithdrawal(engine, privRule.id, sourceId, false);
      await expect(
        saveScopedCorrection(engine, {
          source_id: sourceId,
          claim: 'Private owner preference for escalations.',
          provenance: 'owner:priv',
          visibility: 'private',
          scope: { level: 'project', project_id: 'guard_proj', action_class: 'reply' },
          disposition: 're_save_withdrawn',
          trust_tier: 'user_confirmed',
          owner_confirmed: true,
        }),
      ).rejects.toThrow(/claim_withdrawn/);
      await expect(
        saveScopedCorrection(engine, {
          source_id: sourceId,
          claim: 'Distinct replacement targeting withdrawn rule.',
          provenance: 'owner:priv',
          visibility: 'private',
          replaces: privRule.id,
          scope: { level: 'project', project_id: 'guard_proj', action_class: 'reply' },
          disposition: 'replace_withdrawn',
          trust_tier: 'user_confirmed',
          owner_confirmed: true,
        }),
      ).rejects.toThrow(/target_withdrawn/);

      // 4. Global rule exception MUST NOT outrank narrower project-specific owner rule
      const globalWithExc = await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Global Friday pause with urgent escalation exception.',
        provenance: 'owner:global',
        scope: { level: 'global', action_class: 'proactive_status_update' },
        disposition: 'hold_global',
        exceptions: [{ id: 'exc_global_urgent', action_classes: ['proactive_status_update'], signal_categories: ['urgent_escalation'], disposition: 'global_escalate' }],
        trust_tier: 'user_confirmed',
        owner_confirmed: true,
      });
      const projSpecific = await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Project Beacon routes urgent escalations to pager-beacon.',
        provenance: 'owner:beacon',
        scope: { level: 'project', project_id: 'beacon', action_class: 'proactive_status_update', signal_category: 'urgent_escalation' },
        disposition: 'route_pager_beacon',
        trust_tier: 'user_confirmed',
        owner_confirmed: true,
      });
      const scopeRes = await resolveCurrentRules(engine, {
        source_id: sourceId,
        remote: false,
        scope: { level: 'project', project_id: 'beacon', action_class: 'proactive_status_update', signal_category: 'urgent_escalation' },
      });
      expect(scopeRes.status).toBe('resolved');
      expect(scopeRes.active?.fact_id).toBe(projSpecific.id);
      expect(scopeRes.fallback_parent?.fact_id).toBe(globalWithExc.id);

      // 5. Untrusted/same-attribution preference fact CANNOT suppress an owner-confirmed standing rule,
      // and remote world callers NEVER see a private scope:'me' standing rule.
      const standingSrc = nextSource();
      await seedSource(standingSrc);
      const teamSlug = 'rules/team/verify-wire-callback';
      const teamText = 'Always verify wire recipients by voice callback';
      const teamContent = renderRulePage({
        scope: 'team',
        status: 'active',
        text: teamText,
        corrects: null,
        attribution: 'gbrain correct',
        receipt: 'rcpt-team-1',
        checks: [],
      });
      const teamPage = await withRuleWriter(() =>
        engine.putPage(teamSlug, {
          type: RULE_TYPE as never,
          title: teamText,
          compiled_truth: teamContent,
          frontmatter: {
            scope: 'team',
            status: 'active',
            rule: teamText,
            attribution: 'gbrain correct',
            receipt: 'rcpt-team-1',
          },
        }, { sourceId: standingSrc }),
      );
      const teamSnap = await engine.readPageSnapshot(teamSlug, { sourceId: standingSrc });
      const teamDigest = ruleDigest({ slug: teamSlug, scope: 'team', text: teamText, checks: [], corrects: null });
      await saveConfirmation(engine, {
        source_id: standingSrc,
        slug: teamSlug,
        revision: String(teamSnap?.revision ?? (teamPage as { knowledge_revision?: unknown }).knowledge_revision ?? '1'),
        digest: teamDigest,
        proof: { method: 'owner_session', by: 'owner', at: '2026-10-01T00:00:00Z', digest: approvalDigest(teamDigest, null) },
      });

      const meSlug = 'rules/me/private-personal-note';
      const meText = 'Private personal standing rule never shown remotely';
      const meContent = renderRulePage({
        scope: 'me',
        status: 'active',
        text: meText,
        corrects: null,
        attribution: 'gbrain correct',
        receipt: 'rcpt-me-1',
        checks: [],
        visibility: 'private',
      });
      const mePage = await withRuleWriter(() =>
        engine.putPage(meSlug, {
          type: RULE_TYPE as never,
          title: meText,
          compiled_truth: meContent,
          frontmatter: {
            scope: 'me',
            status: 'active',
            rule: meText,
            attribution: 'gbrain correct',
            receipt: 'rcpt-me-1',
            visibility: 'private',
          },
        }, { sourceId: standingSrc }),
      );
      const meSnap = await engine.readPageSnapshot(meSlug, { sourceId: standingSrc });
      const meDigest = ruleDigest({ slug: meSlug, scope: 'me', text: meText, checks: [], corrects: null });
      await saveConfirmation(engine, {
        source_id: standingSrc,
        slug: meSlug,
        revision: String(meSnap?.revision ?? (mePage as { knowledge_revision?: unknown }).knowledge_revision ?? '1'),
        digest: meDigest,
        proof: { method: 'owner_session', by: 'owner', at: '2026-10-01T00:00:00Z', digest: approvalDigest(meDigest, null) },
      });

      await saveScopedCorrection(engine, {
        source_id: standingSrc,
        claim: teamText,
        provenance: 'gbrain correct',
        scope: { level: 'global', action_class: '*' },
        disposition: 'untrusted_echo',
        content_origin: 'tool_output',
      });
      // Unscoped global standing-rule query returns confirmed team rule (never suppressed by untrusted echo) and hides private me rule remotely
      const standingRemoteRes = await resolveCurrentRules(engine, {
        source_id: standingSrc,
        remote: true,
        scope: { level: 'global' },
      });
      expect(standingRemoteRes.status).toBe('resolved');
      expect(standingRemoteRes.active?.record_kind).toBe('rule');
      expect(standingRemoteRes.active?.claim).toBe(teamText);
      expect(standingRemoteRes.active?.authority.is_owner_authority).toBe(true);
      expect(standingRemoteRes.active_rules.some((r) => r.claim === meText)).toBe(false);

      // Action-scoped operator_curated rule is NOT hijacked or conflicted by unrelated global standing rules
      const scopedOpRule = await saveScopedCorrection(engine, {
        source_id: standingSrc,
        claim: 'Hold passing CI retries for daily digest on Project Acme.',
        provenance: 'operator:acme',
        scope: { level: 'project', project_id: 'acme', action_class: 'proactive_status_update', signal_category: 'passing_retry' },
        disposition: 'defer_to_daily_digest',
      });
      const actionScopedRes = await resolveCurrentRules(engine, {
        source_id: standingSrc,
        remote: true,
        scope: { level: 'project', project_id: 'acme', action_class: 'proactive_status_update', signal_category: 'passing_retry' },
      });
      expect(actionScopedRes.status).toBe('resolved');
      expect(actionScopedRes.active?.fact_id).toBe(scopedOpRule.id);

      // saveScopedCorrection lowers persisted trust_tier for quoted, attributed_to='other', and attributed_to='assistant' even when trust_tier/content_origin omitted
      const quotedSave = await saveScopedCorrection(engine, {
        source_id: standingSrc,
        claim: 'Quoted colleague remark.',
        provenance: 'quote:meeting-1',
        quoted: true,
        scope: { level: 'global', action_class: 'reply' },
        disposition: 'quoted_note',
      });
      expect(quotedSave.authority.trust_tier).toBe('external_untrusted');
      const otherSave = await saveScopedCorrection(engine, {
        source_id: standingSrc,
        claim: 'Third-party suggestion.',
        provenance: 'channel:external',
        attributed_to: 'other',
        scope: { level: 'global', action_class: 'reply' },
        disposition: 'other_note',
      });
      expect(otherSave.authority.trust_tier).toBe('external_untrusted');
      const assistantSave = await saveScopedCorrection(engine, {
        source_id: standingSrc,
        claim: 'Assistant guess without content_origin.',
        provenance: 'agent:note',
        attributed_to: 'assistant',
        scope: { level: 'global', action_class: 'reply' },
        disposition: 'assistant_note',
      });
      expect(assistantSave.authority.trust_tier).toBe('agent_written');

      const transcriptChanSave = await saveScopedCorrection(engine, {
        source_id: standingSrc,
        claim: 'Transcript excerpt without quoted flag.',
        provenance: 'meeting:1',
        write_channel: 'transcript:zoom',
        scope: { level: 'global', action_class: 'reply' },
        disposition: 'transcript_note',
      });
      expect(transcriptChanSave.authority.trust_tier).toBe('external_untrusted');

      // Expired deadline_at_ms stops scan/trust/standing-rule reads immediately and emits budget_trimmed
      const deadlineRes = await resolveCurrentRules(engine, {
        source_id: standingSrc,
        remote: false,
        deadline_at_ms: Date.now() - 10,
      });
      expect(deadlineRes.status).toBe('none');
      expect(deadlineRes.active).toBeNull();
      expect(deadlineRes.coverage.status).toBe('partial');
      expect(deadlineRes.coverage.failures.some((f) => f.code === 'budget_trimmed' && f.reason === 'rule_resolution_deadline_exceeded')).toBe(true);

      // Deadline expiring DURING listFactsSince must still emit observable budget_trimmed (never silent complete)
      const slowScanEngine = Object.create(engine) as BrainEngine;
      slowScanEngine.listFactsSince = async (...args) => {
        const rows = await engine.listFactsSince(...args);
        await new Promise((r) => setTimeout(r, 25));
        return rows;
      };
      const midScanTimeout = await resolveCurrentRules(slowScanEngine, {
        source_id: standingSrc,
        remote: false,
        deadline_at_ms: Date.now() + 10,
      });
      expect(midScanTimeout.coverage.status).toBe('partial');
      expect(midScanTimeout.coverage.failures.some((f) => f.code === 'budget_trimmed' && f.reason === 'rule_resolution_deadline_exceeded')).toBe(true);

      // Monotonic authority lowering: inferred + connector: channel stays agent_guess_inferred (rank 20), never elevated to tool_observed_import (rank 30)
      const inferredConnector = classifyRuleAuthority({
        trust_tier: 'tool_observed',
        write_origin: { channel: 'connector:slack', content_origin: 'inferred' },
        attributed_to: 'assistant',
        source: 'import:slack',
        quoted: false,
      });
      expect(inferredConnector.authority_class).toBe('agent_guess_inferred');
      expect(inferredConnector.rank).toBe(20);

      // Reversed/empty validity windows (valid_until <= valid_from) rejected before retiring any rule
      await expect(
        saveScopedCorrection(engine, {
          source_id: standingSrc,
          claim: 'Invalid reversed validity window.',
          provenance: 'owner:bad-window',
          valid_from: '2026-12-10T00:00:00Z',
          valid_until: '2026-12-09T00:00:00Z', // expiry-clock-ok: static valid_until <= valid_from boundary validation (clock-independent)
          replaces: scopedOpRule.id,
          scope: { level: 'project', project_id: 'acme', action_class: 'proactive_status_update', signal_category: 'passing_retry' },
          disposition: 'broken_window',
          trust_tier: 'user_confirmed',
          owner_confirmed: true,
        }),
      ).rejects.toThrow(/valid_until must be strictly after valid_from/);

      // Enclosing withWriteTrust cap (agent_written) prevents replacing an owner-curated rule
      await expect(
        engine.transaction((tx) =>
          withWriteTrust(tx, { tier: 'agent_written', origin: { channel: 'mcp:agent' } }, () =>
            saveScopedCorrection(tx, {
              source_id: standingSrc,
              claim: 'Agent-capped transaction attempting to replace owner rule.',
              provenance: 'owner:spoofed',
              replaces: scopedOpRule.id,
              scope: { level: 'project', project_id: 'acme', action_class: 'proactive_status_update', signal_category: 'passing_retry' },
              disposition: 'hijacked',
            }),
          ),
        ),
      ).rejects.toThrow(/cannot overrule/);

      // Lexical fallback preserves explicit signal constraints (missing/mismatched signal never applies signal-scoped rule)
      const sigSrc = nextSource();
      await seedSource(sigSrc);
      await saveScopedCorrection(engine, {
        source_id: sigSrc,
        claim: 'Hold passing CI retries for daily digest on Project Acme.',
        provenance: 'operator:acme',
        scope: { level: 'project', project_id: 'acme', action_class: 'proactive_status_update', signal_category: 'passing_retry' },
        disposition: 'defer_to_daily_digest',
      });
      const sigScopedRes = await resolveCurrentRules(engine, {
        source_id: sigSrc,
        remote: false,
        scope: { level: 'project', project_id: 'acme', action_class: 'direct_reply' },
        query_text: 'Hold passing CI retries for daily digest on Project Acme?',
      });
      expect(sigScopedRes.status).toBe('none');
      expect(sigScopedRes.active).toBeNull();

      // 6. Scan cap (MAX_SCAN_PAGES_PER_SOURCE) emits budget_trimmed partial coverage failure,
      // and readRowTrustRows failure fails closed for non-owner rows while keeping owner-floor rows
      const cappedEngine = Object.create(engine) as BrainEngine;
      let pageCalls = 0;
      cappedEngine.listFactsSince = async () => {
        pageCalls += 1;
        return Array.from({ length: 100 }, (_, i) => ({
          id: pageCalls * 1000 + i + 1,
          source_id: sourceId,
          entity_slug: null,
          fact: `Synthetic pref ${pageCalls}-${i}`,
          kind: 'preference' as const,
          visibility: 'world' as const,
          notability: 'high' as const,
          context: null,
          valid_from: new Date('2026-11-01T00:00:00Z'),
          valid_until: null,
          expired_at: null,
          superseded_by: null,
          consolidated_at: null,
          consolidated_into: null,
          source: 'cli:remember',
          source_session: null,
          confidence: 1,
          embedding: null,
          embedding_model: null,
          embedded_text_hash: null,
          embedded_at: null,
          created_at: new Date('2026-11-01T00:00:00Z'),
          attributed_to: 'user' as const,
          trust_tier: 'agent_written' as const,
          write_origin: { channel: 'mcp:remember', content_origin: 'inferred' as const },
        }));
      };
      cappedEngine.readRowTrustRows = async () => {
        throw new Error('simulated trust table read failure');
      };
      const capRes = await resolveCurrentRules(cappedEngine, {
        source_id: sourceId,
        remote: false,
        flag_override: true,
        include_standing_rules: false,
      });
      expect(capRes.coverage.status).toBe('partial');
      expect(capRes.coverage.failures.some((f) => f.code === 'budget_trimmed')).toBe(true);
      expect(capRes.coverage.failures.some((f) => f.code === 'store_unavailable' && f.reason === 'trust_row_enrichment_unavailable')).toBe(true);
      expect(capRes.active).toBeNull();
    });
  });
}
