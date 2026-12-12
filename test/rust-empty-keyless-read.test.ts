/**
 * MCP `query` and `search` on the Rust engine: every call that answered on master answers the same, every call that
 * refused on master refuses with master's error, and a call that refuses writes nothing.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on a Rust brain with embeddings off or on, for a no-grant stdio caller and a trusted local caller, each
 *    read in CELLS returns exactly what master (1e6fb5f1df) returned, answer or error, with exactly master's set of
 *    member refusals caught on the way. An answer makes master's writes (bumpPageRetrievals, eval capture, every
 *    WRITE_MEMBERS call) and no other; a refusal makes none, where master bumped last_retrieved_at or logged an eval
 *    candidate first. Master's results are in test/fixtures/rust-empty-keyless-read/master.json, recorded by this
 *    file on master (RECORD_RUST_EMPTY_READ).
 *  - Regression: the first fix for the stdio caller's keyword reads refused `query` and `search` up front on Rust, so
 *    the no-grant stdio caller's `search` with match "keyword" for a term no page holds (an empty page of hits, which
 *    master answered) refused, and so did a trusted local caller's empty `query` and `search`, an image-only query
 *    and a chunk search on a fenced page. On master a local `query` or `search` with a hit recorded
 *    last_retrieved_at and then refused on readPageTrustRows.
 *  - Why the parity harness cannot hold it: these answers catch member refusals on the way (the store has no raw SQL
 *    for the coverage, freshness, trust and saved-fact reads, and master swallows those refusals into an empty part
 *    of the answer). The harness fails any Rust case that returns a value after a caught refusal, and that check
 *    stays unchanged, so this file pins the exact caught set instead: a new or a missing refusal fails here.
 *  - Owner client: when another process owns the brain, the members run in the owner (owner-ipc), so the op's page
 *    policy crosses the socket; the trusted local caller's cells also run through a second engine that is a client of
 *    the owner, with the same answers, refusals and writes. The no-grant stdio caller's cells run there too, with
 *    master's answers and errors; a client refuses a remote caller's writes on master too, so its answered cells are
 *    not held to master's writes, and its refusing cells write nothing.
 *  - Response refused after the answer: a search that answered but whose MCP response is refused (a frame over the
 *    connection's cap) writes nothing either.
 *  - Seam: real Rust engine and MCP dispatcher with the stdio server's options; pages seeded with putPage and
 *    sealChunks (the import command stops on replaceDerivedAliases on Rust, so the case-sensitive alias cannot be held).
 */
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { WRITE_MEMBERS } from '../src/core/rust-engine/member-access.ts';
import { awaitPendingLastRetrievedWrites } from '../src/core/last-retrieved.ts';
import { awaitPendingEvalCaptures } from '../src/core/eval-capture.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { loadRustArmAddon, openRustBrain, removeBrainDir, rustArmAddonPath, rustArmRequested } from './engine-parity/rust-arm.ts';
import { openRustEngine } from '../src/core/rust-engine.ts';
import { chunk, seedPage } from './engine-parity/chunk-fixtures.ts';
import { withEnv } from './helpers/with-env.ts';
import { __resetBehaviorNoticeForTests } from '../src/core/behavior-change-notice.ts';
import * as egress from '../src/core/egress-budget.ts';

const ADDON_REQUIRED = process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1' || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1';
const RUN_RUST = rustArmRequested() || ADDON_REQUIRED;
if (RUN_RUST && !(detectAddonTarget() !== null && existsSync(rustArmAddonPath()))) {
  throw new Error(`Rust addon requested or required but ${rustArmAddonPath()} does not exist; run bun run rust:build`);
}

const FIXTURE = join(import.meta.dir, 'fixtures/rust-empty-keyless-read/master.json');
/** Set to a path to record master's cells there instead of checking them (run on a master checkout). */
const RECORD = process.env.RECORD_RUST_EMPTY_READ;

type Caller = 'stdio' | 'local';
type Cell = { embeddings: 'off' | 'on'; caller: Caller; tool: 'query' | 'search'; args: Record<string, unknown> };
type Observed = { isError: boolean; refusals: string[]; bumps: number[][]; evalWrites: string[]; writes: string[]; moved: boolean; out: unknown; landed?: string[] };

