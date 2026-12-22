/**
 * Dual-engine PGLite + PostgreSQL 16 + remote=true regression tests for:
 * 1. Zero cross-scope revision_digest / evaluation_fingerprint existence oracle.
 * 2. Constant byte-identical silent wire normalizer (Buffer.compare === 0 across
 *    empty-brain, unauthorized, remote=true private, wrong-project, standalone withdrawn,
 *    and superseded-then-withdrawn states) while keeping rule_removed_or_revoked strictly
 *    off-wire and scope-isolated (never poisoned by out-of-scope rules or active replacements).
 * 3. normalizeSilentWireResponse passthrough on items & degraded_empty with internal_silence_reason stripped.
 * 4. Entity-scoped standing-rule matching on action_class queries without global, whitespace-only,
 *    wrong-entity, or remote-private standing rules leaking into unrelated turns.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import type { GBrainConfig } from '../../src/core/config.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { operations } from '../../src/core/operations.ts';
import {
  saveScopedCorrection,
  resolveCurrentRules,
  RULE_RESOLUTION_ENABLED_KEY,
} from '../../src/core/facts/rule-resolution.ts';
import { recordFactWithdrawal } from '../../src/core/facts/withdrawal.ts';
import {
  preActionCheckAdapter,
  normalizeSilentWireResponse,
  CONSTANT_SILENT_WIRE_ENVELOPE,
  PRE_ACTION_CHECK_ENABLED_KEY,
} from '../../src/core/memory-moment/pre-action-check.ts';
import { stopPersistenceConsumer } from '../../src/core/persistence/service.ts';
import { withRuleWriter } from '../../src/core/rules/admission.ts';
import { approvalDigest, saveConfirmation } from '../../src/core/rules/confirm.ts';
import { renderRulePage, RULE_TYPE, ruleDigest } from '../../src/core/rules/record.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';

for (const kind of testBackends()) {
  describe(`memory-moment silent wire normalizer & scoped standing rules (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let seq = 0;
    const nextSource = () => `silent-wire-${kind}-${++seq}`;
    const generousDeadline = () => Date.now() + 10_000;

    const seedSource = async (sourceId: string) => {
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [sourceId]);
    };

    beforeAll(async () => {
      if (kind === 'postgres') {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = pg.engine;
        close = pg.close;
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      }
      await engine.setConfig(RULE_RESOLUTION_ENABLED_KEY, 'true');
      await engine.setConfig(PRE_ACTION_CHECK_ENABLED_KEY, 'true');
    }, 120_000);

    afterAll(async () => {
      await close?.();
    }, 60_000);

    test('zero cross-scope revision_digest existence oracle across empty brain, other-project rules, and remote=true private rules', async () => {
      const sourceId = nextSource();
      await seedSource(sourceId);

      const queryAlpha = {
        source_id: sourceId,
        scope: { project_id: 'proj-alpha', action_class: 'weekly_update' },
        visibility_ceiling: 'world' as const,
        remote: false,
        flag_override: true,
      };
      const emptyRes = await resolveCurrentRules(engine, queryAlpha);
      expect(emptyRes.status).toBe('none');

      await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Thursday draft only for secret project.',
        disposition: 'draft_only',
        scope: { level: 'project', project_id: 'proj-secret', action_class: 'weekly_update' },
        visibility: 'world',
        provenance: '2026-12-16 · owner DM',
        owner_confirmed: true,
      });
      await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Private owner-only Thursday draft rule.',
        disposition: 'draft_only',
        scope: { level: 'project', project_id: 'proj-alpha', action_class: 'weekly_update' },
        visibility: 'private',
        provenance: '2026-12-16 · owner DM',
        owner_confirmed: true,
      });

      const afterSecret = await resolveCurrentRules(engine, queryAlpha);
      expect(afterSecret.status).toBe('none');
      expect(afterSecret.revision_digest).toBe(emptyRes.revision_digest);

      const remoteRes = await resolveCurrentRules(engine, {
        ...queryAlpha,
        remote: true,
        visibility_ceiling: 'private',
      });
      expect(remoteRes.status).toBe('none');
      expect(remoteRes.revision_digest).toBe(emptyRes.revision_digest);
    }, 60_000);

    test('normalizeSilentWireResponse emits byte-identical JSON (Buffer.compare === 0) across empty, unauthorized, wrong-project, remote=true, standalone withdrawn, and superseded-withdrawn states while isolating internal_silence_reason', async () => {
      const sourceId = nextSource();
      await seedSource(sourceId);
      expect(Object.isFrozen(CONSTANT_SILENT_WIRE_ENVELOPE)).toBe(true);
      expect(Object.isFrozen(CONSTANT_SILENT_WIRE_ENVELOPE.items)).toBe(true);

      const action = {
        kind: 'tool_call' as const,
        tool_name: 'send_update',
        summary: 'Weekly update dispatch check',
        scope_tags: ['weekly_update'],
      };

      // 1. Empty source
      const emptyRes = await preActionCheckAdapter(engine, {
        source_id: sourceId,
        project: 'proj-alpha',
        visibility_ceiling: 'world',
        remote: false,
        deadline_at_ms: generousDeadline(),
        proposed_action: action,
      });
      expect(emptyRes.outcome).toBe('silent');
      expect(emptyRes.internal_silence_reason).toBe('scope_mismatch');
      const emptyWire = Buffer.from(JSON.stringify(normalizeSilentWireResponse(emptyRes)), 'utf8');

      // 2. Unauthorized caller (opaque_unknown)
      const unauthRes = await preActionCheckAdapter(engine, {
        source_id: sourceId,
        project: 'proj-alpha',
        visibility_ceiling: 'world',
        remote: true,
        unauthorized: true,
        deadline_at_ms: generousDeadline(),
        proposed_action: action,
      });
      expect(unauthRes.outcome).toBe('opaque_unknown');
      const unauthWire = Buffer.from(JSON.stringify(normalizeSilentWireResponse(unauthRes)), 'utf8');
      expect(Buffer.compare(emptyWire, unauthWire)).toBe(0);

      // 3. Active replacement in ANOTHER project (proj-secret) MUST NOT poison proj-alpha's internal_silence_reason
      const secretR1 = await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Wednesday send for proj-secret.',
        disposition: 'allow',
        scope: { level: 'project', project_id: 'proj-secret', action_class: 'weekly_update' },
        visibility: 'world',
        provenance: '2026-12-09 · owner DM',
        owner_confirmed: true,
      });
      const secretR2 = await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Thursday draft only for proj-secret.',
        disposition: 'draft_only',
        scope: { level: 'project', project_id: 'proj-secret', action_class: 'weekly_update' },
        visibility: 'world',
        provenance: '2026-12-16 · owner DM',
        owner_confirmed: true,
        replaces: secretR1.id,
      });
      expect(secretR2.id).toBeGreaterThan(0);

      // Also withdraw a standalone rule in proj-secret -> MUST NOT poison proj-alpha's internal_silence_reason or resolved.superseded!
      const secretStandalone = await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Withdrawn secret rule.',
        disposition: 'draft_only',
        scope: { level: 'project', project_id: 'proj-secret', action_class: 'weekly_update' },
        visibility: 'world',
        provenance: '2026-12-16 · owner DM',
        owner_confirmed: true,
      });
      expect((await recordFactWithdrawal(engine, secretStandalone.id, sourceId, false)).withdrawn).toBe(true);

      const resolvedAlphaBefore = await resolveCurrentRules(engine, {
        source_id: sourceId,
        scope: { level: 'project', project_id: 'proj-alpha', action_class: 'weekly_update' },
        visibility_ceiling: 'world',
        remote: false,
        flag_override: true,
      });
      expect(resolvedAlphaBefore.status).toBe('none');
      expect(resolvedAlphaBefore.superseded).toEqual([]);
      expect(resolvedAlphaBefore.removed_or_revoked).toBeUndefined();

      const wrongProjRes = await preActionCheckAdapter(engine, {
        source_id: sourceId,
        project: 'proj-alpha',
        visibility_ceiling: 'world',
        remote: false,
        deadline_at_ms: generousDeadline(),
        proposed_action: action,
      });
      expect(wrongProjRes.outcome).toBe('silent');
      expect(wrongProjRes.internal_silence_reason).toBe('scope_mismatch');
      const wrongProjWire = Buffer.from(JSON.stringify(normalizeSilentWireResponse(wrongProjRes)), 'utf8');
      expect(Buffer.compare(emptyWire, wrongProjWire)).toBe(0);

      // 4. Standalone withdrawn rule on proj-alpha -> sets internal_silence_reason = 'rule_removed_or_revoked' AND byte-identical wire
      const standalone = await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Standalone draft rule.',
        disposition: 'draft_only',
        scope: { level: 'project', project_id: 'proj-alpha', action_class: 'weekly_update' },
        visibility: 'private',
        provenance: '2026-12-15 · owner DM',
        owner_confirmed: true,
      });
      const standaloneCommit = await recordFactWithdrawal(engine, standalone.id, sourceId, false);
      expect(standaloneCommit.withdrawn).toBe(true);

      const standaloneWdRes = await preActionCheckAdapter(engine, {
        source_id: sourceId,
        project: 'proj-alpha',
        visibility_ceiling: 'private',
        remote: false,
        deadline_at_ms: generousDeadline(),
        proposed_action: action,
      });
      expect(standaloneWdRes.outcome).toBe('silent');
      expect(standaloneWdRes.internal_silence_reason).toBe('rule_removed_or_revoked');
      expect(Buffer.compare(emptyWire, Buffer.from(JSON.stringify(normalizeSilentWireResponse(standaloneWdRes)), 'utf8'))).toBe(0);

      // 5. Superseded rule pair on proj-alpha: active replacement passes through normalizeSilentWireResponse with internal_silence_reason stripped,
      //    remote=true stays byte-identical silent, and withdrawing replacement never resurrects Wednesday!
      const wedRule = await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Send weekly update every Wednesday.',
        disposition: 'allow',
        scope: { level: 'project', project_id: 'proj-alpha', action_class: 'weekly_update' },
        visibility: 'private',
        provenance: '2026-12-09 · owner DM',
        owner_confirmed: true,
      });
      const thuRule = await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Thursday draft only, never auto-send.',
        disposition: 'draft_only',
        scope: { level: 'project', project_id: 'proj-alpha', action_class: 'weekly_update' },
        visibility: 'private',
        provenance: '2026-12-16 · owner DM',
        owner_confirmed: true,
        replaces: wedRule.id,
      });

      const activeRes = await preActionCheckAdapter(engine, {
        source_id: sourceId,
        project: 'proj-alpha',
        visibility_ceiling: 'private',
        remote: false,
        deadline_at_ms: generousDeadline(),
        proposed_action: action,
      });
      expect(activeRes.outcome).toBe('items');
      const activeWire = normalizeSilentWireResponse(activeRes);
      expect(activeWire.outcome).toBe('items');
      expect('internal_silence_reason' in activeWire).toBe(false);

      // degraded_empty passthrough keeps outcome='degraded_empty' with internal_silence_reason stripped
      const degradedRes = await preActionCheckAdapter(engine, {
        source_id: sourceId,
        project: 'proj-alpha',
        visibility_ceiling: 'private',
        remote: false,
        deadline_at_ms: Date.now() - 1,
        proposed_action: action,
      });
      expect(degradedRes.outcome).toBe('degraded_empty');
      const degradedWire = normalizeSilentWireResponse(degradedRes);
      expect(degradedWire.outcome).toBe('degraded_empty');
      expect('internal_silence_reason' in degradedWire).toBe(false);

      const remotePrivateRes = await preActionCheckAdapter(engine, {
        source_id: sourceId,
        project: 'proj-alpha',
        visibility_ceiling: 'private',
        remote: true,
        deadline_at_ms: generousDeadline(),
        proposed_action: action,
      });
      expect(remotePrivateRes.outcome).toBe('silent');
      const remotePrivateWire = Buffer.from(JSON.stringify(normalizeSilentWireResponse(remotePrivateRes)), 'utf8');
      expect(Buffer.compare(emptyWire, remotePrivateWire)).toBe(0);

      const commit = await recordFactWithdrawal(engine, thuRule.id, sourceId, false);
      expect(commit.withdrawn).toBe(true);

      const withdrawnRes = await preActionCheckAdapter(engine, {
        source_id: sourceId,
        project: 'proj-alpha',
        visibility_ceiling: 'private',
        remote: false,
        deadline_at_ms: generousDeadline(),
        proposed_action: action,
      });
      expect(withdrawnRes.outcome).toBe('silent');
      expect(withdrawnRes.items).toEqual([]);
      expect(withdrawnRes.internal_silence_reason).toBe('rule_removed_or_revoked');

      const withdrawnWireObj = normalizeSilentWireResponse(withdrawnRes);
      const withdrawnWire = Buffer.from(JSON.stringify(withdrawnWireObj), 'utf8');
      expect(Buffer.compare(emptyWire, withdrawnWire)).toBe(0);
      expect(withdrawnWireObj).toEqual({
        schema_version: 'bounded-memory-v1',
        outcome: 'silent',
        items: [],
        evaluation_fingerprint: 'opaque',
        silence_reason: null,
        freshness_as_of: null,
      });
    }, 60_000);

    test('entity-scoped standing rules resolve on action_class queries while global, whitespace-only, wrong-entity, and remote-private standing rules stay isolated and unrelated memories remain intact', async () => {
      const sourceId = nextSource();
      await seedSource(sourceId);

      const ctx = {
        engine,
        config: { engine: kind, noEmbedding: true } as unknown as GBrainConfig,
        remote: false,
        dryRun: false,
        sourceId,
        logger: { info() {}, warn() {}, error() {} },
      } as unknown as OperationContext;
      const putOp = operations.find((o) => o.name === 'put_page')!;
      const searchOp = operations.find((o) => o.name === 'search')!;

      await putOp.handler(ctx, {
        slug: 'notes/postgres-pooling',
        title: 'PostgreSQL Connection Pooling',
        type: 'note',
        content: '# PostgreSQL Connection Pooling\nUse transaction-mode PgBouncer with pool size 25.',
      });

      const seedConfirmedRule = async (
        slug: string,
        text: string,
        corrects: string | null,
        scope: 'team' | 'me' = 'team',
      ) => {
        const content = renderRulePage({
          scope,
          status: 'active',
          text,
          corrects,
          attribution: 'gbrain correct',
          receipt: `rcpt-${slug}`,
          checks: [],
          ...(scope === 'me' ? { visibility: 'private' as const } : {}),
        });
        const page = await withRuleWriter(() =>
          engine.putPage(slug, {
            type: RULE_TYPE as never,
            title: text,
            compiled_truth: content,
            ...(scope === 'me' ? { visibility: 'private' as const } : {}),
            frontmatter: {
              scope,
              status: 'active',
              rule: text,
              ...(corrects !== null ? { corrects } : {}),
              attribution: 'gbrain correct',
              receipt: `rcpt-${slug}`,
            },
          }, { sourceId }),
        );
        const snap = await engine.readPageSnapshot(slug, { sourceId });
        const digest = ruleDigest({ slug, scope, text, checks: [], corrects });
        await saveConfirmation(engine, {
          source_id: sourceId,
          slug,
          revision: String(snap?.revision ?? (page as { knowledge_revision?: unknown }).knowledge_revision ?? '1'),
          digest,
          proof: { method: 'owner_session', by: 'owner', at: '2026-10-01T00:00:00Z', digest: approvalDigest(digest, null) },
        });
      };

      await seedConfirmedRule(
        'rules/team/weekly-update-draft-only',
        'Prepare the weekly update as a Thursday draft only; never auto-send.',
        'projects/weekly-update',
      );
      await seedConfirmedRule(
        'rules/team/global-style-rule',
        'Use concise bullet points in memos.',
        null,
      );
      await seedConfirmedRule(
        'rules/team/blank-corrects-rule',
        'Blank corrects must not turn into a global wildcard.',
        '   ',
      );
      await seedConfirmedRule(
        'rules/me/private-entity-rule',
        'Private owner-only entity rule must stay invisible remotely.',
        'projects/private-entity',
        'me',
      );

      // 1. Entity-scoped standing rule resolves when querying that entity with an action_class
      const entityMatched = await resolveCurrentRules(engine, {
        source_id: sourceId,
        scope: { entity_slug: 'projects/weekly-update', action_class: 'proactive_status_update' },
        visibility_ceiling: 'world',
        remote: false,
        flag_override: true,
      });
      expect(entityMatched.status).toBe('resolved');
      expect(entityMatched.active?.record_kind).toBe('rule');
      expect(entityMatched.active?.claim).toContain('Thursday draft only');

      // 2. Different entity does NOT match projects/weekly-update rule
      const wrongEntity = await resolveCurrentRules(engine, {
        source_id: sourceId,
        scope: { entity_slug: 'projects/other-entity', action_class: 'proactive_status_update' },
        visibility_ceiling: 'world',
        remote: false,
        flag_override: true,
      });
      expect(wrongEntity.status).toBe('none');

      // 3. Global AND whitespace-only corrects standing rules MUST NOT hijack an unrelated action_class query
      const unrelatedAction = await resolveCurrentRules(engine, {
        source_id: sourceId,
        scope: { project_id: 'proj-db', action_class: 'local_code_edit' },
        visibility_ceiling: 'world',
        remote: false,
        flag_override: true,
      });
      expect(unrelatedAction.status).toBe('none');
      expect(unrelatedAction.active).toBeNull();

      // 4. Private scope:'me' entity standing rule stays hidden from remote callers
      const remotePrivateStanding = await resolveCurrentRules(engine, {
        source_id: sourceId,
        scope: { entity_slug: 'projects/private-entity', action_class: 'proactive_status_update' },
        visibility_ceiling: 'private',
        remote: true,
        flag_override: true,
      });
      expect(remotePrivateStanding.status).toBe('none');

      // 5. Unrelated page remains 100% intact and searchable
      try {
        const searchHits = (await searchOp.handler(ctx, { query: 'PgBouncer pool size', limit: 5 })) as Array<{ slug?: string }>;
        expect(Array.isArray(searchHits) && searchHits.some((h) => h.slug === 'notes/postgres-pooling')).toBe(true);
      } finally {
        await stopPersistenceConsumer(engine);
      }
    }, 60_000);

    test('expired non-withdrawn in-scope history runs post-selection only and never starves an active rule', async () => {
      const sourceId = nextSource();
      await seedSource(sourceId);
      const action = {
        kind: 'tool_call' as const,
        tool_name: 'send_update',
        summary: 'Weekly update dispatch check',
        scope_tags: ['weekly_update'],
      };

      const activeRule = await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Draft weekly investor updates on Thursdays only.',
        disposition: 'draft_only',
        scope: { level: 'project', project_id: 'proj-alpha', action_class: 'weekly_update' },
        visibility: 'private',
        provenance: '2026-12-16 · owner DM',
        owner_confirmed: true,
      });

      // Seed 12 newer expired (non-withdrawn) in-scope rows without withdrawal tombstones.
      for (let i = 0; i < 12; i += 1) {
        const expRow = await saveScopedCorrection(engine, {
          source_id: sourceId,
          claim: `Old expired non-withdrawn rule #${i}.`,
          disposition: 'draft_only',
          scope: { level: 'project', project_id: 'proj-alpha', action_class: 'weekly_update' },
          visibility: 'private',
          provenance: '2026-12-10 · owner DM',
          owner_confirmed: true,
        });
        await engine.expireFact(expRow.id, { at: new Date('2026-12-12T00:00:00Z') });
      }

      // Spy on withdrawal-table queries: active rule selection must NOT query fact_withdrawals for the 12 expired rows!
      let withdrawalQueries = 0;
      const origExec = engine.executeRaw.bind(engine);
      (engine as any).executeRaw = async (...args: Parameters<BrainEngine['executeRaw']>) => {
        if (typeof args[0] === 'string' && /fact_withdrawals/i.test(args[0])) withdrawalQueries += 1;
        return origExec(...args);
      };
      try {
        const res = await preActionCheckAdapter(engine, {
          source_id: sourceId,
          project: 'proj-alpha',
          visibility_ceiling: 'private',
          remote: false,
          deadline_at_ms: generousDeadline(),
          proposed_action: action,
        });
        expect(res.outcome).toBe('items');
        expect(res.items.length).toBe(1);
        expect(res.items[0]!.source.record_id).toBe(String(activeRule.id));
        // Exactly 1 withdrawal lookup for the single active rule — 0 for the 12 newer expired non-withdrawn rows.
        expect(withdrawalQueries).toBe(1);
      } finally {
        (engine as any).executeRaw = origExec;
      }
    }, 60_000);
  });
}
