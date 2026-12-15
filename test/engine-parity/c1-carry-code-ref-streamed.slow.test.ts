/**
 * C1 carry parity, slow lane: the doc-to-code savepoint of the streamed import (page-body/streamed-import.ts), which
 * a Markdown file over the single-string ceiling (PAGE_MAX_BYTES) takes when segmented storage is on. Companion of
 * test/engine-parity/c1-carry-code-ref-savepoint.test.ts (the importFromContent savepoint), with the same fixture.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the streamed import writes the `documents` / `documented_by` edges in a savepoint, as importFromContent
 *    does. When the code-edge statement refuses inside that savepoint (after one typed write there), the savepoint
 *    rolls back alone: the page commits, no code edge and no savepoint write stays, and the import reports success.
 *    With no injection the SQL arms write both edges.
 *  - Named limit: on Rust the streamed import refuses earlier, at segmented staging, with nothing stored. Merged tree:
 *    the raw sourceIncarnation read carry pinned is gone, so the refusal is the Rust engine's named page-body limit
 *    (rust-engine/errors.ts segmentedBodyRefusal, openBodyStaging, page_body). The test pins that refusal whole, so a
 *    Rust streamed import that starts to work makes it fail and must then match the SQL arms.
 *  - Seam: the proxy of c1-carry-code-ref-fixture.ts. Real engines, the real streamed import.
 *  - Slow: each arm imports a file of about 25 MiB twice.
 */
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { importFromFile } from '../../src/core/import-file.ts';
import { readPageBodyPolicy } from '../../src/core/page-body/limits.ts';
import { PAGE_MAX_BYTES } from '../../src/core/page-size-policy.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { CODE, fixture, refusingSavepoint } from './c1-carry-code-ref-fixture.ts';

const { arms, resetArm } = parityArms(testBackends());

/** The parts of a thrown error that pin it: code, reason, detail and message. */
function refusalOf(e: { code?: unknown; message?: string; reason?: unknown; detail?: unknown }) {
  return { code: e.code ?? null, reason: e.reason ?? null, detail: e.detail ?? null, message: e.message ?? String(e) };
}

const STAGING_REFUSED = {
  status: 'thrown',
  error: {
    code: 'engine_capability_missing', reason: 'page_body',
    detail: 'member=openBodyStaging (a page body over 1 MiB: guides/amberline-huge is 26214519 bytes, the limit is 1048576) capability=page_body outcome=none written=nothing',
    message: "This brain's engine does not support openBodyStaging (a page body over 1 MiB: guides/amberline-huge is 26214519 bytes, the limit is 1048576) yet (it needs the page_body capability), so nothing ran.",
  },
  stored: false,
  edges: [],
};

const HUGE = 'guides/amberline-huge';
const hugeLine = (i: number) => `- ${String(i).padStart(9, '0')} amberline journal line with enough text to fill a segment quickly\n`;
/** A Markdown file over the single-string ceiling (PAGE_MAX_BYTES), so a segmented import streams it. */
const HUGE_CONTENT = `---\ntype: guide\ntitle: Amberline huge\n---\n\nThe sync loop starts at src/core/sync.ts:42.\n\n`
  + Array.from({ length: Math.ceil((PAGE_MAX_BYTES + 1024 * 1024) / hugeLine(0).length) }, (_, i) => hugeLine(i)).join('');

/** One streamed import of the huge file: its result, the code edges, the savepoint's write, and the injection count. */
async function streamedImport(engine: BrainEngine, inject: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-c1-code-ref-'));
  try {
    const file = join(dir, 'huge.md');
    writeFileSync(file, HUGE_CONTENT);
    await engine.setConfig('pages.segmented_storage', 'on');
    const fired = { count: 0 };
    const target = inject ? refusingSavepoint(engine, HUGE, fired) : engine;
    const result = await importFromFile(target, file, `${HUGE}.md`, { noEmbed: true, bodyPolicy: await readPageBodyPolicy(engine) })
      .catch((e: { code?: unknown; message?: string }) => ({ status: 'thrown', error: refusalOf(e) }));
    const temporal = { status: 'all' as const };
    const page = await engine.getPage(HUGE, { sourceId: 'default' });
    const edges = [...await engine.getLinks(HUGE, { temporal }), ...await engine.getLinks(CODE, { temporal })]
      .map(l => `${l.from_slug}->${l.to_slug}:${l.link_type}`).sort();
    return { status: result.status, error: (result as { error?: unknown }).error ?? null, stored: page !== null, edges, fired: fired.count };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the streamed import (a page over the single-string ceiling) ends the same way when the code-edge savepoint refuses', async () => {
  const seen: Record<string, unknown> = {};
  for (const arm of arms()) {
    await resetArm(arm);
    await fixture(arm.engine);
    seen[arm.backend] = { injected: await streamedImport(arm.engine, true) };
    await resetArm(arm);
    await fixture(arm.engine);
    (seen[arm.backend] as Record<string, unknown>).plain = await streamedImport(arm.engine, false);
  }
  const hugeEdges = [`${CODE}->${HUGE}:documented_by`, `${HUGE}->${CODE}:documents`].sort();
  for (const [backend, got] of Object.entries(seen)) {
    expect({ backend, got }).toEqual({
      backend,
      got: backend === 'rust'
        // Named limit (a page over the single-string ceiling on Rust): segmented staging refuses a body over 1 MiB
        // (openBodyStaging, page_body), so the import refuses before the savepoint, with nothing stored.
        ? { injected: { ...STAGING_REFUSED, fired: 0 }, plain: { ...STAGING_REFUSED, fired: 0 } }
        : {
          injected: { status: 'imported', error: null, stored: true, edges: [], fired: 1 },
          plain: { status: 'imported', error: null, stored: true, edges: hugeEdges, fired: 0 },
        },
    });
  }
}, 600_000);
