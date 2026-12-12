/**
 * MCP `query` and `search` on the Rust engine, embeddings off: every call that answered on master answers the same,
 * and every call that refused on master refuses before it writes.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on a Rust brain with embeddings off, for a no-grant stdio caller and a trusted local caller, each read
 *    in CELLS either answers exactly what master (1e6fb5f1df) answered, with exactly master's set of member refusals
 *    caught on the way, or refuses with a typed raw_sql refusal where master refused, with no bumpPageRetrievals
 *    call, no eval capture and no last_retrieved_at change. Master's answers, refusal sets and verdicts are in
 *    test/fixtures/rust-empty-keyless-read/master.json, recorded by this file on master (RECORD_RUST_EMPTY_READ).
 *  - Regression: the first fix for the stdio caller's keyword reads refused `query` and `search` up front on Rust, so
 *    the no-grant stdio caller's `search` with match "keyword" for a term no page holds (an empty page of hits, which
 *    master answered) refused, and so did a trusted local caller's empty `query` and `search`. On master a local
 *    `query` or `search` with a hit recorded last_retrieved_at and then refused on readPageTrustRows.
 *  - Why the parity harness cannot hold it: these answers catch member refusals on the way (the store has no raw SQL
 *    for the coverage, freshness and saved-fact reads, and master swallows those refusals into an empty part of the
 *    answer). The harness fails any Rust case that returns a value after a caught refusal, and that check stays
 *    unchanged, so this file pins the exact caught set instead: a new or a missing refusal fails here.
 *  - Seam: real Rust engine and MCP dispatcher with the stdio server's options; pages seeded with putPage and
 *    sealChunks (the import command stops on replaceDerivedAliases on Rust, so the case-sensitive alias cannot be held).
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { capabilityMissing } from '../src/core/rust-engine/errors.ts';
import { awaitPendingLastRetrievedWrites } from '../src/core/last-retrieved.ts';
import { awaitPendingEvalCaptures } from '../src/core/eval-capture.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustBrain, removeBrainDir, rustArmAddonPath, rustArmRequested } from './engine-parity/rust-arm.ts';
import { chunk, seedPage } from './engine-parity/chunk-fixtures.ts';
import { withEnv } from './helpers/with-env.ts';

const ADDON_REQUIRED = process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1' || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1';
const RUN_RUST = rustArmRequested() || ADDON_REQUIRED;
if (RUN_RUST && !(detectAddonTarget() !== null && existsSync(rustArmAddonPath()))) {
  throw new Error(`Rust addon requested or required but ${rustArmAddonPath()} does not exist; run bun run rust:build`);
}

const FIXTURE = join(import.meta.dir, 'fixtures/rust-empty-keyless-read/master.json');
/** Set to a path to record master's cells there instead of checking them (run on a master checkout). */
const RECORD = process.env.RECORD_RUST_EMPTY_READ;

/**
 * The one refusal master caught that this branch does not: the alias hop's resolveAliases, which refused the no-grant
 * stdio caller because the store built its page policy without the caller tiers. It serves now (the fix), with the
 * same answer, so it leaves the caught set of match "keyword"; every other member is master's.
 */
const SERVED_BY_THE_FIX = 'resolveAliases <- resolveQueryEntities (src/core/search/alias-fanout.ts)';

type Caller = 'stdio' | 'local';
type Cell = { embeddings: 'off' | 'on'; caller: Caller; tool: 'query' | 'search'; args: Record<string, unknown> };
type Observed = { isError: boolean; refusals: string[]; bumps: number[][]; evalWrites: string[]; moved: boolean; out: unknown };

const TERMS = ['zzyzxqat', 'quuxcorp', 'marko', 'Marko'];
/** Every read for every term and caller, with embeddings off (the answers) and on (master refused each one). */
const CELLS: Cell[] = (['off', 'on'] as const).flatMap(embeddings => (['stdio', 'local'] as const).flatMap(caller => TERMS.flatMap(q => [
  { embeddings, caller, tool: 'query' as const, args: { query: q, expand: false } },
  { embeddings, caller, tool: 'search' as const, args: { query: q } },
  { embeddings, caller, tool: 'search' as const, args: { query: q, match: 'keyword' } },
])));
const key = (cell: Cell) => `embeddings ${cell.embeddings}: ${cell.caller} ${cell.tool} ${JSON.stringify(cell.args)}`;

