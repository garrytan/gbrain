/**
 * Fail-first receipt boundary: the served v3 route never treats an uncredentialed call as the owner's local_stdio
 * writer. Only a real credential may identify receipt ownership. The production fixture is intentionally separate from
 * parity: adding it there would change the established three-case/tally contract.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRustEngine, type RustEngine } from '../../src/core/rust-engine.ts';
import { listenServed, type ServedListener } from '../../src/core/rust-engine/served/listener.ts';
import { loadRustArmAddon } from '../engine-parity/rust-arm.ts';
import { persistenceOperations } from '../../src/core/ops/persistence.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { registerServeLocalWriters } from '../../src/core/persistence/provider.ts';

export function registerServedReceiptStdioBoundary(): void {
const UNKNOWN = 'b0000000-0000-4000-8000-0000000000f1';
let dir = '';
let owner: RustEngine;
let listener: ServedListener;
let client: RustEngine;
const saved = process.env.GBRAIN_RUST_MULTIUSER;

const remote = (engine: RustEngine): OperationContext => ({ engine, config: { engine: 'rust' }, remote: true, dryRun: false, sourceId: 'default',
  logger: { info() {}, warn() {}, error() {} } } as OperationContext);
const code = async (name: string, params: Record<string, unknown>) => {
  const op = persistenceOperations.find(value => value.name === name)!;
  try { return { ok: await op.handler(remote(client), params) }; }
  catch (error) { return { code: (error as { code?: string }).code }; }
};

for (const route of ['env', 'config'] as const) describe(`served receipt local_stdio boundary (${route})`, () => {
  beforeAll(async () => {
    if (route === 'env') process.env.GBRAIN_RUST_MULTIUSER = '1';
    else {
      delete process.env.GBRAIN_RUST_MULTIUSER;
      const seed = openRustEngine({ addon: await loadRustArmAddon(), databasePath: mkdtempSync(join(tmpdir(), 'gbrain-served-receipt-stdio-seed-')) });
      await seed.connect({ engine: 'rust', database_path: seed.databasePath } as never);
      await seed.setConfig('engine.rust.multiuser', 'true');
      dir = seed.databasePath;
      await seed.disconnect();
    }
    if (!dir) dir = mkdtempSync(join(tmpdir(), `gbrain-served-receipt-stdio-${route}-`));
    owner = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, servedOptions: { verify: {
      verify: async () => ({ principal: { kind: 'legacy_token', id: 'synthetic-owner' }, scopes: ['read', 'write', 'admin'],
        sourceId: 'default', hasSourceGrant: false, member: null, mayActFor: null, attest: null }),
      ownerIds: async () => new Set(['synthetic-owner']),
    } } });
    await owner.connect({ engine: 'rust', database_path: dir } as never);
    await registerServeLocalWriters(owner as never);
    listener = await listenServed(owner.ownerServer()!, { host: '127.0.0.1', port: 0 });
    client = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir,
      served: { url: `gbrain+tcp://127.0.0.1:${listener.port}`, token: 'synthetic-owner' } });
    await client.connect({ engine: 'rust', database_path: dir } as never);
  });

  afterAll(async () => {
    await client?.disconnect().catch(() => undefined);
    await listener?.close().catch(() => undefined);
    await owner?.disconnect().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
    dir = '';
    if (saved === undefined) delete process.env.GBRAIN_RUST_MULTIUSER; else process.env.GBRAIN_RUST_MULTIUSER = saved;
  });

  test(`refuses a served uncredentialed receipt request over the ${route} route`, async () => {
    expect(await code('get_write_request', { request_id: UNKNOWN })).toEqual({ code: 'permission_denied' });
    expect(await code('list_write_requests', {})).toEqual({ code: 'permission_denied' });
  });
});

}
