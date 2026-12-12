/**
 * The source ladder of a --as preview. dispatchToolCall floors every read-scoped op to the member's sources (a
 * personal source bound to another member drops out): `mutating === false || scope === 'read'`. The CLI's preview
 * floored only `mutating === false`, so a read-scoped op that also writes (think, which saves its answer; request_tools)
 * kept another member's personal source in its federated scope and could name it. It now floors the same ops dispatch
 * floors. Controls: a write-scoped op keeps the operator's sources (local write trust is unchanged), and a read is floored
 * as before. Personal source bindings are written with SQL, so this covers the PGLite and Postgres arms.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { bindMemberSource } from '../src/core/access/member-sources.ts';
import { operationsByName } from '../src/core/operations.ts';
import { openAsPreviewFor } from '../src/cli/as-preview.ts';
import { federatedSearchScope } from '../src/core/ops/context.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const OTHER = 'carol-example';
const TEAM = 'team-example';
const HIDDEN_SOURCE = 'dm-carol-example';

for (const kind of testBackends()) {
  describe(`--as read scope floor (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      __resetPrivateVisibilityCacheForTests();
      for (const id of [TEAM, HIDDEN_SOURCE]) {
        await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": true}'::jsonb) ON CONFLICT (id) DO NOTHING`, [id]);
      }
      for (const m of [OWNER, MEMBER, OTHER]) await addMember(engine, m);
      await setOwner(engine, OWNER);
      await bindMemberSource(engine, OTHER, HIDDEN_SOURCE);
    }, 120_000);
    afterAll(async () => { await close?.(); });

    /** The sources the op's handler reads across under `--as <member>`, as the CLI composes its context. */
    async function sources(op: string): Promise<string[]> {
      const preview = await openAsPreviewFor(engine, MEMBER, op, operationsByName[op]!);
      const ctx = preview.context({ remote: false, sourceId: 'default', localFederatedSourceIds: ['default', TEAM, HIDDEN_SOURCE] } as never, {});
      return preview.run(async () => {
        const scope = federatedSearchScope(ctx as never);
        return [...(scope.sourceIds ?? [scope.sourceId ?? ''])].sort();
      });
    }

    test('a read-scoped op that also writes (think) reads no source another member owns, as dispatch floors it', async () => {
      expect([operationsByName.think!.scope, operationsByName.think!.mutating]).toEqual(['read', true]);
      expect(await sources('think')).toEqual(['default', TEAM]);
    });

    test('controls: a read is floored as before, and a write-scoped op keeps the operator\'s sources', async () => {
      expect(await sources('query')).toEqual(['default', TEAM]);
      expect(operationsByName.put_page!.scope).toBe('write');
      expect(await sources('put_page')).toEqual(['default', HIDDEN_SOURCE, TEAM]);
    });
  });
}
