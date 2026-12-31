/**
 * Private pages that are deleted or restored on the rust-next engine, whose files are in a Git folder that the old brain only reads, with a made-up brain.
 *
 * 1. Protects: `engine back` takes both back. A page whose file was removed from Git and that was restored on the engine is live in the old brain, for its
 *    owner, also after a full sync. One that was deleted on the engine, and whose file is still in Git, is deleted, and its owner is told which file to remove.
 * 2. Fails when: `engine back` stops at one of them, or says nothing about a file that a full sync would make a live page of.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path. The old brain is PGLite, or Postgres with GBRAIN_TEST_COPY_DATABASE_URL. PGLite
 *    writes into the folder itself, so there the file goes with the page.
 * 4. No production seam: the commands and the agents' servers run as their own processes.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { AskedBrain } from './asked-brain.ts';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN, ONLY_READS = Boolean(process.env.GBRAIN_TEST_COPY_DATABASE_URL);
const WHATS = ['restored', 'deleted', 'open'] as const;
const slugOf = (what: string) => `harbour/${what}`, word = (what: string) => `quill${what}`;

describe.skipIf(!PROGRAM)('private pages deleted and restored on the Rust engine, in a folder that the old brain only reads', () => {
  let b: AskedBrain;
  const hears = async () => ({ member: await b.hears('bob', WHATS.map(word), WHATS.map(slugOf), ['harbour']), owner: await b.hears('alice', WHATS.map(word), WHATS.map(slugOf), ['harbour']) });
  const remove = async (what: string) => { b.git('rm', '-q', `${slugOf(what)}.md`); b.git('commit', '-qm', 'gone'); await b.sync(); };

  beforeAll(async () => {
    b = new AskedBrain();
    await b.start(() => { for (const what of WHATS) b.page(slugOf(what), ['type: note', ...(what === 'open' ? [] : ['visibility: private'])], `The harbour says ${word(what)}.`); });
  }, 240_000);
  afterAll(() => b.end());

  test('both come back, and a file that is left in Git is named', async () => {
    await remove('restored');
    expect(await hears()).toEqual({ member: [word('open')], owner: [word('deleted'), word('open')] });
    await b.ok(['engine', 'move', '--to', b.dir]);
    await b.ok(['restore', slugOf('restored'), '--source', 'desk']);
    await b.ok(['delete', slugOf('deleted'), '--source', 'desk', '--force']);
    const there = { member: [word('open')], owner: [word('restored'), word('open')] };
    expect(await hears()).toEqual(there);

    const said = await b.ok(['engine', 'back']);
    expect(await hears()).toEqual(there);
    if (ONLY_READS) {
      expect(said).toContain('desk/harbour/deleted: it is deleted, but its file harbour/deleted.md is still in the Git repository of desk');
      await remove('deleted');
    } else expect(said).not.toContain('is still in the Git repository');
    await b.sync('--full');
    expect(await hears()).toEqual(there);
  }, 600_000);
});
