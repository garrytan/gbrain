/**
 * MEMORY_VERBS v1 — entity() latency gate (Cathedral 1, frozen contract:
 * p99 < 100ms on a large corpus, zero LLM).
 *
 * Corpus: 20K pages / 100K links / 30K aliases / 40K facts seeded via
 * generate_series (pattern: entity-resolve-perf.slow.test.ts). 20 warmup +
 * 200 measured buildEntityCard calls over a mixed name set exercising all
 * three resolution arms (alias hit / exact title / slug-suffix) + misses.
 *
 * Two gates:
 *   1. MACHINE-RELATIVE — the card's median (cpu p50) must stay within a tight ratio
 *      of the machine reference and its p99 within twice that ratio. The reference is a
 *      fixed piece of work with no GBrain code (test/helpers/machine-reference.ts),
 *      measured right before and right after every pass; a pass's ratio divides by the
 *      mean of those two readings, so a runner that changes speed mid-job cancels out and
 *      a real 40% slowdown of the card still fails. Over a ceiling, a second look
 *      compares the card with a fixed query on the same database (measureCardAgainstPlanning)
 *      and decides. Latency here is the call's CPU time on
 *      this thread (`sample` below): PGLite runs every query in-process on this thread
 *      with no I/O, so on an idle machine it equals wall time, and on a loaded CI runner
 *      it does not count the time other processes held the CPU. Wall p99 is still logged.
 *   2. RATIO GUARD (machine-independent) — entity p99 ≤ 100× max(getPage p50,
 *      1ms) on the same corpus. Calibration: the card is ~7 indexed reads +
 *      a keyword search on the miss path. It measures ~21× a getPage p50 of
 *      ~2.5ms, but on a fast runner getPage p50 floors to 1ms and normal
 *      entity p99 (~50ms) reads as ~50×. An O(N) scan regression lands at
 *      200ms+ (≥200×), far past the ceiling even on a slow runner. The ceiling
 *      is 100× (not 50×) so the guard is never STRICTER than the 100ms absolute
 *      budget when getPage floors to 1ms — the earlier 50× tripped on fast
 *      runners (a p99 tail ÷ a sub-ms median) while p99 stayed well under budget.
 *
 * The 200K-page validation is a documented MANUAL recipe in
 * docs/protocol/MEMORY_VERBS_v1.md — not CI-gated (seed time would dominate).
 *
 * v0.45.7 ambient recall (issue #1): the same corpus (seeded ONCE here — do
 * not re-seed in a sibling file) also gates the two boundary verbs the
 * protocol doc promises are "zero-LLM, sub-second": context_pack (8 standing
 * entities → assembleContextPack, the seam the `context_pack` op handler
 * calls) and delta (a ~150-page changed slice behind a cursor →
 * assembleDeltaContext). delta's median limit is a paired ratio with a fixed
 * planning query (delta's time is mostly Postgres planning its visibility SQL),
 * with a wall p99 backstop against the machine reference. context_pack's median limit is the
 * paired pack/8-cards ratio, with the card's own gate above bounding the eight
 * cards; its p99 (sample()'s steal-filtered thread CPU time, 3 bracketed passes)
 * and wall p99 keep the machine reference as a backstop.
 *
 * Entity recall: the `entity` verb's path (includeReferences: referenced_by
 * groups + coverage) has two gates on the same corpus. Ordinary entities' p99 is
 * compared with the entity card p99 measured earlier in the same run (≤2×). The hub page carries 10,000 inbound mention links, so
 * its card necessarily enumerates 10,000 referrers. Its referrer work (the hub
 * card less the card of a company with no referrers) is gated by a ratio to
 * the irreducible enumeration (a distinct-referrer count over the same links)
 * measured in the same process, which cancels runner speed and still trips on
 * per-referrer work (hydrating every referrer row reads 6.8×–7.4×; the ceiling is 6×).
 * The ambient gates below stay on the reference-free path.
 *
 * .slow.test.ts suffix keeps it out of the fast loop (`bun run test:slow`).
 */

import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { heapSize } from 'bun:jsc';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { measureWithoutSteal } from './helpers/hypervisor-steal.ts';
import {
  computeAttemptMetrics,
  percentile,
  roundMs,
  writeEntityCardPerfReceipt,
  type EntityCardPerfReceipt,
  type PerfAttemptMetrics,
} from './helpers/perf-receipt.ts';
import { buildEntityCard } from '../src/core/verbs/entity-card.ts';
import { betweenReferences, measureMachineReference, planningReference } from './helpers/machine-reference.ts';
import {
  assembleContextPack,
  assembleDeltaContext,
  PACK_DEFAULT_MAX_ENTITIES,
  DELTA_PAGE_FETCH_LIMIT,
} from '../src/core/context/turn-context.ts';

let engine: PGLiteEngine;

const PAGES = 20_000;
const LINKS = 100_000;
const ALIASES = 30_000;
const FACTS = 40_000;
const WARMUP = 20;
const MEASURED = 200;
const TARGET_ENTITIES = 50; // pages the measured calls rotate over

