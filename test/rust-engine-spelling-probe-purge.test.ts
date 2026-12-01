/**
 * The spelling probe (ops/slug-params.ts chooseSpelling) on a Rust brain whose source has a world `*` purge.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Protects: a read op (get_page) by a capitalized spelling of a public lowercase page, under excludePrivate, on a
 *     Rust brain whose source has a world `*` purge, hands the handler the lowercase slug, as PGLite does and as a
 *     lowercase request does; a page stored under the capital spelling itself still refuses (the named capital-slug
 *     loss), never the lowercase page.
 *  2. Fails when: the probe's Rust getPage refusal under excludePrivate (`withdrawal_overlay`, any `*` purge in the
 *     source) reaches the caller instead of being read again through readPageSnapshot, or when any other refusal (the
 *     capital spelling) is read again.
 *  3. Existing coverage: test/rust-engine-capital-read.test.ts pins getPage/readPageSnapshot only; nothing drives the
 *     probe on a real Rust brain with a purge.
 *  4. Seams: none in the engines; a stub op handler records the slug the wrapper chose. The test needs the addon
 *     `bun run rust:build` writes and skips without it (GBRAIN_TEST_REQUIRE_RUST_ADDON=1 makes a missing addon an error).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import type { Operation, OperationContext } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { loadRustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { withNormalizedSlugParams } from '../src/core/ops/slug-params.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';
import { rustArmAddonPath } from './engine-parity/rust-arm.ts';
import { seedInto } from './helpers/shadow-seed-fixture.ts';

const HAVE_ADDON = detectAddonTarget() !== null && existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1') {
  throw new Error(`GBRAIN_TEST_REQUIRE_RUST_ADDON=1 but ${rustArmAddonPath()} does not exist; run bun run rust:build`);
}
const withAddon = test.skipIf(!HAVE_ADDON);

const PUBLIC = 'people/erin-example';
const PURGED_ONLY = 'people/zed-example';
let dir = '';
let primary: PGLiteEngine;
let rust: RustEngine;

beforeAll(async () => {
  if (!HAVE_ADDON) return;
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} });
  dir = mkdtempSync(join(tmpdir(), 'gbrain-rust-spelling-probe-'));
  primary = new PGLiteEngine();
  await primary.connect({ engine: 'pglite', database_path: join(dir, 'primary') } as never);
  await primary.initSchema();
  // A public page with no fact the purge matches; the purge's claim is on another page.
  await primary.putPage(PUBLIC, { type: 'person', title: 'Erin', compiled_truth: 'Plain prose, no fence.' });
  await primary.putPage(PURGED_ONLY, { type: 'person', title: 'Zed', compiled_truth: `Prose.\n\n${renderFactsTable([
    { rowNum: 1, claim: 'Globally purged claim', kind: 'fact', confidence: 1, visibility: 'world', notability: 'high', active: true },
  ] as never)}\n` });
  await primary.executeRaw("INSERT INTO fact_purges(source_id, visibility, subject, fact_hash, request_id, actor, reason) VALUES ('default', 'world', '*', gbrain_fact_fingerprint($1), gen_random_uuid(), 'test', 'test')", ['Globally purged claim']);
  // A page stored under a spelling with capitals (a legacy row the seed keeps as stored).
  await primary.putPage('notes/report-cap', { type: 'note', title: 'Upper', compiled_truth: 'Upper.' });
  await primary.executeRaw("UPDATE pages SET slug = 'Notes/Report' WHERE slug = 'notes/report-cap'");
  const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: rustArmAddonPath() } });
  const { storePath } = await seedInto(primary, addon, dir, 'pglite');
  rust = openRustEngine({ addon, databasePath: storePath });
  await rust.connect({ engine: 'pglite', database_path: storePath } as never);
}, 180_000);

afterAll(async () => {
  if (!HAVE_ADDON) return;
  await rust?.disconnect().catch(() => undefined);
  await primary?.disconnect().catch(() => undefined);
  rmSync(dir, { recursive: true, force: true });
  resetGateway();
});

async function slugHandedToRead(engine: unknown, raw: string): Promise<string> {
  let seen = '';
  const op = { name: 'get_page', mutating: false } as unknown as Operation;
  const wrapped = withNormalizedSlugParams(op, async (_ctx, params) => { seen = String((params as { slug: string }).slug); return {}; });
  const ctx = { engine, config: { engine: 'pglite' } as never, remote: true, sourceId: 'default', dryRun: false,
    logger: { info() {}, warn() {}, error() {} } } as OperationContext;
  await wrapped(ctx, { slug: raw });
  return seen;
}

describe('the spelling probe on a Rust brain whose source has a world * purge', () => {
  withAddon('a capitalized spelling of a public page is read as its lowercase page, as on PGLite', async () => {
    expect(await slugHandedToRead(primary, 'People/Erin-Example')).toBe(PUBLIC);
    expect(await slugHandedToRead(rust, 'People/Erin-Example')).toBe(PUBLIC);
  });

  withAddon('a page stored under the capital spelling itself still refuses (the named capital-slug loss), never the lowercase page', async () => {
    await expect(slugHandedToRead(rust, 'Notes/Report')).rejects.toMatchObject({ code: 'engine_capability_missing' });
  });
});
