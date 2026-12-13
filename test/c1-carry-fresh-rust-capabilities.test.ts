/**
 * C1 carry: what a fresh `gbrain init --rust` brain tells its MCP stdio agent (the initialize instructions and the
 * gbrain://capabilities resource) matches a fresh `gbrain init --pglite --db-only` brain, the shape init-rust sets up.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: init --rust always sets up a database-only brain, as `init --pglite --db-only` does
 *    (src/commands/init-rust.ts). So, on fresh brains of those two shapes, served by the real `gbrain serve` over
 *    stdio:
 *      - the initialize instructions are byte-identical (and identical to a fresh default `--pglite` brain too);
 *      - the capabilities readiness list has the same entries in the same order, each with the same capability,
 *        asset, tier, state, reason and why;
 *      - the capabilities scopes are equal ([] on both: no stdio writer is registered on a database-only brain).
 *  - Named engine difference: Rust runs no automatic facts drain (drain-scheduler.ts and serve.ts start it only on
 *    PGLite), so its facts_drain entry is not_applicable with a sentence true for a Rust brain, where db-only PGLite
 *    reports ok/idle. The Postgres sentence is pinned in test/engine-parity/c1-carry-readiness-probes.test.ts.
 *  - Named limit (rust/README "## Named limits"): against a default `--pglite` brain, a fresh Rust brain shows no
 *    backup entry, sync not_applicable and no write scopes. The contrast case pins that difference so it cannot
 *    move unnoticed.
 *  - Contract, sync with a bound source: a source bound to a local path counts for sync on Rust as on db-only PGLite,
 *    and the backup entries match. (On Rust the backup probe's maturity read refuses inside master's catch, which
 *    logs it and marks the backup status degraded; the readiness entries the agent reads are the same. Typed reads
 *    for that count are a named follow-up.)
 *  - Guard: db-only does not hide a C1 gap: `gbrain import <dir>` on the fresh Rust brain imports a directory with no
 *    content directory, with the same counts as on db-only PGLite.
 *  - Regression: the probed readiness entries refused on Rust before any probe ran (countWaitingJobs reads
 *    minion_jobs with raw SQL), so the Rust agent saw only the five config entries and a worker probe_failed.
 *  - Seam: none. Real CLI init, real `gbrain serve` over the MCP SDK stdio client, one brain per shape.
 *
 * Gated like test/rust-remote-mcp-access.test.ts: skips without the built addon; any addon-requiring flag with no addon
 * fails the run.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { createEngine } from '../src/core/engine-factory.ts';
import { createReadinessCache, probedReadiness } from '../src/core/readiness.ts';
import { createRustSource } from './engine-parity/rust-arm.ts';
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
const SHAPES = { rust: ['--rust'], dbOnly: ['--pglite', '--db-only'], pglite: ['--pglite'] } as const;
type Shape = keyof typeof SHAPES;

/** The facts_drain entry each shape reports on a fresh brain. */
const RUST_FACTS_DRAIN = { capability: 'facts_drain', tier: 'probed', http_visible: false, state: 'not_applicable', reason: 'not_applicable',
  why: 'Rust brains do not run the automatic facts drain yet; facts wait until the drain runs on Rust.' };
const PGLITE_FACTS_DRAIN = { capability: 'facts_drain', tier: 'probed', http_visible: false, state: 'ok', reason: 'idle',
  why: 'No facts-absorb jobs are queued (no run recorded yet).' };

interface Entry { capability: string; asset?: string; tier: string; state: string; reason: string; why: string; http_visible: boolean; fix?: unknown }
interface Served { instructions: string; readiness: Entry[]; scopes: unknown }