const BUDGET_MULTIPLIER = Number(process.env.GBRAIN_TEST_PERF_BUDGET_MULTIPLIER) || 1;
// Latency gates compare a measurement with this machine's speed in the same pass: the fixed work
// in test/helpers/machine-reference.ts (a CPU loop and PGLite reads, no GBrain code) is measured
// immediately before and after every pass, and the pass's ratio is its time divided by the mean
// of those two measurements. A runner that changes speed during the job cannot move the ratio.
// Calibration with the reference measured around each pass:
//   entity card (median of 3 passes) p50 ratio: 5 CI runs 0.559-0.715, 2-vCPU sandbox 0.603-0.680;
//     p99 ratio 0.70-1.41. With a 40% busy-wait added to buildEntityCard the p50 ratio read 0.913
//     (slow sandbox) and 0.939 (fast sandbox).
//   context_pack p99 ratio 8.0-12.3 (backstop only). Its median against the reference is logged, not
//     gated: it read 7.4-11.7 on unchanged code, because the pack's and the cards' queries can run
//     slower on a runner whose reference does not. Pack over its eight cards read 1.82-2.04 in the
//     same runs.
//   delta wall p99 ratio 0.43-0.80 (backstop only). Its median against the reference is logged, not
//     gated: it read 0.39-0.61 on unchanged code, 0.49 and 0.61 on the same commit, because planning
//     delta's SQL can run slower in a process whose reference does not.
// The median has a tight ceiling and the p99 one twice as wide: a 40% slowdown lifts the median by
// 40% and fails the tight ceiling while one pass's tail spike stays under the wide one.
const ENTITY_CARD_MEDIAN_RATIO_CEILING = 0.77; // 0.559-0.715 observed; a +40% card reads 0.79-0.94
const ENTITY_CARD_P99_RATIO_CEILING = ENTITY_CARD_MEDIAN_RATIO_CEILING * 2;
// What is over its ceiling is measured again against the fixed planning query on the same database: on January 1, 2027 two
// runs of unchanged code read 0.776 and 0.823, one of them on a machine that slowed the card's queries for the whole job
// and left the reference alone. Calibration on CI runners: unchanged 5.14-5.73 (7 jobs) and 6.25 on a machine where it
// read 0.895 against the reference; with 40% added to the card 6.80-8.89 (13 jobs). A memory-hungry process started on the
// same runner blurs the two (unchanged 4.0-6.8, 40% added 4.5-9.8).
// On January 1, 2027 unchanged code also read 6.52 on a slow machine, close to the lowest reading with 40% added. So the
// ceiling stays, and a reading at most 5% over it is measured once more: only two readings over the ceiling fail.
const ENTITY_CARD_PLANNING_RATIO_CEILING = 6.5;
const SECOND_LOOK_REPEAT_MARGIN = 1.05;
const SECOND_LOOK_BLOCKS = 7;
const SECOND_LOOK_CARDS = 40;
const SECOND_LOOK_PLANNING_RUNS = 32;
const SECOND_LOOK_REPLANNED_CALLS = 10;
const PACK_P99_RATIO_CEILING = 20.8;
const DELTA_P99_RATIO_CEILING = 1.1;
const BACKSTOP_BUDGET_REFERENCE_MS = 96;     // hub 1000 ms backstop at the calibration machine
const BOUNDARY_WARMUP = 10;
const BOUNDARY_MEASURED = 100; // p99 index 98 — second-largest, not the raw max
// context_pack: 3 separated passes over 34 rotated 8-entity windows (102 calls,
// matching the original 100-call envelope while covering all 50 target entities
// across all three resolution arms). Keeping the lowest-CPU reading per slot
// filters one-sided host SMT/GC spikes while catching any real regression
// against the unchanged 1000ms SLA bar.
const PACK_PASSES = 3;
const PACK_SLOTS = 34;
// Paired ratio limit: alternating pack vs its 8 raw buildEntityCard calls on
// the exact same entities cancels runner CPU and query speed (29 CI runs read
// 1.82x..2.04x, so a +40% pack reads 2.55x or more).
const PACK_RATIO_PAIRS = 10;
const PACK_RATIO_CEILING = 2.5;
const DELTA_CHANGED_PAGES = 150; // realistic heartbeat slice (spec: ~50-200 changed)
const DELTA_CHANGED_FACTS = 100;
// Paired ratio limit: alternating delta vs the fixed planning query (test/helpers/machine-reference.ts)
// on the same engine cancels runner CPU, cache, JIT and planning speed.
const DELTA_PLANNING_PAIRS = 100;
// Twelve CI runs on January 1, 2027 read 5.21-5.65 with no step at any commit (5.53, 5.62 and 5.65 were over the old
// ceiling of 5.5), so a +40% delta reads 7.3 or more.
const DELTA_PLANNING_RATIO_CEILING = 6.5;
// entity p99 ≤ 100× max(getPage p50, 1ms) — see the calibration note above.
// (100×, not 50×: at the 1ms getPage floor, 50× would cap p99 at 50ms — stricter
// than the 100ms absolute budget — and tripped on fast runners where a p99 tail
// is divided by a sub-ms getPage median. 100× stays far below the ≥200× O(N)
// regression signal.)
const RATIO_CEILING = 100;
const RECALL_RATIO_CEILING = 2.0;
// A hang limit, not a speed gate (the gates are the ratios): on a host that keeps stealing CPU,
// sample() times every call up to 5 times, which took a ~100 s test past 300 s.
const STEAL_TIMEOUT_MS = 900_000;
const HUB_SLUG = 'companies/hub-company';
const QUIET_SLUG = 'companies/quiet-company';
const HUB_LINKS = 10_000;
const HUB_SAMPLES = 30;
const HUB_COUNT_REPS = 8;
// Referrer work ≤ 6× one distinct-referrer count. Referrer work is the hub card less the quiet card (QUIET_SLUG, a
// company with no referrers): every other read of a card (facts, timeline, resolution, the privacy filters) costs the
// same on both, so subtracting it leaves the referrer read alone.
// Calibration 2026-11-18, 4-core cloud machine, thread CPU time: hub card p50 ~108ms, quiet card ~56ms, count ~13.5ms,
// referrer work 3.7×–4.0× over 6 runs, idle and under an 8-process CPU load. The old gate (whole hub card ≤ 8× the
// count, wall time) read about 4× when it was calibrated on 2026-10-05 (hub card ~59ms, count ~14ms); the referrer read
// is still about 4×, but the work every card does has grown since, so the whole card read 7.6×–8.0× idle and 8.3×–8.9×
// loaded and the gate flaked. The ceiling moved from 8× to 6× with the subtraction, which tightens the gate:
// hydrating every referrer row reads 6.8×–7.4× on this measurement, idle and loaded (about 11.5× on the old one), and
// would pass at 8×.
const HUB_RATIO_CEILING = 6;
// Catastrophe backstop on the whole hub card. The ratio no longer sees growth in the work every card does; this bound
// and the ordinary-entity p99 budget do.
const HUB_ABSOLUTE_CEILING_MS = 1000 * (Number(process.env.GBRAIN_TEST_PERF_BUDGET_MULTIPLIER) || 1);

interface Sample { name: string; wall: number; cpu: number; heapDeltaMB: number; steal: Array<number | null> }

/**
 * One call's wall time, this thread's CPU time (user + system) across it, in ms, and the JS heap change (a large
 * change means a GC ran inside it). The gates read `cpu`: the code path's own work, including the queries PGLite
 * runs on this thread and GC on it, but not time this process spent waiting for a CPU while other test processes ran.
 * A call across which hypervisor steal advanced is timed again (test/helpers/hypervisor-steal.ts): on guest kernels
 * without paravirt time accounting, steal is billed to this thread's CPU time too.
 */
async function sample(name: string, fn: () => Promise<unknown>): Promise<Sample> {
  const { value, steal } = await measureWithoutSteal(async () => {
    const h0 = heapSize(), c0 = process.threadCpuUsage(), t0 = performance.now();
    await fn();
    const wall = performance.now() - t0, c = process.threadCpuUsage(c0);
    return { wall, cpu: (c.user + c.system) / 1000, heapDeltaMB: (heapSize() - h0) / 2 ** 20 };
  });
  return { name, ...value, steal };
}

/** The five slowest samples for the log: cpu well under wall is scheduler wait, a heap jump is a GC, steal ticks per attempt show re-timed calls, cpu≈wall with none of these is a slower CPU. */
function slowest(samples: Sample[]): string {
  return [...samples].sort((a, b) => b.cpu - a.cpu).slice(0, 5)
    .map(s => `${s.name} wall=${s.wall.toFixed(1)} cpu=${s.cpu.toFixed(1)} heapΔ=${s.heapDeltaMB.toFixed(1)}MB steal=${s.steal.join('/')}`).join(' | ');
}

