/**
 * C1 carry parity: `gbrain sources add` on a brain without managed storage (a fresh Rust brain; `init --rust` leaves
 * managed storage off), then a sync of the added source, on every arm (PGLite always; Postgres with DATABASE_URL; Rust
 * through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: `sources add <id> --path <dir>` and `sources add <id>` (no path) register the source and print the same
 *    lines on every arm; a later `sources add <id> --path <dir>` on that path-less source attaches the path instead of
 *    refusing. With no federated choice the new source joins default search on a single-user personal brain (the
 *    stored `config.federated` and the printed `federated:` line agree with PGLite). A sync of the added folder imports
 *    its page.
 *  - Regression: addSource (src/core/sources-ops.ts) read, checked, inserted and re-read the source row through
 *    `executeRaw`, which the Rust engine refuses, so every `sources add` on a Rust brain failed with
 *    `engine_capability_missing` and a later sync answered `unknown_source`. The default-search choice read the MCP
 *    client usage through `executeRaw` (src/core/mcp-usage.ts readClientOpUsage) inside a try, so on Rust it fell back
 *    to "unproven" and left the source out of default search where PGLite puts it in.
 *  - Why existing coverage misses it: the sources CLI tests run on PGLite only, and no parity case added a source
 *    through addSource on a Rust arm.
 *  - Seam: none. Real engines, the real CLI handler (runSources) and performSync.
 *
 * Strict: every typed `engine_capability_missing` an engine call raises during a case is recorded, even one a caller
 * swallows, and fails the case.
 */
import { afterAll, beforeAll, describe, expect, spyOn } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { runSources } from '../../src/commands/sources.ts';
import { performSync } from '../../src/commands/sync.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

let root = '';
let dir = '';
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'gbrain-c1-sources-add-'));
  dir = join(root, 'notes');
  execFileSync('git', ['init', '-q', dir]);
  writeFileSync(join(dir, 'alpha.md'), '---\ntitle: Alpha\n---\nAlpha note body about widgets.\n');
  execFileSync('git', ['-C', dir, 'add', '-A']);
  execFileSync('git', ['-C', dir, '-c', 'user.email=a@example.com', '-c', 'user.name=Example', 'commit', '-qm', 'init']);
});
afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }); });

/** The engine, with every typed refusal recorded in `refused` (a caller may swallow it), transactions included. */
function strict(engine: BrainEngine, refused: string[]): BrainEngine {
  const wrap = (target: BrainEngine): BrainEngine => new Proxy(target, {
    get(next, prop, receiver) {
      const value = Reflect.get(next, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        if ((prop === 'transaction' || prop === 'transactionDirect') && typeof args[0] === 'function') {
          const run = args[0] as (tx: BrainEngine) => unknown;
          args = [(tx: BrainEngine) => run(wrap(tx)), ...args.slice(1)];
        }
        const note = (error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') refused.push(prop);
          throw error;
        };
        try {
          const result = (value as (...a: unknown[]) => unknown).apply(target, args);
          return result instanceof Promise ? result.catch(note) : result;
        } catch (error) { return note(error); }
      };
    },
  });
  return wrap(engine);
}

/** The CLI handler's printed lines (the temp folder written as `<dir>`) and exit code. */
async function cli(engine: BrainEngine, args: string[]): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  let code = 0;
  const push = (...a: unknown[]) => { lines.push(a.map(String).join(' ').split(dir).join('<dir>')); };
  const log = spyOn(console, 'log').mockImplementation(push);
  const error = spyOn(console, 'error').mockImplementation(push);
  const exit = spyOn(process, 'exit').mockImplementation(((c?: number) => { code = c ?? 0; throw new Error(`EXIT:${c}`); }) as never);
  try {
    await runSources(engine, args);
  } catch (e) {
    if (!String(e).includes('EXIT:')) { code = -1; push(`threw ${(e as { code?: string }).code ?? ''} ${(e as Error).message}`); }
  } finally { log.mockRestore(); error.mockRestore(); exit.mockRestore(); }
  return { code, lines };
}

/** The stored source as a user sees it: name, path and default-search membership. */
async function stored(engine: BrainEngine, id: string) {
  const row = await engine.getSource(id);
  if (!row) return null;
  const config = (typeof row.config === 'string' ? JSON.parse(row.config) : row.config ?? {}) as Record<string, unknown>;
  return { id: row.id, name: row.name, local_path: row.local_path ? row.local_path.split(dir).join('<dir>') : null, federated: config.federated ?? null };
}

describe('c1 carry: sources add on a brain without managed storage', () => {
  parityTest('sources add <id> --path <dir> --federated prints and stores the same source', { methods: ['readSourceIdAndPath', 'listOtherSourcePaths', 'insertPathSource', 'readAddedSourceRow', 'getSource'] }, async (raw) => {
    const refused: string[] = [];
    const engine = strict(raw, refused);
    const add = await cli(engine, ['add', 'notes', '--path', dir, '--federated']);
    const again = await cli(engine, ['add', 'notes', '--path', dir, '--federated']);
    const result = { add, again, row: await stored(engine, 'notes') };
    expect(refused).toEqual([]);
    expect(add.code).toBe(0);
    expect(result.row?.local_path).toBe('<dir>');
    return result;
  });

  parityTest('sources add <id> with no path, then --path attaches the folder to it', { methods: ['readSourceIdAndPath', 'listOtherSourcePaths', 'insertPathSource', 'attachSourceLocalPath', 'readAddedSourceRow', 'getSource'] }, async (raw) => {
    const refused: string[] = [];
    const engine = strict(raw, refused);
    const add = await cli(engine, ['add', 'nopath', '--no-federated']);
    const before = await stored(engine, 'nopath');
    const attach = await cli(engine, ['add', 'nopath', '--path', dir, '--name', 'Notes', '--federated']);
    const result = { add, before, attach, after: await stored(engine, 'nopath') };
    expect(refused).toEqual([]);
    expect(add.code).toBe(0);
    expect(attach.code).toBe(0);
    expect(result.after).toEqual({ id: 'nopath', name: 'Notes', local_path: '<dir>', federated: true });
    return result;
  });

  parityTest('with no federated choice a new source joins default search on a single-user personal brain', { methods: ['readClientOpUsageRows', 'readSourceIdAndPath', 'listOtherSourcePaths', 'insertPathSource', 'readAddedSourceRow', 'getSource'] }, async (raw) => {
    const refused: string[] = [];
    const engine = strict(raw, refused);
    const add = await cli(engine, ['add', 'notes', '--path', dir]);
    const result = { add, row: await stored(engine, 'notes') };
    expect(refused).toEqual([]);
    expect(add.code).toBe(0);
    expect(result.row?.federated).toBe(true);
    return result;
  });

  parityTest('a sync of the added folder imports its page', { methods: ['readSourceIdAndPath', 'listOtherSourcePaths', 'insertPathSource', 'readAddedSourceRow', 'getPage'] }, async (raw) => {
    const refused: string[] = [];
    const engine = strict(raw, refused);
    const add = await cli(engine, ['add', 'notes', '--path', dir, '--federated']);
    expect(add.code).toBe(0);
    const sync = await performSync(engine, { sourceId: 'notes', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
    const page = await engine.getPage('alpha', { sourceId: 'notes' });
    const result = { status: sync.status, added: sync.added, chunks: sync.chunksCreated, title: page?.title ?? null };
    expect(refused).toEqual([]);
    expect(result.title).toBe('Alpha');
    return result;
  });
});
