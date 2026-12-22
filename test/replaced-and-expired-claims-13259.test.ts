/**
 * #13259: automatic extraction met two settled claims wrongly.
 *
 * 1. Protects: a claim the user corrected (`remember` with `replaces`) is not saved again when the note it came from is
 *    read again, while everything else the note says is, and the user can always go back to the old claim on purpose; and
 *    a claim whose note went with the automatic purge refuses alone, by name, instead of taking every other fact about the
 *    same person with it.
 * 2. Fails when: the correction is not looked up, the lookup drops a claim another note states, or one tombstone refuses
 *    the group.
 * 3. test/managed-facts-withdrawn-skip-6506.test.ts covers forgotten claims and claims the owner purged.
 * 4. Seams: a stub model; time is moved by editing `deleted_at` (test/helpers/note-facts-brain.ts).
 *
 * Runs on PGLite; also on Postgres when DATABASE_URL is set (testBackends).
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { ALICE, BOB, noteFactsBrain, type NoteFactsBrain } from './helpers/note-facts-brain.ts';
import { testBackends } from './helpers/test-backends.ts';

const MARCH = 'meetings/2026-03-02-example', JUNE = 'meetings/2026-06-08-example';
const OLD = 'Alice Example is the finance lead at Acme Example', NEW = 'Alice Example is the operations lead at Acme Example';
const NEWER = 'Alice Example is the managing director at Acme Example', HOME = 'Alice Example lives in Porto', MOVED = 'Alice Example lives in Braga';
const TRIP = 'Alice Example travels to Lisbon every month';
const LATER = '2027-03-01';
const replaced = (claim = OLD) => ({ entity_slug: ALICE, claim, reason: 'claim_replaced' });
const purged = (claim = OLD) => ({ entity_slug: ALICE, claim, reason: 'purged_content' });
/** The March note is read and the user corrects its claim. */
async function corrected(b: NoteFactsBrain): Promise<void> {
  await b.note(MARCH, `${OLD}.`, [OLD]);
  await b.remember(NEW, { replaces: OLD });
  expect(await b.recalled()).toEqual([NEW]);
}
const reread = (b: NoteFactsBrain, said: Parameters<NoteFactsBrain['note']>[2] = [OLD, TRIP]) => b.note(MARCH, `${OLD}. ${TRIP}.`, said);

