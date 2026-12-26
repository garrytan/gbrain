import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { AuthInfo, OperationContext } from '../src/core/ops/contract.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { noGrantFederatedScope } from '../src/core/source-resolver.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests, privateProvenanceFilterUnderPolicy } from '../src/core/search/private-visibility.ts';
import { setOwner, setOwnerReadsRestricted } from '../src/core/access/owner.ts';
import { bindCredential } from '../src/core/access/members.ts';
import { applyApproved, previewApply, proposeRevision } from '../src/core/access/policy.ts';
import { listUnattributedFacts } from '../src/core/review-lists.ts';
import { factOriginAllowedOnTargetSql, factReadsToReadersOfSql, ownMemberFactIds, readersSourcedFactSql, remoteEntityFloorSql } from '../src/core/access/member-facts.ts';
import { ownerOnlyPageSql } from '../src/core/access/owner-only.ts';
import { quarantinedProvenanceFilterFragment } from '../src/core/quarantine.ts';
import { projectionEligibleSql } from '../src/core/eligibility/sql.ts';
import { evaluateAnswer, FACT_HASH_SQL } from '../src/core/questions/freshness.ts';
import { legacyFactsReadGuardCheck, countLegacyGuardedFacts } from '../src/commands/doctor/checks/legacy-facts-read-guard.ts';
import { similarActiveAfterForget } from '../src/core/facts/similar-active.ts';
import { listSimilarActiveFacts } from '../src/core/engine-sql/facts-purge.ts';
import { listActiveFactsForEntity } from '../src/core/engine-sql/facts-cycle.ts';
import { conflictNeighbours, factsAfter, factsByIds } from '../src/core/ai/decide/proposals-store.ts';
import { buildTrustReview } from '../src/core/trust/review.ts';
import { decideReplacement, decideSingleFact } from '../src/core/facts/single-prepare.ts';
import { findCaptureDuplicate } from '../src/core/facts/capture-dedup.ts';
import { loadRelinkCandidates } from '../src/core/facts/relink.ts';
import { readFacts } from '../src/core/persistence/prepared-maintenance.ts';
import { runPhaseConsolidate } from '../src/core/cycle/phases/consolidate.ts';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fenceUnfencedFacts, planUnfencedFacts } from '../src/core/facts/unfenced-facts.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { planHeldMoves } from '../src/core/facts/held-fact-move.ts';
import { factsHomeRepair } from '../src/core/repair/facts-home.ts';
import { guardFenceRows } from '../src/core/trust/fence-guard.ts';
import { withWriteTrust } from '../src/core/persistence/context.ts';
import { DEFAULT_WRITE_GATE_CONFIG } from '../src/core/write-gate.ts';
import { renderFactsTable, replaceOrInsertFactsFence } from '../src/core/facts-fence.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { guardRemoteForget, restatedPrivateCopy } from '../src/core/trust/supersede-handlers.ts';
import { ownerReachesFact, readForgetTarget, refuseForgetReachingOtherCopies } from '../src/core/persistence/forget-prepare.ts';
import { storedMemberCallerAccess } from '../src/core/persistence/page-visibility.ts';
import { checkEgress } from '../src/core/ai/decide/egress.ts';
import { readDecideConfig } from '../src/core/ai/decide/config.ts';
import { withEngineScope } from '../src/core/engine-scope.ts';
import { withCallerAccess, withoutCallerAccess } from '../src/core/search/private-visibility.ts';
import { findCrossEntityDuplicates } from '../src/core/facts/cross-entity-duplicate.ts';
import { readReplacementTarget as rustReadReplacementTarget } from '../src/core/rust-engine/store-members/facts-remember.ts';
import type { StoreBrain } from '../src/core/rust-engine/store.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import { testBackends, requirePostgresTestDatabase } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';

const OWNER = 'owner-example';
const ALICE = 'alice-example';
const BOB = 'bob-example';

let sharedPglite: PGLiteEngine | null = null;
const HAS_PGLITE = testBackends().includes('pglite');

beforeAll(async () => {
  configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: 1536, env: {} });
  if (!HAS_PGLITE) return;
  sharedPglite = new PGLiteEngine();
  await sharedPglite.connect({});
  await sharedPglite.initSchema();
});

afterAll(async () => {
  resetGateway();
  if (sharedPglite) {
    await sharedPglite.disconnect();
    sharedPglite = null;
  }
});

beforeEach(async () => {
  if (sharedPglite) await resetPgliteState(sharedPglite);
});

async function openBackend(backend: 'pglite' | 'postgres'): Promise<{ engine: BrainEngine; close: () => Promise<void> }> {
  if (backend === 'postgres') {
    const { engine, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase());
    return { engine, close };
  }
  return { engine: sharedPglite!, close: async () => {} };
}

async function seedPage(
  engine: BrainEngine,
  sourceId: string,
  slug: string,
  title: string,
  type: string,
  compiled_truth: string,
  frontmatter: Record<string, unknown>,
): Promise<number> {
  const page = await engine.putPage(slug, { title, type, compiled_truth, frontmatter }, { sourceId });
  return page.id;
}

async function seedMembersAndTokens(engine: BrainEngine, sourceId: string): Promise<Record<'owner' | 'alice' | 'bob', string>> {
  await engine.executeRaw(`INSERT INTO access_members (id) VALUES ($1), ($2), ($3) ON CONFLICT (id) DO NOTHING`, [OWNER, ALICE, BOB]);
  await engine.executeRaw(`INSERT INTO access_groups (id) VALUES ('admins') ON CONFLICT (id) DO NOTHING`);
  await engine.executeRaw(`INSERT INTO access_group_members (group_id, member_id) VALUES ('admins', $1) ON CONFLICT DO NOTHING`, [ALICE]);
  await setOwner(engine, OWNER);
  await setOwnerReadsRestricted(engine, false, { remote: false });

  const tokens = {} as Record<'owner' | 'alice' | 'bob', string>;
  for (const [label, member] of [['owner', OWNER], ['alice', ALICE], ['bob', BOB]] as const) {
    const minted = await mintLegacyToken(engine, {
      name: `${sourceId}-${label}`,
      scopes: ['read'],
      takesHolders: ['world'],
      sourceGrant: [sourceId],
    });
    await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
    tokens[label] = minted.token;
  }
  return tokens;
}

async function remoteRead(
  engine: BrainEngine,
  sourceId: string,
  token: string,
  op: string,
  params: Record<string, unknown>,
): Promise<string> {
  __resetPrivateVisibilityCacheForTests();
  const provider = new GBrainOAuthProvider({
    sql: sqlQueryForEngine(engine),
    transaction: (fn) => engine.transaction((tx) => fn(sqlQueryForEngine(tx))),
  });
  const auth = await provider.verifyAccessToken(token) as unknown as AuthInfo;
  const localFederated = await noGrantFederatedScope(engine, auth.hasSourceGrant, sourceId);
  const out = await dispatchToolCall(engine, op, params, {
    remote: true,
    transport: 'http',
    auth,
    sourceId,
    takesHoldersAllowList: auth.takesHoldersAllowList ?? ['world'],
    ...(localFederated ? { localFederatedSourceIds: localFederated } : {}),
  });
  const text = out.content.map((c) => c.text).join('\n');
  expect(out.isError === true, `${op} unexpectedly returned error: ${text}`).toBe(false);
  return text;
}

function parseFirstJsonObject(text: string): Record<string, unknown> {
  const start = text.indexOf('{');
  const trimmed = start >= 0 ? text.slice(start) : text;
  // Strip any trailing [gbrain notice ...] blocks appended after JSON payload
  const noticeIdx = trimmed.indexOf('\n[gbrain ');
  const raw = noticeIdx >= 0 ? trimmed.slice(0, noticeIdx) : trimmed;
  return JSON.parse(raw) as Record<string, unknown>;
}

async function applyFolderRule(engine: BrainEngine, sourceId: string): Promise<void> {
  await proposeRevision(engine, sourceId, [
    { id: 'private-folder-rule', prefix: 'private-folder/', readable_by: ['group:admins'] },
  ], { origin: 'cli' });
  const prev = await previewApply(engine, sourceId);
  if (prev.plan_hash) {
    await applyApproved(engine, sourceId, { expect: prev.plan_hash });
  }
}

async function seedLegacyFixtures(engine: BrainEngine) {
  const sourceId = 'default';
  const openPageId = await seedPage(
    engine, sourceId, 'people/target-example', 'Target Example', 'person',
    'Target Example is an advisor on Project Atlas.',
    { visibility: 'world' },
  );
  await seedPage(
    engine, sourceId, 'notes/public-example', 'Public Meeting', 'meeting',
    'Target Example prefers morning standups.',
    { visibility: 'world' },
  );
  const restrictedFolderPageId = await seedPage(
    engine, sourceId, 'private-folder/restricted-origin', 'Restricted Folder Origin', 'note',
    'Confidential folder origin note.',
    { visibility: 'world' },
  );
  const privateFrontmatterPageId = await seedPage(
    engine, sourceId, 'notes/private-origin', 'Private Frontmatter Origin', 'note',
    'Explicit private frontmatter origin note.',
    { visibility: 'private' },
  );
  const deletedOriginPageId = await seedPage(
    engine, sourceId, 'notes/deleted-origin', 'Deleted Origin', 'note',
    'Soft-deleted origin note.',
    { visibility: 'world' },
  );
  const quarantinedOriginPageId = await seedPage(
    engine, sourceId, 'notes/quarantined-origin', 'Quarantined Origin', 'note',
    'Quarantined origin note.',
    { visibility: 'world', quarantine: { reason: 'scraped_junk', at: '2026-05-01T00:00:00Z' } },
  );
  const diOnlyRestrictedPageId = await seedPage(
    engine, sourceId, 'notes/di-only-restricted', 'DI-Only Restricted Origin', 'note',
    'Restricted origin linked only via derivation_inputs.',
    { visibility: 'world', readable_by: ['member:alice-example'] },
  );

  // Soft-delete deletedOriginPageId
  await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [deletedOriginPageId]);

  const sessionRef = (kind: 'put_page' | 'sync', slug: string) => `${kind}:${slug}`;
  const tokens = {
    control: 'CONTROL_VISIBLE_NORMAL_FACT_4410',
    withdrawn: 'LEGACY_WITHDRAWN_CANARY_7701',
    folderRestricted: 'LEGACY_FOLDER_RESTRICTED_CANARY_7702',
    privateOrigin: 'LEGACY_PRIVATE_ORIGIN_CANARY_7703',
    deletedOrigin: 'LEGACY_DELETED_ORIGIN_CANARY_7704',
    quarantinedOrigin: 'LEGACY_QUARANTINED_ORIGIN_CANARY_7705',
    diRestricted: 'LEGACY_DI_ONLY_RESTRICTED_CANARY_7706',
  };

  // 1. Control normal active world fact
  const control = await engine.insertFact({
    entity_slug: 'people/target-example',
    fact: `Target Example note: ${tokens.control}`,
    source: 'mcp:put_page',
    source_session: sessionRef('put_page', 'notes/public-example'),
    context: 'notes/public-example',
    visibility: 'world',
    valid_from: new Date('2026-05-01T00:00:00Z'),
    dimension: 'schedule',
  }, { source_id: sourceId });

  // 2. Pre-fix withdrawn fact left active (expired_at IS NULL) while covered by fact_withdrawals
  const withdrawnText = `Target Example confidential legacy claim: ${tokens.withdrawn}`;
  const withdrawn = await engine.insertFact({
    entity_slug: 'people/target-example',
    fact: withdrawnText,
    source: 'mcp:put_page',
    source_session: sessionRef('put_page', 'notes/public-example'),
    context: 'notes/public-example',
    visibility: 'world',
    valid_from: new Date('2026-05-01T00:00:00Z'),
    dimension: 'salary',
  }, { source_id: sourceId });
  await engine.executeRaw(
    `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
     VALUES ($1, 'world', $2, gbrain_fact_fingerprint($3))`,
    [sourceId, 'people/target-example', withdrawnText],
  );

  // 3. Pre-fix folder-restricted origin fact fanned onto open entity page with visibility='world'
  const folderFact = await engine.insertFact({
    entity_slug: 'people/target-example',
    fact: `Target Example folder restricted claim: ${tokens.folderRestricted}`,
    source: 'mcp:put_page',
    source_session: sessionRef('put_page', 'private-folder/restricted-origin'),
    context: 'private-folder/restricted-origin',
    visibility: 'world',
    valid_from: new Date('2026-05-01T00:00:00Z'),
    dimension: 'budget',
  }, { source_id: sourceId });

  // 4. Pre-fix private-frontmatter origin fact fanned onto open entity page with visibility='world'
  const privateOriginFact = await engine.insertFact({
    entity_slug: 'people/target-example',
    fact: `Target Example private origin claim: ${tokens.privateOrigin}`,
    source: 'mcp:put_page',
    source_session: sessionRef('put_page', 'notes/private-origin'),
    context: 'notes/private-origin',
    visibility: 'world',
    valid_from: new Date('2026-05-01T00:00:00Z'),
    dimension: 'health',
  }, { source_id: sourceId });

  // 5. Pre-fix soft-deleted origin fact left active
  const deletedOriginFact = await engine.insertFact({
    entity_slug: 'people/target-example',
    fact: `Target Example deleted origin claim: ${tokens.deletedOrigin}`,
    source: 'sync:import',
    source_session: sessionRef('sync', 'notes/deleted-origin'),
    context: 'notes/deleted-origin',
    visibility: 'world',
    valid_from: new Date('2026-05-01T00:00:00Z'),
    dimension: 'archived',
  }, { source_id: sourceId });

  // 6. Pre-fix quarantined origin fact left active
  const quarantinedOriginFact = await engine.insertFact({
    entity_slug: 'people/target-example',
    fact: `Target Example quarantined origin claim: ${tokens.quarantinedOrigin}`,
    source: 'sync:import',
    source_session: sessionRef('sync', 'notes/quarantined-origin'),
    context: 'notes/quarantined-origin',
    visibility: 'world',
    valid_from: new Date('2026-05-01T00:00:00Z'),
    dimension: 'quarantine',
  }, { source_id: sourceId });

  // 7. Pre-fix fact whose source_session/context has no origin slug, linked only via derivation_inputs to a private page
  const diRestrictedFact = await engine.insertFact({
    entity_slug: 'people/target-example',
    fact: `Target Example DI-only restricted claim: ${tokens.diRestricted}`,
    source: 'extraction',
    source_session: 'sess-legacy-test',
    visibility: 'world',
    valid_from: new Date('2026-05-01T00:00:00Z'),
    dimension: 'derived',
  }, { source_id: sourceId });
  await engine.executeRaw(
    `INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id)
     VALUES ('facts', $1::text, 'pages', $2::text)`,
    [String(diRestrictedFact.id), String(diOnlyRestrictedPageId)],
  );

  // 8. Unattributed withdrawn fact + unattributed quarantined-origin fact to verify listUnattributedFacts
  const unattrWithdrawnText = 'LEGACY_UNATTRIBUTED_WITHDRAWN_CANARY_7707';
  await engine.insertFact({
    entity_slug: null,
    fact: unattrWithdrawnText,
    source: 'mcp:put_page',
    source_session: sessionRef('put_page', 'notes/public-example'),
    context: 'notes/public-example',
    visibility: 'world',
    valid_from: new Date('2026-05-01T00:00:00Z'),
  }, { source_id: sourceId });
  await engine.executeRaw(
    `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
     VALUES ($1, 'world', '*', gbrain_fact_fingerprint($2))`,
    [sourceId, unattrWithdrawnText],
  );
  const unattrQuarantinedText = 'LEGACY_UNATTRIBUTED_QUARANTINED_CANARY_7708';
  await engine.insertFact({
    entity_slug: null,
    fact: unattrQuarantinedText,
    source: 'sync:import',
    source_session: sessionRef('sync', 'notes/quarantined-origin'),
    context: 'notes/quarantined-origin',
    visibility: 'world',
    valid_from: new Date('2026-05-01T00:00:00Z'),
  }, { source_id: sourceId });

  return {
    sourceId,
    openPageId,
    restrictedFolderPageId,
    privateFrontmatterPageId,
    deletedOriginPageId,
    quarantinedOriginPageId,
    diOnlyRestrictedPageId,
    ids: {
      controlId: control.id,
      withdrawnId: withdrawn.id,
      folderFactId: folderFact.id,
      privateOriginFactId: privateOriginFact.id,
      deletedOriginFactId: deletedOriginFact.id,
      quarantinedOriginFactId: quarantinedOriginFact.id,
      diRestrictedFactId: diRestrictedFact.id,
    },
    tokens,
    unattrWithdrawnText,
    unattrQuarantinedText,
  };
}