/** No page holds it; an alias; a lower-case and a case-sensitive alias the store cannot hold; a fenced cell; a hit. */
const TERMS = ['zzyzxqat', 'quuxcorp', 'marko', 'Marko', 'fencezz', 'sprockets'];
/** Every read shape for every term and caller, with embeddings off and on. */
const CELLS: Cell[] = (['off', 'on'] as const).flatMap(embeddings => (['stdio', 'local'] as const).flatMap(caller => TERMS.flatMap(q => [
  { embeddings, caller, tool: 'query' as const, args: { query: q, expand: false } },
  { embeddings, caller, tool: 'query' as const, args: { query: q, expand: false, cross_modal: 'image' } },
  { embeddings, caller, tool: 'query' as const, args: { query: q, expand: false, cross_modal: 'both' } },
  { embeddings, caller, tool: 'query' as const, args: { query: q, expand: false, return_unit: 'chunk' } },
  { embeddings, caller, tool: 'search' as const, args: { query: q } },
  { embeddings, caller, tool: 'search' as const, args: { query: q, return_unit: 'chunk' } },
  { embeddings, caller, tool: 'search' as const, args: { query: q, match: 'keyword' } },
  { embeddings, caller, tool: 'search' as const, args: { query: q, match: 'keyword', return_unit: 'chunk' } },
  { embeddings, caller, tool: 'search' as const, args: { query: q, match: 'keyword', offset: 5 } },
])));
const key = (cell: Cell) => `embeddings ${cell.embeddings}: ${cell.caller} ${cell.tool} ${JSON.stringify(cell.args)}`;

/** The pages a read could return. */
const PAGES = ['notes/fence', 'notes/widgets', 'notes/gears', 'companies/quux-holdings', 'people/marko-example'];

const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

/**
 * Two notes, a note whose only chunk is a fenced table row, a company with a frontmatter alias ("quuxcorp") and a person whose case-sensitive declared alias
 * ("Marko") the Rust store cannot hold (replaceDerivedAliases needs the pages capability), as `import --no-embed`
 * leaves them, on a brain with embeddings off or on (no chunk has a vector either way).
 */