const perfReceipt: EntityCardPerfReceipt = {
  schema_version: 1,
  file: 'test/entity-card-perf.slow.test.ts',
  generated_at: new Date().toISOString(),
  budget_multiplier: BUDGET_MULTIPLIER,
  corpus: {
    pages: PAGES,
    links: LINKS,
    aliases: ALIASES,
    facts: FACTS,
  },
  gates: {},
};

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = (engine as any).db;

  // Target entities (real putPage so frontmatter/title behave like prod pages).
  for (let i = 0; i < TARGET_ENTITIES; i++) {
    const slug = `people/target-person-${i}`;
    await engine.putPage(slug, {
      type: 'person',
      title: `Target Person ${i}`,
      compiled_truth: `# Target Person ${i}\n\nRuns area ${i} at a-company. Synthetic perf-corpus entity.`,
      frontmatter: { type: 'person', title: `Target Person ${i}`, slug, summary: `Synthetic target ${i} for the entity-card latency gate.` },
    }, { sourceId: 'default' });
  }

  // Filler pages in one generate_series insert.
  await db.query(
    `INSERT INTO pages (slug, type, title, compiled_truth, frontmatter, source_id, created_at, updated_at)
     SELECT 'filler/page-' || gs::text, 'note', 'Filler ' || gs::text, '# Filler', '{}', 'default', NOW(), NOW()
     FROM generate_series(1, ${PAGES}) gs`,
  );

  // Links: filler→filler hub noise plus a fan-in/out around every target
  // (the card reads getLinks/getBacklinks — targets must have real edges).
  // #6646: g is in the join predicate (7919·g mod PAGES is distinct and non-zero for g = 1..5), so each filler page
  // gets LINKS/PAGES distinct targets; the cross join used to run after the join and every edge was produced 5 times.
  await db.query(
    `INSERT INTO links (from_page_id, to_page_id, link_type, link_source)
     SELECT p1.id, p2.id, 'mentions', 'mentions'
     FROM (SELECT id, row_number() OVER (ORDER BY id) rn FROM pages WHERE slug LIKE 'filler/%') p1
     CROSS JOIN generate_series(1, ${Math.ceil(LINKS / PAGES)}) g
     JOIN (SELECT id, row_number() OVER (ORDER BY id) rn FROM pages WHERE slug LIKE 'filler/%') p2
       ON p2.rn = ((p1.rn + 7919 * g) % ${PAGES}) + 1 AND p1.id <> p2.id
     ON CONFLICT DO NOTHING`,
  );
  const [{ n: fillerLinks }] = (await db.query(
    `SELECT count(*)::int AS n FROM links l JOIN pages a ON a.id = l.from_page_id JOIN pages b ON b.id = l.to_page_id
      WHERE a.slug LIKE 'filler/%' AND b.slug LIKE 'filler/%'`,
  )).rows as Array<{ n: number }>;
  expect(fillerLinks).toBe(LINKS);
  await db.query(
    `INSERT INTO links (from_page_id, to_page_id, link_type, link_source)
     SELECT t.id, f.id, 'works_at', 'markdown'
     FROM (SELECT id, row_number() OVER (ORDER BY id) rn FROM pages WHERE slug LIKE 'people/target-%') t
     JOIN (SELECT id, row_number() OVER (ORDER BY id) rn FROM pages WHERE slug LIKE 'filler/%' LIMIT 2000) f
       ON (f.rn % ${TARGET_ENTITIES}) + 1 = t.rn
     ON CONFLICT DO NOTHING`,
  );

  // Aliases: bulk noise + 2 aliases per target.
  await db.query(
    `INSERT INTO page_aliases (source_id, alias_norm, slug)
     SELECT 'default', 'alias noise ' || gs::text, 'filler/page-' || ((gs % ${PAGES}) + 1)::text
     FROM generate_series(1, ${ALIASES}) gs
     ON CONFLICT DO NOTHING`,
  );
  for (let i = 0; i < TARGET_ENTITIES; i++) {
    await db.query(
      `INSERT INTO page_aliases (source_id, alias_norm, slug) VALUES
       ('default', $1, $2), ('default', $3, $2)
       ON CONFLICT DO NOTHING`,
      [`tp${i}`, `people/target-person-${i}`, `target alias ${i}`],
    );
  }

  // Facts: bulk noise across fillers + 20 active facts per target entity.
  await db.query(
    `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, notability, valid_from, source, confidence, created_at)
     SELECT 'default', 'filler/page-' || ((gs % ${PAGES}) + 1)::text,
            'noise fact ' || gs::text, 'fact', 'world', 'medium', NOW(), 'perf-seed', 1.0, NOW()
     FROM generate_series(1, ${FACTS - TARGET_ENTITIES * 20}) gs`,
  );
  await db.query(
    `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, notability, valid_from, source, confidence, created_at)
     SELECT 'default', 'people/target-person-' || t::text,
            'target fact ' || g::text || ' about person ' || t::text,
            CASE WHEN g % 5 = 0 THEN 'commitment' ELSE 'fact' END,
            'world', 'medium', NOW(), 'perf-seed', 1.0, NOW()
     FROM generate_series(0, ${TARGET_ENTITIES - 1}) t, generate_series(1, 20) g`,
  );
  // Entity recall: a hub with 10,000 inbound mention links (the card's worst
  // case for referenced_by), its referrers spread over five types, and a
  // complete mention status row (the coverage read).
  await engine.putPage(HUB_SLUG, { type: 'company', title: 'Hub Company', compiled_truth: '# Hub Company\n\nSynthetic hub.', frontmatter: {} }, { sourceId: 'default' });
  await engine.putPage(QUIET_SLUG, { type: 'company', title: 'Quiet Company', compiled_truth: '# Quiet Company\n\nSynthetic company with no referrers.', frontmatter: {} }, { sourceId: 'default' });
  await db.query(
    `UPDATE pages SET type = (ARRAY['ticket','email','meeting','note','contract'])[(id % 5) + 1]
      WHERE id IN (SELECT id FROM pages WHERE slug LIKE 'filler/%' ORDER BY id LIMIT ${HUB_LINKS})`,
  );
  await db.query(
    `INSERT INTO links (from_page_id, to_page_id, link_type, link_source)
     SELECT f.id, h.id, 'mentions', 'mentions'
       FROM (SELECT id FROM pages WHERE slug LIKE 'filler/%' ORDER BY id LIMIT ${HUB_LINKS}) f,
            (SELECT id FROM pages WHERE slug = '${HUB_SLUG}') h
     ON CONFLICT DO NOTHING`,
  );
  await db.query(`INSERT INTO mention_index_status (source_id, state, pending, counted_at, last_pass_at) VALUES ('default', 'complete', 0, now(), now())`);
  await engine.executeRaw('ANALYZE pages, links, page_aliases, facts');
}, 300_000);

afterAll(async () => {
  await engine.disconnect();
});

interface EntityCardPass {
  pass: number;
  p50Ms: number;
  p99Ms: number;
  wallP99Ms: number;
  referenceCpuMs: number;
  referenceWallMs: number;
  p50Ratio: number;
  p99Ratio: number;
}

interface EntityCardMeasurement {
  passes: EntityCardPass[];
  /** The median across passes of each pass's own p50, p99 and wall p99. */
  p50Ms: number;
  p99Ms: number;
  wallP99Ms: number;
  /** The getPage ratio guard's reading: the lowest-CPU reading per slot across the 3 passes, p99. */
  bestSlotP99Ms: number;
  /** The median across passes of each pass's ratio to the reference measured around that pass. */
  p50Ratio: number;
  p99Ratio: number;
}

interface BoundaryPass {
  pass: number;
  cpuP50Ms: number;
  cpuP95Ms: number;
  cpuP99Ms: number;
  wallP50Ms: number;
  wallP95Ms: number;
  wallP99Ms: number;
  referenceCpuMs: number;
  referenceWallMs: number;
  p50Ratio: number;
  p99Ratio: number;
  wallP99Ratio: number;
}

let entityCardReference: Promise<EntityCardMeasurement> | undefined;
let planningQuery: ReturnType<typeof planningReference> | undefined;

/** Mixed name set: alias hits, exact titles, namespaced slugs, suffixes, misses. */
function cardNames(): string[] {
  const names: string[] = [];
  for (let i = 0; i < TARGET_ENTITIES; i++) {
    names.push(`tp${i}`);                          // alias arm
    names.push(`Target Person ${i}`);              // exact-title arm
    names.push(`people/target-person-${i}`);       // exact-slug arm
    names.push(`target-person-${i}`);              // slug-suffix arm
    names.push(`zzz-absent-${i}`);                 // miss (suggestions path)
  }
  return names;
}

/**
 * The second look at an entity card that read over a limit: the card's CPU time over the median of the fixed planning
 * query's on the same database, in alternating blocks. The machine reference stays the same while a neighbour slows the
 * card's queries; this query slows with them, and a slower card still stands out. Each run of the query empties PGLite's
 * plan cache, so the calls that plan the card's statements again are left out of every block.
 */
async function measureCardAgainstPlanning(): Promise<{ p50: number; p99: number }> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const planning = await (planningQuery ??= planningReference((engine as any).db));
  const names = cardNames();
  const card = (i: number) => sample('card', () => buildEntityCard(engine, 'default', names[i % names.length]!, { remote: true }));
  const medianCpu = (runs: Sample[]) => percentile(runs.map(r => r.cpu).sort((a, b) => a - b), 50);
  const planningBlock = async () => {
    const runs: Sample[] = [];
    for (let i = 0; i < SECOND_LOOK_PLANNING_RUNS; i++) runs.push(await sample('planning', planning));
    return medianCpu(runs.slice(2));
  };
  const medians: number[] = [];
  const calls: number[] = [];
  let before = await planningBlock();
  for (let block = 0; block < SECOND_LOOK_BLOCKS; block++) {
    for (let i = 0; i < SECOND_LOOK_REPLANNED_CALLS; i++) await card(i);
    const runs: Sample[] = [];
    for (let i = 0; i < SECOND_LOOK_CARDS; i++) runs.push(await card((block * SECOND_LOOK_CARDS + i) * 13));
    const after = await planningBlock();
    const query = (before + after) / 2;
    medians.push(medianCpu(runs) / query);
    calls.push(...runs.map(r => r.cpu / query));
    before = after;
  }
  const p50 = percentile([...medians].sort((a, b) => a - b), 50);
  const p99 = percentile(calls.sort((a, b) => a - b), 99);
  // eslint-disable-next-line no-console
  console.log(
    `[entity-card-perf] second look: card/planning p50=${p50.toFixed(2)}x (median of ${medians.map(r => r.toFixed(2)).join(' ')}; ` +
    `ceiling ${ENTITY_CARD_PLANNING_RATIO_CEILING * BUDGET_MULTIPLIER}x) p99=${p99.toFixed(2)}x (ceiling ${ENTITY_CARD_PLANNING_RATIO_CEILING * 2 * BUDGET_MULTIPLIER}x)`,
  );
  return { p50, p99 };
}

