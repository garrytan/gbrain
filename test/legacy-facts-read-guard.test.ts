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
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { setOwner, setOwnerReadsRestricted } from '../src/core/access/owner.ts';
import { bindCredential } from '../src/core/access/members.ts';
import { applyApproved, previewApply, proposeRevision } from '../src/core/access/policy.ts';
import { listUnattributedFacts } from '../src/core/review-lists.ts';
import { legacyFactsReadGuardCheck, countLegacyGuardedFacts } from '../src/commands/doctor/checks/legacy-facts-read-guard.ts';
import { testBackends, requirePostgresTestDatabase } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const OWNER = 'owner-example';
const ALICE = 'alice-example';
const BOB = 'bob-example';

let sharedPglite: PGLiteEngine | null = null;
const HAS_PGLITE = testBackends().includes('pglite');

beforeAll(async () => {
  if (!HAS_PGLITE) return;
  sharedPglite = new PGLiteEngine();
  await sharedPglite.connect({});
  await sharedPglite.initSchema();
});

afterAll(async () => {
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

  // 8. Unattributed withdrawn fact to verify listUnattributedFacts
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

        // 1. Direct engine fact list calls (activeOnly: true without explicit eligibility)
        const localActive = await engine.listFactsByEntity(fx.sourceId, 'people/target-example', {
          activeOnly: true,
        });
        const localActiveText = localActive.map((f) => f.fact).join('\n');
        expect(localActiveText).toContain(fx.tokens.control);
        for (const tok of forbiddenAlways) expect(localActiveText).not.toContain(tok);

        // With excludePrivate: true on engine reads, restricted origins are hidden too
        const privateFiltered = await engine.listFactsByEntity(fx.sourceId, 'people/target-example', {
          activeOnly: true,
          visibility: ['world'], excludePrivate: true,
        });
        const privateFilteredText = privateFiltered.map((f) => f.fact).join('\n');
        expect(privateFilteredText).toContain(fx.tokens.control);
        for (const tok of forbiddenForRemote) expect(privateFilteredText).not.toContain(tok);
        expect(privateFiltered.length).toBe(1);

        // Other engine fact readers: listFactsSince, listFactsKeyset, listFactsBySession
        const sinceRows = await engine.listFactsSince(fx.sourceId, new Date(0), {
          activeOnly: true,
          visibility: ['world'], excludePrivate: true,
        });
        const sinceText = sinceRows.map((f) => f.fact).join('\n');
        expect(sinceText).toContain(fx.tokens.control);
        for (const tok of forbiddenForRemote) expect(sinceText).not.toContain(tok);

        const keysetRows = await engine.listFactsKeyset(fx.sourceId, null, {
          activeOnly: true,
          visibility: ['world'], excludePrivate: true,
          limit: 50,
        });
        const keysetText = keysetRows.map((f) => f.fact).join('\n');
        expect(keysetText).toContain(fx.tokens.control);
        for (const tok of forbiddenForRemote) expect(keysetText).not.toContain(tok);

        const sessionRows = await engine.listFactsBySession(fx.sourceId, 'sess-legacy-test', {
          activeOnly: true,
          visibility: ['world'], excludePrivate: true,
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

        // 3. Ontology, counts, health, and unattributed reads never leak withdrawn/suppressed rows
        const ontology = await engine.getOntology('people/target-example', {
          sourceId: fx.sourceId,
          visibility: ['world'], excludePrivate: true,
        });
        const ontologyStr = JSON.stringify(ontology);
        expect(ontologyStr).not.toContain('salary');
        expect(ontologyStr).not.toContain('budget');
        expect(ontologyStr).not.toContain('health');
        expect(ontologyStr).not.toContain('archived');
        expect(ontologyStr).not.toContain('quarantine');
        expect(ontologyStr).not.toContain('derived');

        const dims = await engine.discoverOntologyDimensions({ sourceId: fx.sourceId });
        const dimsStr = JSON.stringify(dims);
        expect(dimsStr).not.toContain('salary');
        expect(dimsStr).not.toContain('archived');
        expect(dimsStr).not.toContain('quarantine');

        const conflicts = await engine.findOntologyConflicts({
          sourceId: fx.sourceId,
          visibility: ['world'], excludePrivate: true,
        });
        const conflictsStr = JSON.stringify(conflicts);
        expect(conflictsStr).not.toContain('salary');
        expect(conflictsStr).not.toContain('archived');
        expect(conflictsStr).not.toContain('quarantine');

        const health = await engine.getFactsHealth(fx.sourceId);
        // Out of 8 inserted facts: withdrawn (2), deleted (1), quarantined (1) are excluded from total_active;
        // control (1) + folderRestricted (1) + privateOrigin (1) + diRestricted (1) = 4 local active rows
        expect(health.total_active).toBe(4);
        expect(health.total_expired).toBeGreaterThanOrEqual(2);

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
        // suppressed_origin_active = 2 (deletedOrigin + quarantinedOrigin)
        // total_guarded = 7 (distinct union; control normal fact is NOT counted)
        expect(check.name).toBe('legacy_facts_read_guard');
        expect(check.status).toBe('warn');
        expect(check.fix).toBeUndefined();
        expect(check.fix_unavailable_reason).toBe('no_safe_automatic_fix');
        expect(counts).toEqual({
          dry_run_only: true,
          mutation_performed: false,
          total_guarded: 7,
          withdrawn_still_active: 2,
          restricted_origin_fanned: 3,
          suppressed_origin_active: 2,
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
          source_session: 'put_page:people/target-example',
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
  });
}
