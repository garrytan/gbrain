/**
 * C1 carry parity: doctor `source_routing_health` on a brain with non-default sources, on every arm (PGLite always;
 * Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: doctor warns about every non-default source with zero pages and names them in one sentence; a source
 *    whose only page is soft-deleted still counts as populated (the count has no deleted_at filter); with every source
 *    populated it says how many non-default sources it checked. status and message are the same literal on every arm.
 *  - Regression: on Rust the source list (doctor/checks/routing-federation.ts:48) and the per-source page count (:57)
 *    were raw SQL and refused; the check caught it and said "Check failed: ..." instead.
 *  - Order (EMBER-c1-119, a user-visible change): doctor lists zero-page sources in id order on every arm. Before, the
 *    list followed the SQL engines' heap order, which one UPDATE of a source row changes: the case creates zeta, alpha
 *    and mid out of id order, shows the old statement's order flip after an edit of zeta on PGLite and Postgres, and
 *    pins doctor's message before and after that edit.
 *  - Count: the old per-source count (`COUNT(*) ... LIMIT $2`, no deleted_at filter) equals
 *    countSourcePages(id, { includeDeleted: true }) for every source on PGLite and Postgres, a soft-deleted-only
 *    source and a LIMIT below the count included (a LIMIT on one aggregate row caps nothing).
 *  - Why existing coverage misses it: test/doctor-v0_37_7_checks.test.ts, doctor-routing-archive-source-10151 and
 *    doctor-routing-skill-pack-source run on PGLite (and stubs) only.
 *  - Seam: none. Real engines; sources through the harness, pages through putPage and softDeletePage.
 *
 * Strict: every typed `engine_capability_missing` an engine call raises during a case is recorded, even one the check
 * swallows, and fails the case.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { checkSourceRoutingHealth } from '../../src/commands/doctor/checks/routing-federation.ts';
import { createSource, parityArms, rustArmTally, type ParityBackend } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

/** A typed refusal a caller swallowed: the member, with the start of its statement for raw SQL. */
interface Refusal { at: string; error: unknown }

/** The engine, with every typed refusal recorded in `errors` (a caller may swallow it). */
function strict(engine: BrainEngine, errors: Refusal[]): BrainEngine {
  return new Proxy(engine, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        const note = (error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') {
            errors.push({ at: typeof args[0] === 'string' ? `${prop}: ${args[0].replace(/\s+/g, ' ').trim().slice(0, 48)}` : prop, error });
          }
          throw error;
        };
        try {
          const result = (value as (...a: unknown[]) => unknown).apply(target, args);
          return result instanceof Promise ? result.catch(note) : result;
        } catch (error) { return note(error); }
      };
    },
  });
}

const OLD_LIST = `SELECT id FROM sources WHERE id <> 'default'`;
const OLD_COUNT = `SELECT COUNT(*)::text AS n FROM pages WHERE source_id = $1 LIMIT $2`;
const SOURCES = ['zeta', 'filled', 'alpha', 'ghost', 'mid'];
const EMPTY = ['zeta', 'alpha', 'mid'];

/** The zero-page sources in the order the old statement (routing-federation.ts:48 before item 0d8b) returns them. */
async function oldOrder(raw: BrainEngine): Promise<string[]> {
  return (await raw.executeRaw<{ id: string }>(OLD_LIST)).map(r => r.id).filter(id => EMPTY.includes(id));
}

async function page(engine: BrainEngine, sourceId: string, slug: string): Promise<void> {
  await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `${slug} body.`, timeline: '', frontmatter: {} }, { sourceId });
}

/** zeta, alpha and mid have no pages (created out of id order); filled has two live pages; ghost only a deleted one. */
async function sources(engine: BrainEngine, backend: ParityBackend): Promise<void> {
  for (const id of SOURCES) await createSource(engine, backend, id);
  await page(engine, 'filled', 'notes/filled');
  await page(engine, 'filled', 'notes/filled-2');
  await page(engine, 'ghost', 'notes/ghost');
  await engine.softDeletePage('notes/ghost', { sourceId: 'ghost' });
}

async function routing(engine: BrainEngine) {
  const check = await checkSourceRoutingHealth(engine);
  return { name: check.name, status: check.status, message: check.message };
}

describe('c1 carry: doctor source_routing_health with non-default sources', () => {
  parityTest('doctor names every non-default source with zero pages in id order, before and after a source edit', { methods: ['listSourceRoutingRows', 'countSourcePages', 'updateSourceConfig'], timeout: 60000 }, async (raw, backend) => {
    const errors: Refusal[] = [];
    const engine = strict(raw, errors);
    await sources(engine, backend);
    const sql = backend !== 'rust';
    const createdOrder = sql ? await oldOrder(raw) : null;
    const before = await routing(engine);
    await engine.updateSourceConfig('zeta', { example_edit: true });
    const editedOrder = sql ? await oldOrder(raw) : null;
    const after = await routing(engine);
    // The old statement's order is heap order: one edit of zeta moves it to the end on PGLite and Postgres.
    if (sql) expect({ createdOrder, editedOrder }).toEqual({ createdOrder: ['zeta', 'alpha', 'mid'], editedOrder: ['alpha', 'mid', 'zeta'] });
    const warning = { name: 'source_routing_health', status: 'warn',
      message: '3 non-default source(s) have zero pages: alpha, mid, zeta. '
        + "If you've recently run `gbrain import --source-id <id>` against these, the writes may have silently fallen to the "
        + 'default source pre-v0.37.7.0. Re-run with --source-id; verify via `gbrain sources current --json`.' } as const;
    expect({ before, after }).toEqual({ before: warning, after: warning });
    expect(errors.map(e => e.at)).toEqual([]);
    return { before, after };
  });

  parityTest('the typed page count equals the old per-source count, soft-deleted pages included', { methods: ['countSourcePages'], timeout: 60000 }, async (raw, backend) => {
    const errors: Refusal[] = [];
    const engine = strict(raw, errors);
    await sources(engine, backend);
    const counts: Record<string, number> = {};
    for (const id of SOURCES) {
      counts[id] = await engine.countSourcePages(id, { includeDeleted: true });
      if (backend === 'rust') continue;
      // The old count at the caps doctor used (40 for five sources) and below the count: the LIMIT caps nothing.
      for (const cap of [40, 1]) {
        const [row] = await raw.executeRaw<{ n: string }>(OLD_COUNT, [id, cap]);
        expect({ id, cap, old: Number(row?.n ?? 0) }).toEqual({ id, cap, old: counts[id]! });
      }
    }
    expect(counts).toEqual({ zeta: 0, filled: 2, alpha: 0, ghost: 1, mid: 0 });
    expect(errors.map(e => e.at)).toEqual([]);
    return counts;
  });

  parityTest('doctor counts a source whose only page is soft-deleted as populated', { methods: ['listSourceRoutingRows', 'countSourcePages'], timeout: 60000 }, async (raw, backend) => {
    const errors: Refusal[] = [];
    const engine = strict(raw, errors);
    await sources(engine, backend);
    for (const id of ['zeta', 'alpha', 'mid']) await page(engine, id, `notes/${id}`);
    const result = await routing(engine);
    expect(result).toEqual({ name: 'source_routing_health', status: 'ok', message: 'Multi-source brain (5 non-default source(s)); all populated' });
    expect(errors.map(e => e.at)).toEqual([]);
    return result;
  });
});

// Carry alone: all three cases are compared. A source list or page count that starts refusing on Rust again fails a case.
test('the Rust arm compares all three source-routing cases', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-source-routing.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 3, refused: 0, diverged: 0 });
});