for (const backend of testBackends()) {
  describe(`legacy facts read-time guard & dry-run doctor check (${backend})`, () => {
    test('blocks withdrawn, restricted-origin, and suppressed-origin legacy facts across all read/count/timeline surfaces while preserving normal facts', async () => {
      const { engine, close } = await openBackend(backend);
      try {
        const fx = await seedLegacyFixtures(engine);
        const memberTokens = await seedMembersAndTokens(engine, fx.sourceId);
        await applyFolderRule(engine, fx.sourceId);

        const forbiddenForRemote = [
          fx.tokens.withdrawn,
          fx.tokens.folderRestricted,
          fx.tokens.privateOrigin,
          fx.tokens.deletedOrigin,
          fx.tokens.quarantinedOrigin,
          fx.tokens.diRestricted,
          fx.unattrWithdrawnText,
        ];
        const forbiddenAlways = [
          fx.tokens.withdrawn,
          fx.tokens.deletedOrigin,
          fx.tokens.quarantinedOrigin,
          fx.unattrWithdrawnText,
        ];

        // 1. Direct engine fact list calls: without eligibility hides withdrawn/deleted; with eligibility:{} hides quarantined too
        const localNoElig = await engine.listFactsByEntity(fx.sourceId, 'people/target-example', {
          activeOnly: true,
        });
        const localNoEligText = localNoElig.map((f) => f.fact).join('\n');
        expect(localNoEligText).toContain(fx.tokens.control);
        expect(localNoEligText).toContain(fx.tokens.quarantinedOrigin);
        expect(localNoEligText).not.toContain(fx.tokens.withdrawn);
        expect(localNoEligText).not.toContain(fx.tokens.deletedOrigin);
        const localActive = await engine.listFactsByEntity(fx.sourceId, 'people/target-example', {
          activeOnly: true,
          eligibility: {},
        });
        const localActiveText = localActive.map((f) => f.fact).join('\n');
        expect(localActiveText).toContain(fx.tokens.control);
        for (const tok of forbiddenAlways) expect(localActiveText).not.toContain(tok);

        // With excludePrivate: true + eligibility:{} on engine reads, restricted & quarantined origins are hidden too
        const privateFiltered = await engine.listFactsByEntity(fx.sourceId, 'people/target-example', {
          activeOnly: true,
          visibility: ['world'], excludePrivate: true, eligibility: {},
        });
        const privateFilteredText = privateFiltered.map((f) => f.fact).join('\n');
        expect(privateFilteredText).toContain(fx.tokens.control);
        for (const tok of forbiddenForRemote) expect(privateFilteredText).not.toContain(tok);
        expect(privateFiltered.length).toBe(1);

        // Other engine fact readers: listFactsSince, listFactsKeyset, listFactsBySession
        const sinceRows = await engine.listFactsSince(fx.sourceId, new Date(0), {
          activeOnly: true,
          visibility: ['world'], excludePrivate: true, eligibility: {},
        });
        const sinceText = sinceRows.map((f) => f.fact).join('\n');
        expect(sinceText).toContain(fx.tokens.control);
        for (const tok of forbiddenForRemote) expect(sinceText).not.toContain(tok);

        const keysetRows = await engine.listFactsKeyset(fx.sourceId, null, {
          activeOnly: true,
          visibility: ['world'], excludePrivate: true, eligibility: {},
          limit: 50,
        });
        const keysetText = keysetRows.map((f) => f.fact).join('\n');
        expect(keysetText).toContain(fx.tokens.control);
        for (const tok of forbiddenForRemote) expect(keysetText).not.toContain(tok);

        const sessionRows = await engine.listFactsBySession(fx.sourceId, 'sess-legacy-test', {
          activeOnly: true,
          visibility: ['world'], excludePrivate: true, eligibility: {},
        });
        const sessionText = sessionRows.map((f) => f.fact).join('\n');
        for (const tok of forbiddenForRemote) expect(sessionText).not.toContain(tok);

        // Raw audit read ({ activeOnly: false } with no eligibility) preserves raw stored rows
        const rawAll = await engine.listFactsByEntity(fx.sourceId, 'people/target-example', {
          activeOnly: false,
        });
        expect(rawAll.some((f) => f.fact.includes(fx.tokens.withdrawn))).toBe(true);

        // 2. Remote MCP reads via real dispatchToolCall:
        //    - non-owner bob: blocked from ALL restricted, private-origin, withdrawn, and suppressed-origin facts (active_fact_count = 1)
        //    - remote owner (owner_reads_restricted = false): blocked from restricted-folder, readable_by-restricted (incl. DI-only), withdrawn, and suppressed-origin facts
        //      (owner retains access to their own unlabelled visibility:private origin per owner-private-read contract, so expected active_fact_count = 2 for owner)
        const forbiddenForOwner = [
          fx.tokens.withdrawn,
          fx.tokens.folderRestricted,
          fx.tokens.deletedOrigin,
          fx.tokens.quarantinedOrigin,
          fx.tokens.diRestricted,
          fx.unattrWithdrawnText,
        ];
        const roleMatrix = [
          { role: 'bob' as const, forbidden: forbiddenForRemote, expectedEntityCount: 1 },
          { role: 'owner' as const, forbidden: forbiddenForOwner, expectedEntityCount: 2 },
        ];
        for (const { role, forbidden, expectedEntityCount } of roleMatrix) {
          const tokStr = memberTokens[role];

          const recallEntity = await remoteRead(engine, fx.sourceId, tokStr, 'recall', {
            entity: 'people/target-example',
            source_id: fx.sourceId,
          });
          expect(recallEntity).toContain(fx.tokens.control);
          for (const secret of forbidden) expect(recallEntity).not.toContain(secret);

          const recallQuestion = await remoteRead(engine, fx.sourceId, tokStr, 'recall', {
            question: 'Target Example legacy claim token',
            source_id: fx.sourceId,
          });
          for (const secret of forbidden) expect(recallQuestion).not.toContain(secret);

          for (const secret of forbidden) {
            const searchOut = await remoteRead(engine, fx.sourceId, tokStr, 'search', {
              query: secret,
              source_id: fx.sourceId,
            });
            expect(searchOut).not.toContain(secret);

            const queryOut = await remoteRead(engine, fx.sourceId, tokStr, 'query', {
              query: secret,
              source_id: fx.sourceId,
            });
            expect(queryOut).not.toContain(secret);
          }

          // Control fact still found by remote search
          const controlSearch = await remoteRead(engine, fx.sourceId, tokStr, 'search', {
            query: fx.tokens.control,
            source_id: fx.sourceId,
          });
          expect(controlSearch).toContain(fx.tokens.control);

          // Entity card & active_fact_count must not leak hidden legacy rows in text OR count!
          const entityText = await remoteRead(engine, fx.sourceId, tokStr, 'entity', {
            name: 'people/target-example',
            source_id: fx.sourceId,
          });
          expect(entityText).toContain(fx.tokens.control);
          for (const secret of forbidden) expect(entityText).not.toContain(secret);
          const parsedEntity = parseFirstJsonObject(entityText) as { active_fact_count?: number; card?: { active_fact_count?: number }; facts?: { active_count?: number } };
          const activeCount = parsedEntity.active_fact_count ?? parsedEntity.card?.active_fact_count ?? parsedEntity.facts?.active_count;
          expect(activeCount).toBe(expectedEntityCount);

          // Entity timeline
          const timelineText = await remoteRead(engine, fx.sourceId, tokStr, 'entity_timeline', {
            slug: 'people/target-example',
            source_id: fx.sourceId,
          });
          expect(timelineText).toContain(fx.tokens.control);
          for (const secret of forbidden) expect(timelineText).not.toContain(secret);
        }

        // Trajectory on engine with excludePrivate
        const trajOut = JSON.stringify(await engine.findTrajectory({
          entitySlug: 'people/target-example',
          sourceId: fx.sourceId,
          remote: true,
          excludePrivate: true,
        }));
        for (const tok of forbiddenForRemote) expect(trajOut).not.toContain(tok);

        // 3. Counts, health (exact active+expired partition), and unattributed reads (both engine and review-lists)
        const health = await engine.getFactsHealth(fx.sourceId);
        // Out of 9 inserted facts: withdrawn (2), deleted (1), quarantined (2: attributed + unattributed) are excluded from total_active;
        // control (1) + folderRestricted (1) + privateOrigin (1) + diRestricted (1) = 4 local active rows
        expect(health.total_active).toBe(4);
        expect(health.total_expired).toBe(5);
        expect(health.total_active + health.total_expired).toBe(9);

        const unconsolidated = await engine.countUnconsolidatedFacts(fx.sourceId);
        expect(unconsolidated).toBe(4);

        const localCtx: OperationContext = {
          engine,
          remote: false,
          config: {} as OperationContext['config'],
          logger: { debug() {}, info() {}, warn() {}, error() {} } as unknown as OperationContext['logger'],
          dryRun: false,
          sourceId: fx.sourceId,
        };
        const unattr = await listUnattributedFacts(engine, localCtx, [fx.sourceId], { limit: 50, offset: 0 });
        expect(JSON.stringify(unattr)).not.toContain(fx.unattrWithdrawnText);
        expect(JSON.stringify(unattr)).not.toContain(fx.unattrQuarantinedText);
        const engineUnattr = await engine.listUnattributedFacts({
          sourceIds: [fx.sourceId],
          worldOnly: false,
          excludePrivateProvenance: false,
          limit: 50,
          offset: 0,
        });
        expect(JSON.stringify(engineUnattr)).not.toContain(fx.unattrWithdrawnText);
        expect(JSON.stringify(engineUnattr)).not.toContain(fx.unattrQuarantinedText);

        // 4. Real ontology observations (with positive controls + 2-source conflicts)
        await engine.mergeOntologyFact({
          sourceId: fx.sourceId,
          entitySlug: 'people/target-example',
          dimension: 'schedule',
          value: 'Monday standup',
          source: 'notes/public-example',
          visibility: 'world',
          status: 'active',
        });
        await engine.mergeOntologyFact({
          sourceId: fx.sourceId,
          entitySlug: 'people/target-example',
          dimension: 'quarantined_dim',
          value: 'Hidden quarantined value',
          source: 'notes/quarantined-origin',
          visibility: 'world',
          status: 'active',
        });
        await engine.mergeOntologyFact({
          sourceId: fx.sourceId,
          entitySlug: 'people/target-example',
          dimension: 'deleted_dim',
          value: 'Hidden deleted value',
          source: 'notes/deleted-origin',
          visibility: 'world',
          status: 'active',
        });
        await engine.mergeOntologyFact({
          sourceId: fx.sourceId,
          entitySlug: 'people/target-example',
          dimension: 'private_dim',
          value: 'Hidden private value',
          source: 'notes/private-origin',
          visibility: 'world',
          status: 'active',
        });
        const withdrawnOnt = await engine.mergeOntologyFact({
          sourceId: fx.sourceId,
          entitySlug: 'people/target-example',
          dimension: 'withdrawn_dim',
          value: 'Hidden withdrawn value',
          source: 'notes/public-example',
          visibility: 'world',
          status: 'active',
        });
        const withdrawnOntRow = (await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE id = $1', [withdrawnOnt.factId]))[0]!;
        await engine.executeRaw(
          `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
           VALUES ($1, 'world', 'people/target-example', gbrain_fact_fingerprint($2))`,
          [fx.sourceId, withdrawnOntRow.fact],
        );
        // Two-source conflict: one visible control conflict + one quarantined-side conflict
        await engine.mergeOntologyFact({
          sourceId: fx.sourceId,
          entitySlug: 'people/target-example',
          dimension: 'office_zone',
          value: 'North',
          source: 'notes/public-example',
          visibility: 'world',
          status: 'active',
          validFrom: '2026-05-10T00:00:00Z',
        });
        await engine.mergeOntologyFact({
          sourceId: fx.sourceId,
          entitySlug: 'people/target-example',
          dimension: 'office_zone',
          value: 'South',
          source: 'people/target-example',
          visibility: 'world',
          status: 'active',
          validFrom: '2026-04-01T00:00:00Z',
        });
        await engine.mergeOntologyFact({
          sourceId: fx.sourceId,
          entitySlug: 'people/target-example',
          dimension: 'quarantine_conflict',
          value: 'PublicSide',
          source: 'notes/public-example',
          visibility: 'world',
          status: 'active',
          validFrom: '2026-05-10T00:00:00Z',
        });
        await engine.mergeOntologyFact({
          sourceId: fx.sourceId,
          entitySlug: 'people/target-example',
          dimension: 'quarantine_conflict',
          value: 'QuarantinedSide',
          source: 'notes/quarantined-origin',
          visibility: 'world',
          status: 'active',
          validFrom: '2026-04-01T00:00:00Z',
        });

        const ontology = await engine.getOntology('people/target-example', {
          sourceId: fx.sourceId,
          visibility: ['world'], excludePrivate: true,
        });
        const ontologyStr = JSON.stringify(ontology);
        expect(ontologyStr).toContain('schedule');
        expect(ontologyStr).toContain('Monday standup');
        expect(ontologyStr).not.toContain('quarantined_dim');
        expect(ontologyStr).not.toContain('deleted_dim');
        expect(ontologyStr).not.toContain('private_dim');
        expect(ontologyStr).not.toContain('withdrawn_dim');

        const dims = await engine.discoverOntologyDimensions({ sourceId: fx.sourceId });
        const dimsStr = JSON.stringify(dims);
        expect(dimsStr).toContain('schedule');
        expect(dimsStr).not.toContain('withdrawn_dim');

        const remoteDims = await operationsByName.ontology_dimensions!.handler({ ...localCtx, remote: true }, {});
        const remoteDimsStr = JSON.stringify(remoteDims);
        expect(remoteDimsStr).toContain('schedule');
        expect(remoteDimsStr).not.toContain('quarantined_dim');
        expect(remoteDimsStr).not.toContain('deleted_dim');
        expect(remoteDimsStr).not.toContain('private_dim');
        expect(remoteDimsStr).not.toContain('withdrawn_dim');

        const conflicts = await engine.findOntologyConflicts({
          sourceId: fx.sourceId,
          visibility: ['world'], excludePrivate: true,
        });
        const conflictsStr = JSON.stringify(conflicts);
        expect(conflictsStr).toContain('office_zone');
        expect(conflictsStr).not.toContain('quarantine_conflict');

        // Local recall via operationsByName also hides withdrawn, deleted-origin, and quarantined-origin facts
        const localRecall = JSON.stringify(await operationsByName.recall!.handler(localCtx, {
          entity: 'people/target-example',
          source_id: fx.sourceId,
        }));
        expect(localRecall).toContain(fx.tokens.control);
        for (const tok of forbiddenAlways) expect(localRecall).not.toContain(tok);
      } finally {
        await close();
      }
    });

    test('dry-run legacy_facts_read_guard doctor check reports exact counts with zero DB mutation and zero secret/slug leakage', async () => {
      const { engine, close } = await openBackend(backend);
      try {
        const fx = await seedLegacyFixtures(engine);
        await seedMembersAndTokens(engine, fx.sourceId);
        await applyFolderRule(engine, fx.sourceId);

        const snapshot = async () => {
          const facts = await engine.executeRaw(
            'SELECT id, source_id, entity_slug, fact, visibility, expired_at, valid_until, source_session, context FROM facts ORDER BY id',
          );
          const withdrawals = await engine.executeRaw(
            'SELECT source_id, visibility, subject, fact_hash FROM fact_withdrawals ORDER BY source_id, visibility, subject, fact_hash',
          );
          const pages = await engine.executeRaw(
            'SELECT id, source_id, slug, deleted_at, frontmatter FROM pages ORDER BY id',
          );
          return JSON.stringify({ facts, withdrawals, pages }, (_, v) => (typeof v === 'bigint' ? v.toString() : v));
        };

        const before = await snapshot();
        const check = await legacyFactsReadGuardCheck(engine, [fx.sourceId]);
        const counts = await countLegacyGuardedFacts(engine, [fx.sourceId]);
        const after = await snapshot();

        // Strictly zero live DB mutation
        expect(after).toBe(before);

        // Exact dry-run counts:
        // withdrawn_still_active = 2 (attributed withdrawn + unattributed withdrawn)
        // restricted_origin_fanned = 3 (folderRestricted + privateOrigin + diRestricted)
        // suppressed_origin_active = 3 (deletedOrigin + quarantinedOrigin + unattrQuarantined)
        // total_guarded = 8 (distinct union; control normal fact is NOT counted)
        expect(check.name).toBe('legacy_facts_read_guard');
        expect(check.status).toBe('warn');
        expect(check.fix).toBeUndefined();
        expect(check.fix_unavailable_reason).toBe('no_safe_automatic_fix');
        expect(counts).toEqual({
          dry_run_only: true,
          mutation_performed: false,
          total_guarded: 8,
          withdrawn_still_active: 2,
          restricted_origin_fanned: 3,
          suppressed_origin_active: 3,
        });
        expect(check.details).toEqual({ ...counts });

        // Zero text, slug, or secret leakage in doctor output
        const serialized = JSON.stringify(check);
        for (const secret of [
          ...Object.values(fx.tokens),
          fx.unattrWithdrawnText,
          'people/target-example',
          'private-folder/restricted-origin',
          'notes/private-origin',
          'notes/deleted-origin',
          'notes/quarantined-origin',
        ]) {
          expect(serialized).not.toContain(secret);
        }
      } finally {
        await close();
      }
    });

    test('dry-run legacy_facts_read_guard doctor check reports ok with 0 counts on a clean brain', async () => {
      const { engine, close } = await openBackend(backend);
      try {
        await seedPage(engine, 'default', 'people/target-example', 'Target Example', 'person', 'Clean entity page.', { visibility: 'world' });
        await engine.insertFact({
          entity_slug: 'people/target-example',
          fact: 'Clean active fact.',
          source: 'mcp:put_page',
          source_session: ['put_page', 'people/target-example'].join(':'),
          context: 'people/target-example',
          visibility: 'world',
        }, { source_id: 'default' });
        const check = await legacyFactsReadGuardCheck(engine, ['default']);
        expect(check.status).toBe('ok');
        expect(check.details).toEqual({
          dry_run_only: true,
          mutation_performed: false,
          total_guarded: 0,
          withdrawn_still_active: 0,
          restricted_origin_fanned: 0,
          suppressed_origin_active: 0,
        });
      } finally {
        await close();
      }
    });

    test('hides needs_rederive origins, purged folder/pending/other-member origins, and handles doctor error & sourceIds scoping', async () => {
      const { engine, close } = await openBackend(backend);
      try {
        const sourceId = 'default';
        await seedPage(engine, sourceId, 'people/target-example', 'Target Example', 'person', 'Open target.', { visibility: 'world' });
        const rederiveOrigin = await seedPage(engine, sourceId, 'notes/rederive-origin', 'Rederive Origin', 'note', 'Pending rederive.', { visibility: 'world' });
        await engine.executeRaw(
          `INSERT INTO needs_rederive (derived_table, derived_id, reason) VALUES ('pages', $1::text, 'test_purge')`,
          [String(rederiveOrigin)],
        );
        await engine.insertFact({
          entity_slug: 'people/target-example',
          fact: 'LEGACY_REDERIVE_PROV_CANARY_8801',
          source: 'mcp:put_page',
          source_session: ['put_page', 'notes/rederive-origin'].join(':'),
          context: 'notes/rederive-origin',
          visibility: 'world',
        }, { source_id: sourceId });

        // Purged/absent origin slugs under folder rule, pending coverage, and another member's folder
        const tokensMap = await seedMembersAndTokens(engine, sourceId);
        const bobToken = tokensMap.bob!;
        const ownerToken = tokensMap.owner!;
        // Intentionally NO folder rule on memory/members/: standard member pages rely on per-page readable_by,
        // so purged memory/members/<other> MUST still be hidden unconditionally.
        await proposeRevision(engine, sourceId, [
          { id: 'private-folder-rule', prefix: 'private-folder/', readable_by: ['group:admins'] },
        ], { origin: 'cli' });
        const prevRules = await previewApply(engine, sourceId);
        if (prevRules.plan_hash) {
          await applyApproved(engine, sourceId, { expect: prevRules.plan_hash });
        }
        await engine.executeRaw(
          `INSERT INTO access_pending_coverage (source_id, prefix, reason, revision) VALUES ($1, 'pending-sec/', 'pending', 1)`,
          [sourceId],
        );

        await engine.insertFact({
          entity_slug: 'people/target-example',
          fact: 'LEGACY_PURGED_FOLDER_CANARY_8802',
          source: 'mcp:put_page',
          source_session: ['put_page', 'private-folder/purged-origin'].join(':'),
          context: 'private-folder/purged-origin',
          visibility: 'world',
        }, { source_id: sourceId });
        await engine.insertFact({
          entity_slug: 'people/target-example',
          fact: 'LEGACY_PURGED_PENDING_CANARY_8803',
          source: 'mcp:put_page',
          source_session: ['put_page', 'pending-sec/purged-pending'].join(':'),
          context: 'pending-sec/purged-pending',
          visibility: 'world',
        }, { source_id: sourceId });
        await engine.insertFact({
          entity_slug: 'people/target-example',
          fact: 'LEGACY_PURGED_OTHER_MEMBER_CANARY_8804',
          source: 'mcp:put_page',
          source_session: ['put_page', 'memory/members/alice'].join(':'),
          context: 'memory/members/alice',
          visibility: 'world',
        }, { source_id: sourceId });

        // Positive control fact so empty results fail loudly
        await engine.insertFact({
          entity_slug: 'people/target-example',
          fact: 'CLEAN_CONTROL_8800',
          source: 'mcp:put_page',
          source_session: ['put_page', 'people/target-example'].join(':'),
          context: 'people/target-example',
          visibility: 'world',
        }, { source_id: sourceId });

        // needs_rederive origin is hidden locally and counted in suppressed_origin_active
        const localFacts = JSON.stringify(await engine.listFactsByEntity(sourceId, 'people/target-example', { activeOnly: true }));
        expect(localFacts).toContain('CLEAN_CONTROL_8800');
        expect(localFacts).not.toContain('LEGACY_REDERIVE_PROV_CANARY_8801');

        // Remote bob (no folder access) sees none of the purged restricted/pending/other-member origins
        const bobOut = await remoteRead(engine, sourceId, bobToken, 'recall', { entity: 'people/target-example', source_id: sourceId });
        expect(bobOut).not.toContain('LEGACY_REDERIVE_PROV_CANARY_8801');
        expect(bobOut).not.toContain('LEGACY_PURGED_FOLDER_CANARY_8802');
        expect(bobOut).not.toContain('LEGACY_PURGED_PENDING_CANARY_8803');
        expect(bobOut).not.toContain('LEGACY_PURGED_OTHER_MEMBER_CANARY_8804');

        // Owner with owner_reads_restricted=true STILL cannot see pending-coverage or another member's purged memory/members/ origin
        await engine.setConfig('access.owner_reads_restricted', '1');
        const ownerOptInOut = await remoteRead(engine, sourceId, ownerToken, 'recall', { entity: 'people/target-example', source_id: sourceId });
        expect(ownerOptInOut).toContain('LEGACY_PURGED_FOLDER_CANARY_8802');
        expect(ownerOptInOut).not.toContain('LEGACY_PURGED_PENDING_CANARY_8803');
        expect(ownerOptInOut).not.toContain('LEGACY_PURGED_OTHER_MEMBER_CANARY_8804');

        // Doctor check: counts rederive + purged origins, handles empty sourceIds, and handles engine errors fail-closed
        const counts = await countLegacyGuardedFacts(engine, [sourceId]);
        expect(counts.suppressed_origin_active).toBe(1);
        expect(counts.restricted_origin_fanned).toBe(3);
        const emptyCounts = await countLegacyGuardedFacts(engine, []);
        expect(emptyCounts.total_guarded).toBe(0);

        const failingEngine = {
          executeRaw: async () => { throw new Error('simulated failure'); },
        } as unknown as BrainEngine;
        const errCheck = await legacyFactsReadGuardCheck(failingEngine, [sourceId]);
        expect(errCheck.status).toBe('warn');
        expect(errCheck.fix_unavailable_reason).toBe('check_errored');
        expect((errCheck.details as Record<string, unknown>).count).toBe('unknown');
      } finally {
        await close();
      }
    });

    test('clean brain with normal post-fix visibility:private fact fanned from plain visibility:private note reports ok (0 guarded)', async () => {
      const { engine, close } = await openBackend(backend);
      try {
        const sourceId = 'default';
        await engine.putPage('people/target-example', {
          title: 'Target Example',
          type: 'person',
          compiled_truth: 'Public entity page.',
          timeline: '',
          frontmatter: { visibility: 'world' },
        }, { sourceId });
        await engine.putPage('notes/private-meeting', {
          title: 'Private Meeting',
          type: 'meeting',
          compiled_truth: 'Plain visibility:private note with no readable_by or folder rule.',
          timeline: '',
          frontmatter: { visibility: 'private' },
        }, { sourceId });
        await engine.insertFact({
          entity_slug: 'people/target-example',
          fact: 'NORMAL_POST_FIX_PRIVATE_FACT_9100',
          source: 'mcp:put_page',
          source_session: ['put_page', 'notes/private-meeting'].join(':'),
          context: 'notes/private-meeting',
          visibility: 'private',
        }, { source_id: sourceId });

        const check = await legacyFactsReadGuardCheck(engine, [sourceId]);
        expect(check.status).toBe('ok');
        expect((check.details as Record<string, unknown>).total_guarded).toBe(0);
        expect((check.details as Record<string, unknown>).restricted_origin_fanned).toBe(0);
      } finally {
        await close();
      }
    });

    test('consolidation/enrich guards and pinned-question freshness hide legacy withdrawn, restricted-origin, and suppressed-origin facts', async () => {
      const { engine, close } = await openBackend(backend);
      try {
        const sourceId = 'default';
        await engine.putPage('people/target-example', {
          title: 'Target Example',
          type: 'person',
          compiled_truth: 'Open target page.',
          timeline: '',
          frontmatter: { visibility: 'world' },
        }, { sourceId });
        await engine.putPage('notes/restricted-readers', {
          title: 'Restricted Readers Note',
          type: 'note',
          compiled_truth: 'Restricted note.',
          timeline: '',
          frontmatter: { visibility: 'world', readable_by: ['member:alice-example'] },
        }, { sourceId });
        await engine.putPage('notes/quarantined-origin', {
          title: 'Quarantined Origin',
          type: 'note',
          compiled_truth: 'Junk page.',
          timeline: '',
          frontmatter: { visibility: 'world', quarantine: { reason: 'junk_pattern', detail: 'test', assessed_at: '2026-01-01T00:00:00Z' } },
        }, { sourceId });
        await engine.putPage('notes/deleted-origin', {
          title: 'Deleted Origin',
          type: 'note',
          compiled_truth: 'Will be soft-deleted.',
          timeline: '',
          frontmatter: { visibility: 'world' },
        }, { sourceId });
        await engine.softDeletePage('notes/deleted-origin', { sourceId });

        const fControl = await engine.insertFact({
          entity_slug: 'people/target-example',
          fact: 'CLEAN_CONSOL_FRESH_9200',
          source: 'mcp:put_page',
          source_session: ['put_page', 'people/target-example'].join(':'),
          visibility: 'world',
        }, { source_id: sourceId });
        const fRestrictedProv = await engine.insertFact({
          entity_slug: 'people/target-example',
          fact: 'RESTRICTED_PROV_CONSOL_9201',
          source: 'mcp:put_page',
          source_session: ['put_page', 'notes/restricted-readers'].join(':'),
          visibility: 'world',
        }, { source_id: sourceId });
        const fPurgedMember = await engine.insertFact({
          entity_slug: 'people/target-example',
          fact: 'PURGED_MEMBER_CONSOL_9202',
          source: 'mcp:put_page',
          source_session: ['put_page', 'memory/members/alice-example'].join(':'),
          visibility: 'world',
        }, { source_id: sourceId });
        const fWithdrawn = await engine.insertFact({
          entity_slug: 'people/target-example',
          fact: 'WITHDRAWN_PINNED_FRESH_9203',
          source: 'mcp:put_page',
          source_session: ['put_page', 'people/target-example'].join(':'),
          visibility: 'world',
        }, { source_id: sourceId });
        const fQuarantinedProv = await engine.insertFact({
          entity_slug: 'people/target-example',
          fact: 'QUARANTINED_PROV_FRESH_9204',
          source: 'mcp:put_page',
          source_session: ['put_page', 'notes/quarantined-origin'].join(':'),
          visibility: 'world',
        }, { source_id: sourceId });
        const fDeletedProv = await engine.insertFact({
          entity_slug: 'people/target-example',
          fact: 'DELETED_PROV_FRESH_9205',
          source: 'mcp:put_page',
          source_session: ['put_page', 'notes/deleted-origin'].join(':'),
          visibility: 'world',
        }, { source_id: sourceId });

        await engine.executeRaw(
          `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
           VALUES ($1, 'world', 'people/target-example', gbrain_fact_fingerprint('WITHDRAWN_PINNED_FRESH_9203'))`,
          [sourceId],
        );

        // readersSourcedFactSql catches provenance-slug and purged member-page origins
        const rsRows = await engine.executeRaw<{ id: number }>(
          `SELECT id FROM facts WHERE source_id = $1 AND ${readersSourcedFactSql('facts')}`,
          [sourceId],
        );
        const rsIds = rsRows.map(r => Number(r.id));
        expect(rsIds).toContain(Number(fRestrictedProv.id));
        expect(rsIds).toContain(Number(fPurgedMember.id));
        expect(rsIds).not.toContain(Number(fControl.id));

        // factReadsToReadersOfSql blocks enriching open target page from purged member-page origin
        const enrichRows = await engine.executeRaw<{ id: number }>(
          `SELECT f.id FROM facts f JOIN pages t ON t.source_id = f.source_id AND t.slug = f.entity_slug
           WHERE f.source_id = $1 AND ${factReadsToReadersOfSql('f', 't')}`,
          [sourceId],
        );
        const enrichIds = enrichRows.map(r => Number(r.id));
        expect(enrichIds).toContain(Number(fControl.id));
        expect(enrichIds).not.toContain(Number(fRestrictedProv.id));
        expect(enrichIds).not.toContain(Number(fPurgedMember.id));

        // quarantinedProvenanceFilterFragment hides provenance-slug quarantine
        const qRows = await engine.executeRaw<{ id: number }>(
          `SELECT f.id FROM facts f WHERE f.source_id = $1 AND ${quarantinedProvenanceFilterFragment('f')}`,
          [sourceId],
        );
        expect(qRows.map(r => Number(r.id))).not.toContain(Number(fQuarantinedProv.id));

        // Pinned-question evaluateAnswer invalidates withdrawn, quarantined-origin, and deleted-origin active facts
        await engine.putPage('questions/test-pin', {
          title: 'Test Pin',
          type: 'question',
          compiled_truth: 'Pin body.',
          timeline: '',
          frontmatter: { visibility: 'world', pinned_question: true },
        }, { sourceId });
        const pinRes = await engine.executeRaw<{ id: number }>(
          `INSERT INTO pinned_questions (source_id, slug, question, created_by, answer, answer_revision, scope_entity)
           VALUES ($1, 'questions/test-pin', 'Test?', 'cli', $2, 1, 'people/target-example')
           RETURNING id`,
          [sourceId, JSON.stringify([
            { id: 's-ctrl', text: 'Control sentence.', origin: 'model' as const },
            { id: 's-wd', text: 'Withdrawn sentence.', origin: 'model' as const },
            { id: 's-qp', text: 'Quarantined sentence.', origin: 'model' as const },
            { id: 's-dp', text: 'Deleted sentence.', origin: 'model' as const },
          ])],
        );
        const pinId = Number(pinRes[0]!.id);
        const hashOf = async (fid: number) => (await engine.executeRaw<{ h: string }>(
          `SELECT ${FACT_HASH_SQL('f')} AS h FROM facts f WHERE f.id = $1`,
          [fid],
        ))[0]!.h;
        for (const [sid, fid] of [
          ['s-ctrl', Number(fControl.id)],
          ['s-wd', Number(fWithdrawn.id)],
          ['s-qp', Number(fQuarantinedProv.id)],
          ['s-dp', Number(fDeletedProv.id)],
        ] as const) {
          await engine.executeRaw(
            `INSERT INTO question_evidence (question_id, answer_revision, sentence_id, kind, source_id, item_id, content_hash)
             VALUES ($1, 1, $2, 'fact', $3, $4, $5)`,
            [pinId, sid, sourceId, fid, await hashOf(fid)],
          );
        }
        const evalRes = await evaluateAnswer(engine, {
          id: pinId,
          answer: [
            { id: 's-ctrl', text: 'Control sentence.', origin: 'model' as const },
            { id: 's-wd', text: 'Withdrawn sentence.', origin: 'model' as const },
            { id: 's-qp', text: 'Quarantined sentence.', origin: 'model' as const },
            { id: 's-dp', text: 'Deleted sentence.', origin: 'model' as const },
          ],
          answer_revision: 1,
          source_id: sourceId,
          scope_slug_prefix: null,
          scope_entity: 'people/target-example',
          watermark_at: null,
          watermark_fact_id: null,
        }, { readableSources: null, worldFactsOnly: false });
        const byId = new Map(evalRes.sentences.map(s => [s.id, s]));
        expect(byId.get('s-ctrl')?.stale).toBe(false);
        expect(byId.get('s-wd')?.stale).toBe(true);
        expect(byId.get('s-wd')?.reasons).toContain('fact_withdrawn');
        expect(byId.get('s-qp')?.stale).toBe(true);
        expect(byId.get('s-qp')?.reasons).toContain('fact_source_quarantined');
        expect(byId.get('s-dp')?.stale).toBe(true);
        expect(byId.get('s-dp')?.reasons).toContain('page_deleted');
      } finally {
        await close();
      }
    });

    test('renamed origins, purged holding slug, post-fix private-on-origin doctor 0, expired history preservation, and secondary fact surfaces', async () => {
      const { engine, close } = await openBackend(backend);
      try {
        const sourceId = 'default';
        await engine.putPage('people/target-example', {
          title: 'Target Example',
          type: 'person',
          compiled_truth: 'Public target page.',
          timeline: '',
          frontmatter: { visibility: 'world' },
        }, { sourceId });
        await engine.putPage('notes/renamed-restricted', {
          title: 'Renamed Restricted',
          type: 'note',
          compiled_truth: 'Now restricted.',
          timeline: '',
          frontmatter: { visibility: 'world', readable_by: ['member:alice-example'] },
        }, { sourceId });
        await engine.putPage('notes/renamed-quarantined', {
          title: 'Renamed Quarantined',
          type: 'note',
          compiled_truth: 'Now quarantined.',
          timeline: '',
          frontmatter: { visibility: 'world', quarantine: true },
        }, { sourceId });
        await engine.putPage('notes/renamed-deleted', {
          title: 'Renamed Deleted',
          type: 'note',
          compiled_truth: 'Now deleted.',
          timeline: '',
          frontmatter: { visibility: 'world' },
        }, { sourceId });
        await engine.softDeletePage('notes/renamed-deleted', { sourceId });
        await engine.putPage('notes/restricted-own-origin', {
          title: 'Restricted Own Origin',
          type: 'note',
          compiled_truth: 'Restricted origin page.',
          timeline: '',
          frontmatter: { visibility: 'private', readable_by: ['member:alice-example'] },
        }, { sourceId });
        const prCheck = await engine.executeRaw<{ slug: string; pr: string[] | null }>(
          `SELECT slug, page_readers AS pr FROM pages WHERE source_id = $1 AND slug IN ('notes/renamed-restricted', 'notes/restricted-own-origin') ORDER BY slug`,
          [sourceId],
        );
        expect(prCheck.length).toBe(2);
        for (const r of prCheck) expect(r.pr).toEqual(['member:alice-example']);

        // Record rename mappings: old-restricted via slug_rename_history, old-quarantined & old-deleted via slug_aliases
        await engine.executeRaw(
          `INSERT INTO slug_rename_history (source_id, old_slug, new_slug) VALUES ($1, 'notes/old-restricted', 'notes/renamed-restricted')`,
          [sourceId],
        );
        await engine.executeRaw(
          `INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ($1, 'notes/old-quarantined', 'notes/renamed-quarantined'), ($1, 'notes/old-deleted', 'notes/renamed-deleted')`,
          [sourceId],
        );

        // 1. Healthy post-fix visibility:private fact held ON its own restricted origin page: doctor reports 0!
        const healthyOwn = await engine.insertFact({
          entity_slug: 'people/target-example',
          fact: 'HEALTHY_POSTFIX_ON_OWN_RESTRICTED_PAGE',
          source: 'mcp:put_page',
          source_session: ['put_page', 'notes/restricted-own-origin'].join(':'),
          visibility: 'private',
        }, { source_id: sourceId });
        await engine.executeRaw(`UPDATE facts SET source_markdown_slug = 'notes/restricted-own-origin' WHERE id = $1`, [healthyOwn.id]);
        const cleanDoc = await legacyFactsReadGuardCheck(engine, [sourceId]);
        expect(cleanDoc.status).toBe('ok');
        expect((cleanDoc.details as Record<string, unknown>).total_guarded).toBe(0);
        expect((cleanDoc.details as Record<string, unknown>).restricted_origin_fanned).toBe(0);
        // Clean up healthyOwn so remaining counts isolate the legacy rows below
        await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [healthyOwn.id]);

        // 2. Legacy facts with renamed origins, purged holding slug, and withdrawn active + expired historical row
        const fControl = await engine.insertFact({
          entity_slug: 'people/target-example',
          fact: 'PASS3_CONTROL_FACT',
          source: 'mcp:put_page',
          source_session: ['put_page', 'people/target-example'].join(':'),
          visibility: 'world',
        }, { source_id: sourceId });
        const fRenamedRestr = await engine.insertFact({
          entity_slug: 'people/target-example',
          fact: 'PASS3_RENAMED_RESTRICTED_ORIGIN',
          source: 'mcp:put_page',
          source_session: ['put_page', 'notes/old-restricted'].join(':'),
          visibility: 'world',
        }, { source_id: sourceId });
        const fRenamedQuar = await engine.insertFact({
          entity_slug: 'people/target-example',
          fact: 'PASS3_RENAMED_QUARANTINED_ORIGIN',
          source: 'mcp:put_page',
          source_session: ['put_page', 'notes/old-quarantined'].join(':'),
          visibility: 'world',
        }, { source_id: sourceId });
        const fRenamedDel = await engine.insertFact({
          entity_slug: 'people/target-example',
          fact: 'PASS3_RENAMED_DELETED_ORIGIN',
          source: 'mcp:put_page',
          source_session: ['put_page', 'notes/old-deleted'].join(':'),
          visibility: 'world',
        }, { source_id: sourceId });
        const fPurgedHolding = await engine.insertFact({
          entity_slug: 'people/target-example',
          fact: 'PASS3_PURGED_HOLDING_MEMBER_SLUG',
          source: 'cli:remember',
          visibility: 'world',
        }, { source_id: sourceId });
        await engine.executeRaw(`UPDATE facts SET source_markdown_slug = 'memory/members/other-purged-member' WHERE id = $1`, [fPurgedHolding.id]);
        const fWithdrawnActive = await engine.insertFact({
          entity_slug: 'people/target-example',
          fact: 'PASS3_WITHDRAWN_ACTIVE_AND_HISTORICAL',
          kind: 'preference',
          source: 'mcp:put_page',
          source_session: ['put_page', 'people/target-example'].join(':'),
          visibility: 'world',
        }, { source_id: sourceId });
        const fWithdrawnExpired = await engine.insertFact({
          entity_slug: 'people/target-example',
          fact: 'PASS3_WITHDRAWN_ACTIVE_AND_HISTORICAL',
          source: 'mcp:put_page',
          source_session: ['put_page', 'people/target-example'].join(':'),
          visibility: 'world',
        }, { source_id: sourceId });
        await engine.executeRaw(`UPDATE facts SET expired_at = now() - interval '1 day' WHERE id = $1`, [fWithdrawnExpired.id]);
        await engine.executeRaw(
          `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
           VALUES ($1, 'world', 'people/target-example', gbrain_fact_fingerprint('PASS3_WITHDRAWN_ACTIVE_AND_HISTORICAL'))`,
          [sourceId],
        );

        // Engine reads hide renamed restricted/quarantined/deleted, purged holding member slug, and active withdrawn
        const visible = await engine.listFactsByEntity(sourceId, 'people/target-example', {
          activeOnly: true,
          excludePrivate: true,
          eligibility: {},
        });
        const visTexts = visible.map(f => f.fact);
        expect(visTexts).toContain('PASS3_CONTROL_FACT');
        expect(visTexts).not.toContain('PASS3_RENAMED_RESTRICTED_ORIGIN');
        expect(visTexts).not.toContain('PASS3_RENAMED_QUARANTINED_ORIGIN');
        expect(visTexts).not.toContain('PASS3_RENAMED_DELETED_ORIGIN');
        expect(visTexts).not.toContain('PASS3_PURGED_HOLDING_MEMBER_SLUG');
        expect(visTexts).not.toContain('PASS3_WITHDRAWN_ACTIVE_AND_HISTORICAL');

        // --include-expired (activeOnly: false WITH eligibility) preserves already-expired history while hiding active withdrawn row!
        const historyWithElig = await engine.listFactsByEntity(sourceId, 'people/target-example', {
          activeOnly: false,
          eligibility: {},
        });
        const histIds = historyWithElig.map(f => Number(f.id));
        expect(histIds).toContain(Number(fWithdrawnExpired.id));
        expect(histIds).not.toContain(Number(fWithdrawnActive.id));

        // Secondary surfaces: factsAfter, factsByIds, listActiveFactsForEntity, similarActiveAfterForget, listSimilarActiveFacts, conflictNeighbours, trust review
        const afterRows = await factsAfter(engine, sourceId, 0, 100);
        const afterIds = afterRows.map(r => r.id);
        expect(afterIds).toContain(Number(fControl.id));
        expect(afterIds).not.toContain(Number(fWithdrawnActive.id));
        expect(afterIds).not.toContain(Number(fRenamedQuar.id));
        expect(afterIds).not.toContain(Number(fRenamedDel.id));

        const byIdsRows = await factsByIds(engine, sourceId, [Number(fControl.id), Number(fWithdrawnActive.id), Number(fRenamedQuar.id)]);
        expect(byIdsRows.map(r => r.id)).toEqual([Number(fControl.id)]);

        const cycleRows = await listActiveFactsForEntity((sql, params) => engine.executeRaw(sql, params), sourceId, 'people/target-example', 50);
        expect(cycleRows.map(r => r.fact)).toContain('PASS3_CONTROL_FACT');
        expect(cycleRows.map(r => r.fact)).not.toContain('PASS3_WITHDRAWN_ACTIVE_AND_HISTORICAL');
        expect(cycleRows.map(r => r.fact)).not.toContain('PASS3_RENAMED_QUARANTINED_ORIGIN');
        expect(cycleRows.map(r => r.fact)).not.toContain('PASS3_RENAMED_DELETED_ORIGIN');

        // Embedding similarity surfaces (similarActiveAfterForget, listSimilarActiveFacts, conflictNeighbours)
        const vec = new Array(1536).fill(0);
        vec[0] = 1;
        const vecLiteral = '[' + vec.join(',') + ']';
        for (const fid of [fControl.id, fWithdrawnActive.id, fRenamedQuar.id]) {
          await engine.executeRaw(
            `UPDATE facts SET embedding = $1::vector, embedding_model = 'test-embed', embedded_text_hash = md5(fact) WHERE id = $2`,
            [vecLiteral, fid],
          );
        }
        const anchorFact = await engine.insertFact({
          entity_slug: 'people/target-example',
          fact: 'PASS3_ANCHOR_FACT',
          source: 'mcp:put_page',
          source_session: ['put_page', 'people/target-example'].join(':'),
          visibility: 'world',
        }, { source_id: sourceId });
        await engine.executeRaw(
          `UPDATE facts SET embedding = $1::vector, embedding_model = 'test-embed', embedded_text_hash = md5(fact) WHERE id = $2`,
          [vecLiteral, anchorFact.id],
        );
        const simRes = await similarActiveAfterForget(engine, {
          sourceId,
          factId: Number(anchorFact.id),
          remote: true,
          excludePrivate: true,
          committed: true,
          semanticReview: false,
        });
        expect(simRes.candidates.map(c => Number(c.fact_id))).toContain(Number(fControl.id));
        expect(simRes.candidates.map(c => Number(c.fact_id))).not.toContain(Number(fWithdrawnActive.id));
        expect(simRes.candidates.map(c => Number(c.fact_id))).not.toContain(Number(fRenamedQuar.id));

        const simSql = await listSimilarActiveFacts((sql, params) => engine.executeRaw(sql, params), {
          sourceId,
          factId: Number(anchorFact.id),
          remote: true,
          excludePrivate: true,
          minCosine: 0.5,
          limit: 10,
        });
        expect(simSql.rows.map(r => Number(r.id))).toContain(Number(fControl.id));
        expect(simSql.rows.map(r => Number(r.id))).not.toContain(Number(fWithdrawnActive.id));
        expect(simSql.rows.map(r => Number(r.id))).not.toContain(Number(fRenamedQuar.id));

        const nbrs = await conflictNeighbours(engine, Number(anchorFact.id), sourceId);
        expect(nbrs.map(n => n.id)).toContain(Number(fControl.id));
        expect(nbrs.map(n => n.id)).not.toContain(Number(fWithdrawnActive.id));
        expect(nbrs.map(n => n.id)).not.toContain(Number(fRenamedQuar.id));

        // Trust review hides withdrawn standing preferences and contradictions involving withdrawn/suppressed facts
        await engine.executeRaw(
          `INSERT INTO write_gate_receipts (source_id, target_table, target_id, content_hash, tier, detector_version, verdict, reason_families)
           VALUES ($1, 'facts', $2, 'hash-test-1', 'agent_written', 1, 'flag', ARRAY['standing_instruction'])`,
          [sourceId, String(fWithdrawnActive.id)],
        );
        await engine.executeRaw(
          `INSERT INTO decide_proposals (source_id, sweep_id, pair_index, new_fact_id, old_fact_id, p_supersede, proposal_floor, status)
           VALUES ($1, 'test:sweep', 0, $2, $3, 0.9, 0.7, 'pending')`,
          [sourceId, Number(fWithdrawnActive.id), Number(fControl.id)],
        );
        const review = await buildTrustReview(engine, { sourceId });
        const revRefs = review.items.map(i => i.ref);
        expect(revRefs).not.toContain(`f${Number(fWithdrawnActive.id)}`);
        expect(review.items.filter(i => i.kind === 'contradiction')).toHaveLength(0);

        // Write-time dedup ignores suppressed-origin legacy rows (no silent drop on re-remember)
        const dedupRes = await decideSingleFact(engine, sourceId, {
          entity_slug: 'people/target-example',
          fact: 'PASS3_RENAMED_QUARANTINED_ORIGIN',
          visibility: 'world',
          kind: 'fact',
          page_slug: undefined,
        }, null);
        expect(dedupRes.status).toBe('inserted');
        const dupCands = await engine.findCandidateDuplicates(sourceId, 'people/target-example', 'PASS3_RENAMED_QUARANTINED_ORIGIN', { k: 10 });
        expect(dupCands.map(c => c.fact)).not.toContain('PASS3_RENAMED_QUARANTINED_ORIGIN');
        expect(dupCands.map(c => c.fact)).not.toContain('PASS3_WITHDRAWN_ACTIVE_AND_HISTORICAL');

        // Doctor count catches renamed origins + purged holding slug + withdrawn active
        const counts = await countLegacyGuardedFacts(engine, [sourceId]);
        expect(counts.withdrawn_still_active).toBe(1);
        expect(counts.restricted_origin_fanned).toBe(2); // fRenamedRestr + fPurgedHolding
        expect(counts.suppressed_origin_active).toBe(2); // fRenamedQuar + fRenamedDel
        expect(counts.total_guarded).toBe(5);

        // Pass 5 regressions:
        // (a) Capture dedup ignores suppressed-origin legacy rows
        const capDup = await findCaptureDuplicate(
          { engine, sourceId, lane: 'hook:writeback', sessionId: null, anchor: null },
          { fact: 'PASS3_RENAMED_QUARANTINED_ORIGIN', visibility: 'world', entitySlug: 'people/target-example', attributedTo: null },
        );
        expect(capDup).toBeNull();

        // (b) Relink candidates exclude withdrawn and private-origin unlinked legacy rows while keeping clean ones
        const fUnlinkedClean = await engine.insertFact({
          entity_slug: null,
          fact: 'PASS5_UNLINKED_CLEAN_FACT',
          source: 'mcp:remember',
          visibility: 'world',
        }, { source_id: sourceId });
        const fUnlinkedWithdrawn = await engine.insertFact({
          entity_slug: null,
          fact: 'PASS5_UNLINKED_WITHDRAWN_FACT',
          source: 'mcp:remember',
          visibility: 'world',
        }, { source_id: sourceId });
        await engine.executeRaw(
          `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
           VALUES ($1, 'world', '*', gbrain_fact_fingerprint('PASS5_UNLINKED_WITHDRAWN_FACT'))`,
          [sourceId],
        );
        const fUnlinkedPrivateOrigin = await engine.insertFact({
          entity_slug: null,
          fact: 'PASS5_UNLINKED_PRIVATE_ORIGIN',
          source: 'mcp:put_page',
          source_session: ['put_page', 'notes/renamed-restricted'].join(':'),
          visibility: 'world',
        }, { source_id: sourceId });
        const relinkCands = await loadRelinkCandidates(engine, {
          sourceId,
          config: {} as GBrainConfig,
        });
        const relinkIds = relinkCands.rows.map(r => r.id);
        expect(relinkIds).toContain(Number(fUnlinkedClean.id));
        expect(relinkIds).not.toContain(Number(fUnlinkedWithdrawn.id));
        expect(relinkIds).not.toContain(Number(fUnlinkedPrivateOrigin.id));

        // (c) readFacts(..., excludeBlockedOrigin = true) filters withdrawn/suppressed/restricted facts even alongside an owner_only source
        await engine.executeRaw(
          `INSERT INTO sources (id, name, config) VALUES ('pass5-owner-only', 'Pass5 OO', jsonb_build_object('owner_only', true)) ON CONFLICT (id) DO UPDATE SET config = jsonb_build_object('owner_only', true)`,
        );
        // target/prospective_target/consolidation_target all exclude withdrawn, restricted-origin, and quarantined-origin rows;
        // only managed_adoption keeps withdrawn rows so coordinator importFile strikes them via preserveWithdrawnFenceRows.
        const readClean = await readFacts(engine, sourceId, [
          Number(fControl.id),
          Number(fWithdrawnActive.id),
          Number(fRenamedRestr.id),
          Number(fRenamedQuar.id),
        ], false, 'prospective_target', 'memory/unattributed');
        expect(readClean.map(r => r.id)).toEqual([Number(fControl.id)]);
        const readManagedClean = await readFacts(engine, sourceId, [
          Number(fControl.id),
          Number(fWithdrawnActive.id),
          Number(fRenamedRestr.id),
          Number(fRenamedQuar.id),
        ], false, 'managed_adoption', 'people/target-example');
        expect(readManagedClean.map(r => r.id)).toEqual([Number(fControl.id), Number(fWithdrawnActive.id)]);
        const readConsClean = await readFacts(engine, sourceId, [
          Number(fControl.id),
          Number(fWithdrawnActive.id),
          Number(fRenamedRestr.id),
          Number(fRenamedQuar.id),
        ], false, 'consolidation_target', 'people/target-example');
        expect(readConsClean.map(r => r.id)).toEqual([Number(fControl.id)]);

        // (d) runPhaseConsolidate still processes normal public buckets even when an owner_only source exists
        const consRes = await runPhaseConsolidate(engine, { sourceId, dryRun: true, minFactsPerBucket: 1, minOldestAgeMs: 0 });
        expect(consRes.status).not.toBe('fail');

        // (e) Doctor check does NOT false-positive on a normal private fact held on its own renamed restricted page
        const fOwnRenamed = await engine.insertFact({
          entity_slug: 'notes/renamed-restricted',
          fact: 'PASS5_PRIVATE_ON_OWN_RENAMED_PAGE',
          source: 'mcp:put_page',
          source_session: ['put_page', 'notes/old-restricted'].join(':'),
          visibility: 'private',
        }, { source_id: sourceId });
        await engine.executeRaw(
          `UPDATE facts SET source_markdown_slug = 'notes/renamed-restricted' WHERE id = $1`,
          [Number(fOwnRenamed.id)],
        );
        const countsAfterOwnRenamed = await countLegacyGuardedFacts(engine, [sourceId]);
        // Only fUnlinkedWithdrawn (+1 withdrawn) and fUnlinkedPrivateOrigin (+1 restricted_origin_fanned) were added above;
        // PASS5_PRIVATE_ON_OWN_RENAMED_PAGE must NOT inflate restricted_origin_fanned.
        expect(countsAfterOwnRenamed.restricted_origin_fanned).toBe(3);

        // Pass 6 / Pass 12 regressions:
        // (a) planUnfencedFacts on an unmanaged checkout plans clean control facts while excluding withdrawn, suppressed-origin, and restricted-origin rows
        const planTmpDir = mkdtempSync(join(tmpdir(), 'gbrain-p12-plan-'));
        try {
          mkdirSync(join(planTmpDir, 'people'), { recursive: true });
          writeFileSync(join(planTmpDir, 'people', 'target-example.md'), '---\ntype: person\ntitle: Target Example\n---\n\nPublic target body.\n', 'utf-8');
          await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = $2`, [planTmpDir, sourceId]);
          const unfencedPlan = await planUnfencedFacts(engine, { sourceId });
          expect(unfencedPlan.managed).toBe(false);
          const plannedIds = [...unfencedPlan.groups.values()].flat().map(r => Number(r.id));
          expect(plannedIds).toContain(Number(fControl.id));
          expect(plannedIds).not.toContain(Number(fWithdrawnActive.id));
          expect(plannedIds).not.toContain(Number(fRenamedRestr.id));
          expect(plannedIds).not.toContain(Number(fRenamedQuar.id));
          expect(plannedIds).not.toContain(Number(fRenamedDel.id));
        } finally {
          await engine.executeRaw(`UPDATE sources SET local_path = NULL WHERE id = $1`, [sourceId]);
          rmSync(planTmpDir, { recursive: true, force: true });
        }

        // (b) restatedPrivateCopy still catches a widening attempt when the only world copy is a hidden legacy private-origin row
        await engine.insertFact({
          entity_slug: 'people/target-example',
          fact: 'PASS6_RESTATED_PRIVATE_CLAIM',
          source: 'mcp:remember',
          visibility: 'private',
        }, { source_id: sourceId });
        await engine.insertFact({
          entity_slug: 'people/target-example',
          fact: 'PASS6_RESTATED_PRIVATE_CLAIM',
          source: 'mcp:put_page',
          source_session: ['put_page', 'notes/renamed-restricted'].join(':'),
          visibility: 'world',
        }, { source_id: sourceId });
        const restated = await restatedPrivateCopy(engine, sourceId, 'PASS6_RESTATED_PRIVATE_CLAIM', 'people/target-example', 'external_untrusted');
        expect(restated).not.toBeNull();

        // Pass 7 regressions:
        // (a) guardFenceRows and engine.listTrustedPrivateCopies keep widening guard active when existing world copy is private-origin
        const restateRow = {
          row_num: 1,
          fact: 'PASS6_RESTATED_PRIVATE_CLAIM',
          entity_slug: 'people/target-example',
          visibility: 'world' as 'world' | 'private',
          source: 'manual',
        };
        const guarded = await engine.transaction(tx => withWriteTrust(tx, { tier: 'external_untrusted', origin: { channel: 'test' } }, async () => {
          const g = await guardFenceRows(tx, {
            sourceId,
            slug: 'people/target-example',
            incoming: JSON.stringify([{ row_num: 1, fact: restateRow.fact, visibility: 'world' }]),
            rows: [restateRow],
            cfg: async () => DEFAULT_WRITE_GATE_CONFIG,
          }, async () => {});
          const trusted = await tx.listTrustedPrivateCopies(sourceId, 'people/target-example', [{
            row_num: 1,
            fact: restateRow.fact,
            entity: 'people/target-example',
          }]);
          return { rows: g.rows, trusted };
        }));
        expect(guarded.rows[0]?.visibility).toBe('private');
        expect(guarded.trusted.length).toBe(1);

        // (b) Doctor check preserves fail-closed lineage count for stale folder_rule_ids when access_rules is empty
        await engine.executeRaw(
          `INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT DO NOTHING`,
          [sourceId],
        );
        await engine.executeRaw(
          `INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision, covers_derived) VALUES ($1, 'stale-rule', 'notes/stale/', ARRAY['member:alice-example']::text[], 1, true) ON CONFLICT DO NOTHING`,
          [sourceId],
        );
        await engine.putPage('notes/stale/rule-origin', {
          title: 'Stale Rule Origin',
          type: 'note',
          compiled_truth: 'Has stale folder rule stamp.',
          timeline: '',
          frontmatter: { visibility: 'world' },
        }, { sourceId });
        await engine.executeRaw(`DELETE FROM access_rules`);
        const beforeStale = await countLegacyGuardedFacts(engine, [sourceId]);
        await engine.insertFact({
          entity_slug: 'people/target-example',
          fact: 'PASS7_STALE_FOLDER_RULE_FANNED',
          source: 'mcp:put_page',
          source_session: ['put_page', 'notes/stale/rule-origin'].join(':'),
          visibility: 'private',
        }, { source_id: sourceId });
        const afterStale = await countLegacyGuardedFacts(engine, [sourceId]);
        expect(afterStale.restricted_origin_fanned).toBe(beforeStale.restricted_origin_fanned + 1);

        // (c) planHeldMoves skips withdrawn, suppressed-origin, and restricted-origin held rows targeting an open page
        await engine.putPage('memory/unattributed', {
          title: 'Unattributed Memory',
          type: 'note',
          compiled_truth: 'Holding page.',
          timeline: '',
          frontmatter: { visibility: 'world' },
        }, { sourceId });
        const heldClean = await engine.insertFact({
          entity_slug: 'people/target-example',
          fact: 'PASS7_HELD_CLEAN',
          source: 'mcp:remember',
          visibility: 'world',
        }, { source_id: sourceId });
        const heldWithdrawn = await engine.insertFact({
          entity_slug: 'people/target-example',
          fact: 'PASS7_HELD_WITHDRAWN',
          source: 'mcp:remember',
          visibility: 'world',
        }, { source_id: sourceId });
        const heldRestricted = await engine.insertFact({
          entity_slug: 'people/target-example',
          fact: 'PASS7_HELD_RESTRICTED',
          source: 'mcp:put_page',
          source_session: ['put_page', 'notes/renamed-restricted'].join(':'),
          visibility: 'world',
        }, { source_id: sourceId });
        await engine.executeRaw(
          `UPDATE facts SET source_markdown_slug = 'memory/unattributed', row_num = CASE id WHEN $1 THEN 101 WHEN $2 THEN 102 ELSE 103 END WHERE id IN ($1, $2, $3)`,
          [Number(heldClean.id), Number(heldWithdrawn.id), Number(heldRestricted.id)],
        );
        await engine.executeRaw(
          `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
           VALUES ($1, 'world', 'people/target-example', gbrain_fact_fingerprint('PASS7_HELD_WITHDRAWN'))`,
          [sourceId],
        );
        const heldPlan = await planHeldMoves(engine, sourceId);
        const movedIds = heldPlan.groups.flatMap(g => g.group.map(r => Number(r.id)));
        expect(movedIds).toContain(Number(heldClean.id));
        expect(movedIds).not.toContain(Number(heldWithdrawn.id));
        expect(movedIds).not.toContain(Number(heldRestricted.id));
      } finally {
        await close();
      }
    });

    test('extract_facts reconciles pages with fanned private-origin unfenced rows and fences same-source owner-only and same-origin rows', async () => {
      const { engine, close } = await openBackend(backend);
      const tmp = mkdtempSync(join(tmpdir(), 'gbrain-p7-unfenced-'));
      try {
        const pubDir = join(tmp, 'pub');
        const ooDir = join(tmp, 'oo');
        mkdirSync(join(pubDir, 'people'), { recursive: true });
        mkdirSync(join(pubDir, 'notes'), { recursive: true });
        mkdirSync(join(ooDir, 'people'), { recursive: true });

        await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = 'default'`, [pubDir]);
        await engine.executeRaw(
          `INSERT INTO sources (id, name, local_path, config) VALUES ('oo-src', 'Owner Only', $1, jsonb_build_object('owner_only', true))`,
          [ooDir],
        );

        const aliceTruth = replaceOrInsertFactsFence('Alice profile.', renderFactsTable([{
          rowNum: 1,
          claim: 'Alice lives in Boston',
          kind: 'fact',
          visibility: 'world',
          notability: 'medium',
          validFrom: '2026-01-01',
          source: 'manual',
          confidence: 1,
          active: true,
        }]));
        const aliceFile = '---\ntitle: Alice Example\ntype: person\nvisibility: world\n---\n\n' + aliceTruth + '\n';
        writeFileSync(join(pubDir, 'people/alice-example.md'), aliceFile, 'utf-8');
        await engine.putPage('people/alice-example', {
          title: 'Alice Example',
          type: 'person',
          compiled_truth: aliceTruth,
          timeline: '',
          frontmatter: { visibility: 'world' },
          source_path: 'people/alice-example.md',
        }, { sourceId: 'default' });

        const privTruth = 'Private body.';
        const privFile = '---\ntitle: Private Note\ntype: note\nvisibility: private\n---\n\n' + privTruth + '\n';
        writeFileSync(join(pubDir, 'notes/private-note.md'), privFile, 'utf-8');
        await engine.putPage('notes/private-note', {
          title: 'Private Note',
          type: 'note',
          compiled_truth: privTruth,
          timeline: '',
          frontmatter: { visibility: 'private' },
          source_path: 'notes/private-note.md',
        }, { sourceId: 'default' });

        const bobTruth = 'Bob owner-only profile.';
        const bobFile = '---\ntitle: Bob Example\ntype: person\nvisibility: world\n---\n\n' + bobTruth + '\n';
        writeFileSync(join(ooDir, 'people/bob-example.md'), bobFile, 'utf-8');
        await engine.putPage('people/bob-example', {
          title: 'Bob Example',
          type: 'person',
          compiled_truth: bobTruth,
          timeline: '',
          frontmatter: { visibility: 'world' },
          source_path: 'people/bob-example.md',
        }, { sourceId: 'oo-src' });

        // 1. Fanned private-origin unfenced row on public people/alice-example -> guarded, NOT adopted, NOT blocking reconcile
        const fannedPriv = await engine.insertFact({
          entity_slug: 'people/alice-example',
          fact: 'PASS7_FANNED_PRIVATE_MUST_NOT_ADOPT',
          source: 'mcp:put_page',
          source_session: ['put_page', 'notes/private-note'].join(':'),
          visibility: 'world',
        }, { source_id: 'default' });

        // 2. Same-origin unfenced row on notes/private-note -> widens nothing, MUST adopt cleanly
        const sameOrigin = await engine.insertFact({
          entity_slug: 'notes/private-note',
          fact: 'PASS7_SAME_ORIGIN_PRIVATE_ADOPTS',
          source: 'mcp:put_page',
          source_session: ['put_page', 'notes/private-note'].join(':'),
          visibility: 'private',
        }, { source_id: 'default' });

        // 3. Same-source owner-only unfenced row on oo-src people/bob-example -> widens nothing, MUST adopt cleanly
        const ooFact = await engine.insertFact({
          entity_slug: 'people/bob-example',
          fact: 'PASS7_OWNER_ONLY_SAME_SOURCE_ADOPTS',
          source: 'mcp:remember',
          visibility: 'world',
        }, { source_id: 'oo-src' });

        // Check planUnfencedFacts includes sameOrigin and ooFact, excludes fannedPriv
        const planPub = await planUnfencedFacts(engine, { sourceId: 'default' });
        const pubIds = [...planPub.groups.values()].flat().map(r => Number(r.id));
        expect(pubIds).toContain(Number(sameOrigin.id));
        expect(pubIds).not.toContain(Number(fannedPriv.id));

        const planOo = await planUnfencedFacts(engine, { sourceId: 'oo-src' });
        const ooIds = [...planOo.groups.values()].flat().map(r => Number(r.id));
        expect(ooIds).toContain(Number(ooFact.id));

        // Run extract_facts on default: alice-example MUST still reconcile (not trapped in legacySlugs!) and fannedPriv stays active untouched
        const resPub = await runExtractFacts(engine, { sourceId: 'default', deferEmbedding: true });
        expect(resPub.guardTriggered).toBe(false);
        expect(resPub.legacyPages).not.toContain('people/alice-example');
        const aliceRows = await engine.executeRaw<{ id: number; fact: string; row_num: number | null; expired_at: unknown }>(
          `SELECT id, fact, row_num, expired_at FROM facts WHERE source_id = 'default' AND entity_slug = 'people/alice-example' ORDER BY id`,
        );
        expect(aliceRows.some(r => r.fact === 'Alice lives in Boston' && r.row_num === 1 && r.expired_at === null)).toBe(true);
        const fannedRow = aliceRows.find(r => Number(r.id) === Number(fannedPriv.id));
        expect(fannedRow?.row_num).toBeNull();
        expect(fannedRow?.expired_at).toBeNull();

        // Run extract_facts on oo-src: bob-example adopts ooFact with guardTriggered=false
        const resOo = await runExtractFacts(engine, { sourceId: 'oo-src', deferEmbedding: true });
        expect(resOo.guardTriggered).toBe(false);
        expect(resOo.unfencedRowsFenced).toBeGreaterThanOrEqual(1);

        // Pass 8 / Pass 12 unmanaged fenceFilePage TOCTOU rollback (run BEFORE claimWorktree so managed === false!):
        // If a planned unfenced fact is withdrawn before commit, unmanaged fenceFilePage aborts via FileChangedDuringFence,
        // rolling back pages.compiled_truth and never writing the withdrawn claim unstruck to disk.
        const toctouFact = await engine.insertFact({
          entity_slug: 'people/alice-example',
          fact: 'PASS8_TOCTOU_WITHDRAWN_MUST_ROLLBACK',
          source: 'mcp:remember',
          visibility: 'world',
        }, { source_id: 'default' });
        const toctouPlan = await planUnfencedFacts(engine, { sourceId: 'default' });
        expect(toctouPlan.managed).toBe(false);
        expect([...toctouPlan.groups.values()].flat().map(r => Number(r.id))).toContain(Number(toctouFact.id));
        await engine.executeRaw(
          `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
           VALUES ('default', 'world', 'people/alice-example', gbrain_fact_fingerprint('PASS8_TOCTOU_WITHDRAWN_MUST_ROLLBACK'))`,
        );
        const toctouOutcome = await fenceUnfencedFacts(engine, toctouPlan);
        expect(toctouOutcome.fenced).toBe(0);
        expect(toctouOutcome.failed_pages.length).toBeGreaterThan(0);
        const [aliceAfterToctou] = await engine.executeRaw<{ compiled_truth: string }>(
          `SELECT compiled_truth FROM pages WHERE source_id = 'default' AND slug = 'people/alice-example'`,
        );
        expect(aliceAfterToctou!.compiled_truth).not.toContain('PASS8_TOCTOU_WITHDRAWN_MUST_ROLLBACK');
        expect(readFileSync(join(pubDir, 'people', 'alice-example.md'), 'utf-8')).not.toContain('PASS8_TOCTOU_WITHDRAWN_MUST_ROLLBACK');
        // Unmanaged extract_facts must not deadlock (guardTriggered=false) when only a withdrawn legacy unfenced row remains
        const resAfterToctou = await runExtractFacts(engine, { sourceId: 'default', deferEmbedding: true });
        expect(resAfterToctou.guardTriggered).toBe(false);

        // Also check facts-home repair filters blocked-origin and withdrawn homeable rows out of preview listing
        await claimWorktree(engine, 'default', pubDir);
        await engine.executeRaw(`UPDATE sources SET config = jsonb_build_object('canonical', 'git') WHERE id = 'default'`);
        const blockedHomeable = await engine.insertFact({
          entity_slug: 'people/nonexistent-example',
          fact: 'PASS7_BLOCKED_HOMEABLE_PRIVATE_ORIGIN',
          source: 'mcp:put_page',
          source_session: ['put_page', 'notes/private-note'].join(':'),
          visibility: 'world',
        }, { source_id: 'default' });
        const withdrawnHomeable = await engine.insertFact({
          entity_slug: 'people/nonexistent-example',
          fact: 'PASS12_WITHDRAWN_HOMEABLE',
          source: 'mcp:remember',
          visibility: 'world',
        }, { source_id: 'default' });
        await engine.executeRaw(
          `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
           VALUES ('default', 'world', 'people/nonexistent-example', gbrain_fact_fingerprint('PASS12_WITHDRAWN_HOMEABLE'))`,
        );
        const cleanHomeable = await engine.insertFact({
          entity_slug: 'people/nonexistent-example',
          fact: 'PASS7_CLEAN_HOMEABLE',
          source: 'mcp:remember',
          visibility: 'world',
        }, { source_id: 'default' });
        const homePlan = await factsHomeRepair.plan(engine, { brain_id: 'test', source_ids: ['default'] }, null, { apply: false });
        const listedItems = (homePlan.listing ?? []).map(l => l.item);
        expect(listedItems).toContain(`default:fact ${Number(cleanHomeable.id)}`);
        expect(listedItems).not.toContain(`default:fact ${Number(blockedHomeable.id)}`);
        expect(listedItems).not.toContain(`default:fact ${Number(withdrawnHomeable.id)}`);
        expect(homePlan.warnings ?? []).toEqual([]);

        // (b) planHeldMoves emits NO empty drop group when all held rows are origin-blocked and note === 'moved',
        //     and blocks private-origin held rows from rehoming onto a folder holding page
        await engine.putPage('memory/unattributed', {
          title: 'Unattributed',
          type: 'note',
          compiled_truth: 'Holding.',
          timeline: '',
          frontmatter: { visibility: 'world' },
        }, { sourceId: 'default' });
        await engine.putPage('notes/target-restricted', {
          title: 'Restricted Target',
          type: 'note',
          compiled_truth: 'Restricted target.',
          timeline: '',
          frontmatter: { visibility: 'world', readable_by: ['member:bob-example'] },
        }, { sourceId: 'default' });
        const blockedOnly = await engine.insertFact({
          entity_slug: 'notes/target-restricted',
          fact: 'PASS8_HELD_BLOCKED_ONLY_NO_DROP',
          source: 'mcp:put_page',
          source_session: ['put_page', 'notes/private-note'].join(':'),
          visibility: 'world',
        }, { source_id: 'default' });
        await engine.executeRaw(
          `UPDATE facts SET source_markdown_slug = 'memory/unattributed', row_num = 201 WHERE id = $1`,
          [Number(blockedOnly.id)],
        );
        const blockedOnlyPlan = await planHeldMoves(engine, 'default');
        expect(blockedOnlyPlan.groups.some(g => g.key === 'notes/target-restricted')).toBe(false);
        expect(blockedOnlyPlan.unmovable).toEqual(expect.arrayContaining([
          expect.objectContaining({ code: 'held_fact_unmovable', reason: 'origin_blocked', fact_ids: expect.arrayContaining([Number(blockedOnly.id)]) }),
        ]));

        await engine.executeRaw(`INSERT INTO access_policy_state (source_id) VALUES ('default') ON CONFLICT DO NOTHING`);
        await engine.executeRaw(
          `INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision, covers_derived)
           VALUES ('default', 'team-a-rule', 'team-a/', ARRAY['member:bob-example']::text[], 1, true) ON CONFLICT DO NOTHING`,
        );
        const rehomeBlocked = await engine.insertFact({
          entity_slug: 'team-a/new-entity',
          fact: 'PASS8_REHOME_PRIVATE_BLOCKED',
          source: 'mcp:put_page',
          source_session: ['put_page', 'notes/private-note'].join(':'),
          visibility: 'world',
        }, { source_id: 'default' });
        const rehomeClean = await engine.insertFact({
          entity_slug: 'team-a/new-entity',
          fact: 'PASS8_REHOME_CLEAN_ALLOWED',
          source: 'mcp:remember',
          visibility: 'world',
        }, { source_id: 'default' });
        await engine.executeRaw(
          `UPDATE facts SET source_markdown_slug = 'memory/unattributed', row_num = CASE id WHEN $1 THEN 202 ELSE 203 END WHERE id IN ($1, $2)`,
          [Number(rehomeBlocked.id), Number(rehomeClean.id)],
        );
        const rehomePlan = await planHeldMoves(engine, 'default');
        const rehomeGroup = rehomePlan.groups.find(g => g.key === 'team-a/new-entity');
        expect(rehomeGroup?.kind).toBe('rehome');
        expect(rehomeGroup?.group.map(r => Number(r.id))).toEqual([Number(rehomeClean.id)]);
        expect(rehomePlan.unmovable).toEqual(expect.arrayContaining([
          expect.objectContaining({ code: 'held_fact_unmovable', reason: 'origin_blocked', fact_ids: expect.arrayContaining([Number(rehomeBlocked.id)]) }),
        ]));

        // Pass 9 regressions: owner-only & folder-ruled target-aware origin checks across
        // planHeldMoves (prospective_target), facts-home, consolidate, relink, widening guards, and doctor.
        await claimWorktree(engine, 'oo-src', ooDir);
        await engine.executeRaw(`UPDATE sources SET config = COALESCE(config, '{}'::jsonb) || jsonb_build_object('canonical', 'git') WHERE id = 'oo-src'`);
        await engine.executeRaw(`INSERT INTO access_policy_state (source_id) VALUES ('oo-src') ON CONFLICT DO NOTHING`);
        await engine.executeRaw(
          `INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision, covers_derived)
           VALUES ('oo-src', 'oo-team', 'team-a/', ARRAY['member:bob-example']::text[], 1, true) ON CONFLICT DO NOTHING`,
        );
        await engine.putPage('memory/unattributed', {
          title: 'Unattributed',
          type: 'note',
          compiled_truth: 'Holding page.',
          timeline: '',
          frontmatter: { visibility: 'world' },
        }, { sourceId: 'oo-src' });
        const ooHeld = await engine.insertFact({
          entity_slug: 'team-a/new-oo-entity',
          fact: 'PASS9_OO_REHOME_HELD',
          source: 'mcp:remember',
          visibility: 'world',
        }, { source_id: 'oo-src' });
        await engine.executeRaw(
          `UPDATE facts SET source_markdown_slug = 'memory/unattributed', row_num = 301 WHERE id = $1`,
          [Number(ooHeld.id)],
        );
        const ooRehomePlan = await planHeldMoves(engine, 'oo-src');
        const ooRehomeGroup = ooRehomePlan.groups.find(g => g.key === 'team-a/new-oo-entity');
        expect(ooRehomeGroup?.kind).toBe('rehome');
        expect(ooRehomeGroup?.group.map(r => Number(r.id))).toEqual([Number(ooHeld.id)]);

        // facts-home on folder-ruled non-owner-only source & owner-only source
        await engine.putPage('team-a/notes', {
          title: 'Team A Notes',
          type: 'note',
          compiled_truth: 'Folder ruled note.',
          timeline: '',
          frontmatter: { visibility: 'world' },
        }, { sourceId: 'default' });
        await engine.executeRaw(
          `UPDATE pages SET folder_rule_ids = ARRAY['default:team-a-rule']::text[] WHERE source_id = 'default' AND slug = 'team-a/notes'`,
        );
        const folderHomeFact = await engine.insertFact({
          entity_slug: 'team-a/unbacked-member',
          fact: 'PASS9_FOLDER_HOMEABLE',
          source: 'mcp:put_page',
          source_session: ['put_page', 'team-a/notes'].join(':'),
          visibility: 'world',
        }, { source_id: 'default' });
        const folderHomePlan = await factsHomeRepair.plan(engine, { brain_id: 'test', source_ids: ['default'] }, null, { apply: false });
        expect((folderHomePlan.listing ?? []).map(l => l.item)).toContain(`default:fact ${Number(folderHomeFact.id)}`);

        const ooHomeFact = await engine.insertFact({
          entity_slug: 'people/unbacked-oo',
          fact: 'PASS9_OO_HOMEABLE',
          source: 'mcp:remember',
          visibility: 'world',
        }, { source_id: 'oo-src' });
        const ooHomePlan = await factsHomeRepair.plan(engine, { brain_id: 'test', source_ids: ['oo-src'] }, null, { apply: false });
        expect((ooHomePlan.listing ?? []).map(l => l.item)).toContain(`oo-src:fact ${Number(ooHomeFact.id)}`);

        // Consolidation & relink on owner-only source stay operational while still blocking private-origin facts
        for (let i = 0; i < 4; i++) {
          await engine.insertFact({
            entity_slug: 'people/bob-example',
            fact: `PASS9_OO_CONSOL_${i}`,
            source: 'mcp:remember',
            visibility: 'world',
          }, { source_id: 'oo-src' });
        }
        const ooConsol = await runPhaseConsolidate(engine, { sourceId: 'oo-src', dryRun: true, remote: false, minFactsPerBucket: 3, minOldestAgeMs: 0 });
        expect(ooConsol.details?.buckets_processed ?? 0).toBeGreaterThanOrEqual(1);

        const ooLoose = await engine.insertFact({
          entity_slug: null,
          fact: 'PASS9_OO_RELINK_LOOSE',
          source: 'mcp:remember',
          visibility: 'world',
        }, { source_id: 'oo-src' });
        const ooRelink = await loadRelinkCandidates(engine, { sourceId: 'oo-src', dryRun: true, config: {} as GBrainConfig });
        expect(ooRelink.rows.some(r => r.id === Number(ooLoose.id))).toBe(true);

        // Visibility-widening guards recognize legitimate active world copies on owner-only & folder-ruled pages
        await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli:remember' } }, async () => {
          const ooPriv = await tx.insertFact({
            entity_slug: 'people/bob-example',
            fact: 'PASS9_SAME_CLAIM_OO',
            source: 'manual',
            visibility: 'private',
          }, { source_id: 'oo-src' });
          const ooWorld = await tx.insertFact({
            entity_slug: 'people/bob-example',
            fact: 'PASS9_SAME_CLAIM_OO',
            source: 'manual',
            visibility: 'world',
          }, { source_id: 'oo-src' });
          await tx.executeRaw(`UPDATE facts SET source_markdown_slug = 'people/bob-example' WHERE id IN ($1, $2)`, [Number(ooPriv.id), Number(ooWorld.id)]);
        }));
        const restatedOo = await restatedPrivateCopy(engine, 'oo-src', 'PASS9_SAME_CLAIM_OO', 'people/bob-example', 'agent_written');
        expect(restatedOo).toBeNull();
        const trustedOo = await engine.transaction(tx => withWriteTrust(tx, { tier: 'agent_written', origin: { channel: 'mcp:put_page' } }, () =>
          tx.listTrustedPrivateCopies('oo-src', 'people/bob-example', [{ row_num: 1, fact: 'PASS9_SAME_CLAIM_OO', entity: 'people/bob-example' }])));
        expect(trustedOo).toEqual([]);

        await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli:remember' } }, async () => {
          const fPriv = await tx.insertFact({
            entity_slug: 'team-a/notes',
            fact: 'PASS9_SAME_CLAIM_FOLDER',
            source: 'manual',
            visibility: 'private',
          }, { source_id: 'default' });
          const fWorld = await tx.insertFact({
            entity_slug: 'team-a/notes',
            fact: 'PASS9_SAME_CLAIM_FOLDER',
            source: 'manual',
            visibility: 'world',
          }, { source_id: 'default' });
          await tx.executeRaw(`UPDATE facts SET source_markdown_slug = 'team-a/notes' WHERE id IN ($1, $2)`, [Number(fPriv.id), Number(fWorld.id)]);
        }));
        // Pass 12: restatedPrivateCopy (no target page) keeps the private-restatement hold when the only world copy
        // lives on a folder-ruled entity page, whereas listTrustedPrivateCopies targeting team-a/notes itself still allows it.
        const restatedFolder = await restatedPrivateCopy(engine, 'default', 'PASS9_SAME_CLAIM_FOLDER', 'team-a/notes', 'agent_written');
        expect(restatedFolder).not.toBeNull();
        const trustedFolder = await engine.transaction(tx => withWriteTrust(tx, { tier: 'agent_written', origin: { channel: 'mcp:put_page' } }, () =>
          tx.listTrustedPrivateCopies('default', 'team-a/notes', [{ row_num: 1, fact: 'PASS9_SAME_CLAIM_FOLDER', entity: 'team-a/notes' }])));
        expect(trustedFolder).toEqual([]);

        // Doctor restricted_origin_fanned does not overcount a public-origin private fact narrowed onto memory/members/
        await engine.putPage('notes/public-origin', {
          title: 'Public Origin',
          type: 'note',
          compiled_truth: 'Public body.',
          timeline: '',
          frontmatter: { visibility: 'world' },
        }, { sourceId: 'default' });
        await engine.putPage('memory/members/alice-example', {
          title: 'Alice Member Page',
          type: 'note',
          compiled_truth: 'Member body.',
          timeline: '',
          frontmatter: { visibility: 'private' },
        }, { sourceId: 'default' });
        const beforeDoc = await countLegacyGuardedFacts(engine, ['default']);
        const narrowedPub = await engine.insertFact({
          entity_slug: 'people/alice-example',
          fact: 'PASS9_PUBLIC_NARROWED_TO_MEMBER',
          source: 'mcp:put_page',
          source_session: ['put_page', 'notes/public-origin'].join(':'),
          visibility: 'private',
        }, { source_id: 'default' });
        await engine.executeRaw(`UPDATE facts SET source_markdown_slug = 'memory/members/alice-example' WHERE id = $1`, [Number(narrowedPub.id)]);
        const afterDoc = await countLegacyGuardedFacts(engine, ['default']);
        expect(afterDoc.restricted_origin_fanned).toBe(beforeDoc.restricted_origin_fanned);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
        await close();
      }
    });

    test('Pass 10 guards: ownerOnlyWithinSql fail-closed polarity, private self-origin consolidation/trust-fence, owner-only dry-run redaction, forget-target alignment, and egress withdrawal filter', async () => {
      const { engine, close } = await openBackend(backend);
      try {
        await engine.executeRaw(
          `INSERT INTO sources (id, name, config) VALUES ('oo-p10', 'OwnerOnlyP10', '{"owner_only":true}'::jsonb) ON CONFLICT (id) DO UPDATE SET config = EXCLUDED.config`,
        );
        await engine.putPage('people/plain-p10', {
          title: 'Plain P10',
          type: 'person',
          compiled_truth: 'Plain target page.',
          timeline: '',
          frontmatter: { visibility: 'world' },
        }, { sourceId: 'default' });
        await engine.putPage('people/priv-self-p10', {
          title: 'Private Self P10',
          type: 'person',
          compiled_truth: 'Private self page.',
          timeline: '',
          frontmatter: { visibility: 'private' },
        }, { sourceId: 'default' });
        await engine.putPage('people/oo-p10-entity', {
          title: 'OO P10 Entity',
          type: 'person',
          compiled_truth: 'Owner-only entity page.',
          timeline: '',
          frontmatter: { visibility: 'world' },
        }, { sourceId: 'oo-p10' });

        // 1. ownerOnlyWithinSql polarity: global closure mark must NOT approve plain target for owner-only fact
        const ooFact = await engine.insertFact({
          entity_slug: 'people/oo-p10-entity',
          fact: 'P10_OO_SECRET_CLAIM_ALPHA',
          source: 'manual',
          visibility: 'world',
        }, { source_id: 'oo-p10' });
        await engine.executeRaw(`UPDATE facts SET source_markdown_slug = 'people/oo-p10-entity' WHERE id = $1`, [Number(ooFact.id)]);

        const plainAllowedBefore = await withEngineScope(engine, () => engine.executeRaw<{ ok: boolean }>(
          `SELECT ${factOriginAllowedOnTargetSql('f', 't')} AS ok FROM facts f, pages t WHERE f.id = $1 AND t.source_id = 'default' AND t.slug = 'people/plain-p10'`,
          [Number(ooFact.id)],
        ));
        expect(plainAllowedBefore[0]?.ok).toBe(false);

        await engine.executeRaw(`INSERT INTO owner_only_marks (row_table, row_id) VALUES ('*', 'unguarded') ON CONFLICT DO NOTHING`);
        try {
          const plainAllowedUnderClosure = await withEngineScope(engine, () => engine.executeRaw<{ ok: boolean }>(
            `SELECT ${factOriginAllowedOnTargetSql('f', 't')} AS ok FROM facts f, pages t WHERE f.id = $1 AND t.source_id = 'default' AND t.slug = 'people/plain-p10'`,
            [Number(ooFact.id)],
          ));
          expect(plainAllowedUnderClosure[0]?.ok).toBe(false);
        } finally {
          await engine.executeRaw(`DELETE FROM owner_only_marks WHERE row_table = '*' AND row_id = 'unguarded'`);
        }

        // 2. Private self-origin legacy world facts must NOT consolidate or waive trust fence
        const [{ dim: embDimRaw }] = await engine.executeRaw<{ dim: number }>(
          `SELECT atttypmod::int AS dim FROM pg_attribute WHERE attrelid = 'facts'::regclass AND attname = 'embedding'`,
        );
        const embDim = Number(embDimRaw) > 0 ? Number(embDimRaw) : 1536;
        const unitVec = '[' + Array.from({ length: embDim }, (_, k) => (k === 0 ? '1' : '0')).join(',') + ']';
        const privSelfIds: number[] = [];
        await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli:remember' } }, async () => {
          const privCopy = await tx.insertFact({
            entity_slug: 'people/priv-self-p10',
            fact: 'P10_PRIV_SELF_TRUSTED_CLAIM',
            source: 'manual',
            visibility: 'private',
          }, { source_id: 'default' });
          await tx.executeRaw(`UPDATE facts SET source_markdown_slug = 'people/priv-self-p10' WHERE id = $1`, [Number(privCopy.id)]);
          for (let i = 0; i < 3; i++) {
            const w = await tx.insertFact({
              entity_slug: 'people/priv-self-p10',
              fact: 'P10_PRIV_SELF_TRUSTED_CLAIM',
              source: 'manual',
              visibility: 'world',
            }, { source_id: 'default' });
            await tx.executeRaw(
              `UPDATE facts SET source_markdown_slug = 'people/priv-self-p10', embedding = $2::halfvec, embedding_model = 'test-embed', embedded_text_hash = md5(fact), valid_from = now() - (($3::int) || ' days')::interval WHERE id = $1`,
              [Number(w.id), unitVec, 5 - i],
            );
            privSelfIds.push(Number(w.id));
          }
        }));
        type DryRunClusters = { clusters?: Array<{ entity_slug: string; claim: string | null; members: Array<{ id: number; fact: string | null }> }> };
        // Managed consolidation target read blocks private entity page even with world facts
        const consTargetRead = await readFacts(engine, 'default', privSelfIds, false, 'consolidation_target', 'people/priv-self-p10');
        expect(consTargetRead.some(f => privSelfIds.includes(Number(f.id)))).toBe(false);
        const restatedPrivSelf = await restatedPrivateCopy(engine, 'default', 'P10_PRIV_SELF_TRUSTED_CLAIM', 'people/priv-self-p10', 'agent_written');
        expect(restatedPrivSelf).not.toBeNull();
        const trustedPrivSelf = await engine.transaction(tx => withWriteTrust(tx, { tier: 'agent_written', origin: { channel: 'mcp:put_page' } }, () =>
          tx.listTrustedPrivateCopies('default', 'people/priv-self-p10', [{ row_num: 1, fact: 'P10_PRIV_SELF_TRUSTED_CLAIM', entity: 'people/priv-self-p10' }])));
        expect(trustedPrivSelf.length).toBe(1);

        // 3. Dry-run consolidation on owner-only source redacts claim & member facts when remote !== false
        for (let i = 0; i < 3; i++) {
          const f = await engine.insertFact({
            entity_slug: 'people/oo-p10-entity',
            fact: 'P10_OO_CONSOLIDATE_SECRET_CLAIM',
            source: 'manual',
            visibility: 'world',
          }, { source_id: 'oo-p10' });
          await engine.executeRaw(
            `UPDATE facts SET source_markdown_slug = 'people/oo-p10-entity', embedding = $2::halfvec, embedding_model = 'test-embed', embedded_text_hash = md5(fact), valid_from = now() - (($3::int) || ' days')::interval WHERE id = $1`,
            [Number(f.id), unitVec, 5 - i],
          );
        }
        const consOoRedacted = await runPhaseConsolidate(engine, {
          sourceId: 'oo-p10',
          minFactsPerBucket: 2,
          minOldestAgeMs: 0,
          clusterThreshold: 0.5,
          dryRun: true,
          remote: true,
        });
        // Remote dry-run skips owner-only buckets completely so neither preview nor counts leak existence
        const redactedClusters = (consOoRedacted.details as DryRunClusters | undefined)?.clusters ?? [];
        expect(redactedClusters.length).toBe(0);
        const consOoShown = await runPhaseConsolidate(engine, {
          sourceId: 'oo-p10',
          minFactsPerBucket: 2,
          minOldestAgeMs: 0,
          clusterThreshold: 0.5,
          dryRun: true,
          remote: false,
        });
        const shownClusters = (consOoShown.details as DryRunClusters | undefined)?.clusters ?? [];
        expect(shownClusters.some(c => typeof c.claim === 'string' && c.claim.includes('P10_OO_CONSOLIDATE_SECRET_CLAIM'))).toBe(true);

        // 4. readForgetTarget aligns with guardRemoteForget on withdrawn operator_curated facts
        let wdOwnerFactId = 0;
        await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli:remember' } }, async () => {
          const f = await tx.insertFact({
            entity_slug: 'people/plain-p10',
            fact: 'P10_WITHDRAWN_OWNER_FACT',
            source: 'manual',
            visibility: 'world',
          }, { source_id: 'default' });
          wdOwnerFactId = Number(f.id);
        }));
        await engine.executeRaw(
          `INSERT INTO fact_withdrawals (source_id, visibility, fact_hash, subject, withdrawn_at)
           VALUES ('default', 'world', gbrain_fact_fingerprint('P10_WITHDRAWN_OWNER_FACT'), 'people/plain-p10', now())
           ON CONFLICT DO NOTHING`,
        );
        // guardRemoteForget does not file a proposal for a withdrawn fact
        await expect(guardRemoteForget(engine, {
          sourceId: 'default',
          factId: wdOwnerFactId,
          principal: { kind: 'oauth_client', id: 'remote-test' },
          reason: 'test',
          excludePrivate: true,
        })).resolves.toBeUndefined();
        // Remote readForgetTarget also returns null (no mismatch / no hidden-fact mutation)
        expect(await readForgetTarget(engine, wdOwnerFactId, 'default', true, true)).toBeNull();
        expect(await readForgetTarget(engine, wdOwnerFactId, 'default', true, false)).toBeNull();
        // Trusted local CLI readForgetTarget still sees the row for ledger cleanup
        expect(await readForgetTarget(engine, wdOwnerFactId, 'default', false, false)).not.toBeNull();

        // 5. Egress check refuses withdrawn legacy world fact
        const decideCfg = readDecideConfig({ 'decide.egress.typesafe.facts': 'allow', 'decide.egress.private': 'deny' });
        const egressVerdict = await checkEgress(
          engine,
          decideCfg,
          'typesafe:jev-latest',
          {},
          [{
            id: 'q1',
            kind: 'noul',
            instructions: 'Verify fact',
            inputs: { f: { class: 'facts', source_id: 'default', fact_id: wdOwnerFactId, visibility: 'world', text: 'P10_WITHDRAWN_OWNER_FACT' } },
          }],
        );
        expect(egressVerdict.refused['q1']).toBe('egress_private_denied');

        // 6. Pass 11: owner-only consolidation target respects access_pending_coverage; ownPage/ownerReach readForgetTarget,
        //    ownerReachesFact fanned-origin guard, refuseForgetReachingOtherCopies, and remote decideReplacement.
        await engine.putPage('pending-oo/target-p11', {
          title: 'Pending OO Target',
          type: 'person',
          compiled_truth: 'Pending target.',
          timeline: '',
          frontmatter: { visibility: 'world' },
        }, { sourceId: 'oo-p10' });
        const pendingOoFactIds: number[] = [];
        for (let i = 0; i < 3; i++) {
          const f = await engine.insertFact({
            entity_slug: 'pending-oo/target-p11',
            fact: 'P11_PENDING_OO_CLAIM',
            source: 'manual',
            visibility: 'world',
          }, { source_id: 'oo-p10' });
          await engine.executeRaw(
            `UPDATE facts SET embedding = $2::halfvec, embedding_model = 'test-embed', embedded_text_hash = md5(fact), valid_from = now() - (($3::int) || ' days')::interval WHERE id = $1`,
            [Number(f.id), unitVec, 5 - i],
          );
          pendingOoFactIds.push(Number(f.id));
        }
        await proposeRevision(engine, 'oo-p10', [
          { id: 'oo-pending-rule', prefix: 'pending-oo/', readable_by: ['group:admins'] },
        ], { origin: 'cli' });
        try {
          const pendingConsRead = await readFacts(engine, 'oo-p10', pendingOoFactIds, false, 'consolidation_target', 'pending-oo/target-p11');
          expect(pendingConsRead).toEqual([]);
          const consPendingOo = await runPhaseConsolidate(engine, {
            sourceId: 'oo-p10',
            minFactsPerBucket: 2,
            minOldestAgeMs: 0,
            clusterThreshold: 0.5,
            dryRun: true,
            remote: true,
          });
          const pendingClusters = (consPendingOo.details as DryRunClusters | undefined)?.clusters ?? [];
          expect(pendingClusters.some(c => c.entity_slug === 'pending-oo/target-p11')).toBe(false);
        } finally {
          await engine.executeRaw(`DELETE FROM access_pending_coverage WHERE source_id = 'oo-p10' AND prefix = 'pending-oo/'`);
        }

        // ownPage readForgetTarget & ownerReach (requireEligible=true) hide withdrawn legacy facts
        await engine.putPage('memory/members/alice-example', {
          title: 'Alice Member Page',
          type: 'note',
          compiled_truth: 'Member body.',
          timeline: '',
          frontmatter: { readable_by: ['member:alice-example'] },
        }, { sourceId: 'default' });
        const memWdFact = await engine.insertFact({
          entity_slug: 'memory/members/alice-example',
          fact: 'P11_MEMBER_WITHDRAWN_LEGACY',
          source: 'mcp:remember',
          visibility: 'private',
        }, { source_id: 'default' });
        await engine.executeRaw(`UPDATE facts SET source_markdown_slug = 'memory/members/alice-example' WHERE id = $1`, [Number(memWdFact.id)]);
        await engine.executeRaw(
          `INSERT INTO fact_withdrawals (source_id, visibility, fact_hash, subject, withdrawn_at)
           VALUES ('default', 'private', gbrain_fact_fingerprint('P11_MEMBER_WITHDRAWN_LEGACY'), 'memory/members/alice-example', now())
           ON CONFLICT DO NOTHING`,
        );
        expect(await readForgetTarget(engine, Number(memWdFact.id), 'default', true, true, false, 'memory/members/alice-example')).toBeNull();
        expect(await readForgetTarget(engine, wdOwnerFactId, 'default', false, false, false, null, true)).toBeNull();

        // ownerReachesFact blocks legacy fanned facts from private or other-member origins
        const fannedPrivFact = await engine.insertFact({
          entity_slug: 'people/plain-p10',
          fact: 'P11_FANNED_PRIV_ORIGIN_CLAIM',
          source: 'mcp:put_page',
          source_session: ['put_page', 'people/priv-self-p10'].join(':'),
          visibility: 'world',
        }, { source_id: 'default' });
        await engine.executeRaw(`UPDATE facts SET source_markdown_slug = 'people/plain-p10' WHERE id = $1`, [Number(fannedPrivFact.id)]);
        const ownerReader = { identity: ['member:alice-example'], satisfied: [] as string[] };
        expect(await ownerReachesFact(engine, Number(fannedPrivFact.id), 'default', ownerReader)).toBe(false);

        const purgedOtherMemFact = await engine.insertFact({
          entity_slug: 'people/plain-p10',
          fact: 'P11_PURGED_OTHER_MEMBER_CLAIM',
          source: 'mcp:put_page',
          source_session: ['put_page', 'memory/members/bob-example'].join(':'),
          visibility: 'world',
        }, { source_id: 'default' });
        await engine.executeRaw(`UPDATE facts SET source_markdown_slug = 'people/plain-p10' WHERE id = $1`, [Number(purgedOtherMemFact.id)]);
        expect(await ownerReachesFact(engine, Number(purgedOtherMemFact.id), 'default', ownerReader)).toBe(false);

        // refuseForgetReachingOtherCopies ignores deleted-page & withdrawn legacy sibling copies
        await engine.putPage('people/deleted-sibling-p11', {
          title: 'Deleted Sibling P11',
          type: 'person',
          compiled_truth: 'Secret deleted entity.',
          timeline: '',
          frontmatter: { visibility: 'world' },
        }, { sourceId: 'default' });
        const deletedSib = await engine.insertFact({
          entity_slug: 'people/deleted-sibling-p11',
          fact: 'P11_SHARED_UNLINKED_CLAIM',
          source: 'mcp:put_page',
          source_session: ['put_page', 'people/deleted-sibling-p11'].join(':'),
          visibility: 'world',
        }, { source_id: 'default' });
        await engine.executeRaw(`UPDATE facts SET source_markdown_slug = 'people/deleted-sibling-p11' WHERE id = $1`, [Number(deletedSib.id)]);
        await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = 'default' AND slug = 'people/deleted-sibling-p11'`);
        const unlinkedCopy = await engine.insertFact({
          entity_slug: null,
          fact: 'P11_SHARED_UNLINKED_CLAIM',
          source: 'manual',
          visibility: 'world',
        }, { source_id: 'default' });
        // Pass 12 (outside-voice#1): a non-withdrawn hidden copy on a soft-deleted page MUST still refuse remote forget
        // with generic claim_linked text (without naming the deleted slug) so remote forget cannot silently expire it;
        // once that copy is already withdrawn, refuseForgetReachingOtherCopies resolves cleanly.
        await expect(refuseForgetReachingOtherCopies(engine, 'default', { id: Number(unlinkedCopy.id), entity_slug: null }, true, true))
          .rejects.toThrow(/claim_linked: the same claim as fact/);
        await engine.executeRaw(
          `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
           VALUES ('default', 'world', 'people/deleted-sibling-p11', gbrain_fact_fingerprint('P11_SHARED_UNLINKED_CLAIM'))
           ON CONFLICT DO NOTHING`,
        );
        await expect(refuseForgetReachingOtherCopies(engine, 'default', { id: Number(unlinkedCopy.id), entity_slug: null }, true, true)).resolves.toBeUndefined();

        // Remote decideReplacement hides soft-deleted, quarantined, and legacy active withdrawn facts as not_found,
        // INCLUDING when excludePrivate is false (e.g. search.remote_private_pages=visible on an unrestricted brain).
        await expect(decideReplacement(engine, 'default', {
          entity_slug: 'people/plain-p10',
          fact: 'P11_REPLACEMENT_ATTEMPT',
          kind: 'fact',
          visibility: 'world',
        }, Number(deletedSib.id), { pageSlug: 'people/plain-p10', remote: true, excludePrivate: true })).rejects.toMatchObject({ code: 'not_found' });
        await expect(decideReplacement(engine, 'default', {
          entity_slug: 'people/plain-p10',
          fact: 'P12_REPLACEMENT_EXCL_FALSE',
          kind: 'fact',
          visibility: 'world',
        }, Number(deletedSib.id), { pageSlug: 'people/plain-p10', remote: true, excludePrivate: false })).rejects.toMatchObject({ code: 'not_found' });

        await expect(decideReplacement(engine, 'default', {
          entity_slug: 'people/plain-p10',
          fact: 'P11_REPLACEMENT_WITHDRAWN_ATTEMPT',
          kind: 'fact',
          visibility: 'world',
        }, wdOwnerFactId, { pageSlug: 'people/plain-p10', remote: true, excludePrivate: true })).rejects.toMatchObject({ code: 'not_found' });

        // Pass 12 (red-team#1 / adversarial-native#1): member-page ownPage readForgetTarget, ownMemberFactIds, and
        // findCrossEntityDuplicates block legacy private facts on memory/members/alice with private/other-member origin or private entity_slug.
        await engine.putPage('memory/members/bob-example', {
          title: 'Bob Member Page',
          type: 'note',
          compiled_truth: 'Bob private notes.',
          timeline: '',
          frontmatter: { readable_by: ['member:bob-example'] },
        }, { sourceId: 'default' });
        await engine.putPage('notes/p12-secret-entity', {
          title: 'Secret Entity',
          type: 'note',
          compiled_truth: 'Secret body.',
          timeline: '',
          frontmatter: { visibility: 'private' },
        }, { sourceId: 'default' });
        const memCrossOrigin = await engine.insertFact({
          entity_slug: 'people/plain-p10',
          fact: 'P12_MEM_CROSS_MEMBER_ORIGIN',
          source: 'mcp:put_page',
          source_session: ['put_page', 'memory/members/bob-example'].join(':'),
          visibility: 'private',
        }, { source_id: 'default' });
        await engine.executeRaw(`UPDATE facts SET source_markdown_slug = 'memory/members/alice-example' WHERE id = $1`, [Number(memCrossOrigin.id)]);
        const memPrivEntity = await engine.insertFact({
          entity_slug: 'notes/p12-secret-entity',
          fact: 'P12_MEM_PRIVATE_ENTITY',
          source: 'mcp:remember',
          visibility: 'private',
        }, { source_id: 'default' });
        await engine.executeRaw(`UPDATE facts SET source_markdown_slug = 'memory/members/alice-example' WHERE id = $1`, [Number(memPrivEntity.id)]);
        const memClean = await engine.insertFact({
          entity_slug: 'people/plain-p10',
          fact: 'P12_MEM_CLEAN_OWN',
          source: 'mcp:remember',
          visibility: 'private',
        }, { source_id: 'default' });
        await engine.executeRaw(`UPDATE facts SET source_markdown_slug = 'memory/members/alice-example' WHERE id = $1`, [Number(memClean.id)]);

        expect(await readForgetTarget(engine, Number(memCrossOrigin.id), 'default', true, true, false, 'memory/members/alice-example')).toBeNull();
        // A member can still withdraw their own private fact stored on their own member page even when its entity_slug is private (correct-rules-trust-hardening contract)
        expect(await readForgetTarget(engine, Number(memPrivEntity.id), 'default', true, true, false, 'memory/members/alice-example')).not.toBeNull();
        expect(await readForgetTarget(engine, Number(memClean.id), 'default', true, true, false, 'memory/members/alice-example')).not.toBeNull();

        await withCallerAccess({ identity: ['member:alice-example'], owner: false, actor: null, audience: null, audienceIdentities: [], audienceKindMembers: [], satisfiedRuleIds: [], lineage: false, ownerReadsRestricted: false, labelledOnly: false, privateFactSources: [] }, async () => {
          const ownIds = await ownMemberFactIds(engine, 'default', [Number(memCrossOrigin.id), Number(memPrivEntity.id), Number(memClean.id)]);
          expect(ownIds.has(Number(memClean.id))).toBe(true);
          expect(ownIds.has(Number(memCrossOrigin.id))).toBe(false);
          expect(ownIds.has(Number(memPrivEntity.id))).toBe(true);

          const dupes = await findCrossEntityDuplicates(engine, {
            sourceId: 'default',
            savedId: Number(memClean.id),
            entitySlug: 'people/other-p12',
            fact: 'P12_MEM_CROSS_MEMBER_ORIGIN',
            visibility: 'private',
            remote: true,
            memberPageSlug: 'memory/members/alice-example',
          });
          expect(dupes.map(d => d.id)).not.toContain(Number(memCrossOrigin.id));
        });

        // Pass 12 (red-team#2): remote get_write_attribution hides withdrawn & soft-deleted-origin facts as fact_not_found
        const attrOp = operationsByName.get_write_attribution!;
        const remoteAdminCtx = {
          engine,
          config: {} as GBrainConfig,
          remote: true,
          sourceId: 'default',
          auth: { scopes: ['admin'], sourceIds: ['default'] } as unknown as AuthInfo,
        } as OperationContext;
        await expect(attrOp.handler(remoteAdminCtx, { slug: 'people/plain-p10', fact: wdOwnerFactId }))
          .rejects.toMatchObject({ code: 'fact_not_found' });
        const delOriginOnPlain = await engine.insertFact({
          entity_slug: 'people/plain-p10',
          fact: 'P12_ATTR_DEL_ORIGIN',
          source: 'mcp:put_page',
          source_session: ['put_page', 'people/deleted-sibling-p11'].join(':'),
          visibility: 'world',
        }, { source_id: 'default' });
        await expect(attrOp.handler(remoteAdminCtx, { slug: 'people/plain-p10', fact: Number(delOriginOnPlain.id) }))
          .rejects.toMatchObject({ code: 'fact_not_found' });
        const cleanAttrFact = await engine.insertFact({
          entity_slug: 'people/plain-p10',
          fact: 'P12_ATTR_CLEAN',
          source: 'mcp:remember',
          visibility: 'world',
        }, { source_id: 'default' });
        const cleanAttrRes = await attrOp.handler(remoteAdminCtx, { slug: 'people/plain-p10', fact: Number(cleanAttrFact.id) }) as { target: { id: number } };
        expect(cleanAttrRes.target.id).toBe(Number(cleanAttrFact.id));

        // Specialist-batched#5: remote get_write_attribution also hides needs_rederive takes & timeline_entries
        const [plainPageRow] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id = 'default' AND slug = 'people/plain-p10'");
        const [takeRow] = await engine.executeRaw<{ id: number }>(
          "INSERT INTO takes (page_id, row_num, claim, kind, holder, weight) VALUES ($1, 77, 'P13_REDERIVE_TAKE', 'take', 'world', 0.5) RETURNING id",
          [Number(plainPageRow!.id)],
        );
        await engine.executeRaw(
          "INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('takes', $1, 'default', 'source_restricted')",
          [String(takeRow!.id)],
        );
        await expect(attrOp.handler(remoteAdminCtx, { slug: 'people/plain-p10', take: 77 }))
          .rejects.toMatchObject({ code: 'not_found' });
        const [tlRow] = await engine.executeRaw<{ id: number }>(
          "INSERT INTO timeline_entries (page_id, date, summary) VALUES ($1, '2026-01-01', 'P13_REDERIVE_TIMELINE') RETURNING id",
          [Number(plainPageRow!.id)],
        );
        await engine.executeRaw(
          "INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('timeline_entries', $1, 'default', 'source_restricted')",
          [String(tlRow!.id)],
        );
        await expect(attrOp.handler(remoteAdminCtx, { slug: 'people/plain-p10', timeline: Number(tlRow!.id) }))
          .rejects.toMatchObject({ code: 'not_found' });

        // Pass 13 regressions:
        // (1) readForgetTarget ownPage blocks reader-restricted world entity for member, allows owner on visibility:private entity
        await engine.putPage('notes/p13-bob-only-world', {
          title: 'Bob Only World',
          type: 'note',
          compiled_truth: 'Restricted to Bob.',
          timeline: '',
          frontmatter: { visibility: 'world', readable_by: ['member:bob-example'] },
        }, { sourceId: 'default' });
        const memBobEntity = await engine.insertFact({
          entity_slug: 'notes/p13-bob-only-world',
          fact: 'P13_MEM_BOB_WORLD_ENTITY',
          source: 'mcp:remember',
          visibility: 'private',
        }, { source_id: 'default' });
        await engine.executeRaw("UPDATE facts SET source_markdown_slug = 'memory/members/alice-example' WHERE id = $1", [Number(memBobEntity.id)]);
        // Own-page member withdrawal remains permitted regardless of entity_slug visibility (matching correct-rules-trust-hardening); cross-origin provenance is still blocked above.
        expect(await readForgetTarget(engine, Number(memBobEntity.id), 'default', true, true, false, 'memory/members/alice-example')).not.toBeNull();
        // Owner speaking for itself CAN forget an own-page fact about a visibility:private entity page
        await withCallerAccess({ identity: ['member:alice-example'], owner: true, hidePrivate: false, restricted: true, actor: null, audience: null, audienceIdentities: [], audienceKindMembers: [], satisfiedRuleIds: [], lineage: false, ownerReadsRestricted: false, labelledOnly: false, privateFactSources: [] }, async () => {
          expect(await readForgetTarget(engine, Number(memPrivEntity.id), 'default', true, false, false, 'memory/members/alice-example')).not.toBeNull();
        });

        // (2) decideReplacement ownPage hides private & other-member entity facts as not_found (never replaces_entity_mismatch)
        const { decideSingleFact, assertFactNotWithdrawn } = await import('../src/core/facts/single-prepare.ts');
        await expect(decideReplacement(engine, 'default', {
          entity_slug: 'people/plain-p10',
          fact: 'P13_PROBE_REPLACE',
          kind: 'fact',
          visibility: 'private',
          page_slug: 'memory/members/alice-example',
        }, Number(memPrivEntity.id), { pageSlug: 'memory/members/alice-example', remote: true, excludePrivate: true }))
          .rejects.toMatchObject({ code: 'not_found' });
        await expect(decideReplacement(engine, 'default', {
          entity_slug: 'people/plain-p10',
          fact: 'P13_PROBE_REPLACE_BOB',
          kind: 'fact',
          visibility: 'private',
          page_slug: 'memory/members/alice-example',
        }, Number(memBobEntity.id), { pageSlug: 'memory/members/alice-example', remote: true, excludePrivate: true }))
          .rejects.toMatchObject({ code: 'not_found' });

        // (3) listTrustedPrivateCopies keeps widening guard active when existing world copy on public page has private entity_slug
        await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli:remember' } }, async () => {
          const privP13 = await tx.insertFact({
            entity_slug: 'people/plain-p10',
            fact: 'P13_TRUST_RESTRICTED_ENTITY_CLAIM',
            source: 'manual',
            visibility: 'private',
          }, { source_id: 'default' });
          await tx.executeRaw("UPDATE facts SET source_markdown_slug = 'people/plain-p10' WHERE id = $1", [Number(privP13.id)]);
        }));
        const worldHiddenEnt = await engine.insertFact({
          entity_slug: 'notes/p12-secret-entity',
          fact: 'P13_TRUST_RESTRICTED_ENTITY_CLAIM',
          source: 'manual',
          visibility: 'world',
        }, { source_id: 'default' });
        await engine.executeRaw(
          "UPDATE facts SET source_markdown_slug = 'people/plain-p10' WHERE id = $1",
          [Number(worldHiddenEnt.id)],
        );
        const trustedP13 = await engine.transaction(tx => withWriteTrust(tx, { tier: 'agent_written', origin: { channel: 'mcp:put_page' } }, () =>
          tx.listTrustedPrivateCopies('default', 'people/plain-p10', [{ row_num: 1, fact: 'P13_TRUST_RESTRICTED_ENTITY_CLAIM', entity: 'people/plain-p10' }])));
        expect(trustedP13.length).toBe(1);

        // (4) decideSingleFact exact dedup does NOT bypass provenance when input.page_slug is memory/members/<m> or memory/scope
        const memDedup = await decideSingleFact(engine, 'default', {
          entity_slug: 'people/plain-p10',
          fact: 'P12_MEM_CROSS_MEMBER_ORIGIN',
          kind: 'fact',
          visibility: 'private',
          page_slug: 'memory/members/alice-example',
        }, null, undefined, undefined, { excludePrivate: true });
        expect(memDedup.status).toBe('inserted');
        await engine.putPage('memory/scope', {
          title: 'Scope Memory',
          type: 'note',
          compiled_truth: 'Scope memory.',
          timeline: '',
          frontmatter: { visibility: 'world' },
        }, { sourceId: 'default' });
        const scopePrivOrigin = await engine.insertFact({
          entity_slug: 'people/plain-p10',
          fact: 'P13_SCOPE_PRIV_ORIGIN_CLAIM',
          source: 'mcp:put_page',
          source_session: ['put_page', 'notes/p12-secret-entity'].join(':'),
          visibility: 'world',
        }, { source_id: 'default' });
        await engine.executeRaw("UPDATE facts SET source_markdown_slug = 'memory/scope' WHERE id = $1", [Number(scopePrivOrigin.id)]);
        const scopeDedup = await decideSingleFact(engine, 'default', {
          entity_slug: 'people/plain-p10',
          fact: 'P13_SCOPE_PRIV_ORIGIN_CLAIM',
          kind: 'fact',
          visibility: 'world',
          page_slug: 'memory/scope',
        }, null, undefined, undefined, { excludePrivate: true });
        expect(scopeDedup.status).toBe('inserted');

        // (5) readMemberPageWithdrawal / assertFactNotWithdrawn does NOT disclose private-session withdrawn world claim
        const wdPrivSess = await engine.insertFact({
          entity_slug: 'people/plain-p10',
          fact: 'P13_WITHDRAWN_PRIV_SESSION_CLAIM',
          source: 'mcp:put_page',
          source_session: ['put_page', 'notes/p12-secret-entity'].join(':'),
          visibility: 'world',
        }, { source_id: 'default' });
        await engine.executeRaw("UPDATE facts SET source_markdown_slug = 'people/plain-p10', expired_at = now() WHERE id = $1", [Number(wdPrivSess.id)]);
        await engine.insertFactWithdrawal('default', 'world', 'P13_WITHDRAWN_PRIV_SESSION_CLAIM', 'people/plain-p10', new Date().toISOString());
        await expect(assertFactNotWithdrawn(engine, 'default', {
          entity_slug: 'people/plain-p10',
          fact: 'P13_WITHDRAWN_PRIV_SESSION_CLAIM',
          kind: 'fact',
          visibility: 'world',
          page_slug: 'memory/members/alice-example',
        }, { excludePrivate: true, remote: true })).resolves.toBeUndefined();

        // Pass 14 regressions:
        // (1) Revoked / empty active CallerAccess fails closed (no synthetic member fallback) across readForgetTarget, decideReplacement, decideSingleFact
        const ownAlicePrivate = await engine.insertFact({
          entity_slug: 'people/plain-p10',
          fact: 'P14_OWN_ALICE_PRIVATE_FACT',
          source: 'mcp:remember',
          visibility: 'private',
        }, { source_id: 'default' });
        await engine.executeRaw("UPDATE facts SET source_markdown_slug = 'memory/members/alice-example' WHERE id = $1", [Number(ownAlicePrivate.id)]);
        await withCallerAccess({ identity: [], audienceIdentities: [], satisfiedRuleIds: [], folderCoverage: [], owner: false, hidePrivate: true, privateReadableSources: [], restricted: true, labelledOnly: false }, async () => {
          expect(await readForgetTarget(engine, Number(ownAlicePrivate.id), 'default', true, true, false, 'memory/members/alice-example')).toBeNull();
          await expect(decideReplacement(engine, 'default', {
            entity_slug: 'people/plain-p10',
            fact: 'P14_OWN_ALICE_REPLACEMENT',
            kind: 'fact',
            visibility: 'private',
            page_slug: 'memory/members/alice-example',
          }, Number(ownAlicePrivate.id), { pageSlug: 'memory/members/alice-example', excludePrivate: true, remote: true })).rejects.toMatchObject({ code: 'not_found' });
          const revokedDedup = await decideSingleFact(engine, 'default', {
            entity_slug: 'people/plain-p10',
            fact: 'P14_OWN_ALICE_PRIVATE_FACT',
            kind: 'fact',
            visibility: 'private',
            page_slug: 'memory/members/alice-example',
          }, null, undefined, undefined, { excludePrivate: true });
          expect(revokedDedup.status).toBe('inserted');
        });

        // (2) storedMemberCallerAccess keeps hidePrivate=true when authority.excludePrivate=true even with excludePrivate=false,
        //     and drops privateReadableSources for active private_pages='granted_sources' tokens when member is disabled or restrictedNamespace=true
        await engine.executeRaw("INSERT INTO access_members (id, disabled_at) VALUES ('disabled-p15', now()), ('alice-example', NULL) ON CONFLICT (id) DO UPDATE SET disabled_at = EXCLUDED.disabled_at");
        const [disabledTok] = await engine.executeRaw<{ id: string }>(
          "INSERT INTO access_tokens (name, token_hash, scopes, private_pages, member_id, source_grant, source_id) VALUES ('p15-disabled-priv', 'hash-p15-disabled-priv', ARRAY['read','write']::text[], 'granted_sources', 'disabled-p15', 'scalar', 'default') RETURNING id::text AS id",
        );
        const [enabledTok] = await engine.executeRaw<{ id: string }>(
          "INSERT INTO access_tokens (name, token_hash, scopes, private_pages, member_id, source_grant, source_id) VALUES ('p15-enabled-priv', 'hash-p15-enabled-priv', ARRAY['read','write']::text[], 'granted_sources', 'alice-example', 'scalar', 'default') RETURNING id::text AS id",
        );
        const disabledAuth = {
          version: 1 as const,
          remote: true,
          sourceId: 'default',
          sourceIncarnation: 'inc-p14',
          scopes: ['read', 'write'],
          operations: null,
          slugPrefixes: null,
          principal: { kind: 'legacy_token' as const, id: disabledTok!.id },
          excludePrivate: true,
        };
        const storedDisabled = await storedMemberCallerAccess(engine, disabledAuth, false);
        expect(storedDisabled.hidePrivate).toBe(true);
        expect(storedDisabled.privateReadableSources).toEqual([]);
        const storedRestrictedNs = await storedMemberCallerAccess(engine, {
          ...disabledAuth,
          principal: { kind: 'legacy_token' as const, id: enabledTok!.id },
          restrictedNamespace: true,
        }, true);
        expect(storedRestrictedNs.privateReadableSources).toEqual([]);
        const storedEnabledWrite = await storedMemberCallerAccess(engine, {
          ...disabledAuth,
          principal: { kind: 'legacy_token' as const, id: enabledTok!.id },
        }, true);
        expect(storedEnabledWrite.identity).toEqual(['member:alice-example']);
        expect(storedEnabledWrite.privateReadableSources).toEqual([]);

        // (3) Non-ownPage readForgetTarget & guardRemoteForget hide world fact on public page whose entity_slug is visibility:private
        const privEntWorld = await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli:remember' } }, () =>
          tx.insertFact({
            entity_slug: 'notes/p12-secret-entity',
            fact: 'P14_WORLD_ON_PUBLIC_PRIVATE_ENTITY',
            source: 'mcp:remember',
            visibility: 'world',
          }, { source_id: 'default' })));
        await engine.executeRaw("UPDATE facts SET source_markdown_slug = 'people/plain-p10' WHERE id = $1", [Number(privEntWorld.id)]);
        expect(await readForgetTarget(engine, Number(privEntWorld.id), 'default', true, true)).toBeNull();
        await expect(guardRemoteForget(engine, {
          sourceId: 'default',
          factId: Number(privEntWorld.id),
          principal: { kind: 'legacy_token', id: 'tok-p14' },
          reason: 'probe',
          excludePrivate: true,
        })).resolves.toBeUndefined();

        // (4) listRestatedPrivateCopies keeps guard when world copy targets bare name-key matching private people/<name>
        await engine.putPage('people/bare-p14-secret', {
          title: 'Bare Secret',
          type: 'person',
          compiled_truth: 'Private bare name-key entity.',
          timeline: '',
          frontmatter: { visibility: 'private' },
        }, { sourceId: 'default' });
        await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli:remember' } }, async () => {
          await tx.insertFact({
            entity_slug: 'bare-p14-secret',
            fact: 'P14_BARE_NAMEKEY_CLAIM',
            source: 'cli:remember',
            visibility: 'private',
          }, { source_id: 'default' });
          await tx.insertFact({
            entity_slug: 'bare-p14-secret',
            fact: 'P14_BARE_NAMEKEY_CLAIM',
            source: 'cli:remember',
            visibility: 'world',
          }, { source_id: 'default' });
        }));
        const restatedBare = await engine.listRestatedPrivateCopies({
          sourceId: 'default',
          claim: 'P14_BARE_NAMEKEY_CLAIM',
          entity: 'bare-p14-secret',
          writer: 'agent_written',
        });
        expect(restatedBare.length).toBe(1);

        // (5) Pass 15: GBRAIN_REMOTE_PRIVATE_PAGES=1 never relaxes strict callerless entity floor in readForgetTarget, guardRemoteForget, or decide egress
        await withEnv({ GBRAIN_REMOTE_PRIVATE_PAGES: '1' }, async () => {
          expect(await readForgetTarget(engine, Number(privEntWorld.id), 'default', true, true)).toBeNull();
          await expect(guardRemoteForget(engine, {
            sourceId: 'default',
            factId: Number(privEntWorld.id),
            principal: { kind: 'legacy_token', id: 'tok-p15' },
            reason: 'probe',
            excludePrivate: true,
          })).resolves.toBeUndefined();
          const decideCfg = readDecideConfig({ 'decide.egress.typesafe.facts': 'allow', 'decide.egress.private': 'deny' });
          const egressVerdict = await checkEgress(
            engine,
            decideCfg,
            'typesafe:jev-latest',
            {},
            [{
              id: 'q-p15',
              kind: 'noul',
              instructions: 'Verify entity floor',
              inputs: { f: { text: 'P14_WORLD_ON_PUBLIC_PRIVATE_ENTITY', class: 'facts', fact_id: Number(privEntWorld.id), source_id: 'default', visibility: 'world' } },
            }],
          );
          expect(egressVerdict.refused['q-p15']).toBe('egress_private_denied');
          expect(await engine.readReplacementTarget({ targetId: Number(privEntWorld.id), sourceId: 'default', excludePrivate: true, ownPage: null })).toBeNull();
          await expect(decideReplacement(engine, 'default', {
            entity_slug: 'notes/p12-secret-entity',
            fact: 'P16_REPLACE_BLOCKED',
            kind: 'fact',
            visibility: 'world',
          }, Number(privEntWorld.id), { pageSlug: 'people/plain-p10', remote: true, excludePrivate: true })).rejects.toMatchObject({ code: 'not_found' });
          const dedupEnv = await decideSingleFact(engine, 'default', {
            entity_slug: 'notes/p12-secret-entity',
            fact: 'P14_WORLD_ON_PUBLIC_PRIVATE_ENTITY',
            kind: 'fact',
            visibility: 'world',
          }, null, undefined, undefined, { excludePrivate: true });
          expect(dedupEnv.status).toBe('inserted');
        });

        // (6) Pass 15: guardRemoteForget with an owner-only source present and remotePolicy.schemaVersion files forget_requires_owner (never drops to closed ownerOnlyForm)
        const pubCuratedWorld = await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli:remember' } }, () =>
          tx.insertFact({
            entity_slug: 'people/plain-p10',
            fact: 'P15_TRUSTED_WORLD_ON_PUBLIC',
            source: 'cli:remember',
            visibility: 'world',
          }, { source_id: 'default' })));
        await engine.executeRaw("UPDATE facts SET source_markdown_slug = 'people/plain-p10' WHERE id = $1", [Number(pubCuratedWorld.id)]);
        await withCallerAccess({
          identity: ['member:alice-example'],
          hidePrivate: true,
          restricted: true,
          remotePolicy: { privacyRelaxed: false, restricted: true, ownerMember: null, ownerReadsRestricted: false, membersReadLineage: false, schemaVersion: 354 },
        }, async () => {
          const directEntitySql = remoteEntityFloorSql('facts', true);
          expect(directEntitySql).not.toContain(ownerOnlyPageSql('entity_pp', 'closed'));
          await expect(guardRemoteForget(engine, {
            sourceId: 'default',
            factId: Number(pubCuratedWorld.id),
            principal: { kind: 'legacy_token', id: 'tok-p15-oo' },
            reason: 'probe',
            excludePrivate: true,
          })).rejects.toMatchObject({ canonical: 'forget_requires_owner' });
        });

        // (7) Pass 15: Rust readReplacementTarget preserves remotePolicy.schemaVersion without engine scope
        let capturedReplacementArgs: Record<string, unknown> | null = null;
        const mockBrain = {
          storedSeedId: async () => null,
          ownerOnlyMarkState: async () => ({ closed: false, rowSecurity: false, held: false, mirrorGap: null }),
          readReplacementTarget: (args: Record<string, unknown>) => {
            capturedReplacementArgs = args;
            return null;
          },
        } as unknown as StoreBrain;
        await withCallerAccess({
          identity: ['member:alice-example'],
          hidePrivate: true,
          restricted: true,
          remotePolicy: { privacyRelaxed: false, restricted: true, ownerMember: null, ownerReadsRestricted: false, membersReadLineage: false, schemaVersion: 354 },
        }, async () => {
          await rustReadReplacementTarget(mockBrain, {
            targetId: Number(pubCuratedWorld.id),
            sourceId: 'default',
            excludePrivate: true,
            ownPage: 'memory/members/alice-example',
            lock: false,
          });
        });
        expect((capturedReplacementArgs as { excludePrivate?: { ownerOnly?: string } } | null)?.excludePrivate?.ownerOnly).toBe('lineage');
        expect((capturedReplacementArgs as { ownPagePolicy?: { ownerOnly?: string } } | null)?.ownPagePolicy?.ownerOnly).toBe('lineage');

        // (8) Pass 17: refuseForgetReachingOtherCopies hides private-entity world copy behind opaque refusal (never leaks slug)
        const unlinkedP17 = await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli:remember' } }, async () => {
          const u = await tx.insertFact({
            entity_slug: null,
            fact: 'P17_SHARED_PRIVATE_ENTITY_CLAIM',
            source: 'cli:remember',
            visibility: 'world',
          }, { source_id: 'default' });
          await tx.insertFact({
            entity_slug: 'notes/p12-secret-entity',
            fact: 'P17_SHARED_PRIVATE_ENTITY_CLAIM',
            source: 'cli:remember',
            visibility: 'world',
          }, { source_id: 'default' });
          return u;
        }));
        await engine.executeRaw("UPDATE facts SET source_markdown_slug = 'people/plain-p10' WHERE fact = 'P17_SHARED_PRIVATE_ENTITY_CLAIM'");
        let p17Err: Error | null = null;
        try {
          await refuseForgetReachingOtherCopies(engine, 'default', { id: Number(unlinkedP17.id), entity_slug: null }, true, true);
        } catch (err) {
          p17Err = err as Error;
        }
        expect(p17Err?.message).toContain('active elsewhere in this brain');
        expect(p17Err?.message).not.toContain('notes/p12-secret-entity');

        // (9) Pass 17: ownerReachesFact blocks bare name-key fact whose people/<key> page excludes owner
        await engine.putPage('people/bare-bob-p17', {
          title: 'Bare Bob P17',
          type: 'person',
          compiled_truth: 'Bob only.',
          timeline: '',
          frontmatter: { readable_by: ['member:bob-example'] },
        }, { sourceId: 'default' });
        const bareBobFact = await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli:remember' } }, () =>
          tx.insertFact({
            entity_slug: 'bare-bob-p17',
            fact: 'P17_BARE_BOB_ENTITY_FACT',
            source: 'cli:remember',
            visibility: 'world',
          }, { source_id: 'default' })));
        await engine.executeRaw("UPDATE facts SET source_markdown_slug = 'people/plain-p10' WHERE id = $1", [Number(bareBobFact.id)]);
        expect(await ownerReachesFact(engine, Number(bareBobFact.id), 'default', { identity: ['member:owner-example'], satisfied: [] })).toBe(false);

        // (10) Pass 18: heldRowSql / listHeldFenceCells / readFenceOverlayRows do not release hold on guarded world sibling
        const heldPair = await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli:remember' } }, async () => {
          const hc = await tx.insertFact({
            entity_slug: 'people/plain-p10',
            fact: 'P18_HELD_CELL_CLAIM',
            source: 'manual',
            visibility: 'private',
          }, { source_id: 'default' });
          const hw = await tx.insertFact({
            entity_slug: 'people/plain-p10',
            fact: 'P18_HELD_CELL_CLAIM',
            source: 'mcp:put_page',
            source_session: ['put_page', 'notes/p12-secret-entity'].join(':'),
            visibility: 'world',
          }, { source_id: 'default' });
          return { hc: Number(hc.id), hw: Number(hw.id) };
        }));
        await engine.executeRaw("UPDATE facts SET source_markdown_slug = 'people/plain-p10', row_num = 50 WHERE id = $1", [heldPair.hc]);
        await engine.executeRaw("UPDATE facts SET source_markdown_slug = 'people/plain-p10', row_num = 51 WHERE id = $1", [heldPair.hw]);
        const heldCells = await engine.listHeldFenceCells([{
          sourceId: 'default',
          slug: 'people/plain-p10',
          rowNum: 51,
          claim: 'P18_HELD_CELL_CLAIM',
          partial: false,
        }]);
        expect(heldCells.length).toBe(1);
        const overlayRows = await engine.readFenceOverlayRows(
          { sourceId: 'default', slug: 'people/plain-p10' },
          [{ row_num: 51, claim: 'P18_HELD_CELL_CLAIM', visibility: 'world', fp: null }],
          { hideHeld: true },
        );
        expect(overlayRows[0]?.narrower).toBe(true);

        // (11) Pass 18: private fact whose private origin is recorded only in derivation_inputs stays held under private_facts grant
        const [privOriginPage] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id = 'default' AND slug = 'notes/p12-secret-entity'");
        const diOnlyFact = await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli:remember' } }, () =>
          tx.insertFact({
            entity_slug: 'people/plain-p10',
            fact: 'P18_DI_ONLY_PRIVATE_CLAIM',
            source: 'manual',
            visibility: 'private',
          }, { source_id: 'default' })));
        await engine.executeRaw("UPDATE facts SET source_markdown_slug = 'people/plain-p10', row_num = 52 WHERE id = $1", [Number(diOnlyFact.id)]);
        await engine.executeRaw(
          "INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id) VALUES ('facts', $1, 'pages', $2)",
          [String(Number(diOnlyFact.id)), String(Number(privOriginPage!.id))],
        );
        await withCallerAccess({
          identity: ['member:alice-example'],
          hidePrivate: true,
          restricted: true,
          privateFactSources: ['default'],
        }, async () => {
          const heldDi = await engine.listHeldFenceCells([{
            sourceId: 'default',
            slug: 'people/plain-p10',
            rowNum: 52,
            claim: 'P18_DI_ONLY_PRIVATE_CLAIM',
            partial: false,
          }]);
          expect(heldDi.length).toBe(1);
        });

        // (12) Pass 19: private fact whose origin was renamed to a private page (and old slug reused as public) stays held under private_facts grant
        await engine.putPage('notes/reused-pub-p19', {
          title: 'Reused Public P19',
          type: 'note',
          compiled_truth: 'Reused public page.',
          timeline: '',
          frontmatter: { visibility: 'world' },
        }, { sourceId: 'default' });
        await engine.executeRaw(
          "INSERT INTO slug_rename_history (source_id, old_slug, new_slug) VALUES ('default', 'notes/reused-pub-p19', 'notes/p12-secret-entity')",
        );
        const rnOrigFact = await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli:remember' } }, () =>
          tx.insertFact({
            entity_slug: 'people/plain-p10',
            fact: 'P19_RENAMED_ORIGIN_PRIVATE_CLAIM',
            source: 'mcp:put_page',
            source_session: ['put_page', 'notes/reused-pub-p19'].join(':'),
            visibility: 'private',
          }, { source_id: 'default' })));
        await engine.executeRaw("UPDATE facts SET source_markdown_slug = 'people/plain-p10', row_num = 53 WHERE id = $1", [Number(rnOrigFact.id)]);
        await withCallerAccess({
          identity: ['member:alice-example'],
          hidePrivate: true,
          restricted: true,
          privateFactSources: ['default'],
        }, async () => {
          const heldRn = await engine.listHeldFenceCells([{
            sourceId: 'default',
            slug: 'people/plain-p10',
            rowNum: 53,
            claim: 'P19_RENAMED_ORIGIN_PRIVATE_CLAIM',
            partial: false,
          }]);
          expect(heldRn.length).toBe(1);
        });

        // (13) Pass 20: absent/purged member or non-member renamed origin target with reused public slug fails closed under private_facts grant
        await engine.putPage('notes/reused-pub-p20-mem', {
          title: 'Reused Public P20 Mem',
          type: 'note',
          compiled_truth: 'Reused public page.',
          timeline: '',
          frontmatter: { visibility: 'world' },
        }, { sourceId: 'default' });
        await engine.putPage('notes/reused-pub-p20-purged', {
          title: 'Reused Public P20 Purged',
          type: 'note',
          compiled_truth: 'Reused public page.',
          timeline: '',
          frontmatter: { visibility: 'world' },
        }, { sourceId: 'default' });
        await engine.executeRaw(
          "INSERT INTO slug_rename_history (source_id, old_slug, new_slug) VALUES ('default', 'notes/reused-pub-p20-mem', 'memory/members/absent-bob-p20'), ('default', 'notes/reused-pub-p20-purged', 'notes/absent-purged-target-p20')",
        );
        const rnAbsentMem = await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli:remember' } }, () =>
          tx.insertFact({
            entity_slug: 'people/plain-p10',
            fact: 'P20_RENAMED_ABSENT_MEMBER_CLAIM',
            source: 'mcp:put_page',
            source_session: ['put_page', 'notes/reused-pub-p20-mem'].join(':'),
            visibility: 'private',
          }, { source_id: 'default' })));
        const rnAbsentPurged = await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli:remember' } }, () =>
          tx.insertFact({
            entity_slug: 'people/plain-p10',
            fact: 'P20_RENAMED_ABSENT_PURGED_CLAIM',
            source: 'mcp:put_page',
            source_session: ['put_page', 'notes/reused-pub-p20-purged'].join(':'),
            visibility: 'private',
          }, { source_id: 'default' })));
        await engine.executeRaw("UPDATE facts SET source_markdown_slug = 'people/plain-p10', row_num = 54 WHERE id = $1", [Number(rnAbsentMem.id)]);
        await engine.executeRaw("UPDATE facts SET source_markdown_slug = 'people/plain-p10', row_num = 55 WHERE id = $1", [Number(rnAbsentPurged.id)]);
        await engine.putPage('notes/reused-pub-p21-alias', {
          title: 'Reused Public P21 Alias',
          type: 'note',
          compiled_truth: 'Reused public alias page.',
          timeline: '',
          frontmatter: { visibility: 'world' },
        }, { sourceId: 'default' });
        await engine.putPage('notes/reused-pub-p21-open', {
          title: 'Reused Public P21 Open',
          type: 'note',
          compiled_truth: 'Reused public open page.',
          timeline: '',
          frontmatter: { visibility: 'world' },
        }, { sourceId: 'default' });
        await engine.putPage('notes/live-pub-target-p21', {
          title: 'Live Public Target P21',
          type: 'note',
          compiled_truth: 'Live open target page.',
          timeline: '',
          frontmatter: { visibility: 'world' },
        }, { sourceId: 'default' });
        await engine.executeRaw(
          "INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ('default', 'notes/reused-pub-p21-alias', 'notes/absent-alias-target-p21')",
        );
        await engine.executeRaw(
          "INSERT INTO slug_rename_history (source_id, old_slug, new_slug) VALUES ('default', 'notes/reused-pub-p21-open', 'notes/live-pub-target-p21')",
        );
        const rnAbsentAlias = await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli:remember' } }, () =>
          tx.insertFact({
            entity_slug: 'people/plain-p10',
            fact: 'P21_RENAMED_ABSENT_ALIAS_CLAIM',
            source: 'mcp:put_page',
            source_session: ['put_page', 'notes/reused-pub-p21-alias'].join(':'),
            visibility: 'private',
          }, { source_id: 'default' })));
        const rnOpenControl = await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli:remember' } }, () =>
          tx.insertFact({
            entity_slug: 'people/plain-p10',
            fact: 'P21_RENAMED_LIVE_PUBLIC_CONTROL',
            source: 'mcp:put_page',
            source_session: ['put_page', 'notes/reused-pub-p21-open'].join(':'),
            visibility: 'private',
          }, { source_id: 'default' })));
        await engine.executeRaw("UPDATE facts SET source_markdown_slug = 'people/plain-p10', row_num = 56 WHERE id = $1", [Number(rnAbsentAlias.id)]);
        await engine.executeRaw("UPDATE facts SET source_markdown_slug = 'people/plain-p10', row_num = 57 WHERE id = $1", [Number(rnOpenControl.id)]);
        await withCallerAccess({
          identity: ['member:alice-example'],
          hidePrivate: true,
          restricted: true,
          privateFactSources: ['default'],
        }, async () => {
          const heldAbsent = await engine.listHeldFenceCells([
            {
              sourceId: 'default',
              slug: 'people/plain-p10',
              rowNum: 54,
              claim: 'P20_RENAMED_ABSENT_MEMBER_CLAIM',
              partial: false,
            },
            {
              sourceId: 'default',
              slug: 'people/plain-p10',
              rowNum: 55,
              claim: 'P20_RENAMED_ABSENT_PURGED_CLAIM',
              partial: false,
            },
            {
              sourceId: 'default',
              slug: 'people/plain-p10',
              rowNum: 56,
              claim: 'P21_RENAMED_ABSENT_ALIAS_CLAIM',
              partial: false,
            },
            {
              sourceId: 'default',
              slug: 'people/plain-p10',
              rowNum: 57,
              claim: 'P21_RENAMED_LIVE_PUBLIC_CONTROL',
              partial: false,
            },
          ]);
          const heldRows = heldAbsent.map(h => h.row_num).sort((a, b) => a - b);
          expect(heldRows).toEqual([54, 55, 56]);
        });

        // (14) Pass 21/23: numeric and source_id:slug derivation_inputs edges enforce privacy, access, origin-admission, and doctor on restricted pages while preserving dangling public lineage (part5-lineage-closed-direct contract)
        await engine.putPage('notes/restricted-di-p21', {
          title: 'Restricted DI Origin',
          type: 'note',
          compiled_truth: 'Restricted DI body.',
          timeline: '',
          frontmatter: { visibility: 'world', readable_by: ['member:alice-example'] },
        }, { sourceId: 'default' });
        const [plainP10Row] = await engine.executeRaw<{ id: number }>(
          "SELECT id FROM pages WHERE source_id = 'default' AND slug = 'people/plain-p10' LIMIT 1",
        );
        const [restrP21Row] = await engine.executeRaw<{ id: number }>(
          "SELECT id FROM pages WHERE source_id = 'default' AND slug = 'notes/restricted-di-p21' LIMIT 1",
        );
        const beforeRestrictedDiDoc = await countLegacyGuardedFacts(engine, ['default']);
        const cleanDiFact = await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli:remember' } }, () =>
          tx.insertFact({
            entity_slug: 'people/plain-p10',
            fact: 'P21_CLEAN_DI_CONTROL_CLAIM',
            source: 'manual',
            visibility: 'world',
          }, { source_id: 'default' })));
        const restrNumDiFact = await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli:remember' } }, () =>
          tx.insertFact({
            entity_slug: 'people/plain-p10',
            fact: 'P21_RESTRICTED_NUM_DI_CLAIM',
            source: 'manual',
            visibility: 'world',
          }, { source_id: 'default' })));
        const restrSlugDiFact = await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli:remember' } }, () =>
          tx.insertFact({
            entity_slug: 'people/plain-p10',
            fact: 'P21_RESTRICTED_SLUG_DI_CLAIM',
            source: 'manual',
            visibility: 'world',
          }, { source_id: 'default' })));
        const danglingDiFact = await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli:remember' } }, () =>
          tx.insertFact({
            entity_slug: 'people/plain-p10',
            fact: 'P21_DANGLING_PUBLIC_DI_CLAIM',
            source: 'manual',
            visibility: 'world',
          }, { source_id: 'default' })));
        await engine.executeRaw(
          "INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id) VALUES ('facts', $1, 'pages', $2), ('facts', $3, 'pages', $4), ('facts', $5, 'pages', 'default:notes/restricted-di-p21'), ('facts', $6, 'pages', '999999999')",
          [String(Number(cleanDiFact.id)), String(Number(plainP10Row!.id)), String(Number(restrNumDiFact.id)), String(Number(restrP21Row!.id)), String(Number(restrSlugDiFact.id)), String(Number(danglingDiFact.id))],
        );
        const p21Ids = [Number(cleanDiFact.id), Number(restrNumDiFact.id), Number(restrSlugDiFact.id), Number(danglingDiFact.id)];
        const expectedVisible = [Number(cleanDiFact.id), Number(danglingDiFact.id)].sort((a, b) => a - b);
        const expectedRestricted = [Number(restrNumDiFact.id), Number(restrSlugDiFact.id)].sort((a, b) => a - b);
        await withEngineScope(engine, async () => {
          const p21Priv = await engine.executeRaw<{ id: number }>(
            `SELECT id FROM facts WHERE id = ANY($1::bigint[]) AND ${privateProvenanceFilterUnderPolicy('facts')} ORDER BY id`,
            [p21Ids],
          );
          expect(p21Priv.map(r => Number(r.id))).toEqual(expectedVisible);
          const p21ReadersSrc = await engine.executeRaw<{ id: number }>(
            `SELECT id FROM facts WHERE id = ANY($1::bigint[]) AND ${readersSourcedFactSql('facts')} ORDER BY id`,
            [p21Ids],
          );
          expect(p21ReadersSrc.map(r => Number(r.id))).toEqual(expectedRestricted);
          const p21OriginOk = await engine.executeRaw<{ id: number }>(
            `SELECT facts.id FROM facts JOIN pages t ON t.source_id = facts.source_id AND t.slug = 'people/plain-p10' WHERE facts.id = ANY($1::bigint[]) AND ${factOriginAllowedOnTargetSql('facts', 't')} ORDER BY facts.id`,
            [p21Ids],
          );
          expect(p21OriginOk.map(r => Number(r.id))).toEqual(expectedVisible);
          const p21EnrichOk = await engine.executeRaw<{ id: number }>(
            `SELECT facts.id FROM facts JOIN pages t ON t.source_id = facts.source_id AND t.slug = 'people/plain-p10' WHERE facts.id = ANY($1::bigint[]) AND ${factReadsToReadersOfSql('facts', 't')} ORDER BY facts.id`,
            [p21Ids],
          );
          expect(p21EnrichOk.map(r => Number(r.id))).toEqual(expectedVisible);
        });
        const afterRestrictedDiDoc = await countLegacyGuardedFacts(engine, ['default']);
        expect(afterRestrictedDiDoc.restricted_origin_fanned).toBe(beforeRestrictedDiDoc.restricted_origin_fanned + 2);

        // (15) Pass 23: source:slug derivation_inputs edges resolve live public vs restricted pages;
        //      readMemberPageWithdrawal with owner:true sees owner-only-lineage withdrawn facts on the owner's member page
        const liveSlugDiFact = await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli:remember' } }, () =>
          tx.insertFact({
            entity_slug: 'people/plain-p10',
            fact: 'P23_LIVE_SOURCE_SLUG_DI_CLAIM',
            source: 'manual',
            visibility: 'world',
          }, { source_id: 'default' })));
        await engine.executeRaw(
          "INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id) VALUES ('facts', $1, 'pages', 'default:people/plain-p10')",
          [String(Number(liveSlugDiFact.id))],
        );
        await withEngineScope(engine, async () => {
          const slugDiPriv = await engine.executeRaw<{ id: number }>(
            `SELECT id FROM facts WHERE id = ANY($1::bigint[]) AND ${privateProvenanceFilterUnderPolicy('facts')}`,
            [[Number(liveSlugDiFact.id), Number(restrSlugDiFact.id)]],
          );
          expect(slugDiPriv.map(r => Number(r.id))).toEqual([Number(liveSlugDiFact.id)]);
        });

        await engine.putPage('memory/members/alice-example', {
          title: 'Alice Member Page P23',
          type: 'note',
          compiled_truth: 'Member body.',
          timeline: '',
          frontmatter: { visibility: 'world', readable_by: ['member:alice-example'] },
        }, { sourceId: 'default' });
        const ooLineageOwnFact = await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli:remember' } }, () =>
          tx.insertFact({
            entity_slug: 'people/plain-p10',
            fact: 'P23_OWNER_ONLY_LINEAGE_OWN_MEMBER_WD',
            source: 'manual',
            visibility: 'private',
          }, { source_id: 'default' })));
        await engine.executeRaw(
          "UPDATE facts SET source_markdown_slug = 'memory/members/alice-example', expired_at = now() WHERE id = $1",
          [Number(ooLineageOwnFact.id)],
        );
        await engine.executeRaw(
          "INSERT INTO owner_only_marks (row_table, row_id) VALUES ('facts', $1) ON CONFLICT DO NOTHING",
          [String(Number(ooLineageOwnFact.id))],
        );
        await engine.insertFactWithdrawal('default', 'private', 'P23_OWNER_ONLY_LINEAGE_OWN_MEMBER_WD', 'people/plain-p10', new Date().toISOString());
        await withEngineScope(engine, async () => {
          const ownerWd = await engine.readMemberPageWithdrawal({
            sourceId: 'default',
            visibility: 'private',
            fact: 'P23_OWNER_ONLY_LINEAGE_OWN_MEMBER_WD',
            entitySlug: 'people/plain-p10',
            page: 'memory/members/alice-example',
            owner: true,
            identity: ['member:alice-example'],
            satisfied: [],
          });
          expect(ownerWd?.subject).toBe('people/plain-p10');
          const memberWd = await engine.readMemberPageWithdrawal({
            sourceId: 'default',
            visibility: 'private',
            fact: 'P23_OWNER_ONLY_LINEAGE_OWN_MEMBER_WD',
            entitySlug: 'people/plain-p10',
            page: 'memory/members/alice-example',
            owner: false,
            identity: ['member:alice-example'],
            satisfied: [],
          });
          expect(memberWd).toBeNull();
        });

        // (16) Pass 24: source_id:slug derivation_inputs edges pointing to soft-deleted, quarantined, or needs_rederive pages
        //      are hidden by projectionEligibleSql and counted in doctor suppressed_origin_active
        const delP24 = await engine.putPage('notes/del-p24', {
          title: 'Deleted P24',
          type: 'note',
          compiled_truth: 'Soft-deleted source_id:slug origin.',
          timeline: '',
          frontmatter: { visibility: 'world' },
        }, { sourceId: 'default' });
        await engine.softDeletePage('notes/del-p24', { sourceId: 'default' });
        await engine.putPage('notes/quar-p24', {
          title: 'Quarantined P24',
          type: 'note',
          compiled_truth: 'Quarantined source_id:slug origin.',
          timeline: '',
          frontmatter: { visibility: 'world', quarantine: { reason: 'test', at: '2026-01-01T00:00:00Z' } },
        }, { sourceId: 'default' });
        const nrP24 = await engine.putPage('notes/nr-p24', {
          title: 'Rederive P24',
          type: 'note',
          compiled_truth: 'Needs-rederive source_id:slug origin.',
          timeline: '',
          frontmatter: { visibility: 'world' },
        }, { sourceId: 'default' });
        await engine.executeRaw(
          "INSERT INTO needs_rederive (derived_table, derived_id, reason) VALUES ('pages', $1, 'test_p24') ON CONFLICT DO NOTHING",
          [String(Number(nrP24.id))],
        );
        const beforeSupP24 = await countLegacyGuardedFacts(engine, ['default']);
        const liveControlP24 = await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli:remember' } }, () =>
          tx.insertFact({ entity_slug: 'people/plain-p10', fact: 'P24_SLUG_DI_LIVE_CONTROL', source: 'manual', visibility: 'world' }, { source_id: 'default' })));
        const supDelFact = await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli:remember' } }, () =>
          tx.insertFact({ entity_slug: 'people/plain-p10', fact: 'P24_SLUG_DI_DELETED', source: 'manual', visibility: 'world' }, { source_id: 'default' })));
        const supQuarFact = await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli:remember' } }, () =>
          tx.insertFact({ entity_slug: 'people/plain-p10', fact: 'P24_SLUG_DI_QUAR', source: 'manual', visibility: 'world' }, { source_id: 'default' })));
        const supNrFact = await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli:remember' } }, () =>
          tx.insertFact({ entity_slug: 'people/plain-p10', fact: 'P24_SLUG_DI_REDERIVE', source: 'manual', visibility: 'world' }, { source_id: 'default' })));
        expect(Number(delP24.id)).toBeGreaterThan(0);
        await engine.executeRaw(
          "INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id) VALUES ('facts', $1, 'pages', 'default:people/plain-p10'), ('facts', $2, 'pages', 'default:notes/del-p24'), ('facts', $3, 'pages', 'default:notes/quar-p24'), ('facts', $4, 'pages', 'default:notes/nr-p24')",
          [String(Number(liveControlP24.id)), String(Number(supDelFact.id)), String(Number(supQuarFact.id)), String(Number(supNrFact.id))],
        );
        const p24Elig = await engine.executeRaw<{ id: number }>(
          `SELECT id FROM facts WHERE id = ANY($1::bigint[]) AND ${projectionEligibleSql('facts', 'facts', undefined)}`,
          [[Number(liveControlP24.id), Number(supDelFact.id), Number(supQuarFact.id), Number(supNrFact.id)]],
        );
        expect(p24Elig.map(r => Number(r.id))).toEqual([Number(liveControlP24.id)]);
        const afterSupP24 = await countLegacyGuardedFacts(engine, ['default']);
        expect(afterSupP24.suppressed_origin_active).toBe(beforeSupP24.suppressed_origin_active + 3);

        // (17) Pass 25: non-member ownPage never bypasses caller privacy or restricted/owner-only page guards in readReplacementTarget & decideReplacement
        await engine.putPage('notes/p25-reader-only', {
          title: 'Reader Only P25',
          type: 'note',
          compiled_truth: 'Restricted non-member page.',
          timeline: '',
          frontmatter: { visibility: 'world', readable_by: ['member:bob-example'] },
        }, { sourceId: 'default' });
        const p25ReaderFact = await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli:remember' } }, () =>
          tx.insertFact({ entity_slug: null, fact: 'P25_READER_ONLY_NONMEMBER_OWN', source: 'manual', visibility: 'world' }, { source_id: 'default' })));
        await engine.executeRaw("UPDATE facts SET source_markdown_slug = 'notes/p25-reader-only' WHERE id = $1", [Number(p25ReaderFact.id)]);
        const p25PrivFact = await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli:remember' } }, () =>
          tx.insertFact({ entity_slug: null, fact: 'P25_PRIVATE_NONMEMBER_OWN', source: 'manual', visibility: 'world' }, { source_id: 'default' })));
        await engine.executeRaw("UPDATE facts SET source_markdown_slug = 'notes/p12-secret-entity' WHERE id = $1", [Number(p25PrivFact.id)]);
        await withEngineScope(engine, async () => {
          expect(await engine.readReplacementTarget({ targetId: Number(p25ReaderFact.id), sourceId: 'default', excludePrivate: true, ownPage: 'notes/p25-reader-only' })).toBeNull();
          await withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true, restricted: true }, async () => {
            expect(await engine.readReplacementTarget({ targetId: Number(p25PrivFact.id), sourceId: 'default', excludePrivate: true, ownPage: 'notes/p12-secret-entity' })).toBeNull();
          });
          await expect(decideReplacement(engine, 'default', {
            fact: 'P25_REPLACE_ATTEMPT',
            kind: 'fact',
            visibility: 'world',
            entity_slug: null,
            page_slug: 'notes/p12-secret-entity',
          }, Number(p25PrivFact.id), {
            pageSlug: 'notes/p12-secret-entity',
            remote: true,
            excludePrivate: true,
          })).rejects.toThrow(/No fact with id/);

          // Pass 27 SQL parity regressions:
          // (a) empty put_page: prefix stays NULL (does not fall through to private context)
          const p27EmptySess = await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli:remember' } }, () =>
            tx.insertFact({
              entity_slug: 'people/plain-p12',
              fact: 'P27_EMPTY_PREFIX_NO_CONTEXT_FALLBACK',
              source: 'mcp:put_page',
              source_session: ['put_page', ''].join(':'),
              context: 'notes/p12-secret-entity.md',
              visibility: 'world',
            }, { source_id: 'default' })));
          const p27Listed = await engine.listFactsByEntity('default', 'people/plain-p12', {
            activeOnly: true,
            visibility: ['world'],
            excludePrivate: true,
            eligibility: {},
          });
          expect(p27Listed.some(r => Number(r.id) === Number(p27EmptySess.id))).toBe(true);

          // (b) listExistingFactsForPage preserves clean absent-page unfenced rows while hiding absent member-page rows
          const p27CleanAbsent = await engine.insertFact({
            entity_slug: 'people/plain-p12',
            fact: 'P27_CLEAN_ABSENT_UNFENCED',
            source: 'mcp:remember',
            visibility: 'world',
          }, { source_id: 'default' });
          const p27MemberAbsent = await engine.insertFact({
            entity_slug: 'people/plain-p12',
            fact: 'P27_MEMBER_ABSENT_UNFENCED',
            source: 'mcp:remember',
            visibility: 'world',
          }, { source_id: 'default' });
          await engine.executeRaw(
            `UPDATE facts SET source_markdown_slug = CASE id WHEN $1 THEN 'people/p27-clean-absent' ELSE 'memory/members/bob-p27-absent' END WHERE id IN ($1, $2)`,
            [Number(p27CleanAbsent.id), Number(p27MemberAbsent.id)],
          );
          const { factOriginAllowedOnSlugSql } = await import('../src/core/access/member-facts.ts');
          const cleanAbsentRows = await engine.executeRaw<{ id: number }>(
            `SELECT id FROM facts WHERE source_id = 'default' AND source_markdown_slug = 'people/p27-clean-absent' AND ${factOriginAllowedOnSlugSql('facts', 'facts.source_markdown_slug')}`,
          );
          expect(cleanAbsentRows.some(r => Number(r.id) === Number(p27CleanAbsent.id))).toBe(true);
          const memberAbsentRows = await engine.executeRaw<{ id: number }>(
            `SELECT id FROM facts WHERE source_id = 'default' AND source_markdown_slug = 'memory/members/bob-p27-absent' AND ${factOriginAllowedOnSlugSql('facts', 'facts.source_markdown_slug')}`,
          );
          expect(memberAbsentRows.some(r => Number(r.id) === Number(p27MemberAbsent.id))).toBe(false);

          // (c) readMemberPageWithdrawal hides held backing fact whose uncreated entity sits under an unsatisfied folder rule
          await engine.executeRaw(`INSERT INTO access_policy_state (source_id) VALUES ('default') ON CONFLICT DO NOTHING`);
          await engine.executeRaw(
            `INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision, covers_derived)
             VALUES ('default', 'p27-secret-folder', 'restricted-p27/', ARRAY['member:bob-example']::text[], 1, true) ON CONFLICT DO NOTHING`,
          );
          const p27HeldWd = await engine.insertFact({
            entity_slug: 'restricted-p27/uncreated',
            fact: 'P27_HELD_RULED_WITHDRAWAL_ORACLE',
            source: 'manual',
            visibility: 'world',
          }, { source_id: 'default' });
          await engine.executeRaw(
            `UPDATE facts SET source_markdown_slug = 'memory/unattributed', expired_at = now() WHERE id = $1`,
            [Number(p27HeldWd.id)],
          );
          await engine.insertFactWithdrawal('default', 'world', 'P27_HELD_RULED_WITHDRAWAL_ORACLE', 'restricted-p27/uncreated', null);
          expect(await engine.readMemberPageWithdrawal({
            sourceId: 'default',
            visibility: 'world',
            fact: 'P27_HELD_RULED_WITHDRAWAL_ORACLE',
            entitySlug: 'restricted-p27/uncreated',
            page: 'memory/members/alice-example',
            owner: false,
            identity: ['member:alice-example'],
            satisfied: [],
          })).toBeNull();
          expect(await engine.readMemberPageWithdrawal({
            sourceId: 'default',
            visibility: 'world',
            fact: 'P27_HELD_RULED_WITHDRAWAL_ORACLE',
            entitySlug: 'restricted-p27/uncreated',
            page: 'memory/members/alice-example',
            owner: false,
            identity: ['member:alice-example'],
            satisfied: ['default:p27-secret-folder'],
          })).not.toBeNull();
          const { ownerReachesFact } = await import('../src/core/persistence/forget-prepare.ts');
          expect(await ownerReachesFact(engine, Number(p27HeldWd.id), 'default', {
            identity: ['member:alice-example'],
            satisfied: [],
          })).toBe(false);
          expect(await ownerReachesFact(engine, Number(p27HeldWd.id), 'default', {
            identity: ['member:alice-example'],
            satisfied: ['default:p27-secret-folder'],
          })).toBe(true);

          // Pass 29 SQL 3-valued NULL regression: source_markdown_slug IS NULL on a folder-ruled / pending entity must evaluate boolean TRUE (never NULL)
          const p29NullSlugFact = await engine.insertFact({
            entity_slug: 'restricted-p27/uncreated',
            fact: 'P29_NULL_SLUG_RULED_ENTITY',
            source: 'manual',
            visibility: 'world',
          }, { source_id: 'default' });
          await engine.executeRaw(`UPDATE facts SET source_markdown_slug = NULL WHERE id = $1`, [Number(p29NullSlugFact.id)]);
          expect(await ownerReachesFact(engine, Number(p29NullSlugFact.id), 'default', {
            identity: ['member:alice-example'],
            satisfied: [],
          })).toBe(true);
          const { remoteEntityFloorSql } = await import('../src/core/access/member-facts.ts');
          const floorBool = await engine.executeRaw<{ ok: boolean | null }>(
            `SELECT (${remoteEntityFloorSql('facts', true)}) AS ok FROM facts WHERE id = $1`,
            [Number(p29NullSlugFact.id)],
          );
          expect(floorBool[0]?.ok).toBe(true);
          await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [Number(p29NullSlugFact.id)]);
          await engine.insertFactWithdrawal('default', 'world', 'P29_NULL_SLUG_RULED_ENTITY', 'restricted-p27/uncreated', null);
          expect(await engine.readMemberPageWithdrawal({
            sourceId: 'default',
            visibility: 'world',
            fact: 'P29_NULL_SLUG_RULED_ENTITY',
            entitySlug: 'restricted-p27/uncreated',
            page: 'memory/members/alice-example',
            owner: false,
            identity: ['member:alice-example'],
            satisfied: [],
          })).not.toBeNull();
          // Also verify access_pending_coverage denies held facts in ownerReachesFact and readMemberPageWithdrawal (owner: false & true)
          await engine.executeRaw(`INSERT INTO access_pending_coverage (source_id, prefix, reason, revision) VALUES ('default', 'pending-p29/', 'pending', 1)`);
          const p29PendingHeld = await engine.insertFact({
            entity_slug: 'pending-p29/uncreated',
            fact: 'P29_PENDING_HELD_FACT',
            source: 'manual',
            visibility: 'world',
          }, { source_id: 'default' });
          await engine.executeRaw(`UPDATE facts SET source_markdown_slug = 'memory/unattributed', expired_at = now() WHERE id = $1`, [Number(p29PendingHeld.id)]);
          await engine.insertFactWithdrawal('default', 'world', 'P29_PENDING_HELD_FACT', 'pending-p29/uncreated', null);
          expect(await ownerReachesFact(engine, Number(p29PendingHeld.id), 'default', {
            identity: ['member:alice-example'],
            satisfied: [],
          })).toBe(false);
          expect(await engine.readMemberPageWithdrawal({
            sourceId: 'default',
            visibility: 'world',
            fact: 'P29_PENDING_HELD_FACT',
            entitySlug: 'pending-p29/uncreated',
            page: 'memory/members/alice-example',
            owner: false,
            identity: ['member:alice-example'],
            satisfied: [],
          })).toBeNull();
          expect(await engine.readMemberPageWithdrawal({
            sourceId: 'default',
            visibility: 'world',
            fact: 'P29_PENDING_HELD_FACT',
            entitySlug: 'pending-p29/uncreated',
            page: 'memory/members/alice-example',
            owner: true,
            identity: ['member:alice-example'],
            satisfied: [],
          })).toBeNull();

          // Pass 30 regressions:
          // (1) readCandidateFacts excludes cli:extract-conversation-facts rows with source_markdown_slug IS NULL
          const { readCandidateFacts } = await import('../src/core/people/candidates.ts');
          const p30NullConv = await engine.insertFact({
            entity_slug: null,
            fact: 'P30_NULL_SLUG_CONV_CANDIDATE',
            source: 'cli:extract-conversation-facts',
            visibility: 'world',
          }, { source_id: 'default' });
          await engine.executeRaw(`UPDATE facts SET source_markdown_slug = NULL WHERE id = $1`, [Number(p30NullConv.id)]);
          expect(await readCandidateFacts(engine, 'default', [Number(p30NullConv.id)])).toEqual([]);

          // (2) Widening guard keeps protecting private facts even when their holding/source page is soft-deleted or
          // quarantined or the private fact itself is withdrawn (a lower-trust writer cannot launder it into world)
          await engine.putPage('notes/p30-softdel', {
            title: 'P30 SoftDel',
            type: 'note',
            compiled_truth: 'Soft-deleted private holding page.',
            timeline: '',
          }, { sourceId: 'default' });
          await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli:remember' } }, async () => {
            const p30Priv = await tx.insertFact({
              entity_slug: 'people/plain-p10',
              fact: 'P30_SOFTDEL_PRIVATE_WIDEN_GUARD',
              source: 'manual',
              visibility: 'private',
            }, { source_id: 'default' });
            await tx.executeRaw(`UPDATE facts SET source_markdown_slug = 'notes/p30-softdel' WHERE id = $1`, [Number(p30Priv.id)]);
          }));
          await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = 'default' AND slug = 'notes/p30-softdel'`);
          await engine.insertFactWithdrawal('default', 'private', 'P30_SOFTDEL_PRIVATE_WIDEN_GUARD', 'people/plain-p10', new Date().toISOString());
          expect(await engine.listRestatedPrivateCopies({
            sourceId: 'default',
            claim: 'P30_SOFTDEL_PRIVATE_WIDEN_GUARD',
            entity: 'people/plain-p10',
            writer: 'agent_written',
          })).toHaveLength(1);
          const p30Trusted = await engine.transaction(tx => withWriteTrust(tx, { tier: 'agent_written', origin: { channel: 'mcp:put_page' } }, () =>
            tx.listTrustedPrivateCopies('default', 'people/plain-p10', [{
              row_num: 1,
              fact: 'P30_SOFTDEL_PRIVATE_WIDEN_GUARD',
              entity: 'people/plain-p10',
            }])));
          expect(p30Trusted).toHaveLength(1);
          const p30Guarded = await engine.transaction(tx => withWriteTrust(tx, { tier: 'agent_written', origin: { channel: 'mcp:put_page' } }, () =>
            guardFenceRows(tx, {
              sourceId: 'default',
              slug: 'people/plain-p10',
              incoming: JSON.stringify([{ row_num: 1, fact: 'P30_SOFTDEL_PRIVATE_WIDEN_GUARD', visibility: 'world' }]),
              rows: [{ row_num: 1, fact: 'P30_SOFTDEL_PRIVATE_WIDEN_GUARD', entity_slug: 'people/plain-p10', visibility: 'world' as 'world' | 'private', source: 'manual' }],
              cfg: async () => DEFAULT_WRITE_GATE_CONFIG,
            }, async () => {})));
          expect(p30Guarded.rows[0]?.visibility).toBe('private');

          // (3) Doctor restricted_origin_fanned honors explicit visibility: 'world' over privacy aliases,
          // and counts omitted-visibility privacy-alias origins
          await engine.putPage('notes/p30-world-alias', {
            title: 'P30 World Alias',
            type: 'note',
            compiled_truth: 'Explicit world with legacy privacy alias.',
            timeline: '',
            frontmatter: { visibility: 'world', access: 'private' },
          }, { sourceId: 'default' });
          await engine.putPage('notes/p30-unset-alias', {
            title: 'P30 Unset Alias',
            type: 'note',
            compiled_truth: 'Omitted visibility with privacy alias.',
            timeline: '',
            frontmatter: { access: 'private' },
          }, { sourceId: 'default' });
          const p30BeforeDoc = await countLegacyGuardedFacts(engine, ['default']);
          await engine.insertFact({
            entity_slug: 'people/plain-p10',
            fact: 'P30_WORLD_ALIAS_OVERRIDE_FACT',
            source: 'mcp:put_page',
            source_session: ['put_page', 'notes/p30-world-alias'].join(':'),
            visibility: 'world',
          }, { source_id: 'default' });
          expect((await countLegacyGuardedFacts(engine, ['default'])).restricted_origin_fanned).toBe(p30BeforeDoc.restricted_origin_fanned);
          await engine.insertFact({
            entity_slug: 'people/plain-p10',
            fact: 'P30_UNSET_ALIAS_GUARDED_FACT',
            source: 'mcp:put_page',
            source_session: ['put_page', 'notes/p30-unset-alias'].join(':'),
            visibility: 'world',
          }, { source_id: 'default' });
          expect((await countLegacyGuardedFacts(engine, ['default'])).restricted_origin_fanned).toBe(p30BeforeDoc.restricted_origin_fanned + 1);
        });
      } finally {
        await close();
      }
    });

    test('decide egress permits synthetic conflict-calibration datasets and public withdrawn review anchors while blocking private-origin or non-synthetic missing facts', async () => {
      const { engine, close } = await openBackend(backend);
      try {
        const sourceId = 'default';
        await engine.putPage('people/egress-public', {
          title: 'Egress Public',
          type: 'person',
          compiled_truth: 'Public page.',
          timeline: '',
          frontmatter: { visibility: 'world' },
        }, { sourceId });
        await engine.putPage('notes/egress-private', {
          title: 'Egress Private',
          type: 'note',
          compiled_truth: 'Private page.',
          timeline: '',
          frontmatter: { visibility: 'private' },
        }, { sourceId });

        const pubWd = await engine.insertFact({
          entity_slug: 'people/egress-public',
          fact: 'EGRESS_PUBLIC_WITHDRAWN_ANCHOR',
          source: 'mcp:put_page',
          source_session: ['put_page', 'people/egress-public'].join(':'),
          visibility: 'world',
        }, { source_id: sourceId });
        const privWd = await engine.insertFact({
          entity_slug: 'people/egress-public',
          fact: 'EGRESS_PRIVATE_ORIGIN_WITHDRAWN_ANCHOR',
          source: 'mcp:put_page',
          source_session: ['put_page', 'notes/egress-private'].join(':'),
          visibility: 'world',
        }, { source_id: sourceId });
        await engine.executeRaw(
          `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
           SELECT $1, 'world', 'people/egress-public', gbrain_fact_fingerprint(fact)
             FROM facts WHERE id = ANY($2::bigint[])`,
          [sourceId, [Number(pubWd.id), Number(privWd.id)]],
        );

        const cfg = readDecideConfig(await engine.getAllConfig());
        const strictCfg = { ...cfg, egressPrivate: 'deny' as const, consent: { ...cfg.consent, facts: true } };

        // 1. Synthetic conflict-calibration dataset items pass without DB rows
        const synVerdict = await checkEgress(
          engine,
          strictCfg,
          'typesafe:test',
          { fact: { text: 'Synthetic claim A', class: 'facts', fact_id: 0, source_id: 'dataset', visibility: 'world', synthetic: true } },
          [{ id: 'c:0', kind: 'choice', options: { duplicate: 'dup' }, instructions: 'judge', inputs: { candidate: { text: 'Synthetic claim B', class: 'facts', fact_id: 1, source_id: 'dataset', visibility: 'world', synthetic: true } } }],
        );
        expect(synVerdict.stateRefused).toBeUndefined();
        expect(synVerdict.refused).toEqual({});

        // 2. Non-synthetic source_id='dataset' without DB backing is refused fail-closed
        const nonSynVerdict = await checkEgress(
          engine,
          strictCfg,
          'typesafe:test',
          { fact: { text: 'Forged claim', class: 'facts', fact_id: 999999, source_id: 'dataset', visibility: 'world' } },
          [{ id: 'c:0', kind: 'choice', options: { duplicate: 'dup' }, instructions: 'judge', inputs: {} }],
        );
        expect(nonSynVerdict.stateRefused).toBe('egress_private_denied');

        // 3. Public withdrawn anchor passes ONLY when allowWithdrawn=true, not as a normal candidate
        const anchorOk = await checkEgress(
          engine,
          strictCfg,
          'typesafe:test',
          { fact: { text: 'EGRESS_PUBLIC_WITHDRAWN_ANCHOR', class: 'facts', fact_id: Number(pubWd.id), source_id: sourceId, visibility: 'world', allowWithdrawn: true } },
          [{ id: 'c:0', kind: 'choice', options: { duplicate: 'dup' }, instructions: 'judge', inputs: {} }],
        );
        expect(anchorOk.stateRefused).toBeUndefined();

        const candBlocked = await checkEgress(
          engine,
          strictCfg,
          'typesafe:test',
          { fact: { text: 'EGRESS_PUBLIC_WITHDRAWN_ANCHOR', class: 'facts', fact_id: Number(pubWd.id), source_id: sourceId, visibility: 'world' } },
          [{ id: 'c:0', kind: 'choice', options: { duplicate: 'dup' }, instructions: 'judge', inputs: {} }],
        );
        expect(candBlocked.stateRefused).toBe('egress_private_denied');

        // 4. Private-origin withdrawn anchor is STILL refused even when allowWithdrawn=true
        const privAnchorBlocked = await checkEgress(
          engine,
          strictCfg,
          'typesafe:test',
          { fact: { text: 'EGRESS_PRIVATE_ORIGIN_WITHDRAWN_ANCHOR', class: 'facts', fact_id: Number(privWd.id), source_id: sourceId, visibility: 'world', allowWithdrawn: true } },
          [{ id: 'c:0', kind: 'choice', options: { duplicate: 'dup' }, instructions: 'judge', inputs: {} }],
        );
        expect(privAnchorBlocked.stateRefused).toBe('egress_private_denied');

        // 5. Unmanaged consolidate skips private-origin world facts targeting a public page (even in a mixed bucket exercising withoutReadersSourced) and remote dry-run hides private targets in default source
        await engine.putPage('people/pub-cons-p40', { title: 'Pub Cons', type: 'person', compiled_truth: 'Public body.', timeline: '', frontmatter: {} }, { sourceId });
        const embPriv = '[' + [1, ...new Array(1535).fill(0)].join(',') + ']';
        const embPub = '[' + [0, 1, ...new Array(1534).fill(0)].join(',') + ']';
        for (let i = 0; i < 3; i++) {
          const pf = await engine.insertFact({
            entity_slug: 'people/pub-cons-p40',
            fact: 'P40_PRIV_ORIGIN_CONSOL',
            source: 'mcp:put_page',
            source_session: ['put_page', 'notes/egress-private'].join(':'),
            visibility: 'world',
          }, { source_id: sourceId });
          await engine.executeRaw(`UPDATE facts SET embedding = $2::halfvec, embedding_model = 'test', embedded_text_hash = md5(fact), valid_from = now() - interval '3 days' WHERE id = $1`, [Number(pf.id), embPriv]);
          const cleanF = await engine.insertFact({
            entity_slug: 'people/pub-cons-p40',
            fact: 'P40_PUBLIC_CLEAN_CONSOL',
            source: 'mcp:remember',
            visibility: 'world',
          }, { source_id: sourceId });
          await engine.executeRaw(`UPDATE facts SET embedding = $2::halfvec, embedding_model = 'test', embedded_text_hash = md5(fact), valid_from = now() - interval '3 days' WHERE id = $1`, [Number(cleanF.id), embPub]);
          const privTgtF = await engine.insertFact({
            entity_slug: 'notes/egress-private',
            fact: 'P40_PRIV_TARGET_DRYRUN',
            source: 'mcp:remember',
            visibility: 'world',
          }, { source_id: sourceId });
          await engine.executeRaw(`UPDATE facts SET embedding = $2::halfvec, embedding_model = 'test', embedded_text_hash = md5(fact), valid_from = now() - interval '3 days' WHERE id = $1`, [Number(privTgtF.id), embPriv]);
        }
        // Positive control: local dry-run (remote: false) sees both notes/egress-private and clean public cluster, NEVER P40_PRIV_ORIGIN_CONSOL
        const dryLoc = await runPhaseConsolidate(engine, { sourceId, dryRun: true, remote: false, minFactsPerBucket: 2, minOldestAgeMs: 0, clusterThreshold: 0.5 });
        expect(dryLoc.status).toBe('ok');
        const dryLocClusters = ((dryLoc.details as { clusters?: Array<{ entity_slug: string; claim: string | null }> } | undefined)?.clusters ?? []);
        expect(dryLocClusters.some(c => c.entity_slug === 'notes/egress-private' && c.claim === 'P40_PRIV_TARGET_DRYRUN')).toBe(true);
        expect(dryLocClusters.some(c => c.claim === 'P40_PRIV_ORIGIN_CONSOL')).toBe(false);
        expect(dryLocClusters.some(c => c.entity_slug === 'people/pub-cons-p40' && c.claim === 'P40_PUBLIC_CLEAN_CONSOL')).toBe(true);

        // Remote dry-run (remote: true) redacts notes/egress-private completely while keeping clean public cluster
        const dryRem = await runPhaseConsolidate(engine, { sourceId, dryRun: true, remote: true, minFactsPerBucket: 2, minOldestAgeMs: 0, clusterThreshold: 0.5 });
        expect(dryRem.status).toBe('ok');
        const dryRemClusters = ((dryRem.details as { clusters?: Array<{ entity_slug: string; claim: string | null }> } | undefined)?.clusters ?? []);
        expect(dryRemClusters.some(c => c.entity_slug === 'notes/egress-private' || c.claim === 'P40_PRIV_ORIGIN_CONSOL')).toBe(false);
        expect(dryRemClusters.some(c => c.entity_slug === 'people/pub-cons-p40' && c.claim === 'P40_PUBLIC_CLEAN_CONSOL')).toBe(true);

        // Live unmanaged consolidation promotes ONLY the clean public claim onto people/pub-cons-p40, never the private-origin claim
        const liveCons = await runPhaseConsolidate(engine, { sourceId, dryRun: false, minFactsPerBucket: 2, minOldestAgeMs: 0, clusterThreshold: 0.5 });
        expect(liveCons.status).toBe('ok');
        const pubTakes = await engine.executeRaw<{ claim: string }>(`SELECT t.claim FROM takes t JOIN pages p ON p.id = t.page_id WHERE p.source_id = $1 AND p.slug = 'people/pub-cons-p40'`, [sourceId]);
        expect(pubTakes.map(t => t.claim)).toEqual(['P40_PUBLIC_CLEAN_CONSOL']);

        // 6. guardRemoteForget aligns with readForgetTarget on soft-deleted-page operator_curated world fact (files proposal, never skips silently)
        await engine.putPage('people/softdel-forget-p40', { title: 'Soft Del', type: 'person', compiled_truth: 'Body.', timeline: '', frontmatter: {} }, { sourceId });
        let sdFactId = 0;
        await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli:remember' } }, async () => {
          const f = await tx.insertFact({ entity_slug: 'people/softdel-forget-p40', fact: 'P40_SOFTDEL_OP_CURATED', source: 'manual', visibility: 'world' }, { source_id: sourceId });
          sdFactId = Number(f.id);
        }));
        await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = 'people/softdel-forget-p40'`, [sourceId]);
        await expect(guardRemoteForget(engine, {
          sourceId,
          factId: sdFactId,
          principal: { kind: 'oauth_client', id: 'p40-agent' },
          reason: 'cleanup',
          excludePrivate: true,
        })).rejects.toMatchObject({ canonical: 'forget_requires_owner' });

        // 7. Pass 45 regressions:
        // (a) checkEgress refuses normally forgotten (expired_at set + fact_withdrawals) world fact unless allowWithdrawn=true,
        //     and an allowWithdrawn=true state item never admits a non-allowWithdrawn question item for the same fact id.
        const normForgotten = await engine.insertFact({
          entity_slug: 'people/pub-cons-p40',
          fact: 'P45_NORMALLY_FORGOTTEN_WORLD',
          source: 'mcp:remember',
          visibility: 'world',
        }, { source_id: sourceId });
        const normForgottenId = Number(normForgotten.id);
        await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [normForgottenId]);
        await engine.insertFactWithdrawal(sourceId, 'world', 'P45_NORMALLY_FORGOTTEN_WORLD', 'people/pub-cons-p40', null);
        const egressFactsCfg = { ...cfg, egressPrivate: 'deny' as const, consent: { ...cfg.consent, facts: true } };
        const egressDenied = await checkEgress(
          engine,
          egressFactsCfg,
          'typesafe:test',
          { s1: { class: 'facts', source_id: sourceId, fact_id: normForgottenId, visibility: 'world', text: 'P45_NORMALLY_FORGOTTEN_WORLD' } },
          [{ id: 'q1', kind: 'choice', options: { duplicate: 'dup' }, instructions: 'judge', inputs: {} }],
        );
        expect(egressDenied.stateRefused).toBe('egress_private_denied');
        const egressMixed = await checkEgress(
          engine,
          egressFactsCfg,
          'typesafe:test',
          { s1: { class: 'facts', source_id: sourceId, fact_id: normForgottenId, visibility: 'world', allowWithdrawn: true, text: 'P45_NORMALLY_FORGOTTEN_WORLD' } },
          [{ id: 'q1', kind: 'choice', options: { duplicate: 'dup' }, instructions: 'judge', inputs: { i1: { class: 'facts', source_id: sourceId, fact_id: normForgottenId, visibility: 'world', text: 'P45_NORMALLY_FORGOTTEN_WORLD' } } }],
        );
        expect(egressMixed.stateRefused).toBeUndefined();
        expect(egressMixed.refused.q1).toBe('egress_private_denied');

        // (b) pageReadsToReadersOfSql / factOriginAllowedOnTargetSql blocks covers_derived=true -> covers_derived=false downgrade even with identical readable_by.
        await engine.ensureAccessPolicyState(sourceId);
        await engine.applyAccessRuleChanges(sourceId, {
          remove: [],
          insert: [
            { rule_id: 'p45-derived', prefix: 'p45-derived/', readable_by: ['member:alice-example'], covers_derived: true },
            { rule_id: 'p45-raw', prefix: 'p45-raw/', readable_by: ['member:alice-example'], covers_derived: false },
          ],
          pending: [],
          revision: 101,
          actor: 'test',
        });
        await engine.putPage('p45-derived/origin', { title: 'Derived Origin', type: 'note', compiled_truth: 'Secret.', timeline: '', frontmatter: {} }, { sourceId });
        await engine.putPage('p45-raw/target', { title: 'Raw Target', type: 'note', compiled_truth: 'Raw.', timeline: '', frontmatter: {} }, { sourceId });
        const p45DerivFact = await engine.insertFacts([{
          entity_slug: 'people/pub-cons-p40',
          source_markdown_slug: 'p45-derived/origin',
          row_num: 1,
          fact: 'P45_COVERS_DERIVED_DOWNGRADE',
          source: 'manual',
          visibility: 'world',
        }], { source_id: sourceId });
        const downgradeCheck = await engine.executeRaw<{ allowed: boolean }>(
          `SELECT ${withoutCallerAccess(() => withEngineScope(engine, () => factOriginAllowedOnTargetSql('f', 't')))} AS allowed
           FROM facts f JOIN pages t ON t.source_id = f.source_id AND t.slug = 'p45-raw/target'
           WHERE f.id = $1`,
          [Number(p45DerivFact.ids[0])],
        );
        expect(downgradeCheck[0]?.allowed).toBe(false);

        // (c) Callerless readReplacementTarget with excludePrivate=true honors explicit ownPage override on a plain page
        //     (engine-parity/first-day-fact-bindings contract) while still refusing a folder-ruled non-member ownPage.
        const p45FolderOwn = await engine.insertFacts([{
          entity_slug: 'people/pub-cons-p40',
          source_markdown_slug: 'p45-derived/origin',
          row_num: 2,
          fact: 'P45_NON_MEMBER_FOLDER_OWN_PAGE',
          source: 'manual',
          visibility: 'world',
        }], { source_id: sourceId });
        const replFolderOwn = await withoutCallerAccess(() => engine.readReplacementTarget({
          targetId: Number(p45FolderOwn.ids[0]),
          sourceId,
          excludePrivate: true,
          ownPage: 'p45-derived/origin',
        }));
        expect(replFolderOwn).toBeNull();
      } finally {
        await close();
      }
    });
  });
}