/** The ordinary entity-card latency, measured once per process so later gates have a same-run reference. */
function measureEntityCard(): Promise<EntityCardMeasurement> {
  entityCardReference ??= (async () => {
    const names = cardNames();
    for (let i = 0; i < WARMUP; i++) {
      await buildEntityCard(engine, 'default', names[i % names.length], { remote: true });
    }

    Bun.gc(true);
    // 3 separated passes; the machine reference is measured right before and after each pass, so a
    // runner that changes speed mid-job moves a pass's readings and its reference together.
    const CARD_PASSES = 3;
    const passes: EntityCardPass[] = [];
    const bestSlots: Sample[] = [];
    for (let pass = 0; pass < CARD_PASSES; pass++) {
      const { value: runs, reference } = await betweenReferences(async () => {
        const runs: Sample[] = [];
        for (let i = 0; i < MEASURED; i++) {
          const name = names[(i * 13) % names.length];
          runs.push(await sample(name, () => buildEntityCard(engine, 'default', name, { remote: true })));
        }
        return runs;
      });
      runs.forEach((reading, i) => { if (pass === 0 || reading.cpu < bestSlots[i]!.cpu) bestSlots[i] = reading; });
      const cpus = runs.map(r => r.cpu).sort((a, b) => a - b);
      const walls = runs.map(r => r.wall).sort((a, b) => a - b);
      const p50Ms = percentile(cpus, 50);
      const p99Ms = percentile(cpus, 99);
      const wallP99Ms = percentile(walls, 99);
      passes.push({
        pass: pass + 1,
        p50Ms,
        p99Ms,
        wallP99Ms,
        referenceCpuMs: reference.cpuMs,
        referenceWallMs: reference.wallMs,
        p50Ratio: p50Ms / reference.cpuMs,
        p99Ratio: p99Ms / reference.cpuMs,
      });
      // eslint-disable-next-line no-console
      console.log(`[entity-card-perf] pass ${pass + 1}/${CARD_PASSES} slowest: ${slowest(runs)}`);
      // eslint-disable-next-line no-console
      console.log(
        `[entity-card-perf] pass ${pass + 1}/${CARD_PASSES}: cpu p50=${p50Ms.toFixed(2)}ms p99=${p99Ms.toFixed(2)}ms ` +
        `(wall p99=${wallP99Ms.toFixed(2)}ms) | reference cpu=${reference.cpuMs.toFixed(1)}ms wall=${reference.wallMs.toFixed(1)}ms ` +
        `(rounds ${reference.rounds.map(r => `${r.cpuMs.toFixed(1)}/${r.wallMs.toFixed(1)}`).join(' ')}) ` +
        `| ratio p50=${(p50Ms / reference.cpuMs).toFixed(3)} p99=${(p99Ms / reference.cpuMs).toFixed(3)}`,
      );
    }
    const median = (xs: number[]) => percentile([...xs].sort((a, b) => a - b), 50);
    return {
      passes,
      p50Ms: median(passes.map(p => p.p50Ms)),
      p99Ms: median(passes.map(p => p.p99Ms)),
      wallP99Ms: median(passes.map(p => p.wallP99Ms)),
      bestSlotP99Ms: percentile(bestSlots.map(r => r.cpu).sort((a, b) => a - b), 99),
      p50Ratio: median(passes.map(p => p.p50Ratio)),
      p99Ratio: median(passes.map(p => p.p99Ratio)),
    };
  })();
  return entityCardReference;
}

describe('entity card latency gate', () => {
  it(`cpu p50 ≤ ${ENTITY_CARD_MEDIAN_RATIO_CEILING * BUDGET_MULTIPLIER}× and p99 ≤ ${ENTITY_CARD_P99_RATIO_CEILING * BUDGET_MULTIPLIER}× the same-pass machine reference on ${PAGES} pages AND ≤ ${RATIO_CEILING}× getPage p50`, async () => {
    const card = await measureEntityCard();
    const p50Ceiling = ENTITY_CARD_MEDIAN_RATIO_CEILING * BUDGET_MULTIPLIER;
    const p99Ceiling = ENTITY_CARD_P99_RATIO_CEILING * BUDGET_MULTIPLIER;

    // Ratio baseline: getPage p50 on the same corpus, timed the same way.
    const pageSamples: number[] = [];
    for (let i = 0; i < 50; i++) {
      pageSamples.push((await sample('getPage', () => engine.getPage(`people/target-person-${i % TARGET_ENTITIES}`, { sourceId: 'default' }))).cpu);
    }
    pageSamples.sort((a, b) => a - b);
    const pageP50 = Math.max(percentile(pageSamples, 50), 1.0); // 1ms floor vs sub-ms division noise

    // eslint-disable-next-line no-console
    console.log(
      `[entity-card-perf] corpus=${PAGES}p+${LINKS}l+${ALIASES}a+${FACTS}f ` +
      `entity cpu p50=${card.p50Ms.toFixed(2)}ms p99=${card.p99Ms.toFixed(2)}ms (wall p99=${card.wallP99Ms.toFixed(2)}ms) ` +
      `| getPage p50=${pageP50.toFixed(2)}ms | ratio=${(card.bestSlotP99Ms / pageP50).toFixed(1)}x (ceiling ${RATIO_CEILING}x, best-slot p99=${card.bestSlotP99Ms.toFixed(2)}ms) ` +
      `| same-pass machine reference ratios: p50=${card.p50Ratio.toFixed(3)} (ceiling ${p50Ceiling}) ` +
      `p99=${card.p99Ratio.toFixed(3)} (ceiling ${p99Ceiling})`,
    );

    if (card.p50Ratio > p50Ceiling || card.p99Ratio > p99Ceiling) {
      const secondLook = await measureCardAgainstPlanning();
      let repeated: ReturnType<typeof measureCardAgainstPlanning> | undefined;
      const lowest = async (key: 'p50' | 'p99', limit: number) => {
        const isClose = secondLook[key] > limit && secondLook[key] <= limit * SECOND_LOOK_REPEAT_MARGIN;
        return isClose ? Math.min(secondLook[key], (await (repeated ??= measureCardAgainstPlanning()))[key]) : secondLook[key];
      };
      const ceiling = ENTITY_CARD_PLANNING_RATIO_CEILING * BUDGET_MULTIPLIER;
      const first = `the card read p50=${card.p50Ratio.toFixed(3)}x p99=${card.p99Ratio.toFixed(3)}x the machine reference (ceilings ${p50Ceiling}x and ${p99Ceiling}x), and the second look agrees`;
      if (card.p50Ratio > p50Ceiling) expect(await lowest('p50', ceiling), first).toBeLessThanOrEqual(ceiling); // gstack-timing-ok: compared with a query timed in the same blocks
      if (card.p99Ratio > p99Ceiling) expect(await lowest('p99', ceiling * 2), first).toBeLessThanOrEqual(ceiling * 2); // gstack-timing-ok: compared with a query timed in the same blocks
    }
    expect(card.bestSlotP99Ms / pageP50).toBeLessThanOrEqual(RATIO_CEILING);
  }, STEAL_TIMEOUT_MS);
});

