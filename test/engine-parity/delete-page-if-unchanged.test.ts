/**
 * BrainEngine parity: `deletePage(slug, { sourceId, ifUnchanged })`, the guarded delete that setup verify's unmanaged probe
 * cleanup uses (src/core/bootstrap/verify.ts): the probe page goes only while it still holds the revision (or, for a row
 * that has none yet, the content hash) that verify read; a page that changed since stays, and verify re-reads to tell.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite always; Postgres with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1) an
 *    unchanged page is deleted, and a page that changed is left in place and nothing throws, whichever way it changed:
 *    the revision no longer matches (a real edit moves the revision and the content hash together), or the revision
 *    given is null (a stored page always has a revision, so a null never matches it, and the content hash alone never
 *    deletes a page that has one). The revision is the guard: a matching revision deletes the page whatever content hash
 *    came with it. Another source's page of the same slug is never touched.
 *  - Regression: a guarded delete that ignores the revision, or that deletes on a content hash alone, would remove a page
 *    a person edited after verify wrote its probe (verify's own re-read would then report "preserved" wrongly or not at
 *    all); the Rust engine implements the guard in rust/crates/gbrain-store/src/pages.rs `delete_page_if_unchanged`, so an
 *    arm that answered differently would change what setup verify deletes.
 *  - Why existing coverage misses it: page-purge-reads.test.ts pins the stale-revision, null-revision, other-source and
 *    matching cases on a page nobody edited; none edits the page, so the content-hash half of "changed" is untested on
 *    the arms, and the legacy row with no revision (SQL arms only, a Rust store never has one) is not tested at all.
 *  - Seam: BrainEngine.putPage, readPageSnapshot and deletePage, the three members verify calls.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import type { BrainEngine } from '../../src/core/engine.ts';

const { parityTest } = parityArms(testBackends());

const SRC = 'default';
const note = (title: string, body: string) => ({ type: 'note' as const, title, compiled_truth: body, frontmatter: {} });

const read = (engine: BrainEngine, slug: string, sourceId = SRC) => engine.readPageSnapshot(slug, { sourceId, includeDeleted: true });
const present = async (engine: BrainEngine, slug: string, sourceId = SRC) => (await read(engine, slug, sourceId)) !== null;

describe('deletePage with ifUnchanged', () => {
  parityTest('an unchanged page is deleted, and a repeat on the gone page is quiet', {
    methods: ['putPage', 'readPageSnapshot', 'deletePage'],
  }, async engine => {
    await engine.putPage('notes/probe', note('Probe', 'The probe page.'));
    const snapshot = (await read(engine, 'notes/probe'))!;
    const guard = { revision: snapshot.revision, contentHash: snapshot.page.content_hash ?? null };
    const before = await present(engine, 'notes/probe');
    await engine.deletePage('notes/probe', { sourceId: SRC, ifUnchanged: guard });
    const after = await present(engine, 'notes/probe');
    await engine.deletePage('notes/probe', { sourceId: SRC, ifUnchanged: guard });
    const out = { before, after, repeatQuiet: true };
    expect(out).toEqual({ before: true, after: false, repeatQuiet: true });
    return out;
  });

  parityTest('a page edited after it was read stays: its revision and content hash both moved', {
    methods: ['putPage', 'readPageSnapshot', 'deletePage'],
  }, async engine => {
    await engine.putPage('notes/probe', note('Probe', 'The probe page.'));
    const read1 = (await read(engine, 'notes/probe'))!;
    const stale = { revision: read1.revision, contentHash: read1.page.content_hash ?? null };
    await engine.putPage('notes/probe', note('Probe', 'A person edited the probe page.'));
    const read2 = (await read(engine, 'notes/probe'))!;
    const moved = { revision: read2.revision !== read1.revision, contentHash: (read2.page.content_hash ?? null) !== stale.contentHash };
    await engine.deletePage('notes/probe', { sourceId: SRC, ifUnchanged: stale });
    const afterStale = await present(engine, 'notes/probe');
    const keptText = (await read(engine, 'notes/probe'))?.page.compiled_truth ?? null;
    // What the page holds now still deletes it.
    await engine.deletePage('notes/probe', { sourceId: SRC, ifUnchanged: { revision: read2.revision, contentHash: read2.page.content_hash ?? null } });
    const afterCurrent = await present(engine, 'notes/probe');
    const out = { moved, afterStale, keptText, afterCurrent };
    expect(out).toEqual({ moved: { revision: true, contentHash: true }, afterStale: true, keptText: 'A person edited the probe page.', afterCurrent: false });
    return out;
  });

  parityTest('a content hash alone never deletes a page that has a revision; a matching revision deletes whatever hash came with it', {
    methods: ['putPage', 'readPageSnapshot', 'deletePage'],
  }, async engine => {
    await engine.putPage('notes/probe', note('Probe', 'The probe page.'));
    const snapshot = (await read(engine, 'notes/probe'))!;
    const hash = snapshot.page.content_hash ?? null;
    // No revision, the hash the page holds: a stored page always has a revision, so nothing matches.
    await engine.deletePage('notes/probe', { sourceId: SRC, ifUnchanged: { revision: null, contentHash: hash } });
    const afterNullRevisionSameHash = await present(engine, 'notes/probe');
    // No revision and a hash it does not hold: still nothing.
    await engine.deletePage('notes/probe', { sourceId: SRC, ifUnchanged: { revision: null, contentHash: 'sha256:not-the-hash' } });
    const afterNullRevisionOtherHash = await present(engine, 'notes/probe');
    // A revision it does not hold, with the hash it does: the revision decides, so it stays.
    await engine.deletePage('notes/probe', { sourceId: SRC, ifUnchanged: { revision: 'not-the-revision', contentHash: hash } });
    const afterStaleRevisionSameHash = await present(engine, 'notes/probe');
    // The revision it holds, with a hash it does not: the revision decides, so it goes.
    await engine.deletePage('notes/probe', { sourceId: SRC, ifUnchanged: { revision: snapshot.revision, contentHash: 'sha256:not-the-hash' } });
    const afterMatchingRevisionOtherHash = await present(engine, 'notes/probe');
    const out = { afterNullRevisionSameHash, afterNullRevisionOtherHash, afterStaleRevisionSameHash, afterMatchingRevisionOtherHash };
    expect(out).toEqual({ afterNullRevisionSameHash: true, afterNullRevisionOtherHash: true, afterStaleRevisionSameHash: true, afterMatchingRevisionOtherHash: false });
    return out;
  });

  parityTest('a null content hash is read like any other: the guard still goes by the revision', {
    methods: ['putPage', 'readPageSnapshot', 'deletePage'],
  }, async engine => {
    await engine.putPage('notes/probe', note('Probe', 'The probe page.'));
    const snapshot = (await read(engine, 'notes/probe'))!;
    await engine.deletePage('notes/probe', { sourceId: SRC, ifUnchanged: { revision: 'not-the-revision', contentHash: null } });
    const afterStale = await present(engine, 'notes/probe');
    await engine.deletePage('notes/probe', { sourceId: SRC, ifUnchanged: { revision: snapshot.revision, contentHash: null } });
    const afterMatch = await present(engine, 'notes/probe');
    const out = { afterStale, afterMatch };
    expect(out).toEqual({ afterStale: true, afterMatch: false });
    return out;
  });

  parityTest('a guard read in another source never deletes the same slug here, and the other source keeps its own page', {
    methods: ['putPage', 'readPageSnapshot', 'deletePage'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'other');
    await engine.putPage('notes/probe', note('Probe', 'The probe page.'));
    const snapshot = (await read(engine, 'notes/probe'))!;
    const guard = { revision: snapshot.revision, contentHash: snapshot.page.content_hash ?? null };
    await engine.deletePage('notes/probe', { sourceId: 'other', ifUnchanged: guard });
    const afterOtherSource = await present(engine, 'notes/probe');
    await engine.deletePage('notes/probe', { sourceId: SRC, ifUnchanged: guard });
    const afterOwnSource = await present(engine, 'notes/probe');
    const out = { afterOtherSource, afterOwnSource, otherSourceHasNoPage: !(await present(engine, 'notes/probe', 'other')) };
    expect(out).toEqual({ afterOtherSource: true, afterOwnSource: false, otherSourceHasNoPage: true });
    return out;
  });
});

/**
 * The legacy row: a brain upgraded from before knowledge revisions can hold a page whose revision is still null (the
 * column becomes NOT NULL only while the table is empty). The SQL engines then match it on the content hash; a Rust store
 * never has such a row (its `delete_page_if_unchanged` documents that a null revision matches nothing), so this case
 * runs on PGLite only and is not a parity case.
 */