/** The pages a read could return. */
const PAGES = ['notes/widgets', 'notes/gears', 'companies/quux-holdings', 'people/marko-example'];

const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

/**
 * Two notes, a company with a frontmatter alias ("quuxcorp") and a person whose case-sensitive declared alias
 * ("Marko") the Rust store cannot hold (replaceDerivedAliases needs the pages capability), as `import --no-embed`
 * leaves them, on a brain with embeddings off or on (no chunk has a vector either way).
 */
async function seed(engine: BrainEngine, embeddings: Cell['embeddings']): Promise<void> {
  await seedPage(engine, { slug: 'notes/widgets', input: { type: 'note', title: 'Widgets', compiled_truth: 'Widgets Inc makes sprockets and gears.', timeline: '' },
    chunks: [chunk(0, 'Widgets Inc makes sprockets and gears.')] });
  await seedPage(engine, { slug: 'notes/gears', input: { type: 'note', title: 'Gears', compiled_truth: 'Gears turn sprockets. Widgets Inc sells them.', timeline: '' },
    chunks: [chunk(0, 'Gears turn sprockets. Widgets Inc sells them.')] });
  await seedPage(engine, { slug: 'companies/quux-holdings', input: { type: 'company', title: 'Quux Holdings', compiled_truth: 'A firm that builds widgets.', timeline: '' },
    chunks: [chunk(0, 'A firm that builds widgets.')] });
  await engine.setPageAliases('companies/quux-holdings', 'default', ['quuxcorp']);
  await seedPage(engine, { slug: 'people/marko-example', input: { type: 'person', title: 'Mark Example', compiled_truth: 'A person who sells gears.', timeline: '' },
    chunks: [chunk(0, 'A person who sells gears.')] });
  await expect(engine.replaceDerivedAliases('people/marko-example', 'default',
    [{ alias_norm: 'marko', alias_text: 'Marko', origin: 'declared', case_sensitive: true }] as never)).rejects.toMatchObject({ code: 'engine_capability_missing' });
  if (embeddings === 'off') await engine.setConfig('embedding_disabled', 'true');
}

async function retrieved(engine: BrainEngine): Promise<Record<string, boolean>> {
  const rows = await engine.listPrefixSampledPages({ prefixes: PAGES, sourceId: 'default' });
  return Object.fromEntries(rows.map(r => [r.slug, r.last_retrieved_at !== null]));
}

/** `member <- caller (file)`: the first gbrain frame outside the Rust engine, named by its function. */
function callSite(member: string, stack: string): string {
  const frames = stack.split('\n').map(line => /at (?:async )?(?:(\S+) \()?.*?\/(src\/[^:]+):\d+/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null && !m[2]!.startsWith('src/core/rust-engine/'));
  const first = frames[0];
  if (!first) return `${member} <- ?`;
  const named = frames.find(m => m[2] === first[2] && m[1] && m[1] !== '<anonymous>') ?? first;
  return `${member} <- ${named[1] ?? '<anonymous>'} (${first[2]})`;
}

/** The engine, recording page bumps, eval capture writes and each typed refusal a member raised (caught ones too). */
function watched(engine: BrainEngine, seen: Pick<Observed, 'bumps' | 'evalWrites' | 'refusals'>): BrainEngine {
  return new Proxy(engine, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        const stack = new Error().stack ?? '';
        if (prop === 'bumpPageRetrievals') seen.bumps.push([...(args[0] as number[])]);
        if (prop === 'logEvalCandidate' || prop === 'logEvalCaptureFailure') seen.evalWrites.push(prop);
        const result = (value as (...a: unknown[]) => unknown).apply(target, args);
        if (!(result instanceof Promise)) return result;
        return result.catch((error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') seen.refusals.push(callSite(prop, stack));
          throw error;
        });
      };
    },
  });
}

/** The answer without its wall-clock timings and the once-per-process notices that name each brain's temp path. */
function comparable(result: unknown): unknown {
  return JSON.parse(JSON.stringify(result, (k, value) => {
    if (k === 'timings' || k === 'gbrain_notices') return undefined;
    if (Array.isArray(value)) return value.filter(v => !(v && typeof v === 'object' && typeof v.text === 'string' && v.text.startsWith('[gbrain notice degraded_recall')));
    return value;
  }));
}

