/**
 * #13259: a claim the user corrected (`remember` with `replaces`) is not saved again when the note it came from is read
 * again, while everything else the note says is, and the user can always go back to the old claim on purpose. Forgotten and
 * purged claims: managed-facts-withdrawn-skip-6506.test.ts.
 *
 * A stub model; runs on PGLite, and on Postgres when DATABASE_URL is set (testBackends).
 */
import { describe, expect, test } from 'bun:test';
import { ALICE, BOB, noteFactsBrain, type NoteFactsBrain } from './helpers/note-facts-brain.ts';
import { testBackends } from './helpers/test-backends.ts';

const MARCH = 'meetings/2026-03-02-example', JUNE = 'meetings/2026-06-08-example';
const OLD = 'Alice Example is the finance lead at Acme Example', NEW = 'Alice Example is the operations lead at Acme Example';
const NEWER = 'Alice Example is the managing director at Acme Example', HOME = 'Alice Example lives in Porto', MOVED = 'Alice Example lives in Braga';
const TRIP = 'Alice Example travels to Lisbon every month';
const LATER = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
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
    expect(read).toMatchObject({ inserted: 1, duplicate: 0, withdrawn_skipped: 1 });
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
    await b.note(MARCH, `${OLD}. From next month she is again.`, [{ fact: OLD, valid_from: LATER }]);
    expect(await b.recalled()).toEqual([OLD, NEW].sort());
  });

  brain('a figure that changed is a new claim, and the corrected one stays out when it is read without its person', async b => {
    const down = 'Alice Example reported a quarterly return of -10%', up = 'Alice Example reported a quarterly return of 10%';
    await b.note(MARCH, `${down}.`, [down]);
    await b.remember('Alice Example reported break-even results', { replaces: down });
    await b.note(MARCH, `${down}. ${TRIP}.`, [{ fact: down, entity: null }, TRIP]);
    expect(await b.engine.executeRaw('SELECT 1 FROM facts WHERE fact=$1 AND expired_at IS NULL', [down])).toEqual([]);
    await b.note(MARCH, `${up}. ${TRIP}.`, [up, TRIP]);
    expect(await b.recalled()).toEqual([up, 'Alice Example reported break-even results', TRIP].sort());
    // The other figure being active does not bring the corrected one back.
    await b.note(MARCH, `${down}. ${TRIP}. Closing line.`, [down, TRIP], { visibility: 'world' });
    expect(await b.engine.executeRaw('SELECT 1 FROM facts WHERE fact=$1 AND expired_at IS NULL', [down])).toEqual([]);
  });

  brain('the correction holds again once another copy of the old claim ran out', async b => {
    await corrected(b);
    await b.note(JUNE, `${OLD}.`, [OLD]);
    await b.lapse(OLD);
    await reread(b);
    expect(await b.recalled()).toEqual([NEW, TRIP]);
  });

  brain('a later note by itself can state the old claim', async b => {
    await corrected(b);
    expect(await b.note(JUNE, `${OLD}.`, [OLD])).toMatchObject({ inserted: 1 });
    expect(await b.recalled()).toEqual([OLD, NEW].sort());
  });

  brain('one rule for every length: the old words added to a note over the reading limit stay out, also after an unrelated line', async b => {
    const long = `${OLD}.\n\n${'The committee went through the figures of the quarter once more. '.repeat(200)}`;
    await b.note(MARCH, long, [OLD]);
    await b.remember(NEW, { replaces: OLD });
    const again = await b.append(MARCH, `Update. ${OLD} again. ${TRIP}.`, [OLD, TRIP]);
    expect(again).toMatchObject({ inserted: 1 });
    expect(again.withdrawn_skipped).toBe(1);
    await b.append(MARCH, 'An unrelated line.', [OLD]);
    expect(await b.recalled()).toEqual([NEW, TRIP]);
    await b.append(MARCH, `From next month: ${OLD}.`, [{ fact: OLD, valid_from: LATER }]);
    expect(await b.recalled()).toEqual([OLD, NEW, TRIP].sort());
  });

  brain('an active copy for someone else to read, or from another speaker, does not cancel the correction', async b => {
    await corrected(b);
    await b.note(JUNE, `${OLD}.`, [{ fact: OLD, attributed_to: BOB }], { visibility: 'world' });
    expect(await b.recalled()).toEqual([OLD, NEW].sort());
    const read = await reread(b);
    expect(read.withdrawn_skipped).toBe(1);
    expect(await b.recalled()).toEqual([OLD, NEW, TRIP].sort());
  });

  brain('a correction holds for a claim and a correction that were both saved without a person', async b => {
    await b.note(MARCH, `${HOME}.`, [{ fact: HOME, entity: null }]);
    await b.correctedRow(HOME, MOVED);
    await b.note(MARCH, `${HOME}. ${TRIP}.`, [HOME, TRIP]);
    expect(await b.recalled()).toEqual([TRIP]);
  });

  brain('a figure that was corrected to its opposite in two steps stays out when its note is read for everyone', async b => {
    const down = 'Alice Example reported a quarterly return of -10%', flat = 'Alice Example reported break-even results', up = 'Alice Example reported a quarterly return of 10%';
    await b.note(MARCH, `${down}.`, [down]);
    await b.remember(flat, { replaces: down });
    await b.remember(up, { replaces: flat });
    expect(await b.recalled()).toEqual([up]);
    const read = await b.note(MARCH, `${down}. ${TRIP}.`, [down, TRIP], { visibility: 'world' });
    expect(read.withdrawn_skipped).toBe(1);
    expect(await b.recalled()).toEqual([up, TRIP].sort());
  });

  brain('a figure written with a spaced minus sign that loses the sign is a new claim', async b => {
    const down = 'Alice Example reported a quarterly return of - 10%', flat = 'Alice Example reported break-even results', up = 'Alice Example reported a quarterly return of 10%';
    await b.note(MARCH, `${down}.`, [down]);
    await b.remember(flat, { replaces: down });
    await b.note(MARCH, `${up}.`, [up]);
    expect(await b.recalled()).toEqual([up, flat].sort());
    const read = await b.note(MARCH, `${down}. ${TRIP}.`, [down, TRIP], { visibility: 'world' });
    expect(read.withdrawn_skipped).toBe(1);
  });
});
