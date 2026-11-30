/**
 * whoami's `shared` when the owner setting changes during the check (brainShared, src/core/access/serves.ts).
 *
 * 1. Protects: the owner is read again after the holder read, and an answer counts only when the owner did not change
 *    around it. A brain shared in every committed state is never reported unshared because the holder read used an
 *    owner that was already replaced; an owner that keeps changing makes the answer unknown (whoami reports null). The
 *    live owner reads leave the request config snapshot in place, so whoami's other settings come from one snapshot.
 * 2. Fails when: brainShared answers from a holder read whose owner changed before it returned, or retries without
 *    bound.
 * 3. Existing coverage: rust-cli-parity.serial.test.ts (whoami's shared on PGLite and Rust brains at rest).
 * 4. No production seam: brainShared against a scripted two-member engine, then against real PGLite and Rust brains
 *    whose owner setting is changed from inside the holder read, also inside a request config snapshot as CLI and MCP
 *    reads run (the Rust cases need `bun run rust:build`).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addMember } from '../src/core/access/members.ts';
import { BRAIN_SHARED_ATTEMPTS, brainShared } from '../src/core/access/serves.ts';
import { withRequestConfigSnapshot } from '../src/core/config-snapshot.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { loadRustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustEngine } from '../src/core/rust-engine.ts';
import { openRustStore } from '../src/core/rust-engine/store.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1') {
  throw new Error(`GBRAIN_TEST_REQUIRE_RUST_ADDON=1 but ${BUILT} does not exist; run bun run rust:build`);
}
const OWNER_KEY = 'access.owner_member';

/** Two enabled members, alice-example and bob-example; `owners` is what each owner read returns, in order. */
function scripted(owners: string[], onHolderRead?: (call: number) => void) {
  const enabled = new Set(['alice-example', 'bob-example']);
  let ownerReads = 0;
  let holderReads = 0;
  const engine = {
    async getConfig(key: string) {
      expect(key).toBe('access.owner_member');
      return owners[Math.min(ownerReads++, owners.length - 1)] ?? null;
    },
    async hasNonOwnerAccessHolder(owner: string) {
      const call = holderReads++;
      onHolderRead?.(call);
      return [...enabled].some(id => id !== owner);
    },
  };
  return { engine, enabled, reads: () => ({ ownerReads, holderReads }) };
}

describe('whoami shared while the owner changes', () => {
  test('an owner cleared during the holder read is read again, so a shared brain stays shared', async () => {
    // alice-example owns the brain; while the holder read runs, the owner is cleared and bob-example is disabled. Every
    // committed state is shared (an ownerless brain counts every enabled member), so the answer must be true.
    const s = scripted(['alice-example', '', ''], call => { if (call === 0) s.enabled.delete('bob-example'); });
    expect(await brainShared(s.engine)).toBe(true);
    expect(s.reads()).toEqual({ ownerReads: 3, holderReads: 2 });
  });

  test('an owner that stays put answers from one holder read', async () => {
    const s = scripted(['alice-example', 'alice-example']);
    expect(await brainShared(s.engine)).toBe(true);
    expect(s.reads()).toEqual({ ownerReads: 2, holderReads: 1 });
  });

  test('an owner that changes on every read makes the answer unknown after a bounded number of reads', async () => {
    const s = scripted(Array.from({ length: 10 }, (_, i) => (i % 2 ? 'alice-example' : 'bob-example')));
    await expect(brainShared(s.engine)).rejects.toThrow('owner member changed during every shared check');
    expect(s.reads().holderReads).toBe(BRAIN_SHARED_ATTEMPTS);
  });
});

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

/** A brain whose only member is alice-example, its owner: not shared. */
async function brain(kind: 'pglite' | 'rust', engine: PGLiteEngine | null): Promise<BrainEngine> {
  const dir = mkdtempSync(join(tmpdir(), 'whoami-shared-'));
  dirs.push(dir);
  const path = join(dir, 'brain');
  if (kind === 'pglite') {
    const pglite = engine!;
    await pglite.connect({ engine: 'pglite', database_path: path } as never);
    await pglite.initSchema();
    await addMember(pglite, 'alice-example');
    return pglite;
  }
  const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  const store = await openRustStore(addon, path);
  try {
    await store.brain.insertAccessMember({ id: 'alice-example' });
  } finally {
    await store.close();
  }
  const rust = openRustEngine({ addon, databasePath: path });
  await rust.connect({ engine: 'pglite', database_path: path } as never);
  return rust;
}

