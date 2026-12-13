/**
 * C1 carry: on a fresh `gbrain init --rust` brain, an MCP agent's put_page runs the large-page guard
 * (persistence/large-page-guard.ts) and gets the guard's own answer, byte-identical to a fresh
 * `gbrain init --pglite --db-only` brain (the shape init-rust sets up).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: with a stored page over the inline read size, served by the real `gbrain serve` over stdio:
 *      - put_page with force: true, small content and no expected_revision answers revision_required;
 *      - put_page with small content (no force, no allow_shrink) answers page_shrink_refused;
 *    and each error envelope the agent reads (code, message, suggestion, detail, fix and the rest) is byte-identical
 *    on both shapes. Nothing is written on either.
 *  - Regression: the guard read the stored size with raw SQL, so on a Rust brain every put_page that carried content
 *    stopped on engine_capability_missing (member=executeRaw) before the guard could answer.
 *  - Seam: none. Real CLI init, the real engine to store the large page, real `gbrain serve` over the MCP SDK stdio
 *    client.
 *
 * Gated like test/c1-carry-fresh-rust-capabilities.test.ts: skips without the built addon; any addon-requiring flag
 * with no addon fails the run.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { createEngine } from '../src/core/engine-factory.ts';
import { DEFAULT_INLINE_BODY_BYTES } from '../src/core/ops/get-page-body.ts';
import { withEnv } from './helpers/with-env.ts';

const TARGET = detectAddonTarget();
const BUILT = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON
  ?? join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1'
  || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1'
  || process.env.GBRAIN_TEST_RUST_ARM === '1')) {
  throw new Error(`an addon-requiring arm was set (GBRAIN_TEST_REQUIRE_RUST_ADDON, GBRAIN_TEST_RUST_ADDON_REQUIRED or GBRAIN_TEST_RUST_ARM) but ${BUILT} does not exist; run bun run rust:build`);
}
const withAddon = test.skipIf(!HAVE_ADDON);

const CLI = resolve(import.meta.dir, '../src/cli.ts');
const SHAPES = { rust: ['--rust'], dbOnly: ['--pglite', '--db-only'] } as const;
type Shape = keyof typeof SHAPES;

const SLUG = 'notes/large-guard';
const LARGE_TRUTH = 'é large body line\n'.repeat(Math.ceil((DEFAULT_INLINE_BODY_BYTES + 4096) / 19));
const SMALL = '---\ntype: note\ntitle: Large guard\n---\nA window of the page.\n';

type ToolResult = { isError: boolean; body: Record<string, unknown> };

describe('C1 carry: put_page on a fresh Rust brain runs the large-page guard as on db-only PGLite', () => {
  const homes: Partial<Record<Shape, string>> = {};
  const results: Partial<Record<Shape, Record<string, ToolResult>>> = {};

  const env = (home: string): Record<string, string> => ({
    PATH: process.env.PATH!, HOME: home, GBRAIN_HOME: '', TMPDIR: join(home, 'tmp'), LANG: 'C.UTF-8', TZ: 'UTC',
    GBRAIN_RUST_ENGINE_ADDON: BUILT, GBRAIN_INIT_SKIP_FIRST_RUN: '1', GBRAIN_NO_ONBOARD_NUDGE: '1',
  });

  async function cli(home: string, args: string[]): Promise<string> {
    const child = Bun.spawn(['bun', '--no-env-file', CLI, ...args], { cwd: home, env: env(home), stdout: 'pipe', stderr: 'pipe' });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ args, code, err: code === 0 ? '' : err }).toEqual({ args, code: 0, err: '' });
    return out;
  }

  /** Open the brain's own engine (a Rust brain takes no MCP write yet, so the large page is stored through it). */
  async function withEngine<T>(home: string, fn: (engine: BrainEngine) => Promise<T>): Promise<T> {
    const config = JSON.parse(await Bun.file(join(home, '.gbrain', 'config.json')).text());
    const engine = await withEnv({ GBRAIN_RUST_ENGINE_ADDON: BUILT, HOME: home, GBRAIN_HOME: '' }, () => createEngine(config)) as BrainEngine;
    await engine.connect(config);
    try {
      return await fn(engine);
    } finally {
      await engine.disconnect();
    }
  }

  async function putPages(home: string): Promise<Record<string, ToolResult>> {
    const transport = new StdioClientTransport({ command: process.execPath, args: ['--no-env-file', CLI, 'serve'], cwd: home, env: env(home), stderr: 'pipe' });
    const client = new Client({ name: 'c1-fresh-put-page-guard', version: '1' });
    await client.connect(transport);
    try {
      const call = async (args: Record<string, unknown>): Promise<ToolResult> => {
        const res = await client.callTool({ name: 'put_page', arguments: { slug: SLUG, ...args } }) as { isError?: boolean; content?: Array<{ text?: string }> };
        return { isError: res.isError === true, body: JSON.parse(res.content?.[0]?.text ?? '{}') as Record<string, unknown> };
      };
      return {
        forcedUnrevisioned: await call({ content: SMALL, force: true }),
        shrink: await call({ content: SMALL }),
      };
    } finally {
      await client.close();
    }
  }

  beforeAll(async () => {
    if (!HAVE_ADDON) return;
    for (const shape of Object.keys(SHAPES) as Shape[]) {
      const home = mkdtempSync(join(tmpdir(), `gbrain-c1-guard-${shape}-`));
      mkdirSync(join(home, 'tmp'));
      homes[shape] = home;
      expect(JSON.parse(await cli(home, ['init', ...SHAPES[shape], '--no-embedding', '--non-interactive', '--json'])))
        .toMatchObject({ status: 'success' });
      await withEngine(home, (engine) => engine.putPage(SLUG, { type: 'note', title: 'Large guard', compiled_truth: LARGE_TRUTH, timeline: '' }));
      results[shape] = await putPages(home);
    }
  }, 240_000);

  afterAll(() => {
    for (const home of Object.values(homes)) if (home) rmSync(home, { recursive: true, force: true });
  });

  withAddon('a forced put_page without expected_revision answers revision_required, byte-identical to db-only PGLite', () => {
    const rust = results.rust!.forcedUnrevisioned;
    expect({ isError: rust.isError, code: rust.body.code }).toEqual({ isError: true, code: 'revision_required' });
    expect(rust).toEqual(results.dbOnly!.forcedUnrevisioned);
  });

  withAddon('a put_page under half the stored body answers page_shrink_refused, byte-identical to db-only PGLite', () => {
    const rust = results.rust!.shrink;
    expect({ isError: rust.isError, code: rust.body.code }).toEqual({ isError: true, code: 'page_shrink_refused' });
    expect(rust.body.detail).toBe(JSON.stringify({ stored_bytes: Buffer.byteLength(LARGE_TRUTH), content_bytes: Buffer.byteLength(SMALL),
      min_bytes: Math.ceil(Buffer.byteLength(LARGE_TRUTH) / 2) }));
    expect(rust).toEqual(results.dbOnly!.shrink);
  });

  withAddon('nothing was written on either shape: the stored page keeps its size', async () => {
    for (const shape of Object.keys(SHAPES) as Shape[]) {
      const stored = await withEngine(homes[shape]!, (engine) => engine.readStoredBodyBytes(SLUG, 'default'));
      expect({ shape, stored }).toEqual({ shape, stored: Buffer.byteLength(LARGE_TRUTH) });
    }
  }, 60_000);
});