describe('entity verb with referenced_by (entity recall)', () => {
  const opts = { remote: true, includeReferences: true };

  it(`ordinary entities: p99 ≤ ${RECALL_RATIO_CEILING}× the same-run entity-card p99 with referenced_by and coverage`, async () => {
    const names: string[] = [];
    for (let i = 0; i < TARGET_ENTITIES; i++) names.push(`Target Person ${i}`, `tp${i}`, `zzz-absent-${i}`);
    // Warm every target entity and resolution arm (all 150 names) so PGLite buffer pages and JIT tiers for the
    // includeReferences path are hot before measurement starts.
    for (const name of names) await buildEntityCard(engine, 'default', name, opts);
    Bun.gc(true);
    // Run 3 separated full passes and keep the lowest-CPU reading per slot. Host SMT contention, 4 ms Linux jiffy
    // quantization, and GC noise are strictly positive (one-sided) on shared runners with steal=0; best-of-3 across
    // separated passes eliminates transient per-call spikes while catching any real regression across global work,
    // a single resolution arm, or specific entities against the same-run entity-card reference.
    const PASSES = 3;
    const best: Sample[] = [];
    const passP99s: number[] = [];
    const attempts: PerfAttemptMetrics[] = [];
    for (let pass = 0; pass < PASSES; pass++) {
      const passRuns: Sample[] = [];
      for (let i = 0; i < MEASURED; i++) {
        const name = names[(i * 13) % names.length];
        const reading = await sample(name, () => buildEntityCard(engine, 'default', name, opts));
        passRuns.push(reading);
        if (pass === 0 || reading.cpu < best[i]!.cpu) best[i] = reading;
      }
      const attempt = computeAttemptMetrics(pass + 1, passRuns);
      attempts.push(attempt);
      passP99s.push(attempt.cpu_p99_ms);
    }
    // eslint-disable-next-line no-console
    console.log(`[entity-recall-perf] slowest: ${slowest(best)}`);
    const samples = best.map(r => r.cpu).sort((a, b) => a - b);
    const walls = best.map(r => r.wall).sort((a, b) => a - b);
    const p50 = percentile(samples, 50);
    const p95 = percentile(samples, 95);
    const p99 = percentile(samples, 99);
    const wallP50 = percentile(walls, 50);
    const wallP95 = percentile(walls, 95);
    const wallP99 = percentile(walls, 99);
    const referenceP99 = (await measureEntityCard()).p99Ms;
    if (!(referenceP99 > 0)) throw new Error('entity card reference p99 was not measured before the recall gate');
    const ratio = p99 / referenceP99;
    const thresholdMs = referenceP99 * RECALL_RATIO_CEILING;
    // eslint-disable-next-line no-console
    console.log(
      `[entity-recall-perf] ordinary entity+references cpu p50=${p50.toFixed(2)}ms p99=${p99.toFixed(2)}ms ` +
      `(best of ${PASSES} passes: raw p99s=${passP99s.map(v => `${v.toFixed(1)}ms`).join('/')}; ` +
      `wall p99=${wallP99.toFixed(2)}ms) | reference p99=${referenceP99.toFixed(2)}ms ratio=${ratio.toFixed(2)}x ` +
      `(ceiling ${RECALL_RATIO_CEILING}x, threshold ${thresholdMs.toFixed(2)}ms)`,
    );
    perfReceipt.gates.entity_recall_ordinary = {
      gate: 'entity_recall_ordinary',
      suite: 'entity verb with referenced_by (entity recall)',
      sample_count: MEASURED,
      passes: PASSES,
      cpu_p50_ms: roundMs(p50),
      cpu_p95_ms: roundMs(p95),
      cpu_p99_ms: roundMs(p99),
      wall_p50_ms: roundMs(wallP50),
      wall_p95_ms: roundMs(wallP95),
      wall_p99_ms: roundMs(wallP99),
      attempts,
      threshold_ms: roundMs(thresholdMs),
      ratio_observed: roundMs(ratio),
      ratio_ceiling: RECALL_RATIO_CEILING,
      passed: ratio <= RECALL_RATIO_CEILING,
    };
    perfReceipt.generated_at = new Date().toISOString();
    writeEntityCardPerfReceipt(perfReceipt);
    expect(ratio).toBeLessThanOrEqual(RECALL_RATIO_CEILING);
  }, 300_000);

  it(`${HUB_LINKS}-link hub: referrer work ≤ ${HUB_RATIO_CEILING}× the distinct-referrer count`, async () => {
    const countSql = `SELECT count(DISTINCT l.from_page_id)::int AS n FROM links l JOIN pages f ON f.id = l.from_page_id
      WHERE l.to_page_id = (SELECT id FROM pages WHERE slug = $1 AND source_id = 'default') AND f.deleted_at IS NULL`;
    const hubCall = async () => (await buildEntityCard(engine, 'default', 'Hub Company', opts)).card;
    const quietCall = async () => (await buildEntityCard(engine, 'default', 'Quiet Company', opts)).card;
    const countCall = async () => { for (let k = 0; k < HUB_COUNT_REPS; k++) await engine.executeRaw(countSql, [HUB_SLUG]); };
    for (let i = 0; i < 5; i++) { await hubCall(); await quietCall(); await countCall(); }
    // Each round times the hub card, the quiet card and the count back to back on this thread's CPU (sample(): time
    // spent off the CPU is not counted, a window the hypervisor stole from is timed again), in a rotating order. The
    // referrer work of a round is the hub card less the quiet card, and the gate is the median over rounds of that
    // work divided by one count.
    let hubCard: Awaited<ReturnType<typeof hubCall>>;
    let quietCard: Awaited<ReturnType<typeof quietCall>>;
    const calls = [
      () => sample('hub card', async () => { hubCard = await hubCall(); }),
      () => sample('quiet card', async () => { quietCard = await quietCall(); }),
      () => sample(`referrer count ×${HUB_COUNT_REPS}`, countCall),
    ];
    const rounds: Sample[][] = [];
    for (let i = 0; i < HUB_SAMPLES; i++) {
      const round: Sample[] = [];
      for (let j = 0; j < calls.length; j++) { const k = (i + j) % calls.length; round[k] = await calls[k]!(); }
      rounds.push(round);
    }
    const p50 = (xs: number[]) => percentile([...xs].sort((x, y) => x - y), 50);
    const ratios = rounds.map(([hub, quiet, count]) => (hub!.cpu - quiet!.cpu) / Math.max(count!.cpu / HUB_COUNT_REPS, 1)).sort((x, y) => x - y);
    const ratio = percentile(ratios, 50);
    const hubP50 = p50(rounds.map(r => r[0]!.cpu));
    const hubWallP50 = p50(rounds.map(r => r[0]!.wall));
    const reference = await measureMachineReference();
    const hubWallBudgetMs = HUB_ABSOLUTE_CEILING_MS * (reference.wallMs / BACKSTOP_BUDGET_REFERENCE_MS);
    // eslint-disable-next-line no-console
    console.log(`[entity-recall-perf] hub=${HUB_LINKS} links card cpu p50=${hubP50.toFixed(2)}ms (wall p50=${hubWallP50.toFixed(2)}ms) | quiet card cpu p50=${p50(rounds.map(r => r[1]!.cpu)).toFixed(2)}ms ` +
      `| distinct-referrer count cpu p50=${p50(rounds.map(r => r[2]!.cpu / HUB_COUNT_REPS)).toFixed(2)}ms ` +
      `| referrer work=${ratio.toFixed(1)}x (median of ${HUB_SAMPLES} rounds, ${ratios[0]!.toFixed(1)}x..${ratios.at(-1)!.toFixed(1)}x; ceiling ${HUB_RATIO_CEILING}x) ` +
      `| wall budget=${hubWallBudgetMs.toFixed(0)}ms (machine reference wall=${reference.wallMs.toFixed(1)}ms) ` +
      `| slowest: ${slowest(rounds.flat())}`);
    // Real work: the hub card carries every referrer in its count and at most 50 rows; the quiet card has none.
    expect(hubCard?.referenced_by_count).toBe(HUB_LINKS);
    expect(hubCard!.referenced_by!.reduce((n, g) => n + g.rows.length, 0)).toBeLessThanOrEqual(50);
    expect(quietCard?.entity.slug).toBe(QUIET_SLUG);
    expect(quietCard?.referenced_by_count ?? 0).toBe(0);
    expect(ratio).toBeLessThanOrEqual(HUB_RATIO_CEILING);
    expect(hubWallP50).toBeLessThan(hubWallBudgetMs);
  }, 300_000);
});

