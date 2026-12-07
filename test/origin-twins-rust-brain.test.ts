/**
 * `gbrain repair origin-twins` plans on a Rust brain. Off the owner host (a Rust brain binds no canonical worktree) the plan
 * asks the store whether the source holds a duplicate-origin group before it decides to build the index or refuse. That
 * question must go through the typed `listOriginTwinGroups` read the Rust engine serves, not through raw SQL it refuses.
 *
 * Protects: the plan of a Rust brain with no duplicate origin comes back empty. Fails when the plan stops on the raw-SQL
 * refusal instead. Seams: the real Rust store (the addon `bun run rust:build` writes).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { openRustBrain, type RustBrainDir } from './engine-parity/rust-arm.ts';
import { originTwinsRepair } from '../src/core/repair/origin-twins.ts';

let brain: RustBrainDir;
beforeAll(async () => { brain = await openRustBrain(); });
afterAll(async () => { await brain.engine.disconnect(); rmSync(brain.dir, { recursive: true, force: true }); });

describe('origin-twins plan on a Rust brain', () => {
  test('a source with no duplicate origin plans nothing instead of stopping on a raw read', async () => {
    const plan = await originTwinsRepair.plan(brain.engine, { brain_id: 'brain-example', source_ids: ['default'] }, null, { apply: false });
    expect(plan.items).toEqual([]);
  });
});
