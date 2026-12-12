/**
 * Typed OIDC mapped-client grant projection & eligibility tests (GST-6451).
 *
 * Proves PGLite + RustEngine typed-member parity (+0 raw SQL), strict read/write
 * scope allowlist, template eligibility refusals, live rescope/archive/delete
 * propagation, --read-shared expansion without widening private_pages/facts,
 * explicit non-undefined AuthInfo security fields, and single expiry deadline.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { OauthClientRow } from '../src/core/engine-sql/oauth-clients.ts';
import { capabilityMissing } from '../src/core/rust-engine/errors.ts';
import { NO_SOURCES } from '../src/core/source-id.ts';
import { OIDC_TOKEN_REJECTED_MESSAGE, OidcProviderUnavailableError } from '../src/core/oidc/errors.ts';
import {
  OIDC_ALLOWED_SCOPES,
  REQUIRED_OIDC_CLIENT_COLUMNS,
  evaluateOidcClientTemplateEligibility,
  inspectOidcClientStartupWarnings,
  verifyMappedClient,
  type OidcGrantEngine,
  type VerifiedOidcGrantInput,
} from '../src/core/oidc/grant-projection.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

const RESOURCE_URL = new URL('https://brain.acme-example.test/mcp');
const NOW_SEC = 1_800_000_000;

function baseIdentity(overrides: Partial<VerifiedOidcGrantInput> = {}): VerifiedOidcGrantInput {
  return {
    issuer: 'https://idp.acme-example.test',
    subject: 'alice-example-sub',
    subjectKey: 'oidc:0123456789abcdef0123456789abcdef',
    actorTag: 'oidc:deadbeef:0123456789ab',
    matchedGroup: 'brain-writers',
    clientId: 'gbrain_cl_oidc_writer',
    issuedAt: NOW_SEC - 60,
    expiresAt: NOW_SEC + 3600,
    ...overrides,
  };
}

describe('OIDC mapped-client grant projection (GST-6451)', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite', data_dir: 'memory://' });
    await engine.initSchema();
  }, 60_000);

  afterAll(async () => {
    await engine.disconnect();
  });

  beforeEach(async () => {
    await resetPgliteState(engine);
    await engine.executeRaw(`DELETE FROM oauth_clients`);
    await engine.executeRaw(`DELETE FROM guest_sources`);
    await engine.executeRaw(`DELETE FROM sources WHERE id <> 'default'`);
    await engine.executeRaw(`UPDATE sources SET archived = false, config = '{}'::jsonb WHERE id = 'default'`);
  });

  async function seedClient(overrides: Partial<Record<string, unknown>> = {}): Promise<void> {
    const id = String(overrides.client_id ?? 'gbrain_cl_oidc_writer');
    const name = String(overrides.client_name ?? 'OIDC Writers');
    const scope = overrides.scope === undefined ? 'read write' : overrides.scope;
    const sourceId = overrides.source_id === undefined ? 'default' : overrides.source_id;
    const federatedRead = overrides.federated_read === undefined ? ['default'] : overrides.federated_read;
    const sourceGrant = overrides.source_grant === undefined ? null : overrides.source_grant;
    const boundSlugPrefixes = overrides.bound_slug_prefixes === undefined ? null : overrides.bound_slug_prefixes;
    const allowedOperations = overrides.allowed_operations === undefined ? null : overrides.allowed_operations;
    const grantProfile = overrides.grant_profile === undefined ? null : overrides.grant_profile;
    const grantRevision = Number(overrides.grant_revision ?? 1);
    const readSharedRevision = overrides.read_shared_revision === undefined ? null : overrides.read_shared_revision;
    const surface = overrides.surface === undefined ? 'starter' : overrides.surface;
    const surfaceSetBy = overrides.surface_set_by === undefined ? 'operator' : overrides.surface_set_by;
    const tokenTtl = overrides.token_ttl === undefined ? 1800 : overrides.token_ttl;
    const takesHolders = overrides.takes_holders === undefined ? null : overrides.takes_holders;
    const minTrust = overrides.min_trust === undefined ? null : overrides.min_trust;
    const privatePages = String(overrides.private_pages ?? 'none');
    const privateFacts = String(overrides.private_facts ?? 'none');
    const memberId = overrides.member_id === undefined ? null : overrides.member_id;
    const mayActFor = overrides.may_act_for === undefined ? null : overrides.may_act_for;
    const attestActor = overrides.attest_actor === undefined ? null : overrides.attest_actor;
    const readsUnscoped = overrides.reads_unscoped === undefined ? null : overrides.reads_unscoped;
    const registeredVia = overrides.registered_via === undefined ? null : overrides.registered_via;
    const deletedAt = overrides.deleted_at === undefined ? null : overrides.deleted_at;
    const issuedAt = overrides.client_id_issued_at === undefined ? NOW_SEC - 86_400 : overrides.client_id_issued_at;
    const isAgentScope = typeof scope === 'string' && /(^|\s)agent(\s|$)/.test(scope);
    const boundTools = overrides.bound_tools !== undefined ? overrides.bound_tools : isAgentScope ? ['get_page'] : null;
    const boundSourceId = overrides.bound_source_id !== undefined ? overrides.bound_source_id : isAgentScope ? sourceId : null;
    const delegatedNamespace = overrides.delegated_namespace !== undefined ? overrides.delegated_namespace : isAgentScope ? 'job' : 'prefixes';

    await engine.executeRaw(
      `INSERT INTO oauth_clients (
        client_id, client_name, scope, source_id, federated_read, source_grant,
        bound_slug_prefixes, allowed_operations, grant_profile, grant_revision,
        read_shared_revision, surface, surface_set_by, token_ttl, takes_holders,
        min_trust, private_pages, private_facts, member_id, may_act_for,
        attest_actor, reads_unscoped, registered_via, deleted_at, client_id_issued_at,
        bound_tools, bound_source_id, delegated_namespace
      ) VALUES (
        $1, $2, $3, $4, $5::text[], $6,
        $7::text[], $8::text[], $9, $10,
        $11, $12, $13, $14, $15::text[],
        $16, $17, $18, $19, $20::text[],
        $21, $22::timestamptz, $23, $24::timestamptz, $25::bigint,
        $26::text[], $27, $28
      )`,
      [
        id, name, scope, sourceId, federatedRead, sourceGrant,
        boundSlugPrefixes, allowedOperations, grantProfile, grantRevision,
        readSharedRevision, surface, surfaceSetBy, tokenTtl, takesHolders,
        minTrust, privatePages, privateFacts, memberId, mayActFor,
        attestActor, readsUnscoped, registeredVia, deletedAt, issuedAt,
        boundTools, boundSourceId, delegatedNamespace,
      ],
    );
  }

  test('projects eligible read/write template with explicit non-undefined security fields and live grant attributes', async () => {
    await seedClient({
      bound_slug_prefixes: ['wiki/team/*'],
      takes_holders: ['world', 'team'],
      min_trust: 'operator_curated',
      private_pages: 'granted_sources',
      private_facts: 'granted_sources',
      reads_unscoped: new Date((NOW_SEC - 3600) * 1000),
    });

    const auth = await verifyMappedClient({
      engine,
      serverTokenTtlSeconds: 3600,
      mcpResourceUrl: RESOURCE_URL,
      token: 'opaque-jwt-placeholder',
      identity: baseIdentity(),
      clockSkewSeconds: 60,
      now: () => NOW_SEC * 1000,
    });

    expect(auth.clientId).toBe('gbrain_cl_oidc_writer');
    expect(auth.clientName).toBe('OIDC Writers');
    expect(auth.principal).toEqual({ kind: 'oauth_client', id: 'gbrain_cl_oidc_writer' });
    expect(auth.scopes).toEqual(['read', 'write']);
    expect(auth.sourceId).toBe('default');
    expect(auth.allowedSources).toEqual(['default']);
    expect(auth.sourceActive).toBe(true);
    expect(auth.boundSlugPrefixes).toEqual(['wiki/team/*']);
    expect(auth.takesHoldersAllowList).toEqual(['world', 'team']);
    expect(auth.surface).toBe('starter');
    expect(auth.surfaceSetBy).toBe('operator');
    expect(auth.minTrust).toBe('operator_curated');
    expect(auth.privatePages).toEqual({ mode: 'granted_sources', sources: ['default'] });
    expect(auth.privateFacts).toEqual({ mode: 'granted_sources', sources: ['default'] });
    expect(auth.resource?.toString()).toBe(RESOURCE_URL.toString());

    // Explicit non-undefined security fields (never trigger downstream DB re-lookup!)
    expect('member' in auth).toBe(true);
    expect(auth.member).toBeNull();
    expect('mayActFor' in auth).toBe(true);
    expect(auth.mayActFor).toBeNull();
    expect('attest' in auth).toBe(true);
    expect(auth.attest).toBeNull();
    expect(auth.readsUnscoped).toBe(true);
    expect(auth.createdAt).toBe(NOW_SEC - 86_400);
    expect(auth.externalIdentity).toEqual({
      issuer: 'https://idp.acme-example.test',
      subject: 'alice-example-sub',
      subjectKey: 'oidc:0123456789abcdef0123456789abcdef',
      actorTag: 'oidc:deadbeef:0123456789ab',
      matchedGroup: 'brain-writers',
    });
  });

  test('enforces strict read/write scope allowlist and refuses every ineligible template condition', async () => {
    expect([...OIDC_ALLOWED_SCOPES].sort()).toEqual(['read', 'write']);

    // Read-only and write-only both pass
    await seedClient({ client_id: 'gbrain_cl_ro', scope: 'read' });
    const roAuth = await verifyMappedClient({
      engine,
      serverTokenTtlSeconds: 3600,
      mcpResourceUrl: RESOURCE_URL,
      token: 'tok',
      identity: baseIdentity({ clientId: 'gbrain_cl_ro' }),
      clockSkewSeconds: 60,
      now: () => NOW_SEC * 1000,
    });
    expect(roAuth.scopes).toEqual(['read']);
    expect(roAuth.readsUnscoped).toBe(false);

    // Every disallowed scope is refused fail-closed
    const forbiddenScopes = [
      '',
      '   ',
      'admin',
      'read admin',
      'sources_admin',
      'users_admin',
      'agent',
      'read agent',
      'memory_confirm',
      'read write memory_confirm',
      'skill_editor',
      'skill_publisher',
      'skills_member_self',
      'known_names',
      'unknown_future_scope',
    ];
    for (let i = 0; i < forbiddenScopes.length; i++) {
      const cid = 'gbrain_cl_bad_scope_' + i;
      await seedClient({ client_id: cid, scope: forbiddenScopes[i] });
      await expect(
        verifyMappedClient({
          engine,
          serverTokenTtlSeconds: 3600,
          mcpResourceUrl: RESOURCE_URL,
          token: 'tok',
          identity: baseIdentity({ clientId: cid }),
          clockSkewSeconds: 60,
          now: () => NOW_SEC * 1000,
        }),
      ).rejects.toMatchObject({ message: OIDC_TOKEN_REJECTED_MESSAGE });
    }

    // Disallowed bindings / metadata (member_id, may_act_for non-null incl. [], attest_actor, dcr, deleted, incomplete grant_profile)
    await engine.executeRaw(`INSERT INTO access_members (id, display_name, kind) VALUES ('mem-a', 'Alice Example', 'person')`);
    const badBindings: Array<[string, Record<string, unknown>]> = [
      ['gbrain_cl_member', { member_id: 'mem-a' }],
      ['gbrain_cl_may_act', { may_act_for: ['mem-a'] }],
      ['gbrain_cl_may_act_empty', { may_act_for: [] }],
      ['gbrain_cl_attest', { attest_actor: 'qm' }],
      ['gbrain_cl_dcr', { registered_via: 'dcr' }],
      ['gbrain_cl_deleted', { deleted_at: new Date((NOW_SEC - 10) * 1000) }],
      ['gbrain_cl_null_scope', { scope: null }],
    ];
    for (const [cid, patch] of badBindings) {
      await seedClient({ client_id: cid, ...patch });
      await expect(
        verifyMappedClient({
          engine,
          serverTokenTtlSeconds: 3600,
          mcpResourceUrl: RESOURCE_URL,
          token: 'tok',
          identity: baseIdentity({ clientId: cid }),
          clockSkewSeconds: 60,
          now: () => NOW_SEC * 1000,
        }),
      ).rejects.toBeInstanceOf(InvalidTokenError);
    }

    // Missing client refuses with InvalidTokenError
    await expect(
      verifyMappedClient({
        engine,
        serverTokenTtlSeconds: 3600,
        mcpResourceUrl: RESOURCE_URL,
        token: 'tok',
        identity: baseIdentity({ clientId: 'gbrain_cl_nonexistent' }),
        clockSkewSeconds: 60,
        now: () => NOW_SEC * 1000,
      }),
    ).rejects.toBeInstanceOf(InvalidTokenError);

    // Incomplete grant_profile without allowed_operations array refuses
    await seedClient({ client_id: 'gbrain_cl_profile_ok' });
    const row = (await engine.readOauthClient('gbrain_cl_profile_ok'))!;
    expect(
      evaluateOidcClientTemplateEligibility({ ...row, grant_profile: 'memory-reader', allowed_operations: null }),
    ).toEqual({ eligible: false, reason: 'grant_projection_incomplete' });
  });

  test('propagates live rescope, source archival, source_grant=none, and --read-shared without widening private_pages', async () => {
    await engine.executeRaw(`INSERT INTO sources (id, name, config, archived) VALUES ('team', 'Team', '{"federated":true}'::jsonb, false)`);
    await engine.executeRaw(`INSERT INTO sources (id, name, config, archived) VALUES ('guest-src', 'Guest', '{"federated":true,"guest":true}'::jsonb, false)`);
    await engine.executeRaw(`INSERT INTO sources (id, name, config, archived) VALUES ('archived-src', 'Old', '{"federated":true}'::jsonb, true)`);

    await seedClient({
      client_id: 'gbrain_cl_shared',
      scope: 'read write',
      source_id: 'default',
      federated_read: ['default'],
      grant_revision: 3,
      read_shared_revision: 3,
      private_pages: 'granted_sources',
      private_facts: 'granted_sources',
    });

    const expanded = await verifyMappedClient({
      engine,
      serverTokenTtlSeconds: 3600,
      mcpResourceUrl: RESOURCE_URL,
      token: 'tok',
      identity: baseIdentity({ clientId: 'gbrain_cl_shared' }),
      clockSkewSeconds: 60,
      now: () => NOW_SEC * 1000,
    });
    expect(expanded.readShared).toBe(true);
    expect(expanded.readSharedUnresolved).toBeUndefined();
    expect(expanded.allowedSources).toEqual(['default', 'team']); // guest-src & archived-src excluded!
    // Private pages/facts stay strictly on stored active sources ['default'], never expanded 'team'!
    expect(expanded.privatePages).toEqual({ mode: 'granted_sources', sources: ['default'] });
    expect(expanded.privateFacts).toEqual({ mode: 'granted_sources', sources: ['default'] });

    // Rescope live: narrow to read only and drop read-shared via revision bump
    await engine.executeRaw(`UPDATE oauth_clients SET scope = 'read', grant_revision = 4 WHERE client_id = 'gbrain_cl_shared'`);
    const narrowed = await verifyMappedClient({
      engine,
      serverTokenTtlSeconds: 3600,
      mcpResourceUrl: RESOURCE_URL,
      token: 'tok',
      identity: baseIdentity({ clientId: 'gbrain_cl_shared' }),
      clockSkewSeconds: 60,
      now: () => NOW_SEC * 1000,
    });
    expect(narrowed.scopes).toEqual(['read']);
    expect(narrowed.readShared).toBeUndefined();
    expect(narrowed.allowedSources).toEqual(['default']);

    // Archiving the write source clears effective scopes on the very next request
    await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = 'default'`);
    const archived = await verifyMappedClient({
      engine,
      serverTokenTtlSeconds: 3600,
      mcpResourceUrl: RESOURCE_URL,
      token: 'tok',
      identity: baseIdentity({ clientId: 'gbrain_cl_shared' }),
      clockSkewSeconds: 60,
      now: () => NOW_SEC * 1000,
    });
    expect(archived.sourceActive).toBe(false);
    expect(archived.scopes).toEqual([]);

    // Explicit source_grant='none' sets NO_SOURCES, allowedSources=[], hasSourceGrant=true
    await engine.executeRaw(`UPDATE sources SET archived = false WHERE id = 'default'`);
    await seedClient({
      client_id: 'gbrain_cl_none',
      scope: 'read',
      source_id: null,
      federated_read: [],
      source_grant: 'none',
      grant_revision: 1,
      read_shared_revision: 1,
    });
    const noneAuth = await verifyMappedClient({
      engine,
      serverTokenTtlSeconds: 3600,
      mcpResourceUrl: RESOURCE_URL,
      token: 'tok',
      identity: baseIdentity({ clientId: 'gbrain_cl_none' }),
      clockSkewSeconds: 60,
      now: () => NOW_SEC * 1000,
    });
    expect(noneAuth.sourceId).toBe(NO_SOURCES);
    expect(noneAuth.allowedSources).toEqual([]);
    expect(noneAuth.hasSourceGrant).toBe(true);
    expect(noneAuth.readShared).toBeUndefined();
  });

  test('enforces single clock sample, client token_ttl cap, and single skew without inflating normal expiresAt', async () => {
    await seedClient({ client_id: 'gbrain_cl_short_ttl', token_ttl: 300 });

    // Token claims 1h lifetime, but client token_ttl caps trueExp = iat + 300
    const id = baseIdentity({
      clientId: 'gbrain_cl_short_ttl',
      issuedAt: NOW_SEC - 100,
      expiresAt: NOW_SEC + 3500,
    });
    const normal = await verifyMappedClient({
      engine,
      serverTokenTtlSeconds: 3600,
      mcpResourceUrl: RESOURCE_URL,
      token: 'tok',
      identity: id,
      clockSkewSeconds: 60,
      now: () => NOW_SEC * 1000,
    });
    expect(normal.expiresAt).toBe(NOW_SEC + 200); // exact floor(trueExp), not inflated!

    // Inside skew window: trueExp = NOW_SEC - 30, skew = 60 -> accepted with expiresAt = ceil(now) + 1
    const inSkew = await verifyMappedClient({
      engine,
      serverTokenTtlSeconds: 3600,
      mcpResourceUrl: RESOURCE_URL,
      token: 'tok',
      identity: baseIdentity({
        clientId: 'gbrain_cl_short_ttl',
        issuedAt: NOW_SEC - 330,
        expiresAt: NOW_SEC + 1000,
      }),
      clockSkewSeconds: 60,
      now: () => (NOW_SEC + 0.25) * 1000,
    });
    expect(inSkew.expiresAt).toBe(NOW_SEC + 2);

    // At/past skew boundary (trueExp = NOW_SEC - 60, skew = 60 -> now < trueExp + 60 is false) -> rejected!
    await expect(
      verifyMappedClient({
        engine,
        serverTokenTtlSeconds: 3600,
        mcpResourceUrl: RESOURCE_URL,
        token: 'tok',
        identity: baseIdentity({
          clientId: 'gbrain_cl_short_ttl',
          issuedAt: NOW_SEC - 360,
          expiresAt: NOW_SEC + 1000,
        }),
        clockSkewSeconds: 60,
        now: () => NOW_SEC * 1000,
      }),
    ).rejects.toBeInstanceOf(InvalidTokenError);
  });

  test('typed RustEngine parity fallback (zero executeRaw), missing-column 401 vs outage 503, and startup warnings', async () => {
    await seedClient({ client_id: 'gbrain_cl_rust_parity', private_pages: 'granted_sources' });
    const fullRow = (await engine.readOauthClient('gbrain_cl_rust_parity'))!;

    // Startup warnings check
    const warnings = inspectOidcClientStartupWarnings(fullRow, { servesSeveral: true });
    expect(warnings.some((w) => w.includes('gbrain auth rescope-client gbrain_cl_rust_parity --reads-unscoped --yes'))).toBe(true);
    expect(warnings.some((w) => w.includes('private_pages=granted_sources'))).toBe(true);

    // Simulate RustEngine where readOauthClient throws engine_capability_missing and readOauthClientForUpdate serves it
    let forUpdateCalls = 0;
    const rustLikeEngine: OidcGrantEngine = {
      readOauthClient: async () => {
        throw capabilityMissing('minion_queue', 'readOauthClient');
      },
      readOauthClientForUpdate: async (cid) => {
        forUpdateCalls++;
        return engine.readOauthClient(cid);
      },
      listAllSources: () => engine.listAllSources(),
      readSharedSourceRows: () => engine.readSharedSourceRows(),
    };
    const [pgliteAuth, rustAuth] = await Promise.all([
      verifyMappedClient({
        engine,
        serverTokenTtlSeconds: 3600,
        mcpResourceUrl: RESOURCE_URL,
        token: 'tok',
        identity: baseIdentity({ clientId: 'gbrain_cl_rust_parity' }),
        clockSkewSeconds: 60,
        now: () => NOW_SEC * 1000,
      }),
      verifyMappedClient({
        engine: rustLikeEngine,
        serverTokenTtlSeconds: 3600,
        mcpResourceUrl: RESOURCE_URL,
        token: 'tok',
        identity: baseIdentity({ clientId: 'gbrain_cl_rust_parity' }),
        clockSkewSeconds: 60,
        now: () => NOW_SEC * 1000,
      }),
    ]);
    expect(forUpdateCalls).toBe(1);
    expect(rustAuth).toEqual(pgliteAuth);

    // Missing any required column -> InvalidTokenError (401)
    for (const col of REQUIRED_OIDC_CLIENT_COLUMNS) {
      const stripped = { ...fullRow } as Record<string, unknown>;
      delete stripped[col];
      expect(evaluateOidcClientTemplateEligibility(stripped as unknown as OauthClientRow).eligible).toBe(false);
    }

    // SQLSTATE 42703 -> InvalidTokenError (401)
    const missingColEngine: OidcGrantEngine = {
      readOauthClient: async () => {
        throw Object.assign(new Error('column "may_act_for" does not exist'), { code: '42703' });
      },
      listAllSources: () => engine.listAllSources(),
      readSharedSourceRows: () => engine.readSharedSourceRows(),
    };
    await expect(
      verifyMappedClient({
        engine: missingColEngine,
        serverTokenTtlSeconds: 3600,
        mcpResourceUrl: RESOURCE_URL,
        token: 'tok',
        identity: baseIdentity({ clientId: 'gbrain_cl_rust_parity' }),
        clockSkewSeconds: 60,
        now: () => NOW_SEC * 1000,
      }),
    ).rejects.toBeInstanceOf(InvalidTokenError);

    // Transient DB outage -> OidcProviderUnavailableError (503)
    const downEngine: OidcGrantEngine = {
      readOauthClient: async () => {
        throw new Error('connection refused');
      },
      listAllSources: () => engine.listAllSources(),
      readSharedSourceRows: () => engine.readSharedSourceRows(),
    };
    await expect(
      verifyMappedClient({
        engine: downEngine,
        serverTokenTtlSeconds: 3600,
        mcpResourceUrl: RESOURCE_URL,
        token: 'tok',
        identity: baseIdentity({ clientId: 'gbrain_cl_rust_parity' }),
        clockSkewSeconds: 60,
        now: () => NOW_SEC * 1000,
      }),
    ).rejects.toBeInstanceOf(OidcProviderUnavailableError);

    // readSharedSourceRows failure degrades gracefully to stored-only + readSharedUnresolved: true
    await seedClient({
      client_id: 'gbrain_cl_shared_err',
      grant_revision: 2,
      read_shared_revision: 2,
    });
    const sharedFailEngine: OidcGrantEngine = {
      readOauthClient: (cid) => engine.readOauthClient(cid),
      listAllSources: () => engine.listAllSources(),
      readSharedSourceRows: async () => {
        throw new Error('transient shared rows failure');
      },
    };
    const degradedShared = await verifyMappedClient({
      engine: sharedFailEngine,
      serverTokenTtlSeconds: 3600,
      mcpResourceUrl: RESOURCE_URL,
      token: 'tok',
      identity: baseIdentity({ clientId: 'gbrain_cl_shared_err' }),
      clockSkewSeconds: 60,
      now: () => NOW_SEC * 1000,
    });
    expect(degradedShared.readShared).toBe(true);
    expect(degradedShared.readSharedUnresolved).toBe(true);
    expect(degradedShared.allowedSources).toEqual(['default']);
  });
});