describe('context_pack p99 latency gate (v0.45.7 ambient recall)', () => {
  it(`pack cpu p50 ≤ ${PACK_RATIO_CEILING}× its eight cards and p99 ≤ ${PACK_P99_RATIO_CEILING * BUDGET_MULTIPLIER}× the same-pass machine reference with ${PACK_DEFAULT_MAX_ENTITIES} standing entities on ${PAGES} pages`, async () => {
    // 8 standing entities per call, rotated across the 50 targets and the
    // three resolution arms (alias / exact title / exact slug) so no single
    // card shape dominates the tail.
    const entitiesAt = (iter: number): string[] => {
      const out: string[] = [];
      for (let j = 0; j < PACK_DEFAULT_MAX_ENTITIES; j++) {
        const t = (iter * PACK_DEFAULT_MAX_ENTITIES + j) % TARGET_ENTITIES;
        out.push(
          j % 3 === 0 ? `tp${t}` : j % 3 === 1 ? `Target Person ${t}` : `people/target-person-${t}`,
        );
      }
      return out;
    };

    // Fresh session id per call: a pack fires at session START, so the
    // hot-memory cache (30s TTL, keyed by session) is cold in production —
    // reusing one id here would measure cache hits, not the promised path.
    for (let i = 0; i < BOUNDARY_WARMUP; i++) {
      await assembleContextPack(engine, {
        sourceId: 'default',
        entities: entitiesAt(i),
        sessionId: `pack-warm-${i}`,
      });
    }

    Bun.gc(true);

    // Run 3 separated passes through sample() (thread CPU + measureWithoutSteal). The fixed
    // reference work is measured right before and after each pass; each pass's ratios divide by
    // the mean of those two readings, so a runner that changes speed mid-job cancels out.
    const passes: BoundaryPass[] = [];
    const attempts: PerfAttemptMetrics[] = [];
    const allWalls: number[] = [];
    for (let pass = 0; pass < PACK_PASSES; pass++) {
      const { value: passRuns, reference } = await betweenReferences(async () => {
        const passRuns: Sample[] = [];
        for (let i = 0; i < PACK_SLOTS; i++) {
          let attempt = 0;
          let cardCount = 0;
          let minCardCount = Infinity;
          const reading = await sample(`pack-${i}`, async () => {
            const res = await assembleContextPack(engine, {
              sourceId: 'default',
              entities: entitiesAt(i),
              sessionId: `pack-${pass}-${i}-${attempt++}`,
            });
            cardCount = res.cards?.length ?? 0;
            if (cardCount < minCardCount) minCardCount = cardCount;
          });
          // Real-work guard on EVERY sampled iteration (and any steal retry): every
          // rotated name resolves, so all 8 cards must build on every single sample.
          expect(cardCount).toBe(PACK_DEFAULT_MAX_ENTITIES);
          expect(minCardCount).toBe(PACK_DEFAULT_MAX_ENTITIES);
          passRuns.push(reading);
        }
        return passRuns;
      });
      allWalls.push(...passRuns.map(r => r.wall));
      const attemptMetrics = computeAttemptMetrics(pass + 1, passRuns);
      attempts.push(attemptMetrics);
      passes.push({
        pass: pass + 1,
        cpuP50Ms: attemptMetrics.cpu_p50_ms,
        cpuP95Ms: attemptMetrics.cpu_p95_ms,
        cpuP99Ms: attemptMetrics.cpu_p99_ms,
        wallP50Ms: attemptMetrics.wall_p50_ms,
        wallP95Ms: attemptMetrics.wall_p95_ms,
        wallP99Ms: attemptMetrics.wall_p99_ms,
        referenceCpuMs: reference.cpuMs,
        referenceWallMs: reference.wallMs,
        p50Ratio: attemptMetrics.cpu_p50_ms / reference.cpuMs,
        p99Ratio: attemptMetrics.cpu_p99_ms / reference.cpuMs,
        wallP99Ratio: attemptMetrics.wall_p99_ms / reference.wallMs,
      });
      // eslint-disable-next-line no-console
      console.log(`[context-pack-perf] pass ${pass + 1}/${PACK_PASSES} slowest: ${slowest(passRuns)}`);
      // eslint-disable-next-line no-console
      console.log(
        `[context-pack-perf] pass ${pass + 1}/${PACK_PASSES}: pack cpu p50=${attemptMetrics.cpu_p50_ms.toFixed(2)}ms ` +
        `p99=${attemptMetrics.cpu_p99_ms.toFixed(2)}ms | wall p99=${attemptMetrics.wall_p99_ms.toFixed(2)}ms ` +
        `| reference cpu=${reference.cpuMs.toFixed(1)}ms wall=${reference.wallMs.toFixed(1)}ms ` +
        `| ratio p50=${(attemptMetrics.cpu_p50_ms / reference.cpuMs).toFixed(2)} ` +
        `p99=${(attemptMetrics.cpu_p99_ms / reference.cpuMs).toFixed(2)} wall p99=${(attemptMetrics.wall_p99_ms / reference.wallMs).toFixed(2)}`,
      );
    }
    const median = (xs: number[]) => percentile([...xs].sort((a, b) => a - b), 50);
    allWalls.sort((a, b) => a - b);
    const cpuP50 = median(passes.map(p => p.cpuP50Ms));
    const cpuP95 = median(passes.map(p => p.cpuP95Ms));
    const cpuP99 = median(passes.map(p => p.cpuP99Ms));
    const wallP50 = median(passes.map(p => p.wallP50Ms));
    const wallP95 = median(passes.map(p => p.wallP95Ms));
    const wallP99 = median(passes.map(p => p.wallP99Ms));
    const cpuP50Ratio = median(passes.map(p => p.p50Ratio));
    const cpuP99Ratio = median(passes.map(p => p.p99Ratio));
    const wallP99Ratio = median(passes.map(p => p.wallP99Ratio));

    // Paired ratio guard: alternate assembleContextPack and the 8 underlying
    // buildEntityCard calls on the exact same entities in rotating order so
    // runner CPU speed cancels out.
    const ratios: number[] = [];
    const pairCardsCpus: number[] = [];
    const pairPackCpus: number[] = [];
    for (let i = 0; i < PACK_RATIO_PAIRS; i++) {
      const entities = entitiesAt(i);
      let pairAttempt = 0;
      let packCardCount = 0;
      let packMinCardCount = Infinity;
      let builtCards = 0;
      let minBuiltCards = Infinity;
      const runPack = () => sample(`pack-pair-${i}`, async () => {
        const res = await assembleContextPack(engine, {
          sourceId: 'default',
          entities,
          sessionId: `pack-pair-${i}-${pairAttempt++}`,
        });
        packCardCount = res.cards?.length ?? 0;
        if (packCardCount < packMinCardCount) packMinCardCount = packCardCount;
      });
      const runCards = () => sample(`cards-pair-${i}`, async () => {
        let found = 0;
        for (const name of entities) {
          const r = await buildEntityCard(engine, 'default', name, { remote: true });
          if (r.found && r.card) found++;
        }
        builtCards = found;
        if (found < minBuiltCards) minBuiltCards = found;
      });
      let pack: Sample;
      let cards: Sample;
      if (i % 2 === 0) { pack = await runPack(); cards = await runCards(); }
      else { cards = await runCards(); pack = await runPack(); }
      expect(packCardCount).toBe(PACK_DEFAULT_MAX_ENTITIES);
      expect(packMinCardCount).toBe(PACK_DEFAULT_MAX_ENTITIES);
      expect(builtCards).toBe(PACK_DEFAULT_MAX_ENTITIES);
      expect(minBuiltCards).toBe(PACK_DEFAULT_MAX_ENTITIES);
      pairPackCpus.push(pack.cpu);
      pairCardsCpus.push(cards.cpu);
      ratios.push(pack.cpu / Math.max(cards.cpu, 1));
    }
    ratios.sort((a, b) => a - b);
    const pairedRatio = percentile(ratios, 50);
    pairPackCpus.sort((a, b) => a - b);
    pairCardsCpus.sort((a, b) => a - b);

    const p99Ceiling = PACK_P99_RATIO_CEILING * BUDGET_MULTIPLIER;
    const referenceCpuMs = median(passes.map(p => p.referenceCpuMs));
    const referenceWallMs = median(passes.map(p => p.referenceWallMs));
    const p99BudgetMs = p99Ceiling * referenceCpuMs;
    const wallBudgetMs = p99Ceiling * referenceWallMs;

    // eslint-disable-next-line no-console
    console.log(
      `[context-pack-perf] corpus=${PAGES}p+${LINKS}l+${ALIASES}a+${FACTS}f ` +
      `entities=${PACK_DEFAULT_MAX_ENTITIES} pack cpu p50=${cpuP50.toFixed(2)}ms p99=${cpuP99.toFixed(2)}ms ` +
      `(median of ${PACK_PASSES} passes; wall p50=${wallP50.toFixed(2)}ms p99=${wallP99.toFixed(2)}ms) ` +
      `| paired pack/8-cards=${pairedRatio.toFixed(2)}x (median of ${PACK_RATIO_PAIRS} pairs, ` +
      `${ratios[0]!.toFixed(2)}x..${ratios.at(-1)!.toFixed(2)}x; pack cpu p50=${percentile(pairPackCpus, 50).toFixed(1)}ms ` +
      `vs 8-cards cpu p50=${percentile(pairCardsCpus, 50).toFixed(1)}ms; ceiling ${PACK_RATIO_CEILING}x) ` +
      `| same-pass machine reference ratios: p50=${cpuP50Ratio.toFixed(2)} (logged only) ` +
      `p99=${cpuP99Ratio.toFixed(2)} (ceiling ${p99Ceiling}) wall p99=${wallP99Ratio.toFixed(2)} (ceiling ${p99Ceiling}) ` +
      `| reference cpu=${referenceCpuMs.toFixed(1)}ms wall=${referenceWallMs.toFixed(1)}ms ` +
      `| p99 budget=${p99BudgetMs.toFixed(0)}ms wall budget=${wallBudgetMs.toFixed(0)}ms`,
    );

    perfReceipt.gates.context_pack = {
      gate: 'context_pack',
      suite: 'context_pack p99 latency gate (v0.45.7 ambient recall)',
      sample_count: PACK_SLOTS,
      passes: PACK_PASSES,
      cpu_p50_ms: roundMs(cpuP50),
      cpu_p95_ms: roundMs(cpuP95),
      cpu_p99_ms: roundMs(cpuP99),
      wall_p50_ms: roundMs(wallP50),
      wall_p95_ms: roundMs(wallP95),
      wall_p99_ms: roundMs(wallP99),
      all_passes_wall_p50_ms: roundMs(percentile(allWalls, 50)),
      all_passes_wall_p95_ms: roundMs(percentile(allWalls, 95)),
      all_passes_wall_p99_ms: roundMs(percentile(allWalls, 99)),
      attempts,
      threshold_ms: roundMs(p99BudgetMs),
      wall_threshold_ms: roundMs(wallBudgetMs),
      ratio_observed: roundMs(pairedRatio),
      ratio_ceiling: PACK_RATIO_CEILING,
      p99_threshold_ms: roundMs(p99BudgetMs),
      median_ratio_observed: roundMs(cpuP50Ratio),
      p99_ratio_observed: roundMs(cpuP99Ratio),
      p99_ratio_ceiling: p99Ceiling,
      wall_ratio_observed: roundMs(wallP99Ratio),
      wall_ratio_ceiling: p99Ceiling,
      passed:
        cpuP99Ratio <= p99Ceiling &&
        wallP99Ratio <= p99Ceiling &&
        pairedRatio <= PACK_RATIO_CEILING,
    };
    perfReceipt.generated_at = new Date().toISOString();
    writeEntityCardPerfReceipt(perfReceipt);

    // gstack-timing-ok: p99 backstop at twice the median ceiling, compared with the reference measured around each pass
    expect(cpuP99Ratio).toBeLessThanOrEqual(p99Ceiling);
    // gstack-timing-ok: loose wall-clock backstop catches async/lock stalls invisible to threadCpuUsage
    expect(wallP99Ratio).toBeLessThanOrEqual(p99Ceiling);
    expect(pairedRatio).toBeLessThanOrEqual(PACK_RATIO_CEILING);
  }, STEAL_TIMEOUT_MS);
});

