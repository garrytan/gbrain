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
import { describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { Check } from '../src/commands/doctor.ts';
import { factsExtractionEntry } from '../src/commands/doctor/checks/knowledge-health.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { readLastKnown, writeLastKnown } from '../src/commands/doctor/last-known.ts';
import { __setChatTransportForTests, type ChatOpts, type ChatResult } from '../src/core/ai/gateway.ts';
import { runFactsBackstop } from '../src/core/facts/backstop.ts';
import { writeSingleFact } from '../src/core/facts/write-single.ts';
import { PAGE_EMBED_CAP_KEY } from '../src/core/page-embedding-budget.ts';
import { PAGE_DERIVATION_CAP_KEY } from '../src/core/page-spend.ts';
import { inspectManagedFactsBatchRefusals } from '../src/core/persistence/facts-maintenance.ts'; import { compactReceipt, compactWriteReceipts } from '../src/core/persistence/journal.ts'; import { runMaintenanceSweep } from '../src/core/sweep.ts'; import { toCorpusText } from '../src/core/transcripts/claude-code-jsonl.ts'; import { CORPUS_FAILURE_SUFFIX, corpusFileCompletion, corpusFileFinished, CORPUS_PROGRESS_SUFFIX, gcCorpusArtifacts, gcCorpusTurnFiles, listCorpusFailures } from '../src/core/context/corpus-segments.ts';
import { openAppendBrain } from './helpers/append-brain.ts'; import { spoolPath } from './helpers/corpus-spool.ts';
import { ALICE, BOB, noteFactsBrain, type NoteFactsBrain, type NoteRead } from './helpers/note-facts-brain.ts';
import { testBackends } from './helpers/test-backends.ts';

const MARCH = 'meetings/2026-03-02-example', JUNE = 'meetings/2026-06-08-example';
const OLD = 'Alice Example is the finance lead at Acme Example', NEW = 'Alice Example is the operations lead at Acme Example';
const NEWER = 'Alice Example is the managing director at Acme Example', HOME = 'Alice Example lives in Porto', MOVED = 'Alice Example lives in Braga';
const TRIP = 'Alice Example travels to Lisbon every month';
const LATER = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
const replaced = (claim = OLD) => ({ entity_slug: ALICE, claim, reason: 'claim_replaced', fact_id: expect.any(Number) });
const purged = (claim = OLD) => ({ entity_slug: ALICE, claim, reason: 'purged_content' });
/** The extraction requests of a note that still hold `claim`. */
const holding = (b: NoteFactsBrain, slug: string, claim = OLD) => b.engine.executeRaw(
  "SELECT state,error_code FROM persistence_requests WHERE operation='extract_facts' AND intent->'origin'->>'slug'=$1 AND intent::text LIKE '%'||$2||'%'", [slug, claim]);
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
    expect(read.skipped_claims).toEqual([replaced()]);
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
    expect(again.skipped_claims).toEqual([replaced()]);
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
    expect(read.skipped_claims).toEqual([replaced()]);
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
    expect(read.skipped_claims).toEqual([replaced(down)]);
    expect(await b.recalled()).toEqual([up, TRIP].sort());
  });

  brain('a figure written with a spaced minus sign that loses the sign is a new claim', async b => {
    const down = 'Alice Example reported a quarterly return of - 10%', flat = 'Alice Example reported break-even results', up = 'Alice Example reported a quarterly return of 10%';
    await b.note(MARCH, `${down}.`, [down]);
    await b.remember(flat, { replaces: down });
    await b.note(MARCH, `${up}.`, [up]);
    expect(await b.recalled()).toEqual([up, flat].sort());
    const read = await b.note(MARCH, `${down}. ${TRIP}.`, [down, TRIP], { visibility: 'world' });
    expect(read.skipped_claims).toEqual([replaced(down)]);
  });

  if (shape === 'classic') for (const fenced of [false, true]) brain(`a correction that lands after a claim was looked up and before it is written is honoured (${fenced ? 'fence' : 'database'})`, async b => {
    await b.note(MARCH, `${OLD}.`, [OLD]);
    await b.save(MARCH, `${OLD}. ${TRIP}.`);
    const root = mkdtempSync(join(tmpdir(), 'gbrain-corrected-fence-'));
    try {
      if (fenced) {
        mkdirSync(join(root, 'people'));
        writeFileSync(join(root, `${ALICE}.md`), `---\ntitle: alice-example\ntype: person\n---\n${(await b.engine.getPage(ALICE, { sourceId: 'default' }))!.compiled_truth}\n`);
        await b.engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
      }
      const { readSourceLocalPath } = b.engine;
      let once = false;
      // The writer asks where the source's files are between its first look at the claims and the write.
      b.engine.readSourceLocalPath = async function (this: typeof b.engine, sourceId: string) {
        if (!once) { once = true; await b.correctedRow(OLD, NEW); }
        return readSourceLocalPath.call(this, sourceId);
      } as typeof readSourceLocalPath;
      const read = await b.read(MARCH, [OLD, TRIP]);
      expect(once).toBe(true);
      expect(await b.recalled()).toEqual([NEW, TRIP]);
      expect(read.skipped_claims).toEqual([replaced()]);
      if (fenced) expect(readFileSync(join(root, `${ALICE}.md`), 'utf8')).toContain(TRIP);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  brain('doctor names the claims a background read left out, with the note and the command that saves one after all', async b => {
    await corrected(b);
    await b.save(MARCH, `${OLD}. ${TRIP}.`);
    await b.read(MARCH, [OLD, TRIP]);
    const doctor = async (remote = false) => (await factsExtractionEntry.run({ engine: b.engine, args: [], remote, ...(remote ? { sourceIds: ['default'] } : {}), progress: { heartbeat() {}, finish() {} } } as unknown as DoctorContext) as Check[])[0]!;
    const [correction] = await b.engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1 AND expired_at IS NULL', [NEW]);
    const count = '1 corrected claim was not saved again from old notes in the last 30 days.';
    const found = await doctor();
    expect(found.message).toContain(`${count} "${OLD}" in ${MARCH}. If it is true after all, ask the user, then run: gbrain remember '${OLD}' --entity ${ALICE} --replaces ${correction!.id} --visibility private --source-id default --content-origin user_said --provenance 'confirmed by the user, from ${MARCH}'`);
    const remote = JSON.stringify(await doctor(true));
    expect(remote).toContain(count);
    expect(remote).not.toContain(OLD);
    // What doctor keeps for its next run holds no claim either, so a later forget or purge has nothing to reach there.
    await writeLastKnown(b.engine, [{ entry: factsExtractionEntry, state: 'done', checks: [found], elapsed_ms: 1 }]);
    const stored = JSON.stringify([...(await readLastKnown(b.engine)).values()]);
    expect(stored).toContain(count);
    expect(stored).not.toContain(OLD);
    const logged = await b.engine.executeRaw<{ summary: string }>("SELECT summary FROM ingest_log WHERE source_type='facts:left_out'");
    expect(logged).toEqual([{ summary: expect.stringMatching(/^claim_replaced: fact \d+$/) }]);
    // Once the claim is active again, or was forgotten, there is nothing left to tell.
    await b.remember(OLD, { replaces: NEW });
    expect((await doctor()).message).not.toContain('corrected claim');
    await b.forget(OLD);
    expect((await doctor()).message).not.toContain('corrected claim');
  });

  brain('a claim the automatic purge took refuses alone, by name, and the other facts are saved', async b => {
    await b.note(MARCH, `${OLD}.`, [OLD]);
    await b.expire(MARCH);
    expect(await b.recalled()).toEqual([]);
    // A database-only brain keeps no tombstone of its own for a purged note, so one is recorded the way the purge records it.
    if (shape === 'classic') await b.tombstone(OLD, null, 'retention purge');
    const read = await b.note(JUNE, `${OLD}. ${TRIP}.`, [OLD, TRIP]);
    expect(await b.recalled()).toEqual([TRIP]);
    expect(read).toMatchObject({ inserted: 1, duplicate: 0, withdrawn_skipped: 1 });
    expect(read.skipped_claims).toEqual([purged()]);
    expect(await b.note(JUNE, `${OLD}. ${TRIP}. ${HOME}.`, [OLD, TRIP, HOME])).toMatchObject({ inserted: 1, duplicate: 1, skipped_claims: [purged()] });
    expect(await b.recalled()).toEqual([HOME, TRIP].sort());
    if (shape === 'managed') expect(await holding(b, JUNE)).toEqual([]);
  });

  brain('the facts job of a page write leaves out a corrected claim and a purged one, and saves the rest', async b => {
    expect(await b.written(MARCH, `${OLD}. ${HOME}.`, [OLD, HOME])).toMatchObject({ inserted: 2 });
    await b.remember(NEW, { replaces: OLD });
    await b.tombstone(HOME, null, 'retention purge');
    await b.forget(HOME);
    const read = await b.written(MARCH, `${OLD}. ${HOME}. ${TRIP}.`, [OLD, HOME, TRIP]);
    expect(read).toMatchObject({ inserted: 1 });
    // The job row keeps no purged text.
    expect(read.skipped_claims).toEqual(expect.arrayContaining([replaced(), { entity_slug: ALICE, reason: 'purged_content' }]));
    expect(read.skipped_claims).toHaveLength(2);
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
    // The same at the visibility it was purged at, where new facts are private by default.
    await b.engine.setConfig('facts.default_visibility', 'private');
    await b.tombstone(HOME, randomUUID(), 'purge', 'world');
    await expect(b.note(MARCH, `${HOME}. ${TRIP}.`, [HOME, TRIP], { visibility: 'world' })).rejects.toThrow(/purged/);
    expect(await b.recalled()).toEqual([]);
    expect(await holding(b, MARCH, HOME)).toEqual([]);
  });

  if (shape === 'managed') brain('a purge that lands while the group is being saved leaves out its claim only', async b => {
    const read = await b.purgedWhileSaving(OLD, () => b.note(JUNE, `${OLD}. ${TRIP}.`, [OLD, TRIP]));
    expect(await b.recalled()).toEqual([TRIP]);
    expect(read).toMatchObject({ inserted: 1 });
    expect(read.skipped_claims).toEqual([purged()]);
    expect(await holding(b, JUNE)).toEqual([]);
    // The same text read once more answers from what was stored, which holds no purged text.
    const again = await b.read(JUNE, [OLD, TRIP]);
    expect(again).toMatchObject({ inserted: 1 });
    expect(again.skipped_claims).toEqual([{ entity_slug: ALICE, reason: 'purged_content' }]);
  });

  if (shape === 'managed') brain('a purge that takes the only claim of a group leaves nothing to save and does not fail the read', async b => {
    const read = await b.purgedWhileSaving(OLD, () => b.note(JUNE, `${OLD}.`, [OLD]));
    expect(read).toMatchObject({ inserted: 0 });
    expect(read.skipped_claims).toEqual([purged()]);
    expect(await holding(b, JUNE)).toEqual([]);
    expect(await b.read(JUNE, [OLD])).toMatchObject({ inserted: 0 });
  });

  if (shape === 'managed') brain('a purge at the other visibility that lands while a claim is being saved leaves out that claim only', async b => {
    const read = await b.whileSaving(() => b.tombstone(OLD, null, 'retention purge', 'world'), () => b.note(JUNE, `${OLD}. ${TRIP}.`, [OLD, TRIP]));
    expect(await b.recalled()).toEqual([TRIP]);
    expect(read.skipped_claims).toEqual([purged()]);
    expect(await holding(b, JUNE)).toEqual([]);
  });

  if (shape === 'managed') brain('a claim a person purged at the other visibility is left out without its text being stored', async b => {
    await b.tombstone(OLD, randomUUID(), 'purge', 'world');
    const read = await b.note(JUNE, `${OLD}. ${TRIP}.`, [OLD, TRIP]);
    expect(read).toMatchObject({ inserted: 1, withdrawn_skipped: 1 });
    expect(read.skipped_claims).toEqual([purged()]);
    expect(await b.recalled()).toEqual([TRIP]);
    expect(await holding(b, JUNE)).toEqual([]);
  });

  if (shape === 'managed') for (const by of ['the automatic purge', 'a person']) brain(`a forgotten claim purged by ${by} while its note is being saved leaves no text`, async b => {
    await b.remember(OLD);
    await b.forget(OLD);
    const purge = () => b.tombstone(OLD, by === 'a person' ? randomUUID() : null, by === 'a person' ? 'purge' : 'retention purge', 'world');
    const read = await b.whileSaving(purge, () => b.note(JUNE, `${OLD}. ${TRIP}.`, [OLD, TRIP]));
    expect(read.skipped_claims).toEqual([purged()]);
    expect(await b.recalled()).toEqual([TRIP]);
    expect(await holding(b, JUNE)).toEqual([]);
  });

  if (shape === 'managed') for (const said of [[OLD, TRIP], [OLD]]) brain(`a process that stops after that refusal loses nothing: the next run saves what is left (${said.length} claims)`, async b => {
    const { readPageSnapshot } = b.engine;
    let stopped = false;
    b.engine.readPageSnapshot = async function (this: typeof b.engine, slug, opts) {
      if (!stopped && slug === ALICE && opts?.includeDeleted === undefined && (await b.engine.executeRaw("SELECT 1 FROM persistence_requests WHERE error_code='purged_content'")).length) {
        stopped = true;
        throw new Error('synthetic stop');
      }
      return readPageSnapshot.call(this, slug, opts);
    } as typeof readPageSnapshot;
    const text = `${said.join('. ')}.`;
    await expect(b.purgedWhileSaving(OLD, () => b.note(JUNE, text, said))).rejects.toThrow('synthetic stop');
    expect(await b.recalled()).toEqual([]);
    const read = await b.read(JUNE, said);
    expect(read).toMatchObject({ inserted: said.length - 1 });
    expect(await b.recalled()).toEqual(said.slice(1));
    expect(await holding(b, JUNE)).toEqual([]);
    // The note's facts are settled: a later run finds nothing new to save.
    expect(await b.read(JUNE, [HOME])).toMatchObject({ inserted: said.length - 1 });
    expect(await b.recalled()).toEqual(said.slice(1));
  });

  if (shape === 'managed') brain('a page write whose facts met that purge counts as saved', async b => {
    const read = await b.purgedWhileSaving(OLD, () => b.written(JUNE, `${OLD}. ${TRIP}.`, [OLD, TRIP]));
    expect(read).toMatchObject({ inserted: 1 });
    expect(read.skipped_claims).toEqual([{ entity_slug: ALICE, reason: 'purged_content' }]);
    const [write] = await b.engine.executeRaw<{ id: string }>("SELECT id FROM persistence_requests WHERE operation='put_page' AND slug=$1", [JUNE]);
    expect(await inspectManagedFactsBatchRefusals(b.engine, write!.id)).toMatchObject({ resolved: true });
  });

  if (shape === 'managed') brain('a correction or a purge that lands while its note is read again is honoured', async b => {
    await corrected(b);
    const before = await holding(b, MARCH);
    await b.purgedWhileSaving(OLD, () => reread(b));
    expect(await b.recalled()).toEqual([NEW, TRIP]);
    expect(await holding(b, MARCH)).toEqual(before);
    await b.note(JUNE, `${HOME}.`, [HOME]);
    await b.whileSaving(() => b.correctedRow(HOME, MOVED), () => b.note(JUNE, `${HOME}. Again.`, [HOME], { visibility: 'world' }));
    expect(await b.recalled()).toEqual([NEW, MOVED, TRIP].sort());
  });

  if (shape === 'managed') brain('a purge and a correction that land together leave no purged text, and only the automatic purge spares the group', async b => {
    await corrected(b);
    await b.note(MARCH, `${HOME}. Later.`, [HOME]);
    await b.engine.setConfig('facts.default_visibility', 'private');
    const bikes = 'Alice Example keeps two old bicycles', cello = 'Alice Example plays the cello';
    await b.whileSaving(async () => {
      await b.correctedRow(HOME, MOVED);
      await b.tombstone(cello, null, 'retention purge', 'world');
    }, () => b.note(MARCH, `${HOME}. ${cello}. ${TRIP}.`, [HOME, cello, TRIP], { visibility: 'world' }));
    expect(await b.recalled()).toEqual([NEW, MOVED, TRIP].sort());
    expect(await holding(b, MARCH, cello)).toEqual([]);
    await b.note(JUNE, `${NEWER}.`, [NEWER]);
    await b.whileSaving(async () => {
      await b.correctedRow(NEWER, 'Alice Example is retired');
      await b.tombstone(bikes, randomUUID(), 'purge', 'world');
    }, () => b.note(JUNE, `${NEWER}. ${bikes}. ${OLD}.`, [NEWER, bikes, OLD], { visibility: 'world' })).catch(() => {});
    expect(await b.recalled()).toEqual([NEW, MOVED, TRIP, 'Alice Example is retired'].sort());
    expect(await holding(b, JUNE, bikes)).toEqual([]);
  });

  if (shape === 'managed') for (const by of ['the automatic purge', 'a person']) for (const at of ['before the group is stored', 'while it is prepared']) brain(`a purge by ${by} at the other visibility and an edit of the entity file that land ${at} leave no purged text and lose nothing`, async b => {
    const { readPageSnapshot } = b.engine;
    const file = join((await b.engine.executeRaw<{ local_path: string }>("SELECT local_path FROM sources WHERE id='default'"))[0]!.local_path, `${ALICE}.md`);
    const before = readFileSync(file, 'utf8');
    let reads = 0;
    b.engine.readPageSnapshot = async function (this: typeof b.engine, slug, opts) {
      if (slug === ALICE && opts?.includeDeleted && ++reads === (at === 'while it is prepared' ? 2 : 1)) {
        await b.tombstone(OLD, by === 'a person' ? randomUUID() : null, by === 'a person' ? 'purge' : 'retention purge', 'world');
        appendFileSync(file, '\nA line by hand.\n');
      }
      return readPageSnapshot.call(this, slug, opts);
    } as typeof readPageSnapshot;
    await b.note(JUNE, `${OLD}. ${TRIP}.`, [OLD, TRIP]).catch(() => {});
    expect(await b.recalled()).toEqual([]);
    expect(await holding(b, JUNE)).toEqual([]);
    expect((await holding(b, JUNE, TRIP))[0]).toMatchObject({ error_code: 'purged_content' });
    writeFileSync(file, before);
    // The next sweep saves the rest from what was stored.
    const page = (await b.engine.getPage(JUNE, { sourceId: 'default' }))!;
    expect(await runFactsBackstop({ slug: JUNE, type: page.type, compiled_truth: page.compiled_truth, frontmatter: page.frontmatter },
      { engine: b.engine, sourceId: 'default', sessionId: `note:${JUNE}`, source: 'sync:import', mode: 'inline', remote: false, visibility: 'private', reAdmitFileRefusals: true })).toMatchObject({ inserted: 1 });
    expect(await b.recalled()).toEqual([TRIP]);
    expect(await holding(b, JUNE)).toEqual([]);
  });

  if (shape === 'managed') brain('a purged claim is not stored when its group is refused for another reason', async b => {
    await b.tombstone(OLD, null, 'retention purge');
    const file = join((await b.engine.executeRaw<{ local_path: string }>("SELECT local_path FROM sources WHERE id='default'"))[0]!.local_path, `${ALICE}.md`);
    appendFileSync(file, '\nA line by hand.\n');
    await expect(b.note(JUNE, `${OLD}. ${TRIP}.`, [OLD, TRIP])).rejects.toThrow();
    expect(await holding(b, JUNE)).toEqual([]);
    expect(await holding(b, JUNE, TRIP)).toHaveLength(1);
  });

  if (shape === 'managed') for (const by of ['the automatic purge', 'a person']) brain(`a fact saved without a note keeps no text that ${by} removed while it was refused for another reason`, async b => {
    const { readPageSnapshot } = b.engine;
    // Another write of the entity lands with the purge, so the request is refused before its claims are asked.
    let reads = 0;
    b.engine.readPageSnapshot = async function (this: typeof b.engine, slug, opts) {
      if (slug === ALICE && opts?.includeDeleted && ++reads === 2) {
        await b.tombstone(OLD, by === 'a person' ? randomUUID() : null, by === 'a person' ? 'purge' : 'retention purge', 'world');
        return { ...(await readPageSnapshot.call(this, slug, opts))!, revision: randomUUID() };
      }
      return readPageSnapshot.call(this, slug, opts);
    } as typeof readPageSnapshot;
    await expect(writeSingleFact(b.engine, 'default', { fact: OLD, provenance: 'fixture', entity: ALICE, visibility: 'private', remote: false })).rejects.toThrow();
    expect(await b.engine.executeRaw("SELECT error_code,intent FROM persistence_requests WHERE operation='extract_facts' AND slug=$1", [ALICE])).toEqual([{ error_code: 'revision_conflict', intent: null }]);
  });

  if (shape === 'managed') brain('a purge at the other visibility while a corrected claim is read again leaves no new copy of its text', async b => {
    await corrected(b);
    const before = await holding(b, MARCH);
    await b.whileSaving(() => b.tombstone(OLD, null, 'retention purge', 'world'), () => reread(b)).catch(() => {});
    expect(await holding(b, MARCH)).toEqual(before);
    expect(await b.recalled()).toEqual([NEW, TRIP]);
  });

  if (shape === 'managed') brain('a page write whose only claim meets the purge counts as saved', async b => {
    const read = await b.purgedWhileSaving(OLD, () => b.written(JUNE, `${OLD}.`, [OLD]));
    expect(read).toMatchObject({ inserted: 0 });
    expect(read.skipped_claims).toEqual([{ entity_slug: ALICE, reason: 'purged_content' }]);
    const [write] = await b.engine.executeRaw<{ id: string }>("SELECT id FROM persistence_requests WHERE operation='put_page' AND slug=$1", [JUNE]);
    expect(await inspectManagedFactsBatchRefusals(b.engine, write!.id)).toMatchObject({ resolved: true });
  });
});

/** A page stored in segments keeps the same rule: old words in a window that is read again, or added to the page, stay out. */
for (const backend of testBackends()) test(`${backend}: on a page stored in segments the old claim stays out when it is edited, moved or added again`, async () => {
  const SLUG = 'notes/committee-log-example';
  const lines = (tag: string, count: number) => Array.from({ length: count }, (_, i) => `${tag} ${i}: the committee went through the figures of the quarter once more.`).join('\n');
  const brain = await openAppendBrain(backend);
  const { engine } = brain;
  const ok = async (name: string, params: Record<string, unknown>) => {
    const result = await brain.call(name, { request_id: randomUUID(), ...params });
    expect(result).toMatchObject({ isError: false });
  };
  try {
    await engine.setConfig(PAGE_EMBED_CAP_KEY, 'off');
    await engine.setConfig(PAGE_DERIVATION_CAP_KEY, 'off');
    await engine.setConfig('facts.extraction_model', 'anthropic:claude-sonnet-4-6');
    __setChatTransportForTests((async (o: ChatOpts): Promise<ChatResult> => ({
      text: JSON.stringify({ facts: [OLD, TRIP].filter(fact => JSON.stringify(o.messages).includes(fact)).map(fact => ({ fact, entity: ALICE, kind: 'fact', confidence: 0.95, notability: 'high' })) }),
      blocks: [], stopReason: 'end', model: 'anthropic:claude-sonnet-4-6', providerId: 'anthropic',
      usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 } } as unknown as ChatResult)) as never);
    await brain.seed(ALICE, '---\ntitle: alice-example\ntype: person\n---\nAlice.\n');
    await brain.seed(SLUG, `---\ntitle: Committee log\ntype: note\n---\n\n${lines('Start', 14_700)}\n${OLD}.\n${lines('Middle', 300)}\n`);
    const [page] = await engine.executeRaw<{ id: number; body_storage: string }>('SELECT id,body_storage FROM pages WHERE slug=$1', [SLUG]);
    expect(page!.body_storage).toBe('segmented');
    const read = () => runFactsBackstop({ slug: SLUG, type: 'note', compiled_truth: `${OLD}. ${lines('Lead', 3)}`, frontmatter: {}, segmentedPageId: Number(page!.id) },
      { engine, sourceId: 'default', sessionId: null, source: 'mcp:put_page', mode: 'inline' }) as unknown as Promise<NoteRead>;
    const active = async () => (await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE expired_at IS NULL ORDER BY fact')).map(f => f.fact);
    expect(await read()).toMatchObject({ inserted: 1 });
    const [old] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1', [OLD]);
    await ok('remember', { fact: NEW, entity: ALICE, provenance: 'user, chat', visibility: 'private', replaces: String(old!.id) });
    const snapshot = await engine.readPageSnapshot(SLUG, { sourceId: 'default' });
    await ok('edit_page', { slug: SLUG, expected_revision: snapshot!.revision, edits: [{ old_text: `${OLD}.`, new_text: `${OLD}. The minutes are signed.` }] });
    const edited = await read();
    expect(edited.skipped_claims).toEqual([replaced()]);
    await ok('append_page', { slug: SLUG, text: `${lines('Added', 300)}\n${OLD}. ${TRIP}.\n${lines('End', 300)}` });
    const added = await read();
    expect(added).toMatchObject({ inserted: 1 });
    expect(added.skipped_claims).toContainEqual(replaced());
    expect(await active()).toEqual([NEW, TRIP]);
    // Every window names the note and the claim once in doctor's list, however often it was read.
    expect(await engine.executeRaw("SELECT DISTINCT source_ref,summary FROM ingest_log WHERE source_type='facts:left_out'")).toHaveLength(1);
  } finally { __setChatTransportForTests(null); await brain.close(); }
}, 240_000);

/** The maintenance sweep keeps a part whose facts were refused, and saves them later (#13438). A purge can land at any of those steps. */
for (const backend of testBackends()) describe(`${backend}: a part the sweep reads`, () => {
  const said = [OLD, TRIP];
  /** Reads the note as the sweep does; the model finds what `note` was told. */
  const sweep = async ({ engine }: NoteFactsBrain) => {
    const page = (await engine.getPage(JUNE, { sourceId: 'default' }))!;
    return await runFactsBackstop({ slug: JUNE, type: page.type, compiled_truth: page.compiled_truth, frontmatter: page.frontmatter },
      { engine, sourceId: 'default', sessionId: `note:${JUNE}`, source: 'sync:import', mode: 'inline', remote: false, visibility: 'private', reAdmitFileRefusals: true }) as unknown as NoteRead;
  };
  /** The note's facts are refused for a reason of Alice's own page, which then goes away. */
  const refusedOnce = async (b: NoteFactsBrain, code: 'page_body_segmented' | 'page_identity_changed' = 'page_body_segmented') => {
    const file = join((await b.engine.executeRaw<{ local_path: string }>("SELECT local_path FROM sources WHERE id='default'"))[0]!.local_path, `${ALICE}.md`);
    const before = readFileSync(file, 'utf8');
    appendFileSync(file, '\nA line by hand.\n');
    await expect(b.note(JUNE, `${said.join('. ')}.`, said)).rejects.toThrow();
    writeFileSync(file, before);
    await b.engine.transaction(async tx => {
      await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol','2',true)");
      expect(await tx.executeRaw("UPDATE persistence_requests SET error_code=$2,error_message='An example refusal.',error_detail=NULL,page_id=CASE WHEN $2='page_identity_changed' THEN NULL ELSE page_id END WHERE operation='extract_facts' AND slug=$1 AND error_code='source_changed' RETURNING id", [ALICE, code])).toHaveLength(1);
    });
  };
  const part = (name: string, run: (b: NoteFactsBrain) => Promise<void>) => test(name, () => noteFactsBrain('managed', backend, run), 120_000);

  part('a purge that lands while kept facts are saved leaves out that claim only', async b => {
    await refusedOnce(b);
    const read = await b.purgedWhileSaving(OLD, () => sweep(b));
    expect(await b.recalled()).toEqual([TRIP]);
    expect(read).toMatchObject({ inserted: 1, withdrawn_skipped: 1 });
    expect(read.skipped_claims).toEqual([purged()]);
  });

  part('a sweep that stops after a purge refused the group loses nothing', async b => {
    const { readPageSnapshot } = b.engine;
    let stopped = false;
    b.engine.readPageSnapshot = async function (this: typeof b.engine, slug, opts) {
      if (!stopped && slug === ALICE && opts?.includeDeleted === undefined && (await b.engine.executeRaw("SELECT 1 FROM persistence_requests WHERE error_code='purged_content'")).length) {
        stopped = true;
        throw new Error('synthetic stop');
      }
      return readPageSnapshot.call(this, slug, opts);
    } as typeof readPageSnapshot;
    await expect(b.purgedWhileSaving(OLD, () => b.note(JUNE, `${said.join('. ')}.`, said))).rejects.toThrow('synthetic stop');
    for (let i = 0; i < 2; i++) expect(await sweep(b)).toMatchObject({ inserted: 1, withdrawn_skipped: 1 });
    expect(await b.recalled()).toEqual([TRIP]);
    expect(await holding(b, JUNE)).toEqual([]);
  });

  part('a part read again because its page is another page now names a purged claim once', async b => {
    await b.tombstone(OLD, null, 'retention purge');
    await refusedOnce(b, 'page_identity_changed');
    const read = await sweep(b);
    expect(await b.recalled()).toEqual([TRIP]);
    expect(read).toMatchObject({ inserted: 1, withdrawn_skipped: 1 });
    expect(read.skipped_claims).toEqual([purged()]);
  });

  /** As the session hook writes a transcript: a new file takes the old one's place. */
  const replaceFile = (file: string, text: string) => { writeFileSync(`${file}.next`, text, { mode: 0o600 }); fs.renameSync(`${file}.next`, file); };

  /** One captured session: a sweep reads it, and `found` is what the model finds. */
  const session = async (b: NoteFactsBrain, run: (at: { file: string; page: string; say(text: string, file?: string): void; goesOn(text: string): void; found: string[]; calls: number;
    read(): Promise<number>; copies(): string[]; /** Whether the text is still there once every finished transcript is deleted, which each version's cleanup does. */ kept(): boolean; expire(): Promise<void>; protocol(sql: string): Promise<void> }) => Promise<void>) => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-13259-corpus-'));
    const file = spoolPath(dir, 'example-session.txt', 'default');
    const protocol = (sql: string) => b.engine.transaction(async tx => {
      await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol','2',true)");
      await tx.executeRaw(sql);
    });
    const at: Parameters<typeof run>[0] = {
      file, found: said, calls: 0, protocol,
      page: join((await b.engine.executeRaw<{ local_path: string }>("SELECT local_path FROM sources WHERE id='default'"))[0]!.local_path, `${ALICE}.md`),
      say: (text, to = file) => replaceFile(to, toCorpusText([{ role: 'user', text: `${text}. ${'Planning notes for the example roadmap. '.repeat(40)}` }, { role: 'assistant', text: 'Noted. '.repeat(40) }])),
      goesOn: text => replaceFile(file, `${readFileSync(file, 'utf8')}\n[user]\n${text}\n`), // as the session hook does it
      async read() {
        for (const { full, record } of listCorpusFailures(dirname(file))) writeFileSync(full + CORPUS_FAILURE_SUFFIX, JSON.stringify({ ...record, last_at: 0 }));
        const { corpusIngested } = await runMaintenanceSweep(b.engine, { sourceId: 'default', budgetMs: 60_000, log() {},
          capabilities: { embeddings: { available: false }, extraction: { available: true, provider: 'anthropic' }, search: 'keyword-only', mode: 'keyed' } });
        return corpusIngested;
      },
      copies: () => readdirSync(dirname(file)).filter(name => name.startsWith(`${basename(file)}.kept-`)),
      kept: () => readdirSync(dirname(file)).some(name => (name !== basename(file) || !corpusFileFinished(corpusFileCompletion(file, name))) && readFileSync(join(dirname(file), name), 'utf8').includes(TRIP)),
      async expire() {
        await protocol("UPDATE persistence_requests SET completed_at=completed_at-interval '40 days' WHERE operation='extract_facts'");
        await compactWriteReceipts(b.engine, 30);
        for (const row of await b.engine.executeRaw<Parameters<typeof compactReceipt>[1]>("SELECT id,principal_kind,principal_id FROM persistence_requests WHERE operation='extract_facts' AND NOT compacted")) await compactReceipt(b.engine, row);
        expect(await b.engine.executeRaw("SELECT id FROM persistence_requests WHERE operation='extract_facts' AND intent IS NOT NULL")).toEqual([]);
      },
    };
    __setChatTransportForTests((async (): Promise<ChatResult> => {
      at.calls++;
      return { text: JSON.stringify({ facts: at.found.map(fact => ({ fact, entity: fact === HOME ? BOB : ALICE, kind: 'fact', confidence: 0.95, notability: 'high' })) }),
        blocks: [], stopReason: 'end', model: 'anthropic:claude-sonnet-4-6', providerId: 'anthropic',
        usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 } } as unknown as ChatResult;
    }) as never);
    const { readPageSnapshot } = b.engine;
    try {
      await b.engine.setConfig('dream.synthesize.session_corpus_dir', dir);
      at.say(said.join('. '));
      await run(at);
    } finally { b.engine.readPageSnapshot = readPageSnapshot; rmSync(dir, { recursive: true, force: true }); }
  };

  const WAYS = { 'an unknown claim, purged while saving': 'stop', 'a forgotten claim, purged while saving': 'stop',
    'a claim purged before, and a page edited by hand': 'edit', 'a claim purged while saving to a page edited by hand': 'edit' } as const;
  for (const [way, kind] of Object.entries(WAYS)) for (const wait of ['a day later', '40 days later', '40 days later, saved by an older version'] as const) part(`a transcript that a purged claim was left out of is kept, so a fact that another read missed is not lost (${way}, ${wait})`, async b => {
    if (way.startsWith('a forgotten')) { await b.remember(OLD); await b.forget(OLD); }
    await session(b, async at => {
      const { readPageSnapshot } = b.engine, before = readFileSync(at.page, 'utf8');
      let stopped = false, reads = 0;
      if (kind === 'stop') b.engine.readPageSnapshot = async function (this: typeof b.engine, slug, opts) {
        if (!stopped && slug === ALICE && opts?.includeDeleted === undefined && (await this.executeRaw("SELECT 1 FROM persistence_requests WHERE error_code='purged_content'")).length) {
          stopped = true;
          throw new Error('synthetic stop');
        }
        return readPageSnapshot.call(this, slug, opts);
      } as typeof readPageSnapshot;
      else {
        appendFileSync(at.page, '\nA line by hand.\n');
        if (way.startsWith('a claim purged before')) await b.tombstone(OLD, null, 'retention purge');
        else b.engine.readPageSnapshot = async function (this: typeof b.engine, slug, opts) {
          if (slug === ALICE && opts?.includeDeleted && ++reads === 2) await b.tombstone(OLD, null, 'retention purge');
          return readPageSnapshot.call(this, slug, opts);
        } as typeof readPageSnapshot;
      }
      expect(await (kind === 'stop' ? b.purgedWhileSaving(OLD, at.read) : at.read())).toBe(0);
      expect(await b.engine.executeRaw('SELECT 1 FROM fact_purges')).toHaveLength(1);
      expect(stopped).toBe(kind === 'stop');
      writeFileSync(at.page, before);
      expect(await b.recalled()).toEqual([]);
      if (wait === 'a day later') {
        const waits = way.startsWith('a claim purged while');
        // Two causes at once: the follow-up of the purge met the edited page. Its fact waits until the requests expire, then the text is read again.
        if (waits) { expect(await at.read()).toBe(0); await at.expire(); } else at.found = [OLD];
        expect(await at.read()).toBe(1);
        expect(await b.recalled()).toEqual([TRIP]);
        expect(at.calls).toBe(waits ? 2 : 1);
        expect(at.kept()).toBe(true);
        expect(await b.engine.executeRaw("SELECT id FROM persistence_requests WHERE operation='extract_facts' AND intent::text LIKE '%'||$1::text||'%'", [OLD])).toEqual([]);
        return;
      }
      // The version before this one dropped the text of the whole refused group.
      if (wait.endsWith('older version')) await at.protocol("UPDATE persistence_requests SET intent=NULL,error_code='purged_content' WHERE operation='extract_facts' AND slug<>'__managed_facts_complete__' AND state<>'committed'");
      // Nothing but the text says that a read failed: the process died before it could record that, and the session went on.
      else rmSync(at.file + CORPUS_FAILURE_SUFFIX);
      await at.expire();
      at.found = [OLD];
      at.goesOn('Please update the project schedule next week.');
      expect(await at.read()).toBe(1);
      expect(at.kept()).toBe(true);
      at.found = [];
      at.goesOn('Thanks, that is all for today.');
      expect(await at.read()).toBe(1);
      expect(at.kept()).toBe(true);
      expect(await b.recalled()).toEqual([]);
      expect(at.calls).toBe(3);
    });
  });

  part('the text also stays when the read that left the claim out failed itself, and the parts after it are clean', b => session(b, async at => {
    await b.tombstone(OLD, null, 'retention purge');
    at.found = [OLD, HOME];
    // The page of the other fact is deleted while that fact is saved, so its refusal holds nothing.
    const deleted = async () => {
      await b.engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await b.engine.executeRaw('UPDATE pages SET deleted_at=now() WHERE slug=$1', [BOB]);
      await b.engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    };
    expect(await b.whileSaving(deleted, at.read)).toBe(1);
    expect(await b.engine.executeRaw('SELECT error_code FROM persistence_requests WHERE slug=$1 AND error_code IS NOT NULL', [BOB])).toEqual([{ error_code: 'revision_conflict' }]);
    expect(await b.recalled(BOB)).toEqual([]);
    at.found = [];
    at.goesOn('Thanks, that is all for today.');
    expect(await at.read()).toBe(1);
    expect(at.kept()).toBe(true);
  }));

  part('a poorer read whose purged claim was only found while the page file was refused keeps the text too, whichever version saves the rest', b => session(b, async at => {
    const before = readFileSync(at.page, 'utf8'), { readPageSnapshot } = b.engine;
    appendFileSync(at.page, '\nA line by hand.\n');
    at.found = [OLD, TRIP, MOVED];
    expect(await at.read()).toBe(0);
    await at.expire();
    at.found = [OLD, MOVED];
    let reads = 0;
    b.engine.readPageSnapshot = async function (this: typeof b.engine, slug, opts) {
      if (slug === ALICE && opts?.includeDeleted && ++reads === 2) await b.tombstone(OLD, null, 'retention purge', 'world');
      return readPageSnapshot.call(this, slug, opts);
    } as typeof readPageSnapshot;
    expect(await at.read()).toBe(0);
    expect(at.copies()).toHaveLength(1);
    // An older version follows a stored file refusal, but not a purge refusal, and it keeps no copy.
    expect(await b.engine.executeRaw("SELECT error_code,intent->'refused_as'->>'code' AS refused_as,intent::text LIKE '%'||$1::text||'%' AS purged FROM persistence_requests WHERE slug=$2 AND operation='extract_facts' AND intent IS NOT NULL",
      [OLD, ALICE])).toEqual([{ error_code: 'purged_content', refused_as: 'source_changed', purged: false }]);
    const [{ request_id }] = await b.engine.executeRaw<{ request_id: string }>("SELECT request_id FROM persistence_requests WHERE slug=$1 AND operation='extract_facts' AND intent IS NOT NULL", [ALICE]) as [{ request_id: string }];
    expect(await b.op('get_write_request', { request_id })).toMatchObject({ write_error: 'source_changed' });
    // The process died before it kept the copy; the next one keeps it when it saves the rest.
    for (const copy of at.copies()) rmSync(join(dirname(at.file), copy));
    writeFileSync(at.page, before);
    at.found = [];
    expect(await at.read()).toBe(1);
    expect(await b.recalled()).toEqual([MOVED]);
    expect(at.calls).toBe(2);
    expect(at.kept()).toBe(true);
  }));

  /** While `run` runs, no copy of a transcript can be made; small files beside it can. Links fail too, because on a full disk alone one would still do. */
  const diskFull = async (run: () => Promise<void>) => {
    const open = fs.openSync;
    const full = spyOn(fs, 'openSync').mockImplementation((...args: Parameters<typeof open>) => {
      if (String(args[0]).includes('.kept-')) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      return open(...args);
    });
    const linkless = spyOn(fs, 'linkSync').mockImplementation(() => { throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' }); });
    try { await run(); } finally { full.mockRestore(); linkless.mockRestore(); }
  };

  part('when the copy cannot be made, the other facts wait in the stored request and nothing is read or paid for again', b => session(b, async at => {
    await b.tombstone(OLD, null, 'retention purge');
    await diskFull(async () => {
      for (let i = 0; i < 2; i++) expect(await at.read()).toBe(0);
    });
    expect(at.calls).toBe(1);
    expect(await b.recalled()).toEqual([]);
    expect(await b.engine.executeRaw("SELECT id FROM persistence_requests WHERE operation='extract_facts' AND intent::text LIKE '%'||$1::text||'%'", [OLD])).toEqual([]);
    at.found = [];
    expect(await at.read()).toBe(1);
    expect(await b.recalled()).toEqual([TRIP]);
    expect(at.calls).toBe(1);
    expect(at.kept()).toBe(true);
    expect(at.copies()).toHaveLength(1);
    expect(statSync(join(dirname(at.file), at.copies()[0]!)).mode & 0o777).toBe(0o600);
  }));

  part('what a session says after the copy was made is kept too', b => session(b, async at => {
    await b.tombstone(OLD, null, 'retention purge');
    at.say(OLD);
    at.found = [OLD];
    expect(await at.read()).toBe(1);
    expect(at.copies()).toHaveLength(1);
    const before = readFileSync(at.page, 'utf8');
    appendFileSync(at.page, '\nA line by hand.\n');
    at.goesOn(TRIP);
    at.found = [TRIP];
    expect(await at.read()).toBe(0);
    writeFileSync(at.page, before);
    await at.expire();
    at.found = [];
    expect(await at.read()).toBe(1);
    expect(await b.recalled()).toEqual([]);
    expect(at.kept()).toBe(true);
  }));

  part('this version never deletes such a transcript, so a later part stays even when it could not be copied, and its session keeps its source', b => session(b, async at => {
    await b.tombstone(OLD, null, 'retention purge');
    at.say(OLD);
    at.found = [OLD];
    expect(await at.read()).toBe(1);
    const DAY = 86_400_000, source = join(dirname(at.file), 'example-session.source.json');
    writeFileSync(source, '{}');
    utimesSync(source, new Date(0), new Date(0));
    const end = (days: number) => { gcCorpusTurnFiles(dirname(at.file), DAY, Date.now() + days * DAY); gcCorpusArtifacts(dirname(at.file), DAY, ['.ingested', '.in-progress', CORPUS_PROGRESS_SUFFIX, CORPUS_FAILURE_SUFFIX], [dirname(at.file)]); };
    end(2);
    at.goesOn(TRIP);
    await diskFull(async () => expect(await at.read()).toBe(0));
    end(5);
    at.found = [];
    expect(await at.read()).toBe(1);
    end(9);
    expect(readFileSync(at.file, 'utf8')).toContain(TRIP);
    expect(existsSync(source)).toBe(true);
    expect(at.calls).toBe(2);
  }));

  part('a transcript without a purged claim is deleted as before, and nothing of it stays', b => session(b, async at => {
    expect(await at.read()).toBe(1);
    expect(await b.recalled()).toEqual([OLD, TRIP]);
    expect(at.copies()).toEqual([]);
    gcCorpusTurnFiles(dirname(at.file), 0, Date.now() + 1000);
    expect(existsSync(at.file)).toBe(false);
    expect(at.kept()).toBe(false);
  }));
});
