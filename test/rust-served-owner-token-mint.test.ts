/**
 * Minting the owner server token (src/core/rust-engine/served/owner-token.ts) on the store's owner and on a client of
 * the owner (a second process while a brain server runs).
 *
 * Authoring gate (docs/TESTING.md): (1) protects the owner list a brain server trusts: a minted owner token is listed,
 * and a failed mint leaves no full-scope token behind. (2) Fails when the token row and the owner keys commit apart
 * on the owner, when a client of the owner mints an expiring owner token (a lost expiry would let it in for good), or
 * when a client's mint whose id the owner list lost still returns a token. (3) The served sign-in itself is covered by
 * rust-served-cli.test.ts. (4) One seam: an engine wrapper that fails or rewrites one config write.
 *
 * Needs the addon `bun run rust:build` writes; skips without it (GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes it an error).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { mintOwnerServerToken } from '../src/core/rust-engine/served/owner-token.ts';
import { OWNER_TOKEN_IDS_CONFIG_KEY, ownerTokenExpiries, ownerTokenIds } from '../src/core/rust-engine/served/auth.ts';
import type { BrainEngine } from '../src/core/engine.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);
}

let addon: RustAddon;
let root: string;

async function ownerAndClient(name: string): Promise<{ owner: RustEngine; client: RustEngine; close(): Promise<void> }> {
  const dir = join(root, name);
  const owner: RustEngine = openRustEngine({ addon, databasePath: dir });
  await owner.connect({ engine: 'pglite', database_path: dir } as never);
  const client: RustEngine = openRustEngine({ addon, databasePath: dir });
  await client.connect({ engine: 'pglite', database_path: dir } as never);
  return { owner, client, close: async () => { await client.disconnect(); await owner.disconnect(); } };
}

/** `engine` with its `setConfig` of the owner id key (and the same inside its transactions) replaced by `write`. */
function onIdsWrite(engine: BrainEngine, write: (target: BrainEngine, value: string) => Promise<void>): BrainEngine {
  const wrap = (target: BrainEngine): BrainEngine => new Proxy(target, {
    get: (t, key) => {
      if (key === 'setConfig') return (k: string, v: string) => (k === OWNER_TOKEN_IDS_CONFIG_KEY ? write(t, v) : t.setConfig(k, v));
      if (key === 'transaction') return <T>(fn: (tx: BrainEngine) => Promise<T>) => t.transaction(tx => fn(wrap(tx)));
      const value = Reflect.get(t, key, t);
      return typeof value === 'function' ? value.bind(t) : value;
    },
  });
  return wrap(engine);
}

const active = async (engine: BrainEngine, name: string) => (await engine.listAccessTokens()).filter(r => r.name === name && !r.revoked_at);

(HAVE_ADDON ? describe : describe.skip)('minting the owner server token', () => {
  beforeAll(async () => {
    addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    root = mkdtempSync(join(tmpdir(), 'gbrain-ownermint-'));
  });
  afterAll(() => { rmSync(root, { recursive: true, force: true }); });

  test('on the owner, the token row and the owner list commit together: a failed list write leaves no token', async () => {
    const w = await ownerAndClient('owner-atomic');
    try {
      const failing = onIdsWrite(w.owner, async () => { throw new Error('the owner list write failed'); });
      await expect(mintOwnerServerToken(failing, 'atomic-owner')).rejects.toThrow('the owner list write failed');
      expect(await active(w.owner, 'atomic-owner')).toEqual([]);
      const { id } = await mintOwnerServerToken(w.owner, 'atomic-owner', { expiresAt: Date.now() + 60_000 });
      expect((await ownerTokenIds(w.owner)).has(id)).toBe(true);
      expect((await ownerTokenExpiries(w.owner))?.has(id)).toBe(true);
    } finally {
      await w.close();
    }
  }, 60_000);

  test('a client of the owner mints a listed owner token, and refuses an expiring one with nothing written', async () => {
    const w = await ownerAndClient('client');
    try {
      const { id } = await mintOwnerServerToken(w.client, 'client-owner');
      expect((await ownerTokenIds(w.owner)).has(id)).toBe(true);
      await expect(mintOwnerServerToken(w.client, 'client-expiring', { expiresAt: Date.now() + 60_000 })).rejects.toMatchObject({ code: 'engine_capability_missing' });
      expect(await active(w.owner, 'client-expiring')).toEqual([]);
    } finally {
      await w.close();
    }
  }, 60_000);

  test('a client mint whose id the owner list lost to a second mint is revoked and fails', async () => {
    const w = await ownerAndClient('client-lost');
    try {
      // A second mint wrote the list between this mint's read and write, so the value read back lacks this id.
      const lost = onIdsWrite(w.client, async target => { await target.setConfig(OWNER_TOKEN_IDS_CONFIG_KEY, JSON.stringify(['other-id'])); });
      await expect(mintOwnerServerToken(lost, 'client-lost')).rejects.toThrow('the owner list lost this one');
      expect(await active(w.owner, 'client-lost')).toEqual([]);
    } finally {
      await w.close();
    }
  }, 60_000);
});
