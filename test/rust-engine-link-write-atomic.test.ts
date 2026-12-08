/**
 * The Rust link writers (store-members/links.ts addLink, addLinksBatch, removeLink) and their relationship-state refresh.
 *
 * A write of a temporal link type refreshes the relationship state it touches. PGLite and Postgres commit the link write
 * and that refresh in one transaction; the Rust members must too, as replaceDerivedLinks does, so a refresh that fails
 * leaves no link behind (and a removal that fails to refresh leaves the link in place).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: a failing relationship-state write rolls back the link write of addLink, addLinksBatch and removeLink.
 * 2. Fails when: a member commits the link write first and refreshes after, so the failed refresh leaves the new link
 *    (or the removed link gone) with stale relationship state.
 * 3. Existing coverage: test/engine-parity/links.test.ts and link-temporal.test.ts pin the happy path on every arm; no
 *    test fails the refresh.
 * 4. Seam: the native store's `writeLinkRelationshipState` throws for the duration of one call. The test needs the addon
 *    `bun run rust:build` writes and skips without it (GBRAIN_TEST_REQUIRE_RUST_ADDON=1 makes a missing addon an error).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import type { BrainEngine } from '../src/core/engine.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustBrain, removeBrainDir, rustArmAddonPath, type RustBrainDir } from './engine-parity/rust-arm.ts';

const TARGET = detectAddonTarget();
const HAVE_ADDON = TARGET !== null && existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1') {
  throw new Error(`GBRAIN_TEST_REQUIRE_RUST_ADDON=1 but ${rustArmAddonPath()} does not exist; run bun run rust:build`);
}
const withAddon = test.skipIf(!HAVE_ADDON);

const brains: RustBrainDir[] = [];
afterEach(async () => {
  for (const brain of brains.splice(0)) {
    await brain.engine.disconnect().catch(() => undefined);
    removeBrainDir(brain.dir);
  }
});

const ALICE = 'people/alice-example';
const ACME = 'companies/acme-example';
const BOB = 'people/bob-example';

async function seeded(): Promise<BrainEngine> {
  const brain = await openRustBrain();
  brains.push(brain);
  const engine = brain.engine as unknown as BrainEngine;
  for (const [slug, type] of [[ALICE, 'person'], [BOB, 'person'], [ACME, 'company']] as const) {
    await engine.putPage(slug, { type, title: slug, compiled_truth: slug, timeline: '' });
  }
  return engine;
}

/** Runs `body` with the native store's relationship-state write throwing; the original is restored after. */
async function withFailingRelationshipState<T>(engine: BrainEngine, body: () => Promise<T>): Promise<T> {
  const native = (engine as unknown as { openStore(member: string): { brain: object } }).openStore('test').brain;
  const proto = Object.getPrototypeOf(native) as { writeLinkRelationshipState: (...args: unknown[]) => unknown };
  const original = proto.writeLinkRelationshipState;
  proto.writeLinkRelationshipState = () => { throw new Error('injected relationship-state failure'); };
  try { return await body(); } finally { proto.writeLinkRelationshipState = original; }
}

const targets = async (engine: BrainEngine, slug = ALICE) => (await engine.getLinks(slug)).map(row => `${row.link_type}:${row.to_slug}`).sort();

describe('Rust link writes commit with their relationship-state refresh', () => {
  withAddon('addLink: a failing refresh leaves no link', async () => {
    const engine = await seeded();
    await expect(withFailingRelationshipState(engine, () => engine.addLink(ALICE, ACME, 'works at Acme', 'works_at'))).rejects.toThrow();
    expect(await targets(engine)).toEqual([]);
    await engine.addLink(ALICE, ACME, 'works at Acme', 'works_at');
    expect(await targets(engine)).toEqual(['works_at:companies/acme-example']);
  });

  withAddon('addLinksBatch: a failing refresh leaves none of the batch', async () => {
    const engine = await seeded();
    const batch = [
      { from_slug: ALICE, to_slug: ACME, link_type: 'works_at', context: 'a' },
      { from_slug: BOB, to_slug: ACME, link_type: 'works_at', context: 'b' },
    ];
    await expect(withFailingRelationshipState(engine, () => engine.addLinksBatch(batch))).rejects.toThrow();
    expect(await targets(engine, ALICE)).toEqual([]);
    expect(await targets(engine, BOB)).toEqual([]);
    expect(await engine.addLinksBatch(batch)).toBe(2);
  });

  withAddon('removeLink: a failing refresh leaves the link in place', async () => {
    const engine = await seeded();
    await engine.addLink(ALICE, ACME, 'works at Acme', 'works_at');
    await expect(withFailingRelationshipState(engine, () => engine.removeLink(ALICE, ACME, 'works_at'))).rejects.toThrow();
    expect(await targets(engine)).toEqual(['works_at:companies/acme-example']);
    expect(await engine.removeLink(ALICE, ACME, 'works_at')).toBe(1);
    expect(await targets(engine)).toEqual([]);
  });
});