/**
 * Clear the owner the way another process does: past this process's request config snapshot. On PGLite that is a raw
 * config-table write (an engine setConfig would also update this request's snapshot); the Rust store keeps no snapshot.
 */
async function clearOwnerElsewhere(kind: 'pglite' | 'rust', engine: BrainEngine): Promise<void> {
  if (kind === 'pglite') await engine.executeRaw('DELETE FROM config WHERE key = $1', [OWNER_KEY]);
  else await engine.setConfig(OWNER_KEY, '');
}

/** The engine with its holder read wrapped: `during` runs inside the first holder read, before the read itself. */
function duringHolderRead(engine: BrainEngine, during: () => Promise<void>): BrainEngine {
  let first = true;
  return new Proxy(engine, {
    get(target, prop, receiver) {
      if (prop !== 'hasNonOwnerAccessHolder') return Reflect.get(target, prop, receiver);
      return async (owner: string) => {
        if (first) { first = false; await during(); }
        return target.hasNonOwnerAccessHolder(owner);
      };
    },
  });
}

/** The engine with owner reads that alternate between two members forever. */
function ownerAlwaysChanging(engine: BrainEngine): BrainEngine {
  let n = 0;
  return new Proxy(engine, {
    get(target, prop, receiver) {
      if (prop !== 'getConfig') return Reflect.get(target, prop, receiver);
      return async (key: string) => (key === OWNER_KEY ? (n++ % 2 ? 'alice-example' : 'bob-example') : target.getConfig(key));
    },
  });
}

// whoami's own line is `brainShared(ctx.engine).catch(() => null)`, so each check below is what whoami prints.
for (const kind of ['pglite', 'rust'] as const) {
  describe.skipIf(kind === 'rust' && !HAVE_ADDON)(`whoami shared on a real ${kind} brain while the owner changes`, () => {
    let engine: BrainEngine;
    beforeAll(async () => {
      engine = await brain(kind, kind === 'pglite' ? new PGLiteEngine() : null);
    }, 60_000);
    afterAll(async () => { await engine?.disconnect(); });
    beforeEach(async () => { await engine.setConfig(OWNER_KEY, 'alice-example'); });

    test('the owner cleared inside the holder read is read again, and shared is answered for the new owner', async () => {
      expect(await brainShared(engine).catch(() => null)).toBe(false);
      // With no owner, alice-example counts as a holder, so the brain is shared once the owner is cleared.
      const racing = duringHolderRead(engine, () => clearOwnerElsewhere(kind, engine));
      expect(await brainShared(racing).catch(() => null)).toBe(true);
    });

    test('inside a request config snapshot, as CLI and MCP reads run, the owner is still read live', async () => {
      // The snapshot wraps the engine object itself, so the holder-read hook is a method patch, not a proxy.
      const holders = engine.hasNonOwnerAccessHolder.bind(engine);
      let first = true;
      engine.hasNonOwnerAccessHolder = async (owner: string) => {
        if (first) { first = false; await clearOwnerElsewhere(kind, engine); }
        return holders(owner);
      };
      try {
        const shared = await withRequestConfigSnapshot(engine, () => brainShared(engine).catch(() => null));
        expect(shared).toBe(true);
      } finally {
        engine.hasNonOwnerAccessHolder = holders;
      }
    });

    // Only PGLite answers getConfig from the request snapshot; the Rust store keeps none, so the case is PGLite's alone.
    if (kind === 'pglite') test('the live owner read keeps the request snapshot that the rest of whoami reads', async () => {
      // whoami reads other settings after shared (access.members_read_lineage among them); they must come from the
      // snapshot the request started with, not from a fresh one that the owner read left behind.
      const KEY = 'access.members_read_lineage';
      await engine.setConfig(KEY, 'false');
      try {
        const seen = await withRequestConfigSnapshot(engine, async () => {
          const before = await engine.getConfig(KEY);
          await engine.executeRaw('UPDATE config SET value = $1 WHERE key = $2', ['true', KEY]);
          await brainShared(engine).catch(() => null);
          return [before, await engine.getConfig(KEY)];
        });
        expect(seen).toEqual(['false', 'false']);
      } finally {
        await engine.unsetConfig(KEY);
      }
    });

    test('an owner that keeps changing makes whoami report null', async () => {
      expect(await brainShared(ownerAlwaysChanging(engine)).catch(() => null)).toBeNull();
    });
  });
}