/** Runs one cell on a new Rust brain. Eval capture is on, so a write before a refusal would show. */
async function run(cell: Cell): Promise<Observed> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-rust-empty-read-home-'));
  roots.push(home);
  const brain = await openRustBrain();
  try {
    const engine = brain.engine as unknown as BrainEngine;
    await engine.initSchema();
    return await withEnv({ GBRAIN_BACKUP_CHECK: 'off', GBRAIN_NO_ONBOARD_NUDGE: '1', GBRAIN_HOME: home }, async () => {
      await seed(engine, cell.embeddings);
      const before = await retrieved(engine);
      const seen = { bumps: [] as number[][], evalWrites: [] as string[], refusals: [] as string[] };
      const opts = { remote: cell.caller === 'stdio', admissionOrigin: 'interactive', transport: 'stdio' as const, takesHoldersAllowList: ['world'],
        sourceId: 'default', config: { engine: 'rust', eval: { capture: true } } };
      const result = await dispatchToolCall(watched(engine, seen), cell.tool, cell.args as never, opts as never);
      await awaitPendingLastRetrievedWrites();
      expect(await awaitPendingEvalCaptures()).toEqual({ unfinished: 0 });
      return { isError: (result as { isError?: boolean }).isError ?? false, refusals: [...new Set(seen.refusals)].sort(), bumps: seen.bumps,
        evalWrites: seen.evalWrites, moved: JSON.stringify(await retrieved(engine)) !== JSON.stringify(before), out: comparable(result) };
    });
  } finally {
    await brain.engine.disconnect();
    removeBrainDir(brain.dir);
  }
}

describe.skipIf(!RUN_RUST)('MCP query and search on Rust with embeddings off keep master\'s answers and refuse before writing', () => {
  if (RECORD) {
    test('record master\'s cells', async () => {
      const recorded: Record<string, Observed> = {};
      for (const cell of CELLS) recorded[key(cell)] = await run(cell);
      writeFileSync(RECORD, `${JSON.stringify(recorded, null, 1)}\n`);
    }, 600_000);
    return;
  }
  const master = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Record<string, Observed>;

  test('the fixture holds every cell, and only those', () => {
    expect(Object.keys(master).sort()).toEqual(CELLS.map(key).sort());
  });

  for (const cell of CELLS) {
    const was = master[key(cell)]!;
    if (!was.isError) {
      test(`${key(cell)} answers as on master, with master's caught refusals`, async () => {
        const now = await run(cell);
        expect(now.isError).toBe(false);
        expect(now.out).toEqual(was.out);
        // The exact caught set: master's, less the alias read this change serves.
        expect(now.refusals).toEqual(was.refusals.filter(r => r !== SERVED_BY_THE_FIX));
        expect(now.refusals).not.toContain(SERVED_BY_THE_FIX);
        // The same writes as master: an empty answer bumps no page, and eval capture records the same call.
        expect({ bumps: now.bumps, evalWrites: now.evalWrites, moved: now.moved }).toEqual({ bumps: was.bumps, evalWrites: was.evalWrites, moved: was.moved });
      }, 60_000);
    } else {
      test(`${key(cell)} refuses as on master, and writes nothing first`, async () => {
        const now = await run(cell);
        expect(now.isError).toBe(true);
        const envelope = JSON.parse((now.out as { content: Array<{ text: string }> }).content[0]!.text) as { code?: string; reason?: string; message?: string };
        expect({ code: envelope.code, reason: envelope.reason, message: envelope.message })
          .toEqual({ code: 'engine_capability_missing', reason: 'raw_sql', message: capabilityMissing('raw_sql', cell.tool).message });
        expect({ bumps: now.bumps, evalWrites: now.evalWrites, moved: now.moved }).toEqual({ bumps: [], evalWrites: [], moved: false });
      }, 60_000);
    }
  }

  test('the stdio caller\'s keyword search for a term no page holds keeps master\'s answer', () => {
    // The reported break: an empty page of keyword hits, which master answered and the first fix refused.
    const reported = master['embeddings off: stdio search {"query":"zzyzxqat","match":"keyword"}']!;
    expect(reported.isError).toBe(false);
    expect(reported.refusals).toContain(SERVED_BY_THE_FIX);
  });
});
