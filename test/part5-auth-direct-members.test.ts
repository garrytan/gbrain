import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { OauthClientInsert } from '../src/core/engine-sql/oauth-clients.ts';
import type { OauthClientGrantPersist } from '../src/core/engine-sql/client-grants.ts';
import { readSharedFromColumns } from '../src/core/grants/model.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => { await engine?.disconnect(); }, 30_000);

const policyChanges = (ruleId: string, prefix: string, pending: string[] = []) => ({
  remove: [],
  insert: [{ rule_id: ruleId, prefix, readable_by: ['world'], covers_derived: true }],
  pending,
  revision: 1,
  actor: 'fixture',
});

const grantPersist = (clientId: string): OauthClientGrantPersist => ({
  client_id: clientId, expected_revision: 0, scope: 'read', source_id: null, federated_read: [], source_grant: 'none',
  takes_holders: null, bound_slug_prefixes: null, allowed_operations: null, bound_tools: null, bound_source_id: null,
  bound_brain_id: null, delegated_slug_prefixes: null, delegated_namespace: 'job', bound_max_concurrent: 1,
  budget_usd_per_day: null, surface: null, surface_set_by: null, token_ttl: null, grant_profile: null,
  grant_revision: 1, grant_repair_reasons: [], private_pages: 'granted_sources', private_facts: 'granted_sources',
  legacy_jobs: { brain_id: null, federated_read: [], scopes: ['read'], allowed_operations: null, max_concurrent: 1, budget_usd_per_day: null },
  audit: { actor: 'fixture', action: 'fixture', before_grant: '{}', after_grant: '{}' },
});

const oauthToken = (clientId: string, tokenHash: string, tokenType: 'access' | 'refresh') => ({
  token_hash: tokenHash, token_type: tokenType, client_id: clientId, scopes: ['read'],
  expires_at: 2_000_000_000, resource: null, created_at: 1_700_000_000,
});

async function policySource(sourceId: string): Promise<void> {
  await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [sourceId]);
  await engine.ensureAccessPolicyState(sourceId);
}

async function coverage(sourceId: string) {
  return engine.listAccessCoverage(sourceId).then(rows => rows.map(row => ({ ...row, revision: row.revision == null ? null : Number(row.revision) })));
}

