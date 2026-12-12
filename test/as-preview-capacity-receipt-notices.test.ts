/**
 * A write receipt's capacity notices name the scopes that need attention: the brain, and each principal's own cap. A
 * remote caller sees the brain and its own principal only; the trusted local caller sees every scope. A write run under a
 * local `--as <member>` preview that is answered through the transport (`applyRemoteReadPolicy` on, `remote` false) was
 * given the local caller's every-scope list, which names another principal's cap. It now gets the remote shape (the
 * brain, plus its own principal when it has one). Controls on every row: another remote principal (sees only the
 * brain) and the trusted local caller (still sees the principal's cap).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { __resetCapacityNoticesForTests, writeReceiptCapacityNotices } from '../src/core/persistence/capacity-snapshot.ts';
import { applyCliOpNotices, captureCapacityNotices } from '../src/cli/op-notices.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { freshBrainFactory, requestFixture } from './helpers/persistence-request-fixture.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const databaseUrl = process.env.DATABASE_URL;

for (const kind of testBackends()) {
  describe(`--as write-receipt capacity notices ${kind}`, () => {
    let factory: Awaited<ReturnType<typeof freshBrainFactory>>;
    let scratch: string;
    beforeAll(async () => {
      scratch = mkdtempSync(join(tmpdir(), 'gbrain-as-capacity-'));
      factory = await freshBrainFactory(kind, databaseUrl);
    }, 120_000);
    afterAll(async () => {
      await factory?.dispose();
      if (scratch) rmSync(scratch, { recursive: true, force: true });
    });
    beforeEach(() => __resetCapacityNoticesForTests());

    test('a --as preview is not shown another principal\'s capacity, as a remote caller is not', async () => {
      const engine: BrainEngine = await factory.fresh();
      await withEnv({ GBRAIN_HOME: scratch, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
        await requestFixture(engine).then(r => r.admit('one'));
        await engine.setConfig('persistence.limits.principal_lifetime_ids', '1000');
        await engine.transaction(async tx => {
          await declarePersistenceProtocol(tx);
          await tx.executeRaw("UPDATE persistence_counters SET lifetime_ids=$1 WHERE key LIKE 'principal:%'", [900]);
        });
        const codes = async (ctx: Parameters<typeof writeReceiptCapacityNotices>[1]) => {
          __resetCapacityNoticesForTests();
          return (await writeReceiptCapacityNotices(engine as never, ctx)).map(n => n.code);
        };
        const remote = await codes({ remote: true, auth: { principal: { kind: 'oauth_client', id: 'other-example' } as never } });
        const as = await codes({ remote: false, applyRemoteReadPolicy: true });
        const local = await codes({ remote: false });
        expect({ remote, as }).toEqual({ remote: [], as: [] });
        expect(local).toContain('write_capacity_low');
      });
    }, 120_000);

    test('the capacity notices a CLI write prints after a --as op are the member\'s scopes, as a remote caller\'s', async () => {
      const engine: BrainEngine = await factory.fresh();
      await withEnv({ GBRAIN_HOME: scratch, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
        await requestFixture(engine).then(r => r.admit('one'));
        await engine.setConfig('persistence.limits.principal_lifetime_ids', '1000');
        await engine.transaction(async tx => {
          await declarePersistenceProtocol(tx);
          await tx.executeRaw("UPDATE persistence_counters SET lifetime_ids=$1 WHERE key LIKE 'principal:%'", [900]);
        });
        const printed = async (ctx: Parameters<typeof captureCapacityNotices>[1]) => {
          __resetCapacityNoticesForTests();
          await captureCapacityNotices(engine as never, ctx);
          const { result } = applyCliOpNotices({ ok: true }, true);
          return ((result as { notices?: Array<{ code: string }> }).notices ?? []).map(n => n.code);
        };
        const as = await printed({ remote: false, applyRemoteReadPolicy: true });
        const local = await printed({ remote: false });
        expect(as).toEqual([]);
        expect(local).toContain('write_capacity_low');
      });
    }, 120_000);
  });
}