describe('delta p99 latency gate (v0.45.7 ambient recall)', () => {
  it(`delta wall p50 ≤ ${DELTA_PLANNING_RATIO_CEILING * BUDGET_MULTIPLIER}× a fixed planning query and p99 ≤ ${DELTA_P99_RATIO_CEILING * BUDGET_MULTIPLIER}× the same-pass machine reference over a ${DELTA_CHANGED_PAGES}-page changed slice`, async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const db = (engine as any).db;
    // Realistic heartbeat slice: push 150 filler pages (+100 noise facts) one
    // hour ahead and set the cursor 30 minutes ahead — the changed slice sits
    // past the cursor, the other ~19,850 pages + ~39,900 facts stay behind it.
    await db.query(
      `UPDATE pages SET updated_at = NOW() + interval '1 hour'
       WHERE id IN (SELECT id FROM pages WHERE slug LIKE 'filler/%' ORDER BY slug LIMIT ${DELTA_CHANGED_PAGES})`,
    );
    await db.query(
      `UPDATE facts SET created_at = NOW() + interval '1 hour'
       WHERE id IN (SELECT id FROM facts WHERE entity_slug LIKE 'filler/%' ORDER BY id LIMIT ${DELTA_CHANGED_FACTS})`,
    );
    const since = new Date(Date.now() + 30 * 60 * 1000).toISOString();

    for (let i = 0; i < BOUNDARY_WARMUP; i++) {
      await assembleDeltaContext(engine, { sourceId: 'default', since });
    }

    let lastPages = 0;
    let lastOverflow = false;
    let lastFacts = 0;
    // Three passes, the best ratio kept for each statistic: one pass's scheduler or GC tail is a
    // one-sided spike (as in the pack gate), while a real regression slows every pass and still
    // fails the same ceilings.
    const DELTA_PASSES = 3;
    const passes: Array<{ p50: number; p99: number; wallMs: number; p50Ratio: number; p99Ratio: number }> = [];
    for (let pass = 0; pass < DELTA_PASSES; pass++) {
      const { value: samples, reference } = await betweenReferences(async () => {
        const samples: number[] = [];
        for (let i = 0; i < BOUNDARY_MEASURED; i++) {
          const t0 = performance.now();
          const res = await assembleDeltaContext(engine, { sourceId: 'default', since });
          samples.push(performance.now() - t0);
          lastPages = res.deltaPages?.length ?? 0;
          lastOverflow = res.deltaOverflow === true;
          lastFacts = res.facts?.length ?? 0;
        }
        return samples;
      });
      samples.sort((a, b) => a - b);
      const p50 = percentile(samples, 50);
      const p99 = percentile(samples, 99);
      passes.push({ p50, p99, wallMs: reference.wallMs, p50Ratio: p50 / reference.wallMs, p99Ratio: p99 / reference.wallMs });
    }
    const p50Ratio = Math.min(...passes.map((pass) => pass.p50Ratio));
    const p99Ratio = Math.min(...passes.map((pass) => pass.p99Ratio));
    const p99Ceiling = DELTA_P99_RATIO_CEILING * BUDGET_MULTIPLIER;

    const planning = await (planningQuery ??= planningReference(db));
    const timed = async (work: () => Promise<unknown>): Promise<number> => {
      const t0 = performance.now();
      await work();
      return performance.now() - t0;
    };
    const delta = () => assembleDeltaContext(engine, { sourceId: 'default', since });
    for (let i = 0; i < BOUNDARY_WARMUP; i++) {
      await planning();
      await delta();
    }
    const pairs: Array<{ delta: number; planning: number }> = [];
    for (let i = 0; i < DELTA_PLANNING_PAIRS; i++) {
      if (i % 2 === 0) {
        const deltaMs = await timed(delta);
        pairs.push({ delta: deltaMs, planning: await timed(planning) });
      } else {
        const planningMs = await timed(planning);
        pairs.push({ delta: await timed(delta), planning: planningMs });
      }
    }
    const median = (xs: number[]) => percentile(xs.sort((a, b) => a - b), 50);
    const pairedRatio = median(pairs.map((pair) => pair.delta / pair.planning));
    const pairedCeiling = DELTA_PLANNING_RATIO_CEILING * BUDGET_MULTIPLIER;

    // eslint-disable-next-line no-console
    console.log(
      `[delta-perf] corpus=${PAGES}p+${LINKS}l+${ALIASES}a+${FACTS}f ` +
      `changed=${DELTA_CHANGED_PAGES}p+${DELTA_CHANGED_FACTS}f passes=` +
      passes.map((pass) => `p50=${pass.p50.toFixed(2)}ms p99=${pass.p99.toFixed(2)}ms ref=${pass.wallMs.toFixed(1)}ms ratio p50=${pass.p50Ratio.toFixed(3)} p99=${pass.p99Ratio.toFixed(3)}`).join(' | ') +
      ` | ratios p50=${p50Ratio.toFixed(3)} (logged only) p99=${p99Ratio.toFixed(3)} (ceiling ${p99Ceiling})` +
      ` | paired delta/planning=${pairedRatio.toFixed(2)}x (median of ${DELTA_PLANNING_PAIRS} pairs; delta p50=${median(pairs.map((pair) => pair.delta)).toFixed(2)}ms ` +
      `vs planning p50=${median(pairs.map((pair) => pair.planning)).toFixed(2)}ms; ceiling ${pairedCeiling}x)`,
    );

    // Real-work guards: the 150-page slice overflows the 50-page fetch limit
    // (limit+1 probe → deltaOverflow) and the facts arm delivers the changed
    // facts — a delta that scanned nothing would pass any latency budget.
    expect(lastPages).toBe(DELTA_PAGE_FETCH_LIMIT);
    expect(lastOverflow).toBe(true);
    expect(lastFacts).toBeGreaterThan(0);
    expect(pairedRatio).toBeLessThanOrEqual(pairedCeiling); // gstack-timing-ok: delta median compared with the planning query paired with each call
    expect(p99Ratio).toBeLessThanOrEqual(p99Ceiling); // gstack-timing-ok: delta p99 backstop against the reference measured around the pass
  }, 300_000);
});

