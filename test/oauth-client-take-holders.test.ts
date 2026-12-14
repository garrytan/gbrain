/**
 * The take-holder check of a write an OAuth client owns (persistence/authority.ts `authorizeTakeHolder`) reads the
 * client through `readOAuthClientTakeHolders`: `deleted_at` by name and `takes_holders` through the row's JSON.
 * 1. Protects: on a table older than its `takes_holders` column the read still answers (no undefined-column error
 *    from the statement), returns no `takes_holders` key, and the check refuses with 42703 as `readOauthClient` +
 *    `requireOauthClientColumns` did, never reading the missing grant as `world`.
 * 2. Fails when: the read names `takes_holders` as a column (the statement fails), or reads a missing column as null.
 * 3. Real seams: the engine's typed member and the authority check, inside a transaction that rolls the older schema back.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { authorizeTakeHolder } from '../src/core/persistence/authority.ts';
import type { WriteAuthority } from '../src/core/persistence/model.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

for (const kind of testBackends()) {
  describe('OAuth client take-holder reads on an older oauth_clients table (' + kind + ')', () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      await engine.executeRaw("INSERT INTO oauth_clients(client_id,client_name,takes_holders) VALUES('older-client','Older',ARRAY['world'])");
    }, 240_000);
    afterAll(async () => { await close?.(); }, 60_000);

    test('a table without takes_holders answers without that key and the take-holder check refuses 42703', async () => {
      const authority = { version: 1, principal: { kind: 'oauth_client', id: 'older-client' }, remote: true, sourceId: 'default',
        sourceIncarnation: 'x', scopes: ['read', 'write'], operations: null, slugPrefixes: null, takesHolders: ['world'] } as WriteAuthority;
      expect(await engine.readOAuthClientTakeHolders('older-client')).toEqual({ deleted_at: null, takes_holders: ['world'] });
      await authorizeTakeHolder(engine, authority, 'world');
      const rollback = new Error('roll back the simulated older schema');
      const result = await engine.transaction(async tx => {
        await tx.executeRaw('ALTER TABLE oauth_clients DROP COLUMN takes_holders CASCADE');
        const row = await tx.readOAuthClientTakeHolders('older-client');
        const refusal = await authorizeTakeHolder(tx, authority, 'world').then(() => null, (error: { code?: unknown }) => error.code ?? String(error));
        throw Object.assign(rollback, { result: { row, refusal } });
      }).catch(error => { if (error !== rollback) throw error; return (error as { result: unknown }).result; });
      expect(result).toEqual({ row: { deleted_at: null }, refusal: '42703' });
      expect(await engine.readOAuthClientTakeHolders('older-client')).toEqual({ deleted_at: null, takes_holders: ['world'] });
    }, 240_000);
  });
}