describe('C1 carry: a fresh Rust brain tells its MCP agent what a fresh db-only PGLite brain does', () => {
  const homes: Partial<Record<Shape, string>> = {};
  const served: Partial<Record<Shape, Served>> = {};
  let notes = '';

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

  async function serve(home: string): Promise<Served> {
    const transport = new StdioClientTransport({ command: process.execPath, args: ['--no-env-file', CLI, 'serve'], cwd: home, env: env(home), stderr: 'pipe' });
    const client = new Client({ name: 'c1-fresh-capabilities', version: '1' });
    await client.connect(transport);
    try {
      const instructions = client.getInstructions() ?? '';
      const res = await client.readResource({ uri: 'gbrain://capabilities' });
      const caps = JSON.parse((res.contents?.[0] as { text?: string })?.text ?? '{}') as { readiness: Entry[]; scopes: unknown };
      return { instructions, readiness: caps.readiness, scopes: caps.scopes };
    } finally {
      await client.close();
    }
  }

  /** An entry without its fix, which may name a process id or an engine-specific action. */
  const bare = ({ fix: _fix, ...rest }: Entry) => rest;

  beforeAll(async () => {
    if (!HAVE_ADDON) return;
    notes = mkdtempSync(join(tmpdir(), 'gbrain-c1-fresh-notes-'));
    mkdirSync(join(notes, 'sub'));
    writeFileSync(join(notes, 'zephyr.md'), '---\ntype: note\ntitle: Zephyr\n---\nA west wind note.\n');
    writeFileSync(join(notes, 'sub', 'gale.md'), '---\ntype: note\ntitle: Gale\n---\nA strong wind.\n');
    for (const shape of Object.keys(SHAPES) as Shape[]) {
      const home = mkdtempSync(join(tmpdir(), `gbrain-c1-fresh-${shape}-`));
      mkdirSync(join(home, 'tmp'));
      homes[shape] = home;
      expect(JSON.parse(await cli(home, ['init', ...SHAPES[shape], '--no-embedding', '--non-interactive', '--json'])))
        .toMatchObject({ status: 'success' });
      served[shape] = await serve(home);
    }
  }, 240_000);

  afterAll(() => {
    for (const home of [...Object.values(homes), notes]) if (home) rmSync(home, { recursive: true, force: true });
  });

  withAddon('the initialize instructions are byte-identical on all three fresh shapes', () => {
    expect(served.rust!.instructions.length).toBeGreaterThan(0);
    expect(served.rust!.instructions).toBe(served.dbOnly!.instructions);
    expect(served.rust!.instructions).toBe(served.pglite!.instructions);
  });

  withAddon('the readiness list equals db-only PGLite entry by entry, with facts_drain the one named difference', () => {
    const rust = served.rust!.readiness.map(bare);
    const dbOnly = served.dbOnly!.readiness.map(bare);
    expect(dbOnly.find(e => e.capability === 'facts_drain')).toEqual(PGLITE_FACTS_DRAIN);
    expect(rust).toEqual(dbOnly.map(e => (e.capability === 'facts_drain' ? RUST_FACTS_DRAIN : e)));
    // Not vacuous: every probed entry is there, and the worker probe answers instead of failing.
    expect(rust.map(e => e.capability)).toEqual(['embeddings', 'chat_llm', 'writeback', 'tool_surface', 'harness_wiring',
      'worker', 'migrations', 'sync', 'local_transcripts', 'facts_drain']);
    expect(rust.find(e => e.capability === 'worker')).toMatchObject({ state: 'ok', reason: 'no_pending_jobs' });
  });

  withAddon('scopes equal db-only PGLite: no stdio writer is registered on a database-only brain', () => {
    expect(served.dbOnly!.scopes).toEqual([]);
    expect(served.rust!.scopes).toEqual(served.dbOnly!.scopes);
  });

  // The named limit, not parity: a default --pglite brain has a content directory that a Rust brain lacks.
  withAddon('against a default --pglite brain, Rust shows no backup entry, sync not_applicable and no write scopes', () => {
    const pick = (s: Served) => ({
      backup: s.readiness.filter(e => e.capability === 'backup').map(e => `${e.asset} ${e.state}/${e.reason}`),
      sync: s.readiness.filter(e => e.capability === 'sync').map(e => `${e.state}/${e.reason}`),
      scopes: s.scopes,
    });
    expect(pick(served.pglite!)).toEqual({ backup: ['source_repo:default unknown/unverified'], sync: ['ok/git_sources'], scopes: ['read', 'write'] });
    expect(pick(served.rust!)).toEqual({ backup: [], sync: ['not_applicable/no_repo_sources'], scopes: [] });
  });

  withAddon('gbrain import reads a directory on the fresh Rust brain with no content directory, as on db-only PGLite', async () => {
    const counts = async (shape: Shape) => {
      const out = JSON.parse(await cli(homes[shape]!, ['import', notes, '--no-embed', '--json'])) as Record<string, unknown>;
      return { status: out.status, imported: out.imported, chunks: out.chunks, errors: out.errors, total_files: out.total_files };
    };
    const rust = await counts('rust');
    expect(rust).toEqual({ status: 'success', imported: 2, chunks: 2, errors: 0, total_files: 2 });
    expect(rust).toEqual(await counts('dbOnly'));
    // No content directory appears (a default --pglite brain keeps one under .gbrain/content).
    expect(existsSync(join(homes.rust!, '.gbrain', 'content'))).toBe(false);
    expect(existsSync(join(homes.pglite!, '.gbrain', 'content'))).toBe(true);
  }, 120_000);

  withAddon('a source bound to a local path counts for sync on Rust as on db-only PGLite, and the backup entries match', async () => {
    const PATH = '/var/tmp/gbrain-c1-fresh-acme-example-absent';
    const probe = async (shape: 'rust' | 'dbOnly') => {
      const config = JSON.parse(await Bun.file(join(homes[shape]!, '.gbrain', 'config.json')).text());
      const engine = await withEnv({ GBRAIN_RUST_ENGINE_ADDON: BUILT, HOME: homes[shape]!, GBRAIN_HOME: '' }, () => createEngine(config)) as BrainEngine;
      await engine.connect(config);
      try {
        if (shape === 'rust') await createRustSource(engine, 'acme-example', {}, PATH);
        else await engine.executeRaw(`INSERT INTO sources (id, name, config, local_path) VALUES ($1, $1, '{}'::jsonb, $2)`, ['acme-example', PATH]);
        const readiness = await withEnv({ HOME: homes[shape]!, GBRAIN_HOME: '' }, () => probedReadiness(engine, { cache: createReadinessCache() }));
        return readiness.filter(e => e.capability === 'sync' || e.capability === 'backup').map(e => bare(e as Entry));
      } finally {
        await engine.disconnect();
      }
    };
    const rust = await probe('rust');
    expect(rust.find(e => e.capability === 'sync')).toMatchObject({ state: 'ok', reason: 'git_sources',
      why: '1 source(s) are bound to local repositories that `gbrain sync` reads.' });
    expect(rust.some(e => e.capability === 'backup')).toBe(true);
    expect(rust).toEqual(await probe('dbOnly'));
  }, 120_000);
});
