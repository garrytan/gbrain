/**
 * A deleted page over 1 MiB comes back from its kept copy without search rows: the restore builds them before it commits. The sweep
 * that follows other writes deletes rows of a body generation that isn't live yet, so one that runs in between took them, and
 * the page was sealed as complete all the same. Search then never found it again.
 *
 * Protects: a restored page is found by search, whatever ran while it was being restored; and the rows of a dropped write still go
 * at once while another write of the page is open (a fact purge relies on it). Seams: the fault point after the rows are staged, and two prepared writes.
 */
import { afterEach, expect, test } from 'bun:test';
import { parseMarkdown } from '../src/core/markdown.ts';
import { readPageBodyPolicy } from '../src/core/page-body/limits.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { stageSegmentedImport } from '../src/core/persistence/segmented-apply.ts';
import { keptBrain, note, PAGE, type KeptBrain } from './helpers/kept-brain.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';

afterEach(() => installFaultHook(undefined));
const LONG = Array.from({ length: 15_000 }, (_, i) => `Line harbor${i}: the quick brown fox jumps over the lazy dog, again and again and again.`).join('\n\n');
/** Saving a page this long can take longer than the default wait on a busy machine. */
const longBrain = (backend: TestBackend, run: (at: KeptBrain) => Promise<void>) => keptBrain(backend, true, async at => { at.ctx.writeWaitMs = 60_000; await run(at); });

for (const backend of testBackends()) test(`a long page that comes back from its copy is found by search (${backend})`, () => longBrain(backend, async at => {
  const rows = async () => (await at.engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM content_chunks c JOIN pages p ON p.id = c.page_id WHERE p.source_id = 'default' AND p.slug = $1", [PAGE]))[0]!.n;
  await at.put(PAGE, note(LONG));
  const before = await rows();
  await at.remove(PAGE);
  await at.night();
  const [kept] = await at.copies(PAGE);
  let swept = 0;
  installFaultHook(async point => { if (point === 'segmented:chunks_staged') { swept++; await at.engine.sweepSegments({}); } });
  await at.cli('kept', 'restore', String(kept!.id));
  expect(swept).toBeGreaterThan(0);
  expect(before).toBeGreaterThan(0);
  expect(await rows()).toBe(before);
}), 180_000);

for (const backend of testBackends()) test(`the rows of a dropped write go while another write of the page is open (${backend})`, () => longBrain(backend, async at => {
  await at.put(PAGE, note(LONG));
  const id = await at.id(PAGE);
  const rows = async () => (await at.engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM content_chunks WHERE page_id = $1 AND chunk_text LIKE '%zorblax%'", [id]))[0]!.n;
  await at.raw(async () => {
    const prepare = async (line: string) => {
      const { title, type, compiled_truth, timeline, frontmatter, tags } = parseMarkdown(note(`${LONG}\n\n${line}`), `${PAGE}.md`);
      const staged = await stageSegmentedImport(at.engine, { slug: PAGE, sourceId: 'default', existing: await at.engine.getPage(PAGE, { sourceId: 'default' }), page: { title, type, compiled_truth, timeline, frontmatter, tags },
        policy: await readPageBodyPolicy(at.engine), chunking: { quarantined: false, corpusGeneration: null, tier: 'none' }, baseRevision: null });
      return staged.prepared.stagingId;
    };
    const dropped = await prepare('The zorblax line.');
    await prepare('Another line.');
    expect(await rows()).toBeGreaterThan(0);
    await at.engine.setBodyStagingState(dropped, 'aborted');
    await at.engine.sweepSegments({ pageId: id });
    expect(await rows()).toBe(0);
  });
}), 180_000);
