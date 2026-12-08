import { describe, expect, test } from 'bun:test';
import { resolveTokenGrant } from '../src/core/grants/legacy-token.ts';
import { grantFromTokenRow } from '../src/core/grants/model.ts';
import { authGrantRevision, observedGrantRevision } from '../src/core/grants/token-revision.ts';
import type { SqlQuery } from '../src/core/sql-query.ts';

const legacy = () => ({ id: 'token-example', source_grant: null, grant_revision: 0, scopes: ['read'], permissions: {} });
const converted = () => ({ ...legacy(), source_grant: 'default', source_id: null,
  federated_read: [], allowed_operations: null, takes_holders: null, grant_revision: 1 });
const noSql = (() => { throw new Error('unexpected SQL'); }) as unknown as SqlQuery;

describe('conversion-equivalent public revision and exact observed storage fence', () => {
  for (const via of ['sql', 'engine'] as const) {
    for (const outcome of ['converted', 'skipped', 'readonly'] as const) {
      test(`${via}: ${outcome} preserves public revision without inventing an observed write`, async () => {
        const convert = async () => {
          if (outcome === 'readonly') throw Object.assign(new Error('read only'), { code: '25006' });
          return outcome === 'converted' ? converted() : null;
        };
        const grant = via === 'engine'
          ? await resolveTokenGrant(noSql, legacy(), { convertLegacyAccessTokenGrant: convert })
          : await resolveTokenGrant((async () => { const row = await convert(); return row ? [row] : []; }) as unknown as SqlQuery, legacy());
        expect(grant).toEqual({ ...grantFromTokenRow(converted()), shape: outcome === 'converted' ? 'unified' : 'legacy_permissions' });
        const auth = { principal: grant.principal, grantRevision: grant.revision };
        expect(authGrantRevision({ ...auth })).toBe(outcome === 'converted' ? 1 : 0);
        expect(JSON.stringify(auth)).toBe('{"principal":{"kind":"legacy_token","id":"token-example"},"grantRevision":1}');
        expect(Object.getOwnPropertySymbols(grant.principal)).toEqual([]);
      });
    }
  }

  test('malformed and pre-column legacy rows do not gain a conversion revision', async () => {
    const oldSchema: Record<string, unknown> = legacy();
    delete oldSchema.source_grant;
    for (const row of [oldSchema, { ...legacy(), permissions: 'malformed' }]) {
      const grant = await resolveTokenGrant(noSql, row);
      expect(grant.revision).toBe(0);
      expect(observedGrantRevision(grant.principal, grant.revision)).toBe(0);
    }
  });

  test('logical 1 versus stored 0 never erases a real first rescope to stored 1', async () => {
    const fallback = await resolveTokenGrant(noSql, legacy(), { convertLegacyAccessTokenGrant: async () => null });
    const fresh = await resolveTokenGrant(noSql, converted());
    expect(fallback.revision).toBe(fresh.revision);
    expect(authGrantRevision({ principal: fallback.principal, grantRevision: fallback.revision })).toBe(0);
    expect(authGrantRevision({ principal: fresh.principal, grantRevision: fresh.revision })).toBe(1);
    expect(observedGrantRevision({ kind: 'oauth_client', id: 'client-example' }, 7)).toBe(7);
    expect(observedGrantRevision(undefined, undefined)).toBeUndefined();
  });
});
