/**
 * #11411 (R151 Community Wave #8, GST-6237):
 *   1. Ambient writeback instructions include concise lookup-before-save
 *      guidance (recall without entity before remember; skip or replaces/forget)
 *      while staying <= 15 lines.
 *   2. `remember` emits a non-blocking `cross_entity_duplicate` info notice
 *      when an active matching or near-identical claim already exists on another
 *      entity of the same source, without skipping the save, without leaking
 *      private or out-of-prefix facts to remote callers, and fail-safe on DB errors.
 *
 * 1. Protects: `buildAmbientWritebackSection`, `findCrossEntityDuplicates`,
 *    `remember` op via coordinated write on PGLite and Postgres, and
 *    `NOTICE_CODES.cross_entity_duplicate`.
 * 2. Fails when: instructions omit lookup-before-save or exceed 15 lines;
 *    `remember` misses cross-entity exact or semantic duplicates, blocks/skips
 *    explicit saves, leaks private/out-of-prefix facts to remote callers,
 *    noisily flags divergent/withdrawn/same-entity facts, or throws on lookup failure.
 * 3. Real seams: coordinated `remember` on PGLite (and Postgres with DATABASE_URL),
 *    real `NOTICE_CODES` / `MUTEABLE_NOTICE_CODES`, real `remote: true` path.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { Notice } from '../src/core/agent-output.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { NOTICE_CODES } from '../src/core/error-registry.ts';
import { MUTEABLE_NOTICE_CODES } from '../src/core/ops/notices.ts';
import { findCrossEntityDuplicates } from '../src/core/facts/cross-entity-duplicate.ts';
import { crossEntityDuplicateNotice } from '../src/core/interop-notices.ts';
import { buildAmbientWritebackSection } from '../src/core/facts/writeback-instructions.ts';
import { buildMcpInstructions } from '../src/mcp/instructions.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { REMOTE_PRIVATE_PAGES_KEY, resolveExcludePrivatePages, withCallerAccess } from '../src/core/search/private-visibility.ts';
import { readDeadline } from '../src/core/read-deadline.ts';
import { READ_POLICY_KEY } from '../src/core/eligibility/policy.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { linkMember } from '../src/core/access/actor.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { CONVERSATION_FACTS_SOURCE_PREFIX } from '../src/core/facts/audit-sources.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

function withNotices(base: OperationContext, overrides: Partial<OperationContext> = {}) {
  const notices: Notice[] = [];
  const ctx: OperationContext = {
    ...base,
    ...overrides,
    emitNotice: n => { if (n) notices.push(n); },
  };
  return { ctx, notices };
}

async function callOp(ctx: OperationContext, name: string, params: Record<string, unknown>) {
  return await operationsByName[name]!.handler(ctx, { request_id: randomUUID(), ...params }) as Record<string, any>;
}

function unitVec(dims: number, a: number, b: number): string {
  const arr = new Array<number>(dims).fill(0);
  const norm = Math.hypot(a, b);
  arr[0] = a / norm;
  arr[1] = b / norm;
  return `[${arr.join(',')}]`;
}

describe('#11411: writeback instructions include concise lookup-before-save guidance', () => {
  const BASE = {
    mode: 'salient' as const,
    transientTtl: '3d',
    visibility: 'world' as const,
    extractFactsAvailable: true as const,
  };

  test('mentions recalling without entity before saving and using replaces/forget, while staying <= 15 lines', () => {
    const section = buildAmbientWritebackSection(BASE);
    expect(section).toContain('recall');
    expect(section).toContain('without entity');
    expect(section).toContain('replaces');
    expect(section).toContain('target write source');
    expect(section).toContain('forget');
    expect(section.split('\n').length).toBeLessThanOrEqual(15);

    const noRecallSection = buildMcpInstructions({
      writeback: { mode: 'salient', transientTtl: '3d', visibility: 'world', extractFactsAvailable: false },
      tools: { callable: name => name === 'remember' || name === 'forget' },
    });
    expect(noRecallSection).not.toContain('call recall on the claim');
  });

  test('registers cross_entity_duplicate as a muteable info notice', () => {
    const entry = (NOTICE_CODES as Record<string, { kind: string; summary: string }>).cross_entity_duplicate;
    expect(entry?.kind).toBe('info');
    expect(MUTEABLE_NOTICE_CODES).toContain('cross_entity_duplicate');
  });

  test('findCrossEntityDuplicates fails safe and returns empty array if DB read throws', async () => {
    const brokenEngine = {
      executeRaw: async () => { throw new Error('simulated DB failure'); },
    } as unknown as BrainEngine;
    const matches = await findCrossEntityDuplicates(brokenEngine, {
      sourceId: 'default',
      savedId: 99,
      fact: 'Prefers concise answers.',
      entitySlug: 'projects/alpha',
      visibility: 'world',
      remote: false,
    });
    expect(matches).toEqual([]);
  });
});

for (const backend of testBackends()) describe(`[${backend}] #11411: remember cross-entity duplicate notice`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  test('finds a near match behind closer out-of-scope and withdrawn rows without lowering the cosine floor', async () => {
    const fact = 'Always reply using short bullet summaries.';
    const paraphrase = 'Always respond with brief bullet summaries.';
    const withdrawn = 'Always answer with brief bullet summaries.';
    await managedBrain(async ({ engine }) => {
      const [saved] = await engine.executeRaw<{ id: string }>('SELECT id FROM facts WHERE fact = $1', [fact]);
      const matches = await findCrossEntityDuplicates(engine, {
        sourceId: 'default', savedId: Number(saved!.id), fact, entitySlug: 'projects/saved',
        visibility: 'world', remote: true, slugPrefixes: ['projects'],
      });
      expect(matches.map(r => [r.match, r.entitySlug])).toEqual([
        ['near_duplicate', 'projects/allowed-newer'],
        ['near_duplicate', 'projects/allowed'],
      ]);
    }, { databaseUrl, setup: async ({ engine }) => {
      await engine.executeRaw(`INSERT INTO facts (entity_slug, fact, visibility, source, trust_tier, embedding, embedding_model, embedded_text_hash)
        SELECT slug, claim, 'world', 'remember', 'owner', vec::vector, 'test:local', md5(claim)
        FROM (
          SELECT 'people/other-' || n, $2::text, $4::text FROM generate_series(1, 60) n
          UNION ALL VALUES ('projects/saved', $1, $4), ('projects/withdrawn', $3, $4),
            ('projects/allowed', $2, $5), ('projects/allowed-newer', $2, $5), ('projects/below', $2, $6)
        ) fixture(slug, claim, vec)`,
        [fact, paraphrase, withdrawn, unitVec(1536, 1, 0), unitVec(1536, 1, 0.42), unitVec(1536, 1, 0.44)]);
      await engine.executeRaw(`INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash)
        VALUES ('default', 'world', '*', gbrain_fact_fingerprint_v1($1))`, [withdrawn]);
    } });
  }, 120_000);

  if (backend === 'postgres') test('cancels a stalled semantic check on the server and confirms the saved row with its exact match', async () => {
    await managedBrain(async ({ engine, ctx }) => {
      const fact = 'Keep all weekly summaries in a single paragraph.';
      const earlier = await callOp(ctx, 'remember', { fact, entity: 'projects/first-example', visibility: 'world', provenance: 'first session' });
      await engine.executeRaw(`CREATE FUNCTION seed_test_embedding() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          NEW.embedding := '${unitVec(1536, 1, 0)}'::vector;
          NEW.embedding_model := 'test:local';
          NEW.embedded_text_hash := md5(NEW.fact);
          RETURN NEW;
        END $$`);
      await engine.executeRaw('CREATE TRIGGER seed_embedding BEFORE INSERT ON facts FOR EACH ROW EXECUTE FUNCTION seed_test_embedding()');
      const raw = engine.executeRaw;
      let checks = 0;
      let cancelled = false;
      await resolveExcludePrivatePages(engine, true);
      let privacyReads = 0;
      let policyDeadline: number | undefined;
      let semanticBudget: number | undefined;
      const getConfig = engine.getConfig;
      engine.getConfig = async function(this: BrainEngine, key, opts) {
        if (key === REMOTE_PRIVATE_PAGES_KEY) privacyReads++;
        if (key === READ_POLICY_KEY && readDeadline()) {
          policyDeadline = readDeadline();
          await Bun.sleep(100);
        }
        return getConfig.call(this, key, opts);
      };
      engine.executeRaw = async function<T>(this: BrainEngine, sql: string, params?: unknown[], opts?: Parameters<BrainEngine['executeRaw']>[2]) {
        if (sql.includes('f.embedding <=>') && sql.includes('withdrawal_covers_survivor')) {
          checks++;
          semanticBudget = opts?.timeoutMs;
          try {
            return await raw.call(this, `WITH stall AS (SELECT 0 FROM pg_sleep(5)) ${sql} OFFSET (SELECT * FROM stall)`, params, opts) as T[];
          } catch (err) {
            cancelled = (err as { code?: string }).code === '57014';
            throw err;
          }
        }
        return raw.call(this, sql, params, opts) as Promise<T[]>;
      };
      const args = { fact, entity: 'projects/second-example', visibility: 'world', provenance: 'second session', request_id: randomUUID() };
      const { ctx: caller, notices } = withNotices(ctx, { remote: true });
      const saved = await callOp(caller, 'remember', args);
      expect(saved.status).toBe('inserted');
      expect(saved.id).not.toBe(earlier.id);
      expect(notices.find(n => n.code === 'cross_entity_duplicate')?.why).toContain(`#${earlier.id}`);
      expect((await callOp(caller, 'remember', args)).id).toBe(saved.id);
      expect(checks).toBe(1);
      expect(cancelled).toBe(true);
      expect(privacyReads).toBe(0);
      expect(policyDeadline).toBeDefined();
      expect(semanticBudget!).toBeGreaterThan(0);
      expect(semanticBudget!).toBeLessThanOrEqual(1_950);
      expect(await engine.executeRaw(`SELECT id FROM facts WHERE fact = $1`, [fact])).toHaveLength(2);
      expect(await engine.executeRaw(`SELECT pid FROM pg_stat_activity WHERE datname = current_database()
        AND pid <> pg_backend_pid() AND state = 'active' AND query LIKE '%pg_sleep%'`)).toHaveLength(0);
    }, { databaseUrl });
  }, 120_000);

  test('emits non-blocking cross_entity_duplicate notice on exact match across entities without skipping save', async () => {
    await managedBrain(async ({ ctx }) => {
      const claim = 'Prefers concise bullet summaries without greetings.';
      const first = withNotices(ctx);
      const r1 = await callOp(first.ctx, 'remember', {
        fact: claim,
        entity: 'people/alice-example',
        kind: 'preference',
        provenance: 'session 1, 2026-12-10',
      });
      expect(r1.status).toBe('inserted');
      expect(first.notices.filter(n => n.code === 'cross_entity_duplicate')).toEqual([]);

      const second = withNotices(ctx);
      const r2 = await callOp(second.ctx, 'remember', {
        fact: claim,
        entity: 'projects/alpha-example',
        kind: 'preference',
        provenance: 'session 2, 2026-12-10',
      });
      // Explicit remember is never skipped.
      expect(r2.status).toBe('inserted');
      expect(r2.id).not.toBe(r1.id);

      const dupNotices = second.notices.filter(n => n.code === 'cross_entity_duplicate');
      expect(dupNotices).toHaveLength(1);
      expect(dupNotices[0]!.kind).toBe('info');
      expect(dupNotices[0]!.why).toContain(`#${r1.id}`);
      expect(dupNotices[0]!.why).toContain('people/alice-example');
      expect(dupNotices[0]!.why).toContain(`#${r2.id}`);
      expect(dupNotices[0]!.why).toContain('projects/alpha-example');
      // Notice contract: never interpolate raw fact body text.
      expect(dupNotices[0]!.why).not.toContain('concise bullet summaries');
    }, { databaseUrl });
  }, 120_000);

  test('detects semantic near-identical cross-entity duplicate while suppressing divergent negations/proper nouns', async () => {
    await managedBrain(async ({ engine, ctx }) => {
      const r1 = await callOp(ctx, 'remember', {
        fact: 'Always reply using short bullet summaries.',
        entity: 'people/alice-example',
        kind: 'preference',
        provenance: 'session 1, 2026-12-10',
      });
      const r2 = await callOp(ctx, 'remember', {
        fact: 'Always respond with brief bullet summaries.',
        entity: 'projects/alpha-example',
        kind: 'preference',
        provenance: 'session 2, 2026-12-10',
      });
      const rNeg = await callOp(ctx, 'remember', {
        fact: 'Never reply using short bullet summaries.',
        entity: 'projects/beta-example',
        kind: 'preference',
        provenance: 'session 3, 2026-12-10',
      });

      // Populate matching-model high-cosine embeddings (cos ~ 0.995) directly on the stored rows.
      const model = 'openai:text-embedding-3-small';
      const v1 = unitVec(1536, 1, 0);
      const v2 = unitVec(1536, 1, 0.1); // cosine ~ 0.995 >= 0.92
      await engine.executeRaw(
        `UPDATE facts SET embedding = $1::vector, embedding_model = $2, embedded_text_hash = md5(fact) WHERE id = $3`,
        [v1, model, Number(r1.id)],
      );
      await engine.executeRaw(
        `UPDATE facts SET embedding = $1::vector, embedding_model = $2, embedded_text_hash = md5(fact) WHERE id = $3`,
        [v2, model, Number(r2.id)],
      );
      await engine.executeRaw(
        `UPDATE facts SET embedding = $1::vector, embedding_model = $2, embedded_text_hash = md5(fact) WHERE id = $3`,
        [v2, model, Number(rNeg.id)],
      );

      const nearMatches = await findCrossEntityDuplicates(engine, {
        sourceId: 'default',
        savedId: Number(r2.id),
        fact: 'Always respond with brief bullet summaries.',
        entitySlug: 'projects/alpha-example',
        visibility: 'world',
        remote: false,
      });
      expect(nearMatches.some(m => m.id === Number(r1.id) && m.match === 'near_duplicate')).toBe(true);
      // Negation divergence ("Never" vs "Always") must NOT match.
      expect(nearMatches.some(m => m.id === Number(rNeg.id))).toBe(false);
    }, { databaseUrl });
  }, 120_000);

  test('does not emit cross_entity_duplicate on same-entity duplicate or after forgetting the earlier copy', async () => {
    await managedBrain(async ({ ctx }) => {
      const claim = 'Uses dark mode across all terminals.';
      const first = withNotices(ctx);
      const r1 = await callOp(first.ctx, 'remember', {
        fact: claim,
        entity: 'people/alice-example',
        kind: 'preference',
        provenance: 'session 1, 2026-12-10',
      });
      expect(r1.status).toBe('inserted');

      // Same-entity exact repeat deduplicates normally without cross_entity_duplicate.
      const same = withNotices(ctx);
      const rSame = await callOp(same.ctx, 'remember', {
        fact: claim,
        entity: 'people/alice-example',
        kind: 'preference',
        provenance: 'session 2, 2026-12-10',
      });
      expect(rSame.status).toBe('duplicate');
      expect(same.notices.filter(n => n.code === 'cross_entity_duplicate')).toEqual([]);

      // After forgetting the earlier copy, an unrelated save on another entity stays quiet.
      await callOp(ctx, 'forget', { id: String(r1.id), reason: 'retired' });
      const afterForget = withNotices(ctx);
      const r3 = await callOp(afterForget.ctx, 'remember', {
        fact: 'Uses light mode for print previews.',
        entity: 'people/bob-example',
        kind: 'preference',
        provenance: 'session 3, 2026-12-10',
      });
      expect(r3.status).toBe('inserted');
      expect(afterForget.notices.filter(n => n.code === 'cross_entity_duplicate')).toEqual([]);
    }, { databaseUrl });
  }, 120_000);

  test('never leaks private or out-of-prefix facts on another entity to a remote caller', async () => {
    await managedBrain(async ({ ctx }) => {
      const privClaim = 'Secret personal preference for internal triage.';
      await callOp(ctx, 'remember', {
        fact: privClaim,
        entity: 'people/alice-example',
        visibility: 'private',
        kind: 'preference',
        provenance: 'local session, 2026-12-10',
      });

      const remotePriv = withNotices(ctx, { remote: true });
      const rPriv = await callOp(remotePriv.ctx, 'remember', {
        fact: privClaim,
        entity: 'projects/alpha-example',
        visibility: 'world',
        kind: 'preference',
        provenance: 'remote session, 2026-12-10',
      });
      expect(rPriv.status).toBe('inserted');
      expect(remotePriv.notices.filter(n => n.code === 'cross_entity_duplicate')).toEqual([]);

      // Out-of-prefix world fact must also stay hidden from a prefix-scoped remote caller.
      const prefixClaim = 'Ships release notes every Friday.';
      await callOp(ctx, 'remember', {
        fact: prefixClaim,
        entity: 'people/alice-example',
        visibility: 'world',
        kind: 'preference',
        provenance: 'local session, 2026-12-10',
      });
      const scopedRemote = withNotices(ctx, {
        remote: true,
        auth: {
          token: 'fixture',
          clientId: 'scoped-client',
          scopes: ['read', 'write'],
          boundSlugPrefixes: ['projects/'],
        },
      });
      const rScoped = await callOp(scopedRemote.ctx, 'remember', {
        fact: prefixClaim,
        entity: 'projects/alpha-example',
        visibility: 'world',
        kind: 'preference',
        provenance: 'remote session, 2026-12-10',
      });
      expect(rScoped.status).toBe('inserted');
      expect(scopedRemote.notices.filter(n => n.code === 'cross_entity_duplicate')).toEqual([]);

      // #1 (Astra + Opus): facts marked needs_rederive must be excluded via projectionEligibleSql.
      const rederiveClaim = 'Quarterly audit runs on the third Tuesday.';
      const rRederive = await callOp(ctx, 'remember', {
        fact: rederiveClaim,
        entity: 'projects/alpha-example',
        visibility: 'world',
        kind: 'fact',
        provenance: 'local session, 2026-12-10',
      });
      await ctx.engine.executeRaw(`INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('facts', $1, 'default', 'input_purged')`, [String(rRederive.id)]);
      const remoteRederive = withNotices(ctx, { remote: true });
      const rRederiveDup = await callOp(remoteRederive.ctx, 'remember', {
        fact: rederiveClaim,
        entity: 'projects/beta-example',
        visibility: 'world',
        kind: 'fact',
        provenance: 'remote session, 2026-12-10',
      });
      expect(rRederiveDup.status).toBe('inserted');
      expect(remoteRederive.notices.filter(n => n.code === 'cross_entity_duplicate')).toEqual([]);

      // #3 (Astra): exact match involving an entity-less (subject='*') fact must warn NOT to run forget(id).
      const wildcardClaim = 'Uses UTC for all sprint planning calendars.';
      const rEntFirst = await callOp(ctx, 'remember', {
        fact: wildcardClaim,
        entity: 'projects/wildcard-example',
        visibility: 'world',
        kind: 'fact',
        provenance: 'local session, 2026-12-10',
      });
      expect(rEntFirst.status).toBe('inserted');
      const localWarn = withNotices(ctx, { remote: false });
      const rNoEntSecond = await callOp(localWarn.ctx, 'remember', {
        fact: wildcardClaim,
        visibility: 'world',
        kind: 'fact',
        provenance: 'local session, 2026-12-10',
      });
      expect(rNoEntSecond.status).toBe('inserted');
      const wildcardNotice = localWarn.notices.find(n => n.code === 'cross_entity_duplicate');
      expect(wildcardNotice).toBeDefined();
      expect(wildcardNotice!.why).toContain('do not run forget(id)');
      expect(wildcardNotice!.why).toContain('withdrawal subject');

      // #7 (Astra): >5 newer out-of-prefix exact matches must NOT hide an older in-prefix match before LIMIT.
      const prefixLimitClaim = 'Deploys staging every Wednesday morning.';
      const inPrefix = await callOp(ctx, 'remember', {
        fact: prefixLimitClaim,
        entity: 'projects/gamma-example',
        visibility: 'world',
        kind: 'fact',
        provenance: 'local session, 2026-12-10',
      });
      for (let k = 1; k <= 6; k++) {
        await callOp(ctx, 'remember', {
          fact: prefixLimitClaim,
          entity: `people/other-${k}-example`,
          visibility: 'world',
          kind: 'fact',
          provenance: 'local session, 2026-12-10',
        });
      }
      const scopedLimit = withNotices(ctx, {
        remote: true,
        auth: {
          token: 'fixture',
          clientId: 'scoped-limit-client',
          scopes: ['read', 'write'],
          boundSlugPrefixes: ['projects/'],
        },
      });
      const rScopedLimit = await callOp(scopedLimit.ctx, 'remember', {
        fact: prefixLimitClaim,
        entity: 'projects/delta-example',
        visibility: 'world',
        kind: 'fact',
        provenance: 'remote session, 2026-12-10',
      });
      expect(rScopedLimit.status).toBe('inserted');
      const scopedLimitNotice = scopedLimit.notices.find(n => n.code === 'cross_entity_duplicate');
      expect(scopedLimitNotice).toBeDefined();
      expect(scopedLimitNotice!.why).toContain(`fact #${inPrefix.id}`);
      expect(scopedLimitNotice!.why).not.toContain('people/other-');

      // #1 (Astra): write-only OAuth client (read grant excludes write source) must NOT receive a duplicate notice.
      const writeOnlyRemote = withNotices(ctx, {
        remote: true,
        auth: {
          token: 'fixture',
          clientId: 'write-only-client',
          scopes: ['read', 'write'],
          allowedSources: ['other-read-source'],
          sourceId: 'default',
        },
      });
      const rWriteOnly = await callOp(writeOnlyRemote.ctx, 'remember', {
        fact: prefixLimitClaim,
        entity: 'projects/write-only-example',
        visibility: 'world',
        kind: 'fact',
        provenance: 'remote write-only session, 2026-12-10',
      });
      expect(rWriteOnly.status).toBe('inserted');
      expect(writeOnlyRemote.notices.filter(n => n.code === 'cross_entity_duplicate')).toEqual([]);

      // #6 (Astra): replaying an existing request_id must NOT re-emit live duplicate cleanup advice.
      const replayReqId = randomUUID();
      const firstSave = withNotices(ctx, { remote: false });
      const rOrig = await callOp(firstSave.ctx, 'remember', {
        request_id: replayReqId,
        fact: prefixLimitClaim,
        entity: 'projects/replay-example',
        visibility: 'world',
        kind: 'fact',
        provenance: 'local replay test, 2026-12-10',
      });
      expect(rOrig.status).toBe('inserted');
      expect(firstSave.notices.filter(n => n.code === 'cross_entity_duplicate')).toHaveLength(1);
      const replayCall = withNotices(ctx, { remote: false });
      await callOp(replayCall.ctx, 'remember', {
        request_id: replayReqId,
        fact: prefixLimitClaim,
        entity: 'projects/replay-example',
        visibility: 'world',
        kind: 'fact',
        provenance: 'local replay test, 2026-12-10',
      });
      expect(replayCall.notices.filter(n => n.code === 'cross_entity_duplicate')).toEqual([]);

      // #1 (Astra R2): credential limited to remember+forget (no recall op) must NOT receive cross_entity_duplicate.
      const mutOnlyRemote = withNotices(ctx, {
        remote: true,
        auth: {
          token: 'fixture',
          clientId: 'remember-forget-only',
          scopes: ['read', 'write'],
          allowedOperations: ['remember', 'forget'],
          sourceId: 'default',
        },
      });
      const rMutOnly = await callOp(mutOnlyRemote.ctx, 'remember', {
        fact: prefixLimitClaim,
        entity: 'projects/mut-only-example',
        visibility: 'world',
        kind: 'fact',
        provenance: 'remote mut-only session, 2026-12-10',
      });
      expect(rMutOnly.status).toBe('inserted');
      expect(mutOnlyRemote.notices.filter(n => n.code === 'cross_entity_duplicate')).toEqual([]);

      // #4 (Astra R2): opposite comparison operators (< vs >) share a withdrawal fingerprint but are distinct rules.
      await callOp(ctx, 'remember', {
        fact: 'Alert when temperature < 10.',
        entity: 'projects/sensor-a-example',
        visibility: 'world',
        kind: 'fact',
        provenance: 'local session, 2026-12-10',
      });
      const opDiff = withNotices(ctx, { remote: false });
      const rOpDiff = await callOp(opDiff.ctx, 'remember', {
        fact: 'Alert when temperature > 10.',
        entity: 'projects/sensor-b-example',
        visibility: 'world',
        kind: 'fact',
        provenance: 'local session, 2026-12-10',
      });
      expect(rOpDiff.status).toBe('inserted');
      expect(opDiff.notices.filter(n => n.code === 'cross_entity_duplicate')).toEqual([]);

      // #1 (Astra p3): attested write credential with read scope + attest.ops=['remember'] (NO 'recall') must NOT disclose a member's private fact.
      const aliceMember = 'alice-example';
      const aliceExt = 'U0ALICE11411';
      await addMember(ctx.engine, aliceMember);
      await linkMember(ctx.engine, aliceMember, 'qm', aliceExt);
      const oauth = new GBrainOAuthProvider({ sql: sqlQueryForEngine(ctx.engine), transaction: fn => ctx.engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
      const cNoRecall = await oauth.registerClientManual('qm-norecall-' + randomUUID().slice(0, 8), ['client_credentials'], 'read write', [], 'default');
      await bindCredential(ctx.engine, { kind: 'client', id: cNoRecall.clientId }, { attestActor: 'qm', attestOps: ['remember'] });
      const cWithRecall = await oauth.registerClientManual('qm-withrecall-' + randomUUID().slice(0, 8), ['client_credentials'], 'read write', [], 'default');
      await bindCredential(ctx.engine, { kind: 'client', id: cWithRecall.clientId }, { attestActor: 'qm', attestOps: ['remember', 'recall'] });
      const attestedClaim = 'Member prefers quiet morning focus blocks before 10am.';
      const attestedAccess = {
        identity: [`member:${aliceMember}`],
        audience: [`member:${aliceMember}`],
        audienceIdentities: [],
        actor: { system: 'qm', external_id: aliceExt, member: aliceMember },
        privateReadableSources: [],
        hidePrivate: true,
        restricted: true,
      };
      const seedAttested = withNotices(ctx, {
        remote: true,
        auth: {
          token: 'fixture',
          clientId: cWithRecall.clientId,
          principal: { kind: 'oauth_client', id: cWithRecall.clientId },
          scopes: ['read', 'write'],
          attest: { system: 'qm', ops: ['remember', 'recall'], sources: null },
          sourceId: 'default',
        },
      });
      const rSeedAtt = await withCallerAccess(attestedAccess, () =>
        callOp(seedAttested.ctx, 'remember', {
          fact: attestedClaim,
          entity: 'people/alice-private-a',
          visibility: 'private',
          kind: 'preference',
          provenance: 'attested seed session, 2026-12-10',
        }),
      );
      expect(rSeedAtt.status).toBe('inserted');

      const noRecallAttested = withNotices(ctx, {
        remote: true,
        auth: {
          token: 'fixture',
          clientId: cNoRecall.clientId,
          principal: { kind: 'oauth_client', id: cNoRecall.clientId },
          scopes: ['read', 'write'],
          attest: { system: 'qm', ops: ['remember'], sources: null },
          sourceId: 'default',
        },
      });
      const rAttNoRecall = await withCallerAccess(attestedAccess, () =>
        callOp(noRecallAttested.ctx, 'remember', {
          fact: attestedClaim,
          entity: 'people/alice-private-b',
          visibility: 'private',
          kind: 'preference',
          provenance: 'attested session without recall, 2026-12-10',
        }),
      );
      expect(rAttNoRecall.status).toBe('inserted');
      expect(noRecallAttested.notices.filter(n => n.code === 'cross_entity_duplicate')).toEqual([]);

      // Attested credential WITH 'recall' in attest.ops DOES receive the notice on their own member page.
      const withRecallAttested = withNotices(ctx, {
        remote: true,
        auth: {
          token: 'fixture',
          clientId: cWithRecall.clientId,
          principal: { kind: 'oauth_client', id: cWithRecall.clientId },
          scopes: ['read', 'write'],
          attest: { system: 'qm', ops: ['remember', 'recall'], sources: null },
          sourceId: 'default',
        },
      });
      const rAttWithRecall = await withCallerAccess(attestedAccess, () =>
        callOp(withRecallAttested.ctx, 'remember', {
          fact: attestedClaim,
          entity: 'people/alice-private-c',
          visibility: 'private',
          kind: 'preference',
          provenance: 'attested session with recall, 2026-12-10',
        }),
      );
      expect(rAttWithRecall.status).toBe('inserted');
      expect(withRecallAttested.notices.filter(n => n.code === 'cross_entity_duplicate')).toHaveLength(1);

    }, { databaseUrl });
  }, 120_000);

  test('excludes superseded_by rows and read-time slot-ended rows, and scans past >5 operator-colliding rows', async () => {
    const supersededClaim = 'Legacy billing cadence is quarterly.';
    const oldEmployerFact = 'Works at Acme Example as staff engineer.';
    await managedBrain(async ({ ctx }) => {
      // Superseded row (superseded_by IS NOT NULL with expired_at/valid_until NULL) must NOT trigger duplicate notice.
      const supCheck = withNotices(ctx, { remote: false });
      const rSup = await callOp(supCheck.ctx, 'remember', {
        fact: supersededClaim,
        entity: 'orgs/other-sup-example',
        visibility: 'world',
        kind: 'fact',
        provenance: 'local session, 2026-12-10',
      });
      expect(rSup.status).toBe('inserted');
      expect(supCheck.notices.filter(n => n.code === 'cross_entity_duplicate')).toEqual([]);

      // Read-time slot-ended row (employer changed from Acme to Globex, valid_until stays NULL) must NOT trigger duplicate notice.
      const slotEndCheck = withNotices(ctx, { remote: false });
      const rSlotEnd = await callOp(slotEndCheck.ctx, 'remember', {
        fact: oldEmployerFact,
        entity: 'people/other-slot-example',
        visibility: 'world',
        kind: 'fact',
        provenance: 'local session, 2026-12-10',
      });
      expect(rSlotEnd.status).toBe('inserted');
      expect(slotEndCheck.notices.filter(n => n.code === 'cross_entity_duplicate')).toEqual([]);

      const raw = ctx.engine.executeRaw;
      let slotReadFailed = false;
      ctx.engine.executeRaw = async function<T>(this: BrainEngine, sql: string, params?: unknown[], opts?: Parameters<BrainEngine['executeRaw']>[2]) {
        if (sql.includes('WITH cand AS MATERIALIZED') && sql.includes('f.dimension IS NOT NULL')) {
          slotReadFailed = true;
          throw Object.assign(new Error('slot read timed out'), { code: '57014' });
        }
        return raw.call(this, sql, params, opts) as Promise<T[]>;
      };
      try {
        const matches = await findCrossEntityDuplicates(ctx.engine, {
          sourceId: 'default', savedId: Number(rSlotEnd.id), fact: oldEmployerFact, entitySlug: 'people/other-slot-example',
          visibility: 'world', remote: false,
        });
        expect(slotReadFailed).toBe(true);
        expect(matches).toEqual([]);
      } finally { ctx.engine.executeRaw = raw; }

      // Five newer same-fingerprint rows with opposite operator (>) must NOT shadow an older exact (<) match.
      const rOldLt = await callOp(ctx, 'remember', {
        fact: 'Trigger alarm when latency < 42.',
        entity: 'projects/lat-target-example',
        visibility: 'world',
        kind: 'fact',
        provenance: 'local session, 2026-12-10',
      });
      expect(rOldLt.status).toBe('inserted');
      for (let i = 1; i <= 5; i++) {
        await callOp(ctx, 'remember', {
          fact: 'Trigger alarm when latency > 42.',
          entity: `projects/lat-gt-${i}-example`,
          visibility: 'world',
          kind: 'fact',
          provenance: 'local session, 2026-12-10',
        });
      }
      const shadowCheck = withNotices(ctx, { remote: false });
      const rNewLt = await callOp(shadowCheck.ctx, 'remember', {
        fact: 'Trigger alarm when latency < 42.',
        entity: 'projects/lat-new-example',
        visibility: 'world',
        kind: 'fact',
        provenance: 'local session, 2026-12-10',
      });
      expect(rNewLt.status).toBe('inserted');
      const shadowNotices = shadowCheck.notices.filter(n => n.code === 'cross_entity_duplicate');
      expect(shadowNotices).toHaveLength(1);
      expect(shadowNotices[0]!.why).toContain(`fact #${rOldLt.id}`);
    }, {
      databaseUrl,
      setup: async ({ engine }) => {
        const [supNew] = await engine.executeRaw<{ id: number }>(
          `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, trust_tier)
           VALUES ('default', 'orgs/sup-example', 'Updated billing cadence is annual.', 'fact', 'world', 'remember', 'owner') RETURNING id`,
        );
        await engine.executeRaw(
          `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, trust_tier, superseded_by)
           VALUES ('default', 'orgs/sup-example', $1, 'fact', 'world', 'remember', 'owner', $2)`,
          [supersededClaim, supNew!.id],
        );
        await engine.executeRaw(
          `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, trust_tier, dimension, value, value_hash, valid_from)
           VALUES ('default', 'people/slot-example', $1, 'fact', 'world', $2, 'owner', 'employer', 'Acme Example', md5('acme example'), '2024-01-01T00:00:00Z')`,
          [oldEmployerFact, `${CONVERSATION_FACTS_SOURCE_PREFIX}:meetings/chat-a`],
        );
        await engine.executeRaw(
          `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, trust_tier, dimension, value, value_hash, valid_from)
           VALUES ('default', 'people/slot-example', 'Joined Globex Example as staff engineer.', 'fact', 'world', $1, 'owner', 'employer', 'Globex Example', md5('globex example'), '2025-06-01T00:00:00Z')`,
          [`${CONVERSATION_FACTS_SOURCE_PREFIX}:meetings/chat-b`],
        );
      },
    });
  }, 120_000);
});

describe('#11411: crossEntityDuplicateNotice formatting', () => {
  test('formats ids and entity slugs only with truncation count and dedupe key', () => {
    const notice = crossEntityDuplicateNotice({
      sourceId: 'brain-a',
      savedId: 99,
      savedEntity: 'people/alice-example',
      matches: [
        { id: 10, entitySlug: 'projects/alpha-example', match: 'exact' },
        { id: 11, entitySlug: null, match: 'near_duplicate' },
        { id: 12, entitySlug: 'orgs/acme-example', match: 'exact' },
        { id: 13, entitySlug: 'orgs/beta-example', match: 'exact' },
      ],
    });
    expect(notice.code).toBe('cross_entity_duplicate');
    expect(notice.kind).toBe('info');
    expect(notice.dedupe_key).toBe('brain-a\u000099\u000010');
    expect(notice.why).toContain('Fact #99 was saved on people/alice-example');
    expect(notice.why).toContain('near-identical');
    expect(notice.why).toContain('fact #10 (projects/alpha-example), fact #11 (no entity), fact #12 (orgs/acme-example) (+1 more)');
    expect(notice.why).toContain('forget(id)');

    const unsafeNotice = crossEntityDuplicateNotice({
      sourceId: 'brain-a',
      savedId: 100,
      savedEntity: 'people/alice-example',
      matches: [{ id: 11, entitySlug: null, match: 'exact', withdrawalCoversSurvivor: true }],
    });
    expect(unsafeNotice.why).toContain('do not run forget(id)');
    expect(unsafeNotice.why).toContain('withdrawal subject');
  });
});