async function seed(engine: BrainEngine, embeddings: Cell['embeddings']): Promise<void> {
  await seedPage(engine, { slug: 'notes/fence', input: { type: 'note', title: 'Fence', compiled_truth: '| 1 | fencezz | world |', timeline: '' },
    chunks: [chunk(0, '| 1 | fencezz | world |')] });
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

/** The engine, recording page bumps, eval capture writes, every write member and each typed refusal a member raised (caught ones too). */
function watched(engine: BrainEngine, seen: Pick<Observed, 'bumps' | 'evalWrites' | 'writes' | 'refusals'> & { landed: string[]; inFlight: number }): BrainEngine {
  return new Proxy(engine, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        const stack = new Error().stack ?? '';
        if (prop === 'bumpPageRetrievals') seen.bumps.push([...(args[0] as number[])]);
        if (prop === 'logEvalCandidate' || prop === 'logEvalCaptureFailure') seen.evalWrites.push(prop);
        if (WRITE_MEMBERS.has(prop)) seen.writes.push(prop);
        const result = (value as (...a: unknown[]) => unknown).apply(target, args);
        if (!(result instanceof Promise)) return result;
        seen.inFlight++;
        // A write member whose call resolved ran: through an owner client, that means the owner wrote it.
        if (WRITE_MEMBERS.has(prop)) result.then(() => { seen.landed.push(prop); }, () => undefined);
        return result.catch((error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') seen.refusals.push(callSite(prop, stack));
          throw error;
        }).finally(() => { seen.inFlight--; });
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

/**
 * Waits until no engine call is in flight for a few turns: a refusal leaves the call's parallel reads (facts, saved
 * facts) running, and their caught refusals belong to the cell whichever way the race went.
 */
async function settled(seen: { inFlight: number }): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (let quiet = 0; quiet < 5 && Date.now() < deadline;) {
    await new Promise(resolve => setTimeout(resolve, 2));
    quiet = seen.inFlight === 0 ? quiet + 1 : 0;
  }
  expect(seen.inFlight).toBe(0);
}

/**
 * Runs `call` inside `depth - 1` timed CLI read wrappers, the one src/cli/main.ts puts around an enforced member's
 * dispatched read (withHeldTimeout where the code has one, else withTimeout), so a write's caller is checked under
 * nested request scopes too.
 */
async function nested<T>(depth: number, call: () => Promise<T>): Promise<T> {
  if (depth <= 1) return call();
  const timeout = await import('../src/core/timeout.ts') as Record<string, unknown> & typeof import('../src/core/timeout.ts');
  const held = timeout.withHeldTimeout as ((fn: () => Promise<T>, ms: number, label: string) => Promise<T>) | undefined;
  const inner = () => nested(depth - 1, call);
  return held ? held(inner, 60_000, 'gbrain search') : timeout.withTimeout(inner(), 60_000, 'gbrain search');
}

/**
 * Runs one cell on a new Rust brain. Eval capture is on, so a write before a refusal would show. With `viaClient`
 * the call runs on a second engine that is a client of the brain's owner, so every member crosses the owner socket.
 */
async function run(cell: Cell, viaClient = false, depth = 1): Promise<Observed> {
  __resetBehaviorNoticeForTests(); // the notice looks once per brain key per process: every cell sees the first look
  const home = mkdtempSync(join(tmpdir(), 'gbrain-rust-empty-read-home-'));
  roots.push(home);
  const brain = await openRustBrain();
  const client = viaClient ? openRustEngine({ addon: await loadRustArmAddon(), databasePath: brain.dir }) : null;
  try {
    const engine = brain.engine as unknown as BrainEngine;
    await engine.initSchema();
    if (client) {
      await client.connect({ engine: 'pglite', database_path: brain.dir } as never);
      expect([brain.engine.ownerRole, client.ownerRole]).toEqual(['owner', 'client']);
    }
    const caller = (client ?? engine) as unknown as BrainEngine;
    return await withEnv({ GBRAIN_BACKUP_CHECK: 'off', GBRAIN_NO_ONBOARD_NUDGE: '1', GBRAIN_HOME: home }, async () => {
      await seed(engine, cell.embeddings);
      const before = await retrieved(engine);
      const seen = { bumps: [] as number[][], evalWrites: [] as string[], writes: [] as string[], refusals: [] as string[], landed: [] as string[], inFlight: 0 };
      const opts = { remote: cell.caller === 'stdio', admissionOrigin: 'interactive', transport: 'stdio' as const, takesHoldersAllowList: ['world'],
        sourceId: 'default', config: { engine: 'rust', eval: { capture: true } } };
      const result = await nested(depth, () => dispatchToolCall(watched(caller, seen), cell.tool, cell.args as never, opts as never));
      await awaitPendingLastRetrievedWrites();
      expect(await awaitPendingEvalCaptures()).toEqual({ unfinished: 0 });
      await settled(seen);
      return { isError: (result as { isError?: boolean }).isError ?? false, refusals: [...new Set(seen.refusals)].sort(), bumps: seen.bumps,
        evalWrites: seen.evalWrites, writes: [...seen.writes].sort(), moved: JSON.stringify(await retrieved(engine)) !== JSON.stringify(before), out: comparable(result),
        landed: [...seen.landed].sort() };
    });
  } finally {
    await client?.disconnect().catch(() => undefined);
    await brain.engine.disconnect();
    removeBrainDir(brain.dir);
  }
}

describe.skipIf(!RUN_RUST)('MCP query and search on Rust keep master\'s answers and errors, and write nothing when they refuse', () => {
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
      test(`${key(cell)} answers as on master, with master's caught refusals and writes`, async () => {
        const now = await run(cell);
        expect(now.isError).toBe(false);
        expect(now.out).toEqual(was.out);
        expect(now.refusals).toEqual(was.refusals);
        expect({ bumps: now.bumps, evalWrites: now.evalWrites, writes: now.writes, moved: now.moved })
          .toEqual({ bumps: was.bumps, evalWrites: was.evalWrites, writes: was.writes, moved: was.moved });
      }, 60_000);
    } else {
      test(`${key(cell)} refuses with master's error, and writes nothing`, async () => {
        const now = await run(cell);
        expect(now.isError).toBe(true);
        expect(now.out).toEqual(was.out);
        expect(now.refusals).toEqual(was.refusals);
        expect({ bumps: now.bumps, evalWrites: now.evalWrites, writes: now.writes, moved: now.moved }).toEqual({ bumps: [], evalWrites: [], writes: [], moved: false });
      }, 60_000);
    }
  }

  test('master answered the reported break, and wrote before some refusals', () => {
    // The reported break: the stdio caller's keyword search for a term no page holds, which master answered.
    expect(master['embeddings off: stdio search {"query":"zzyzxqat","match":"keyword"}']!.isError).toBe(false);
    // Master's write-then-refuse, which a refusal here no longer repeats: a trusted local search with a hit.
    const wrote = master['embeddings off: local search {"query":"sprockets"}']!;
    expect(wrote.isError).toBe(true);
    expect(wrote.writes.length).toBeGreaterThan(0);
  });
});

/**
 * Two marker reads a client refuses before sending, on master too: hybridSearch hands them its option bag, whose stage
 * timer holds a function, and functions do not cross the owner socket. The answer swallows both, as it does in process.
 */
const CLIENT_ONLY_REFUSALS = new Set([
  'getContentFlagsByPageIds <- stampContentFlags (src/core/search/hybrid.ts)',
  'getUnverifiedExtractionPageIds <- stampUnverifiedExtractions (src/core/search/hybrid.ts)',
]);

/** The caught refusals of reads: a client's refusal of a remote caller's write is not a read the store refused. */
const readRefusals = (refusals: string[]) => refusals.filter(r => !WRITE_MEMBERS.has(r.slice(0, r.indexOf(' <- '))));

