/**
 * A persistence consumer woken from inside a principal session's call (the multi-user HTTP server's `put_page` wakes it
 * when it admits a write) keeps claiming after that call's session ends. The tick belongs to the consumer, not to the
 * caller that woke it: its transactions must not carry the caller's session, which the server releases when the call
 * replies (a pending receipt, `wait_ms: 0`, replies before the write is claimed).
 *
 * 1. Protects: queued writes, other callers' included, after the call that woke the consumer has ended.
 * 2. Fails on: a consumer tick whose transactions inherit the waking call's session handle, which the store refuses
 *    `permission_denied` once the session is released.
 * 3. Seam: a real multi-user Rust store and a real PersistenceConsumer; `onError` collects what each tick reports.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { openPrincipalSession } from '../src/core/rust-engine/principal-session.ts';
import { PersistenceConsumer } from '../src/core/persistence/consumer.ts';
import { preparePersistedMutation } from '../src/core/persistence/service.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { hashToken } from '../src/core/utils.ts';
import { rustArmAddonPath } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

describeAddon('a consumer woken inside a session call', () => {
  const saved = process.env.GBRAIN_RUST_MULTIUSER;
  let engine: RustEngine;
  let dir = '';

  beforeAll(async () => {
    process.env.GBRAIN_RUST_MULTIUSER = '1';
    dir = mkdtempSync(join(tmpdir(), 'gbrain-session-consumer-'));
    engine = openRustEngine({ addon: await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: rustArmAddonPath() } }), databasePath: join(dir, 'db') });
    await engine.connect({ engine: 'rust', database_path: join(dir, 'db') } as never);
    await engine.initSchema();
    await engine.insertAccessMember({ id: 'owner-example', displayName: null, email: null, kind: 'person' as never, groups: [], bindTokenId: null });
    await engine.setConfig('access.owner_member', 'owner-example');
    await (engine as unknown as { insertAccessToken(r: unknown): Promise<unknown> }).insertAccessToken({ name: 'owner-key', token_hash: hashToken('secret-owner'), scopes: ['read', 'write'], permissions: {}, member_id: 'owner-example' });
    expect(engine.openStore('session-consumer').multiuser).toBe(true);
  }, 120_000);

  afterAll(async () => {
    await engine?.disconnect();
    rmSync(dir, { recursive: true, force: true });
    if (saved === undefined) delete process.env.GBRAIN_RUST_MULTIUSER; else process.env.GBRAIN_RUST_MULTIUSER = saved;
  });

  for (const started of [false, true]) {
    test(`its ticks after the session ends run outside that session (${started ? 'already running' : 'first wake'})`, async () => {
      const errors: unknown[] = [];
      const consumer = new PersistenceConsumer(engine as unknown as BrainEngine, { engine: 'rust' } as never, preparePersistedMutation,
        { pollMs: 20, idleMaxMs: 40, onError: e => errors.push(e) });
      if (started) consumer.start();
      try {
        const session = await openPrincipalSession(engine.openStore('session-consumer'), 'secret-owner');
        try { await session.run('put_page', { readOnly: false }, async () => { consumer.wake(true); }); } finally { session.release(); }
        await new Promise(resolve => setTimeout(resolve, 600));
        // A tick the timer starts and a tick a caller runs directly both run outside the ended session.
        await consumer.tick();
      } finally { await consumer.stop(); }
      const refused = errors.filter(e => (e as { code?: string }).code === 'permission_denied').map(e => String((e as Error).message));
      expect(refused).toEqual([]);
    }, 60_000);
  }
});
