/**
 * Engine parity for the page database-only checks a managed write prepares with: `isMirrorOnlyPage`
 * (persistence/mirror-read-only.ts), `isUnboundSourcePage` (persistence/unbound-source.ts) and `pageOwnsNoFile`
 * (persistence/page-prepare.ts), which read the page's `database_only_reason` through the typed member
 * `readPageDatabaseOnlyReason` (engine-sql/write-guards.ts; rust/crates/gbrain-store/src/write_guards.rs on Rust).
 *
 * Fail-first: on rust-engine/row61-managed-prepare 7b6eff52b7 the Rust arm refuses `engine_capability_missing`
 * (raw_sql): both checks read the marker with an `executeRaw` statement, which the Rust engine refuses. rust-engine/main
 * already had the typed checks; there the pin is new coverage of the true answers.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: (1) `isMirrorOnlyPage` is true only for a page whose marker is `mirror_read_only`, `isUnboundSourcePage`
 *    only for `unbound_source`, live or a tombstone; a plain file-backed page, a page with no file and no marker, an
 *    unknown marker and a missing slug answer false; the same slug in another source answers for that source only;
 *    (2) `pageOwnsNoFile` is true for a page with no recorded file and a mirror, unbound or origin-twin marker, and false
 *    for a file-backed page, a page with no marker and a missing page; (3) inside a transaction the checks read that
 *    transaction's own marker, and a rolled-back marker is never seen; (4) the checks make no raw read: an engine whose
 *    `executeRaw` throws answers the same.
 *  - Regression: both checks were raw SQL, so on Rust a managed write stopped at preparation (conflict row 64).
 *  - Why existing coverage misses it: page-mutation-reads covers one revert whose page has no marker (the false answer);
 *    the true answers were reached only through PGLite and Postgres tests.
 *  - Seams: none. Markers are set with the typed `detachPageOrigin`; real engines.
 */
import { describe, expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { isMirrorOnlyPage } from '../../src/core/persistence/mirror-read-only.ts';
import { isUnboundSourcePage } from '../../src/core/persistence/unbound-source.ts';
import { pageOwnsNoFile } from '../../src/core/persistence/page-prepare.ts';
import type { SqlEngine } from '../../src/core/persistence/model.ts';

const { parityTest } = parityArms(testBackends());

const note = (engine: BrainEngine, sourceId: string, slug: string, sourcePath?: string) =>
  engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `The body of ${slug}.`, timeline: '', frontmatter: {},
    ...(sourcePath ? { source_path: sourcePath } : {}) }, { sourceId });

/** The engine with `executeRaw` refused; every other member is the engine's own, bound to it. */
function noRawReads(engine: BrainEngine): BrainEngine {
  return new Proxy(engine, {
    get(target, prop) {
      if (prop === 'executeRaw') return () => { throw new Error('raw read made'); };
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

describe('the page database-only checks', () => {
  parityTest('the mirror, unbound and origin-twin markers, live and tombstoned, per source, in a transaction, with no raw read', {
    methods: ['readPageDatabaseOnlyReason', 'detachPageOrigin', 'putPage', 'softDeletePage', 'readPageSnapshot', 'transaction'],
    timeout: 120_000,
  }, async (engine, backend) => {
    await createSource(engine, backend, 'checks-a', {}, '/srv/brains/checks-a');
    await createSource(engine, backend, 'checks-b', {}, '/srv/brains/checks-b');
    const marked = async (slug: string, reason: string) =>
      engine.detachPageOrigin(Number((await note(engine, 'checks-a', slug, `${slug}.md`)).id), reason);
    await marked('notes/mirror', 'mirror_read_only');
    await marked('notes/unbound', 'unbound_source');
    await marked('notes/twin', 'origin_twin');
    await marked('notes/unknown', 'test_cleared_file');
    await marked('notes/mirror-gone', 'mirror_read_only');
    await engine.softDeletePage('notes/mirror-gone', { sourceId: 'checks-a' });
    await note(engine, 'checks-a', 'notes/plain', 'notes/plain.md');
    await note(engine, 'checks-a', 'notes/no-file');
    // A tombstone keeps its marker; pageOwnsNoFile answers false for it because a deleted page has no snapshot to judge.
    // The same slug as the mirror page, file-backed, in another source.
    await note(engine, 'checks-b', 'notes/mirror', 'notes/mirror.md');

    const slugs = ['notes/mirror', 'notes/unbound', 'notes/twin', 'notes/unknown', 'notes/mirror-gone', 'notes/plain', 'notes/no-file', 'notes/missing'];
    const checks = async (on: BrainEngine, sourceId: string, slug: string) => ({
      mirror: await isMirrorOnlyPage(on as unknown as SqlEngine, sourceId, slug),
      unbound: await isUnboundSourcePage(on as unknown as SqlEngine, sourceId, slug),
      ownsNoFile: await pageOwnsNoFile(on, sourceId, slug, await on.readPageSnapshot(slug, { sourceId })),
    });
    const answers: Record<string, unknown> = {};
    for (const slug of slugs) answers[slug] = await checks(engine, 'checks-a', slug);
    const otherSource = await checks(engine, 'checks-b', 'notes/mirror');
    const noRaw: Record<string, unknown> = {};
    for (const slug of slugs) noRaw[slug] = await checks(noRawReads(engine), 'checks-a', slug);

    // A transaction reads its own marker; a rolled-back marker is never seen.
    const inTx = await engine.transaction(async tx => {
      await tx.detachPageOrigin(Number((await tx.getPage('notes/no-file', { sourceId: 'checks-a' }))!.id), 'unbound_source');
      return { unbound: await isUnboundSourcePage(tx as unknown as SqlEngine, 'checks-a', 'notes/no-file') };
    });
    const rolledBack = await engine.transaction(async tx => {
      await tx.detachPageOrigin(Number((await tx.getPage('notes/plain', { sourceId: 'checks-a' }))!.id), 'mirror_read_only');
      if (!await isMirrorOnlyPage(tx as unknown as SqlEngine, 'checks-a', 'notes/plain')) throw new Error('own marker not seen');
      throw new Error('roll back');
    }).then(() => 'committed', (error: Error) => error.message);
    const afterTx = await isMirrorOnlyPage(engine as unknown as SqlEngine, 'checks-a', 'notes/plain');

    const out = { answers, otherSource, noRawSame: JSON.stringify(noRaw) === JSON.stringify(answers), inTx, rolledBack, afterTx };
    const no = { mirror: false, unbound: false, ownsNoFile: false };
    expect(out).toEqual({
      answers: {
        'notes/mirror': { mirror: true, unbound: false, ownsNoFile: true },
        'notes/unbound': { mirror: false, unbound: true, ownsNoFile: true },
        'notes/twin': { mirror: false, unbound: false, ownsNoFile: true },
        'notes/unknown': no,
        'notes/mirror-gone': { mirror: true, unbound: false, ownsNoFile: false },
        'notes/plain': no,
        'notes/no-file': no,
        'notes/missing': no,
      },
      otherSource: no,
      noRawSame: true,
      inTx: { unbound: true },
      rolledBack: 'roll back',
      afterTx: false,
    });
    return out;
  });
});