describe('direct auth members retain their compound-write contracts', () => {
  test('replaceAccessInvalidCoverage rolls back its delete when a later replacement is refused', async () => {
    const sourceId = 'part5-invalid-coverage';
    await policySource(sourceId);
    await engine.replaceAccessInvalidCoverage(sourceId, ['old/'], { reason: 'old' });
    const before = await coverage(sourceId);

    await expect(engine.replaceAccessInvalidCoverage(sourceId, ['new/', 'new/'], { reason: 'new' })).rejects.toMatchObject({ code: '23505' });

    expect(await coverage(sourceId)).toEqual(before);
  });

  test('applyAccessRuleChanges rolls back removes and earlier inserts when a later insert is refused', async () => {
    const sourceId = 'part5-rule-changes';
    await policySource(sourceId);
    await engine.applyAccessRuleChanges(sourceId, policyChanges('team', 'team/', ['team/']));
    const beforeRules = await engine.listAccessRules(sourceId);
    const beforeCoverage = await coverage(sourceId);

    await expect(engine.applyAccessRuleChanges(sourceId, {
      remove: ['team'],
      insert: [
        { rule_id: 'new', prefix: 'new/', readable_by: ['world'], covers_derived: true },
        { rule_id: 'new', prefix: 'other/', readable_by: ['world'], covers_derived: true },
      ],
      pending: ['new/'],
      revision: 2,
      actor: 'fixture',
    })).rejects.toMatchObject({ code: '23505' });

    expect(await engine.listAccessRules(sourceId)).toEqual(beforeRules);
    expect(await coverage(sourceId)).toEqual(beforeCoverage);
  });

  test('finishAccessRestamp rolls back page restamps when its later coverage clear is interrupted', async () => {
    const sourceId = 'part5-finish-restamp';
    await policySource(sourceId);
    await engine.putPage('notes/page', { type: 'note', title: 'Page', compiled_truth: '', timeline: '', frontmatter: {} }, { sourceId });
    await engine.insertAccessPolicyRevision({ source_id: sourceId, revision: 1, rules: [], digest: 'part5-finish-restamp', change_kind: 'unchanged', origin: 'fixture', operation_id: null, proposed_by: null, approved_by: null, approved: false });
    await engine.applyAccessRuleChanges(sourceId, policyChanges('notes', 'notes/', ['notes/']));
    const [beforePage] = await engine.executeRaw<{ folder_rule_ids: string[] | null }>('SELECT folder_rule_ids FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, 'notes/page']);
    const beforeCoverage = await coverage(sourceId);
    const [beforeRevision] = await engine.executeRaw<{ unapplied: boolean }>('SELECT applied_at IS NULL AS unapplied FROM access_policy_revisions WHERE source_id = $1 AND revision = 1', [sourceId]);

    const executeRaw = engine.executeRaw;
    let interrupted = false;
    engine.executeRaw = async function(this: BrainEngine, sql, params) {
      if (!interrupted && /DELETE FROM access_pending_coverage/.test(sql) && /reason = 'pending'/.test(sql)) {
        interrupted = true;
        throw new Error('simulated later restamp failure');
      }
      return executeRaw.call(this, sql, params);
    } as BrainEngine['executeRaw'];
    try {
      await expect(engine.finishAccessRestamp(sourceId)).rejects.toThrow('simulated later restamp failure');
    } finally {
      engine.executeRaw = executeRaw;
    }

    const [afterPage] = await engine.executeRaw<{ folder_rule_ids: string[] | null }>('SELECT folder_rule_ids FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, 'notes/page']);
    const [afterRevision] = await engine.executeRaw<{ unapplied: boolean }>('SELECT applied_at IS NULL AS unapplied FROM access_policy_revisions WHERE source_id = $1 AND revision = 1', [sourceId]);
    expect(afterPage).toEqual(beforePage);
    expect(await coverage(sourceId)).toEqual(beforeCoverage);
    expect(afterRevision).toEqual(beforeRevision);
  });

  test('issueOauthTokens rolls back a prior token when a later token conflicts', async () => {
    const clientId = 'part5-oauth-tokens';
    await engine.insertOauthClient({ client_id: clientId, client_name: clientId });

    await expect(engine.issueOauthTokens([
      oauthToken(clientId, 'part5-oauth-duplicate', 'access'),
      oauthToken(clientId, 'part5-oauth-duplicate', 'refresh'),
    ])).rejects.toMatchObject({ code: '23505' });

    const rows = await engine.executeRaw<{ token_type: string }>('SELECT token_type FROM oauth_tokens WHERE token_hash = $1', ['part5-oauth-duplicate']);
    expect(rows).toEqual([]);
  });

  test('runs OAuth token and policy members inside an existing transaction', async () => {
    const clientId = 'part5-nested-success-client';
    const sourceId = 'part5-nested-success-policy';
    await engine.insertOauthClient({ client_id: clientId, client_name: clientId });
    await policySource(sourceId);

    await engine.transaction(async tx => {
      await tx.issueOauthTokens([
        oauthToken(clientId, 'part5-nested-success-access', 'access'),
        oauthToken(clientId, 'part5-nested-success-refresh', 'refresh'),
      ]);
      await tx.lockAccessPolicy(sourceId);
      await tx.applyAccessRuleChanges(sourceId, policyChanges('nested', 'nested/', ['nested/']));
    });

    expect(await engine.executeRaw('SELECT token_type FROM oauth_tokens WHERE client_id = $1 ORDER BY token_type', [clientId])).toEqual([
      { token_type: 'access' }, { token_type: 'refresh' },
    ]);
    expect((await engine.listAccessRules(sourceId)).map(row => row.rule_id)).toEqual(['nested']);
  });

  test('rolls back OAuth token and policy members when the caller aborts its transaction', async () => {
    const clientId = 'part5-nested-abort-client';
    const sourceId = 'part5-nested-abort-policy';
    await engine.insertOauthClient({ client_id: clientId, client_name: clientId });
    await policySource(sourceId);

    await expect(engine.transaction(async tx => {
      await tx.issueOauthTokens([
        oauthToken(clientId, 'part5-nested-abort-access', 'access'),
        oauthToken(clientId, 'part5-nested-abort-refresh', 'refresh'),
      ]);
      await tx.lockAccessPolicy(sourceId);
      await tx.applyAccessRuleChanges(sourceId, policyChanges('nested', 'nested/', ['nested/']));
      throw new Error('caller aborts outer transaction');
    })).rejects.toThrow('caller aborts outer transaction');

    expect(await engine.executeRaw('SELECT 1 FROM oauth_tokens WHERE client_id = $1', [clientId])).toEqual([]);
    expect(await engine.listAccessRules(sourceId)).toEqual([]);
    expect(await coverage(sourceId)).toEqual([]);
  });

  test('aborts its outer PGLite transaction when a direct-member constraint error is caught', async () => {
    const clientId = 'part5-nested-caught-client';
    await engine.insertOauthClient({ client_id: clientId, client_name: clientId });

    await engine.transaction(async tx => {
      try {
        await tx.issueOauthTokens([
          oauthToken(clientId, 'part5-nested-caught-inline', 'access'),
          oauthToken(clientId, 'part5-nested-caught-inline', 'refresh'),
        ]);
      } catch (error) {
        expect(error).toMatchObject({ code: '23505' });
      }
    });
    expect(await engine.executeRaw('SELECT 1 FROM oauth_tokens WHERE token_hash = $1', ['part5-nested-caught-inline'])).toEqual([]);
  });

  test('lets a caller savepoint contain caught OAuth and policy member errors', async () => {
    const clientId = 'part5-nested-caught-savepoint-client';
    const sourceId = 'part5-nested-caught-savepoint-policy';
    await engine.insertOauthClient({ client_id: clientId, client_name: clientId });
    await policySource(sourceId);

    await engine.transaction(async tx => {
      try {
        await tx.transaction(inner => inner.issueOauthTokens([
          oauthToken(clientId, 'part5-nested-caught-savepoint', 'access'),
          oauthToken(clientId, 'part5-nested-caught-savepoint', 'refresh'),
        ]));
      } catch (error) {
        expect(error).toMatchObject({ code: '23505' });
      }
      await tx.issueOauthTokens([oauthToken(clientId, 'part5-nested-caught-survives', 'access')]);
      await tx.lockAccessPolicy(sourceId);
      try {
        await tx.transaction(inner => inner.applyAccessRuleChanges(sourceId, {
          remove: [],
          insert: [
            { rule_id: 'rejected', prefix: 'rejected/', readable_by: ['world'], covers_derived: true },
            { rule_id: 'rejected', prefix: 'other/', readable_by: ['world'], covers_derived: true },
          ],
          pending: ['rejected/'],
          revision: 1,
          actor: 'fixture',
        }));
      } catch (error) {
        expect(error).toMatchObject({ code: '23505' });
      }
      await tx.applyAccessRuleChanges(sourceId, policyChanges('survives', 'survives/', ['survives/']));
    });
    expect(await engine.executeRaw('SELECT 1 FROM oauth_tokens WHERE token_hash = $1', ['part5-nested-caught-savepoint'])).toEqual([]);
    expect(await engine.executeRaw<{ token_type: string }>('SELECT token_type FROM oauth_tokens WHERE token_hash = $1', ['part5-nested-caught-survives'])).toEqual([
      { token_type: 'access' },
    ]);
    expect((await engine.listAccessRules(sourceId)).map(row => row.rule_id)).toEqual(['survives']);
    expect(await coverage(sourceId)).toEqual([{ prefix: 'survives/', reason: 'pending', detail: null, revision: 1 }]);
  });

  test('persistOauthClientGrant rolls back its grant and audit when a private-axis write is interrupted', async () => {
    const clientId = 'part5-grant-persist';
    await engine.insertOauthClient({ client_id: clientId, client_name: clientId });
    const executeRaw = engine.executeRaw;
    engine.executeRaw = async function(this: BrainEngine, sql, params) {
      if (/UPDATE oauth_clients SET private_pages/.test(sql)) throw new Error('simulated private-axis failure');
      return executeRaw.call(this, sql, params);
    } as BrainEngine['executeRaw'];
    try {
      await expect(engine.persistOauthClientGrant(grantPersist(clientId))).rejects.toThrow('simulated private-axis failure');
    } finally {
      engine.executeRaw = executeRaw;
    }
    const [client] = await engine.executeRaw<{ grant_revision: number; private_pages: string; private_facts: string }>(
      'SELECT grant_revision, private_pages, private_facts FROM oauth_clients WHERE client_id = $1', [clientId]);
    expect(client).toEqual({ grant_revision: 0, private_pages: 'none', private_facts: 'none' });
    expect(await engine.executeRaw('SELECT 1 FROM oauth_grant_audit WHERE client_id = $1', [clientId])).toEqual([]);
  });

  test('leaves caught non-SQL direct-member failures to the caller transaction boundary', async () => {
    const inlineClientId = 'part5-grant-caught-inline';
    const savepointClientId = 'part5-grant-caught-savepoint';
    await engine.insertOauthClient({ client_id: inlineClientId, client_name: inlineClientId });
    await engine.insertOauthClient({ client_id: savepointClientId, client_name: savepointClientId });
    const executeRaw = engine.executeRaw;
    engine.executeRaw = async function(this: BrainEngine, sql, params) {
      if (/UPDATE oauth_clients SET private_pages/.test(sql)) throw new Error('simulated caught private-axis failure');
      return executeRaw.call(this, sql, params);
    } as BrainEngine['executeRaw'];
    try {
      await engine.transaction(async tx => {
        try {
          await tx.persistOauthClientGrant(grantPersist(inlineClientId));
        } catch (error) {
          expect(error).toBeInstanceOf(Error);
          expect((error as Error).message).toBe('simulated caught private-axis failure');
        }
      });
      await engine.transaction(async tx => {
        try {
          await tx.transaction(inner => inner.persistOauthClientGrant(grantPersist(savepointClientId)));
        } catch (error) {
          expect(error).toBeInstanceOf(Error);
          expect((error as Error).message).toBe('simulated caught private-axis failure');
        }
      });
    } finally {
      engine.executeRaw = executeRaw;
    }

    const rows = await engine.executeRaw<{ client_id: string; grant_revision: number; private_pages: string; private_facts: string }>(
      'SELECT client_id, grant_revision, private_pages, private_facts FROM oauth_clients WHERE client_id IN ($1, $2) ORDER BY client_id', [inlineClientId, savepointClientId]);
    expect(rows).toEqual([
      { client_id: inlineClientId, grant_revision: 1, private_pages: 'none', private_facts: 'none' },
      { client_id: savepointClientId, grant_revision: 0, private_pages: 'none', private_facts: 'none' },
    ]);
    expect(await engine.executeRaw<{ client_id: string }>('SELECT client_id FROM oauth_grant_audit WHERE client_id IN ($1, $2)', [inlineClientId, savepointClientId])).toEqual([
      { client_id: inlineClientId },
    ]);
  });

  test('insertOauthClient preserves supplied read-shared revision while null and omitted stamps stay off', async () => {
    const base = { client_name: 'Part 5 OAuth client', grant_revision: 3 } satisfies Omit<OauthClientInsert, 'client_id'>;
    const matched: OauthClientInsert = { ...base, client_id: 'part5-read-shared-match', read_shared_revision: 3 };
    const explicitNull: OauthClientInsert = { ...base, client_id: 'part5-read-shared-null', read_shared_revision: null };
    const omitted: OauthClientInsert = { ...base, client_id: 'part5-read-shared-omitted' };
    await engine.insertOauthClient(matched);
    await engine.insertOauthClient(explicitNull);
    await engine.insertOauthClient(omitted);

    const clients = await Promise.all([matched, explicitNull, omitted].map(row => engine.readOauthClientForUpdate(row.client_id)));
    expect(clients.map(row => row?.read_shared_revision)).toEqual([3, null, null]);
    expect(clients.map(row => readSharedFromColumns(row?.read_shared_revision, row?.grant_revision))).toEqual([true, false, false]);
  });
});