// F1: `entity names` with the reference fields and records, 50 names with two identity siblings each (150 target
// pages). Gates: one batched referrer read per call (2 statements whatever the name count), and the reference phase
// adds at most REFERENCES_ADDED_CEILING to the same call with every reference field off (the names lookup itself, 50
// card resolutions, is the baseline; measured in pairs so runner load lands on both).
const REFERENCES_ADDED_CEILING = 0.5;
// Measured pairs. 40 CI runs (Oct 22-25) of the old wall-clock ratio of two medians of 10 read median 16.5%, a tail
// to 38.5%, and one 51.8% failure: wall time counts time off the CPU. Thread CPU time in pairs reads 14-16% here.
const NAMES_RECORDS_PAIRS = 20;
describe('entity names with records (50 names, 150 target pages)', () => {
  it(`50 names with siblings: references add at most ${REFERENCES_ADDED_CEILING * 100}% and a constant number of referrer statements`, async () => {
    const { lookupEntityNames } = await import('../src/core/verbs/entity-names.ts');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const db = (engine as any).db;
    for (let i = 0; i < 50; i++) {
      for (const [prefix, label] of [['crm', 'CRM record'], ['accounts', 'Account sheet'], ['deals', 'Deal room']]) {
        await engine.putPage(`${prefix}/perf-account-${i}`, { type: 'company', title: `${label}: Perf Account ${i}`, compiled_truth: `Perf Account ${i}.`, frontmatter: {} }, { sourceId: 'default' });
      }
    }
    await db.query(
      `INSERT INTO links (from_page_id, to_page_id, link_type, link_source)
       SELECT f.id, t.id, '', 'markdown'
         FROM (SELECT id, row_number() OVER (ORDER BY id) rn FROM pages WHERE type = 'contract' ORDER BY id LIMIT 1500) f
         JOIN (SELECT id, row_number() OVER (ORDER BY id) rn FROM pages WHERE slug LIKE '%/perf-account-%') t ON (f.rn % 150) + 1 = t.rn
       ON CONFLICT DO NOTHING`);
    await engine.executeRaw('ANALYZE pages, links');
    const names = Array.from({ length: 50 }, (_, i) => `crm/perf-account-${i}`);
    let referrerStatements = 0;
    const raw = engine.executeRaw.bind(engine);
    engine.executeRaw = ((sql: string, params?: unknown[]) => {
      if (sql.includes('refs AS MATERIALIZED')) referrerStatements++;
      return raw(sql, params as never);
    }) as typeof engine.executeRaw;
    const on = async () => { await engine.setConfig('entity.record_types', 'contract'); await engine.unsetConfig('entity.names_references'); };
    const off = async () => { await engine.unsetConfig('entity.record_types'); await engine.setConfig('entity.names_references', 'false'); };
    try {
      for (let i = 0; i < 2; i++) { await on(); await lookupEntityNames(engine, 'default', names, { remote: true }); await off(); await lookupEntityNames(engine, 'default', names, { remote: true }); }
      // Each pair times both calls back to back on this thread's CPU (sample(): time spent off the CPU is not counted,
      // a window the hypervisor stole from is timed again). The pair order alternates, and the gate is the median of
      // the per-pair ratios.
      const ratios: number[] = [];
      const pairs: Array<{ refs: Sample; base: Sample }> = [];
      let last: Awaited<ReturnType<typeof lookupEntityNames>> | null = null;
      let statements = 0;
      const timed = async (refsOn: boolean): Promise<Sample> => {
        await (refsOn ? on() : off());
        return sample(refsOn ? 'references' : 'base', async () => {
          referrerStatements = 0;
          const result = await lookupEntityNames(engine, 'default', names, { remote: true });
          if (refsOn) last = result;
        });
      };
      for (let i = 0; i < NAMES_RECORDS_PAIRS; i++) {
        let refs: Sample, base: Sample;
        if (i % 2 === 0) { refs = await timed(true); statements += referrerStatements; base = await timed(false); }
        else { base = await timed(false); refs = await timed(true); statements += referrerStatements; }
        pairs.push({ refs, base });
        ratios.push(refs.cpu / base.cpu);
      }
      ratios.sort((a, b) => a - b);
      const added = percentile(ratios, 50) - 1;
      const median = (xs: number[]) => percentile([...xs].sort((a, b) => a - b), 50);
      // eslint-disable-next-line no-console
      console.log(`[entity-names-records-perf] 50 names / 150 targets with references cpu p50=${median(pairs.map(x => x.refs.cpu)).toFixed(2)}ms ` +
        `| all reference fields off cpu p50=${median(pairs.map(x => x.base.cpu)).toFixed(2)}ms | added=${(added * 100).toFixed(1)}% ` +
        `(median of ${NAMES_RECORDS_PAIRS} paired ratios, ${(ratios[0]! * 100 - 100).toFixed(1)}%..${(ratios.at(-1)! * 100 - 100).toFixed(1)}%; ceiling ${REFERENCES_ADDED_CEILING * 100}%)`);
      // eslint-disable-next-line no-console
      console.log(`[entity-names-records-perf] slowest: ${slowest(pairs.flatMap(x => [x.refs, x.base]))}`);
      const rows = last!.results.flatMap(r => (r.found ? [r, ...(r.siblings ?? [])] : []));
      expect(rows).toHaveLength(150);
      expect(rows.every(r => typeof r.referenced_by_count === 'number' && Array.isArray(r.records))).toBe(true);
      expect(rows.reduce((n, r) => n + (r.records ?? []).reduce((m, g) => m + g.rows.length, 0), 0)).toBe(24);
      expect(statements).toBe(NAMES_RECORDS_PAIRS * 2);
      expect(added).toBeLessThanOrEqual(REFERENCES_ADDED_CEILING);
    } finally {
      engine.executeRaw = raw;
      await engine.unsetConfig('entity.record_types');
      await engine.unsetConfig('entity.names_references');
    }
  }, STEAL_TIMEOUT_MS);
});
