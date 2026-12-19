/**
 * Dual-engine PGLite + PostgreSQL 16 + remote=true regression tests for:
 * 1. Zero cross-scope revision_digest / evaluation_fingerprint existence oracle.
 * 2. Constant byte-identical silent wire normalizer (Buffer.compare === 0 across
 *    empty-brain, unauthorized, remote=true private, wrong-project, and withdrawn states)
 *    while keeping rule_removed_or_revoked strictly off-wire as an internal diagnostic.
 * 3. Entity-scoped standing-rule matching on action_class queries without global
 *    standing rules hijacking unrelated turns.
 * 4. Withdrawal non-resurrection and preservation of unrelated memories/pages.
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
  PRE_ACTION_CHECK_ENABLED_KEY,
} from '../../src/core/memory-moment/pre-action-check.ts';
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

      // Insert a world rule in a DIFFERENT project AND a private rule in proj-alpha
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

      // Out-of-scope rule in proj-secret MUST NOT mutate proj-alpha's silent revision_digest
      const afterSecret = await resolveCurrentRules(engine, queryAlpha);
      expect(afterSecret.status).toBe('none');
      expect(afterSecret.revision_digest).toBe(emptyRes.revision_digest);

      // Remote caller querying proj-alpha MUST NOT see private rule or observe a digest change
      const remoteRes = await resolveCurrentRules(engine, {
        ...queryAlpha,
        remote: true,
        visibility_ceiling: 'private',
      });
      expect(remoteRes.status).toBe('none');
      expect(remoteRes.revision_digest).toBe(emptyRes.revision_digest);
    }, 60_000);

    test('normalizeSilentWireResponse emits byte-identical JSON (Buffer.compare === 0) across empty, unauthorized, wrong-project, remote=true, and withdrawn states while keeping rule_removed_or_revoked off-wire', async () => {
      const sourceId = nextSource();
      await seedSource(sourceId);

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
        proposed_action: action,
      });
      const emptyWire = Buffer.from(JSON.stringify(normalizeSilentWireResponse(emptyRes)), 'utf8');

      // 2. Unauthorized caller (opaque_unknown)
      const unauthRes = await preActionCheckAdapter(engine, {
        source_id: sourceId,
        project: 'proj-alpha',
        visibility_ceiling: 'world',
        remote: true,
        unauthorized: true,
        proposed_action: action,
      });
      const unauthWire = Buffer.from(JSON.stringify(normalizeSilentWireResponse(unauthRes)), 'utf8');
      expect(Buffer.compare(emptyWire, unauthWire)).toBe(0);

      // 3. Wrong-project rule exists -> still byte-identical on proj-alpha
      const secretRule = await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Thursday draft only for proj-secret.',
        disposition: 'draft_only',
        scope: { level: 'project', project_id: 'proj-secret', action_class: 'weekly_update' },
        visibility: 'world',
        provenance: '2026-12-16 · owner DM',
        owner_confirmed: true,
      });
      expect(secretRule.id).toBeGreaterThan(0);

      const wrongProjRes = await preActionCheckAdapter(engine, {
        source_id: sourceId,
        project: 'proj-alpha',
        visibility_ceiling: 'world',
        remote: false,
        proposed_action: action,
      });
      const wrongProjWire = Buffer.from(JSON.stringify(normalizeSilentWireResponse(wrongProjRes)), 'utf8');
      expect(Buffer.compare(emptyWire, wrongProjWire)).toBe(0);

      // 4. Owner-private rule on proj-alpha queried with remote=true -> still byte-identical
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

      const remotePrivateRes = await preActionCheckAdapter(engine, {
        source_id: sourceId,
        project: 'proj-alpha',
        visibility_ceiling: 'private',
        remote: true,
        proposed_action: action,
      });
      const remotePrivateWire = Buffer.from(JSON.stringify(normalizeSilentWireResponse(remotePrivateRes)), 'utf8');
      expect(Buffer.compare(emptyWire, remotePrivateWire)).toBe(0);

      // 5. Withdraw Thursday replacement -> NEVER resurrects Wednesday, wire is byte-identical,
      //    and internal_silence_reason records 'rule_removed_or_revoked' strictly off-wire!
      const commit = await recordFactWithdrawal(engine, thuRule.id, sourceId, false);
      expect(commit.withdrawn).toBe(true);

      const withdrawnRes = await preActionCheckAdapter(engine, {
        source_id: sourceId,
        project: 'proj-alpha',
        visibility_ceiling: 'private',
        remote: false,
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

    test('entity-scoped standing rules resolve on action_class queries while global standing rules stay silent on unrelated actions and unrelated memories remain intact', async () => {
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

      const seedConfirmedRule = async (slug: string, text: string, corrects: string | null) => {
        const content = renderRulePage({
          scope: 'team',
          status: 'active',
          text,
          corrects,
          attribution: 'gbrain correct',
          receipt: `rcpt-${slug}`,
          checks: [],
        });
        const page = await withRuleWriter(() =>
          engine.putPage(slug, {
            type: RULE_TYPE as never,
            title: text,
            compiled_truth: content,
            frontmatter: {
              scope: 'team',
              status: 'active',
              rule: text,
              ...(corrects ? { corrects } : {}),
              attribution: 'gbrain correct',
              receipt: `rcpt-${slug}`,
            },
          }, { sourceId }),
        );
        const snap = await engine.readPageSnapshot(slug, { sourceId });
        const digest = ruleDigest({ slug, scope: 'team', text, checks: [], corrects });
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

      // Entity-scoped standing rule resolves when querying that entity with an action_class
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

      // Global standing rule without entity_slug MUST NOT hijack an unrelated action_class query
      const unrelatedAction = await resolveCurrentRules(engine, {
        source_id: sourceId,
        scope: { project_id: 'proj-db', action_class: 'local_code_edit' },
        visibility_ceiling: 'world',
        remote: false,
        flag_override: true,
      });
      expect(unrelatedAction.status).toBe('none');
      expect(unrelatedAction.active).toBeNull();

      // Unrelated page remains 100% intact and searchable
      const searchHits = (await searchOp.handler(ctx, { query: 'PgBouncer pool size', limit: 5 })) as Array<{ slug?: string }>;
      expect(Array.isArray(searchHits) && searchHits.some((h) => h.slug === 'notes/postgres-pooling')).toBe(true);
    }, 60_000);
  });
}