describe.skipIf(!RUN_RUST || !!RECORD)('MCP query and search on a client of the Rust brain\'s owner keep master\'s answers and errors', () => {
  const master = RECORD ? {} : JSON.parse(readFileSync(FIXTURE, 'utf8')) as Record<string, Observed>;
  for (const cell of CELLS) {
    test(`${key(cell)} through an owner client gives master's result`, async () => {
      const was = master[key(cell)]!;
      const now = await run(cell, true);
      expect({ isError: now.isError, out: now.out }).toEqual({ isError: was.isError, out: was.out });
      if (cell.caller === 'stdio') {
        // A remote caller's write never reaches the owner: the client refuses each one before it sends it, as on master.
        expect({ landed: now.landed, moved: now.moved }).toEqual({ landed: [], moved: false });
        if (!was.isError) expect(now.refusals.some(r => r.startsWith('logEvalCandidate <- '))).toBe(true);
        expect(readRefusals(now.refusals)).toEqual([...new Set([...was.refusals, ...readRefusals(now.refusals).filter(r => CLIENT_ONLY_REFUSALS.has(r))])].sort());
        return;
      }
      // Master's caught refusals, each one, plus at most the two the client refuses before sending.
      const refusals = [...new Set([...was.refusals, ...now.refusals.filter(r => CLIENT_ONLY_REFUSALS.has(r))])].sort();
      expect(now.refusals).toEqual(refusals);
      const writes = was.isError ? { bumps: [], evalWrites: [], writes: [], moved: false } : { bumps: was.bumps, evalWrites: was.evalWrites, writes: was.writes, moved: was.moved };
      expect({ bumps: now.bumps, evalWrites: now.evalWrites, writes: now.writes, moved: now.moved }).toEqual(writes);
    }, 60_000);
  }
});

describe.skipIf(!RUN_RUST || !!RECORD)('a Rust search whose MCP response is refused after it answered writes nothing', () => {
  const cell = CELLS.find(c => key(c) === 'embeddings off: stdio search {"query":"zzyzxqat","match":"keyword"}')!;
  test('a frame over the cap: master answered and logged an eval candidate; refused here, nothing is logged', async () => {
    const master = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Record<string, Observed>;
    expect(master[key(cell)]!.evalWrites).toEqual(['logEvalCandidate']);
    let measured = 0;
    const cap = spyOn(egress, 'frameOverCap').mockImplementation(async () => { measured++; return { bytes: 300_000, cap: 262_144, transport: 'stdio' as const }; });
    try {
      const now = await run(cell);
      expect(measured).toBeGreaterThan(0);
      expect(now.isError).toBe(true);
      expect(JSON.stringify(now.out)).toContain('result_too_large');
      expect({ bumps: now.bumps, evalWrites: now.evalWrites, writes: now.writes, moved: now.moved }).toEqual({ bumps: [], evalWrites: [], writes: [], moved: false });
    } finally {
      cap.mockRestore();
    }
  }, 60_000);
});

/**
 * S1: a remote (stdio) caller's search or query sends no write to the brain's owner, wherever its writes start: the
 * client refuses each one in the caller's own context, so a write the call starts later (after its answer, from an
 * enclosing scope) must not reach the owner as the owner's own. Pinned through one and two timed CLI read wrappers
 * around the dispatch, on calls that answer, refuse after their first write, and refuse before any write.
 */
describe.skipIf(!RUN_RUST || !!RECORD)('a remote caller\'s search sends no write to the brain\'s owner at any nesting depth', () => {
  const master = RECORD ? {} : JSON.parse(readFileSync(FIXTURE, 'utf8')) as Record<string, Observed>;
  const picks = [
    'embeddings off: stdio search {"query":"zzyzxqat","match":"keyword"}',
    'embeddings off: stdio search {"query":"fencezz","match":"keyword"}',
    'embeddings off: stdio query {"query":"zzyzxqat","expand":false,"cross_modal":"image"}',
    'embeddings off: stdio search {"query":"sprockets","match":"keyword"}',
    'embeddings on: stdio search {"query":"zzyzxqat","match":"keyword"}',
  ];
  for (const depth of [2, 3]) {
    for (const pick of picks) {
      test(`depth ${depth}: ${pick} gives master's result and the owner writes nothing`, async () => {
        const cell = CELLS.find(c => key(c) === pick)!;
        const was = master[pick]!;
        const now = await run(cell, true, depth);
        expect({ isError: now.isError, out: now.out }).toEqual({ isError: was.isError, out: was.out });
        expect({ landed: now.landed, moved: now.moved }).toEqual({ landed: [], moved: false });
        if (!was.isError) expect(now.refusals.some(r => r.startsWith('logEvalCandidate <- '))).toBe(true);
      }, 60_000);
    }
  }
});
