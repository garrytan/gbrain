/**
 * A Rust brain can preview a legacy stored slug, but its destructive repair must fail closed before writing.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Protects: a legacy capitalized slug seeded into a Rust store is listed by preview, while apply stops on the named
 *     typed raw-SQL refusal before attempting any page change.
 *  2. Fails when: apply reaches its mixed SQL/store move after accepting the preview, where a future partial member
 *     implementation could write before it finds an unsupported step.
 *  3. Existing coverage: the parity case cannot seed a legacy spelling on Rust because its setup uses raw SQL.
 *  4. Seams: seedInto copies a PGLite fixture into the Rust store; the test needs the addon and skips without it unless
 *     GBRAIN_TEST_RUST_ADDON_REQUIRED=1.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { loadRustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { _resetCliExitVerdictForTests } from '../src/core/cli-force-exit.ts';
import { rustArmAddonPath } from './engine-parity/rust-arm.ts';
import { seedInto } from './helpers/shadow-seed-fixture.ts';
import { withEnv } from './helpers/with-env.ts';

const required = process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1';
const rustRun = existsSync(rustArmAddonPath()) || required ? test : test.skip;
let dir = '';
let primary: PGLiteEngine;
let rust: RustEngine;

async function repair(args: string[]) {
  const { runRepairCommand } = await import('../src/commands/repair.ts');
  let printed = '';
  const write = process.stdout.write, log = console.log;
  process.stdout.write = ((chunk: string | Uint8Array) => { printed += String(chunk); return true; }) as typeof process.stdout.write;
  console.log = (...parts: unknown[]) => { printed += `${parts.map(String).join(' ')}\n`; };
  try { await runRepairCommand(rust as unknown as BrainEngine, [...args, '--json']); } finally { process.stdout.write = write; console.log = log; }
  return JSON.parse(printed).results[0] as { preview_hash?: string; listing?: Array<{ item: string; class: string }> };
}

beforeAll(async () => {
  if (!existsSync(rustArmAddonPath()) && !required) return;
  dir = mkdtempSync(join(tmpdir(), 'gbrain-rust-slug-spelling-'));
  primary = new PGLiteEngine();
  await primary.connect({ database_path: join(dir, 'primary') } as never);
  await primary.initSchema();
  await primary.putPage('notes/legacy', { type: 'note', title: 'Legacy', compiled_truth: 'legacy', timeline: '' });
  await primary.executeRaw("UPDATE pages SET slug = 'Notes/Legacy' WHERE slug = 'notes/legacy'");
  const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: rustArmAddonPath() } });
  const { storePath } = await seedInto(primary, addon, dir, 'pglite');
  rust = openRustEngine({ addon, databasePath: storePath });
  await rust.connect({ engine: 'pglite', database_path: storePath } as never);
}, 180_000);

afterAll(async () => {
  if (rust) await rust.disconnect().catch(() => {});
  if (primary) await primary.disconnect().catch(() => {});
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('slug spelling repair on a Rust brain', () => {
  rustRun('preview lists a legacy stored slug and apply refuses it before a move', async () => {
    await withEnv({ GBRAIN_HOME: join(dir, 'home'), GBRAIN_SYNC_FAILURES_DIR: join(dir, 'home'), GBRAIN_INTERACTIVE: '0', CI: '1' }, async () => {
      _resetCliExitVerdictForTests();
      const preview = await repair(['slug-spelling', '--source', 'default']);
      expect(preview.listing).toMatchObject([{ item: 'default:Notes/Legacy', class: 'move' }]);
      await expect(repair(['slug-spelling', '--source', 'default', '--apply', '--expect', preview.preview_hash!, '--yes']))
        .rejects.toMatchObject({ code: 'engine_capability_missing', message: expect.stringContaining('repair slug-spelling apply') });
      expect((await repair(['slug-spelling', '--source', 'default'])).listing).toMatchObject([{ item: 'default:Notes/Legacy', class: 'move' }]);
    });
  });
});