for (const backend of testBackends()) for (const shape of ['managed', 'classic'] as const) describe(`${backend}, ${shape}`, () => {
  const brain = (name: string, run: (b: NoteFactsBrain) => Promise<void>) => test(name, () => noteFactsBrain(shape, backend, run), 120_000);

  brain('a claim the user replaced stays replaced when its note is edited, and the new line is saved', async b => {
    await corrected(b);
    const read = await reread(b);
    expect(await b.recalled()).toEqual([NEW, TRIP]);
    expect(read).toMatchObject({ inserted: 1, duplicate: 0, withdrawn_skipped: 1, skipped_claims: [replaced()] });
  });

  brain('the correction holds at any visibility, for the end of a chain of corrections, and for a claim first saved without its person', async b => {
    await corrected(b);
    await b.remember(NEWER, { replaces: NEW });
    await b.note(MARCH, `${OLD}. ${NEW}. ${TRIP}.`, [OLD, TRIP], { visibility: 'world' });
    expect(await b.recalled()).toEqual([TRIP, NEWER].sort());
    await b.note(JUNE, `${HOME}.`, [{ fact: HOME, entity: null }]);
    await b.remember(MOVED, { replaces: HOME });
    await b.note(JUNE, `${HOME}. Again.`, [HOME]);
    expect(await b.recalled()).toEqual([TRIP, NEWER, MOVED].sort());
  });

  brain('the user can go back to the old claim, with and without naming the correction', async b => {
    await corrected(b);
    await b.remember(OLD);
    expect(await b.recalled()).toEqual([OLD, NEW].sort());
    expect(await reread(b)).toMatchObject({ inserted: 1, duplicate: 1 });
    expect(await b.recalled()).toEqual([OLD, NEW, TRIP].sort());
    await b.forget(OLD);
    await b.remember(NEWER, { replaces: NEW });
    await b.remember(NEW, { replaces: NEWER });
    expect(await b.recalled()).toEqual([NEW, TRIP]);
  });

  brain('a claim is saved again once its correction was forgotten or ran out', async b => {
    await corrected(b);
    await b.forget(NEW);
    await reread(b);
    expect(await b.recalled()).toEqual([OLD, TRIP]);
    await b.remember(NEWER, { replaces: OLD });
    await b.lapse(NEWER);
    await b.note(MARCH, `${OLD}. ${TRIP}. Closing line.`, [OLD, TRIP]);
    expect(await b.recalled()).toEqual([OLD, TRIP]);
  });

  brain('another note that states the old claim, the claim about someone else, and a later dated return to it are all saved', async b => {
    await corrected(b);
    await b.note(MARCH, `${OLD}. ${TRIP}. Bob too.`, [{ fact: OLD, entity: BOB }, OLD]);
    expect(await b.recalled(BOB)).toEqual([OLD]);
    expect(await b.recalled()).toEqual([NEW]);
    await b.note(MARCH, `${OLD}. From March 2027 she is again.`, [{ fact: OLD, valid_from: LATER }]);
    expect(await b.recalled()).toEqual([OLD, NEW].sort());
  });

  brain('a later note by itself can state the old claim', async b => {
    await corrected(b);
    expect(await b.note(JUNE, `${OLD}.`, [OLD])).toMatchObject({ inserted: 1 });
    expect(await b.recalled()).toEqual([OLD, NEW].sort());
  });

  brain('on a page over the reading limit, text added after the correction can state the old claim again', async b => {
    const long = `${OLD}.\n\n${'The committee went through the figures of the quarter once more. '.repeat(200)}`;
    await b.note(MARCH, long, [OLD]);
    await b.remember(NEW, { replaces: OLD });
    await b.append(MARCH, `Update. ${OLD} again.`, [OLD]);
    expect(await b.recalled()).toEqual([OLD, NEW].sort());
  });

  brain('a claim the automatic purge took refuses alone, by name, and the other facts are saved', async b => {
    await b.note(MARCH, `${OLD}.`, [OLD]);
    await b.expire(MARCH);
    expect(await b.recalled()).toEqual([]);
    // A database-only brain keeps no tombstone of its own for a purged note, so one is recorded the way the purge records it.
    if (shape === 'classic') await b.tombstone(OLD, null, 'retention purge');
    const read = await b.note(JUNE, `${OLD}. ${TRIP}.`, [OLD, TRIP]);
    expect(await b.recalled()).toEqual([TRIP]);
    expect(read).toMatchObject({ inserted: 1, duplicate: 0, withdrawn_skipped: 1, skipped_claims: [purged()] });
    expect(await b.note(JUNE, `${OLD}. ${TRIP}. ${HOME}.`, [OLD, TRIP, HOME])).toMatchObject({ inserted: 1, duplicate: 1, skipped_claims: [purged()] });
    expect(await b.recalled()).toEqual([HOME, TRIP].sort());
    // Nothing stored repeats the purged text.
    const receipts = JSON.stringify(await b.engine.executeRaw("SELECT intent,outcome FROM persistence_requests WHERE operation='extract_facts' AND outcome ? 'skipped_claims'"));
    expect(receipts).not.toContain(OLD);
  });

  brain('the facts job of a page write leaves out a corrected claim and a purged one, and saves the rest', async b => {
    expect(await b.written(MARCH, `${OLD}. ${HOME}.`, [OLD, HOME])).toMatchObject({ inserted: 2 });
    await b.remember(NEW, { replaces: OLD });
    await b.tombstone(HOME, null, 'retention purge');
    await b.forget(HOME);
    expect(await b.written(MARCH, `${OLD}. ${HOME}. ${TRIP}.`, [OLD, HOME, TRIP])).toMatchObject({ inserted: 1,
      skipped_claims: [replaced(), { entity_slug: ALICE, reason: 'purged_content' }] });
    expect(await b.recalled()).toEqual([NEW, TRIP]);
  });

  brain('a claim that a person purged as well as the automatic purge still stays out', async b => {
    await b.tombstone(OLD, null, 'retention purge');
    await b.tombstone(OLD, randomUUID(), 'purge', 'world');
    await b.note(JUNE, `${OLD}. ${TRIP}.`, [OLD, TRIP]);
    expect(await b.recalled()).toEqual([TRIP]);
  });

  if (shape === 'managed') brain('a claim a person purged still refuses the whole group', async b => {
    await b.tombstone(OLD, randomUUID(), 'purge');
    await expect(b.note(JUNE, `${OLD}. ${TRIP}.`, [OLD, TRIP])).rejects.toThrow(/purged/);
    expect(await b.recalled()).toEqual([]);
  });

  if (shape === 'managed') brain('a purge that lands while the group is being saved leaves out its claim only', async b => {
    const read = await b.purgedWhileSaving(OLD, () => b.note(JUNE, `${OLD}. ${TRIP}.`, [OLD, TRIP]));
    expect(await b.recalled()).toEqual([TRIP]);
    expect(read).toMatchObject({ inserted: 1, skipped_claims: [purged()] });
  });
});
