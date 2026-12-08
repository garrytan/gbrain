/**
 * BrainEngine parity — the reads that find one slug in several sources list (or pick from) those sources in byte
 * order on every engine and locale.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: for a slug held in several sources, these return the sources in byte order of source id on every engine
 *    arm (PGLite always; Postgres with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1), as PGLite and the Rust
 *    store sort: `gbrain access who-can-read` (whoCanRead), the trust page-ref ambiguity error (resolvePageRef), `gbrain
 *    quarantine clear`'s "exists in N sources" error, `extract-conversation-facts --grammar`'s ambiguity error, the
 *    guest-promotion ambiguity error (promoteGuestNote), the scoped get_links miss hint, explain-target's probe rows
 *    (probeTarget), the relational chain anchors (resolveChainAnchors), and readPageSnapshot's pick when the preferred
 *    source does not hold the slug (the lowest source id).
 *  - Regression: an en_US Postgres sorted source ids by its locale, which skips `-` (`a0, ab, a-z` instead of `a-z, a0,
 *    ab`), so these errors, hints and picks named another order or another source than on PGLite and Rust brains.
 *  - Why existing coverage misses it: the tests for these paths hold a slug in one or two sources whose ids sort the
 *    same in every locale, and CI's Postgres runs in C.UTF-8. Every case here uses ids that differ by byte and by
 *    en_US; run it against an en_US Postgres to see it fail.
 *  - Seam: the CLI cases stub process.exit and capture console.error; the link-hint case captures the logger. Source
 *    rows come from the createSource fixture and guest-source rows from the typed upsertGuestSource, written after
 *    the pages.
 */
import { spyOn } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { createSource, parityArms } from './harness.ts';
import { isCapabilityRefusal } from './arm-capabilities.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { byteOrder } from '../helpers/byte-order.ts';

const { parityTest } = parityArms(testBackends());

/** Source ids (lower case, digits and `-` only): en_US sorts them `a0, ab, a-z`; bytes put `a-z` first. */
const MIXED_SOURCES = ['ab', 'a0', 'a-z'];
const BYTE_SOURCES = byteOrder(MIXED_SOURCES);
const SLUG = 'notes/shared';

function ctxFor(engine: BrainEngine, over: Partial<OperationContext> = {}): OperationContext {
  return { engine, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId: 'default',
    logger: { info() {}, warn() {}, error() {} }, ...over } as unknown as OperationContext;
}

async function seed(engine: BrainEngine, backend: Parameters<typeof createSource>[1], slug = SLUG, body = `${slug} body`) {
  for (const id of MIXED_SOURCES) {
    await createSource(engine, backend, id);
    await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: body, timeline: '' }, { sourceId: id });
  }
}

/** The error `run` throws; a raw_sql capability refusal (the Rust arm) propagates so the harness counts it. */
const errorOf = async (run: () => Promise<unknown>) => {
  try { await run(); } catch (e) { if (isCapabilityRefusal(e, 'raw_sql')) throw e; return e as Error; }
  throw new Error('expected a refusal');
};

/** Runs a CLI command with process.exit stubbed (it throws) and console.error captured. */
async function cli(run: () => Promise<void>): Promise<string> {
  const err: string[] = [];
  const exit = spyOn(process, 'exit').mockImplementation(((n: number) => { throw new Error(`__exit_${n}__`); }) as never);
  const error = spyOn(console, 'error').mockImplementation((...a: unknown[]) => { err.push(a.join(' ')); });
  try {
    await run().catch((e: Error) => { if (isCapabilityRefusal(e, 'raw_sql')) throw e; err.push(e.message); });
  } finally {
    exit.mockRestore();
    error.mockRestore();
  }
  return err.join('\n');
}

/** The source ids in `text`, in the order they appear. */
const named = (text: string) => MIXED_SOURCES.filter(id => text.includes(id)).sort((a, b) => text.indexOf(`${a}`) - text.indexOf(`${b}`));
