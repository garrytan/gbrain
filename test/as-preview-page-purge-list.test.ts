/**
 * `list_page_purges` is the brain host's tool: it lists the slugs of purged pages across every source, and refuses any
 * remote caller (`trusted_local_only`). A local `--as <member>` preview ran it as the trusted CLI and listed them, which
 * the member's own key can never read. It now refuses under --as as it does for the remote member. The control on every
 * row: the trusted local caller (no --as) still lists the tombstones. `unpurge_page` is a write and keeps its local write
 * trust under --as; it is not covered here.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { operationsByName } from '../src/core/operations.ts';
import { makeContext } from '../src/cli/main.ts';
import { asCliCallDetail } from './helpers/as-cli-detail.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';

for (const kind of testBackends()) {
  describe(`--as list_page_purges (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); }
      __resetPrivateVisibilityCacheForTests();
      for (const m of ['owner-example', 'bob-example']) await addMember(engine, m);
      await setOwner(engine, 'owner-example');
    }, 120_000);
    afterAll(async () => { await disposePersistenceConsumer(engine); await close?.(); });

    test('the purge tombstone list is refused for --as, as for a remote caller, and still listed for the local CLI', async () => {
      const op = operationsByName.list_page_purges!;
      const base = await makeContext(engine, {}, op);
      const remote = await op.handler({ ...base, remote: true, transport: 'http' } as never, {}).then(() => 'listed', (e: { code?: string }) => String(e.code));
      const as = await asCliCallDetail(engine, 'bob-example', 'list_page_purges', {}) as { error?: string };
      const local = await op.handler(base, {}).then(() => 'listed', (e: { code?: string }) => String(e.code));
      expect({ remote, as: as.error ?? 'listed', local }).toEqual({ remote: 'permission_denied', as: 'permission_denied', local: 'listed' });
    }, 120_000);
  });
}