describe('deletePage with ifUnchanged on a legacy page with no revision (PGLite)', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 60_000);
  afterAll(async () => { await engine.disconnect(); });

  test('the content hash read decides: the same hash deletes it, another hash leaves it', async () => {
    await engine.executeRaw('ALTER TABLE pages ALTER COLUMN knowledge_revision DROP NOT NULL');
    await engine.putPage('notes/probe', note('Probe', 'The probe page.'));
    // As the doctor revision-backfill tests do: a trigger would otherwise queue a projection job for the null revision.
    await engine.executeRaw('ALTER TABLE pages DISABLE TRIGGER USER');
    await engine.executeRaw(`UPDATE pages SET knowledge_revision = NULL WHERE slug = 'notes/probe'`);
    await engine.executeRaw('ALTER TABLE pages ENABLE TRIGGER USER');
    const hash = (await read(engine, 'notes/probe'))!.page.content_hash ?? null;
    expect(hash).not.toBeNull();
    await engine.deletePage('notes/probe', { sourceId: SRC, ifUnchanged: { revision: null, contentHash: 'sha256:not-the-hash' } });
    expect(await present(engine, 'notes/probe')).toBe(true);
    await engine.deletePage('notes/probe', { sourceId: SRC, ifUnchanged: { revision: 'not-the-revision', contentHash: hash } });
    expect(await present(engine, 'notes/probe')).toBe(true);
    await engine.deletePage('notes/probe', { sourceId: SRC, ifUnchanged: { revision: null, contentHash: hash } });
    expect(await present(engine, 'notes/probe')).toBe(false);
  }, 60_000);
});
