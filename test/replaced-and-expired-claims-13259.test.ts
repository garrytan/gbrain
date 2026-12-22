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
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { __setChatTransportForTests, type ChatOpts, type ChatResult } from '../src/core/ai/gateway.ts';
import { runFactsBackstop } from '../src/core/facts/backstop.ts';
import { lineWindows } from '../src/core/facts/backstop-segments.ts';
import { PAGE_EMBED_CAP_KEY } from '../src/core/page-embedding-budget.ts';
import { PAGE_DERIVATION_CAP_KEY } from '../src/core/page-spend.ts';
import { inspectManagedFactsBatchRefusals } from '../src/core/persistence/facts-maintenance.ts';
import { openAppendBrain } from './helpers/append-brain.ts';
import { ALICE, BOB, noteFactsBrain, type NoteFactsBrain, type NoteRead } from './helpers/note-facts-brain.ts';
import { testBackends } from './helpers/test-backends.ts';

const MARCH = 'meetings/2026-03-02-example', JUNE = 'meetings/2026-06-08-example';
const OLD = 'Alice Example is the finance lead at Acme Example', NEW = 'Alice Example is the operations lead at Acme Example';
const NEWER = 'Alice Example is the managing director at Acme Example', HOME = 'Alice Example lives in Porto', MOVED = 'Alice Example lives in Braga';
const TRIP = 'Alice Example travels to Lisbon every month';
const LATER = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
const replaced = (claim = OLD) => ({ entity_slug: ALICE, claim, reason: 'claim_replaced' });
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

  brain('on a page over the reading limit, text added after the correction can state the old claim again', async b => {
    const long = `${OLD}.\n\n${'The committee went through the figures of the quarter once more. '.repeat(200)}`;
    await b.note(MARCH, long, [OLD]);
    await b.remember(NEW, { replaces: OLD });
    await b.append(MARCH, `Update. ${OLD} again.`, [OLD]);
    expect(await b.recalled()).toEqual([OLD, NEW].sort());
    // Text added before the correction and read after it is old text.
    const { compiled_truth: soFar } = (await b.engine.getPage(MARCH, { sourceId: 'default' }))!;
    await b.save(MARCH, `${soFar.trimEnd()}\n\nOnce more. ${OLD}.`, true);
    await b.remember(NEWER, { replaces: OLD });
    expect(await b.read(MARCH, [OLD, TRIP])).toMatchObject({ inserted: 1, skipped_claims: [replaced()] });
    expect(await b.recalled()).toEqual([NEW, NEWER, TRIP].sort());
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
    if (shape === 'managed') expect(await holding(b, JUNE)).toEqual([]);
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
    expect(read).toMatchObject({ inserted: 1, skipped_claims: [purged()] });
    expect(await holding(b, JUNE)).toEqual([]);
    // The same text read once more answers from what was stored, which holds no purged text.
    expect(await b.read(JUNE, [OLD, TRIP])).toMatchObject({ inserted: 1, skipped_claims: [{ entity_slug: ALICE, reason: 'purged_content' }] });
  });

  if (shape === 'managed') brain('a page write whose facts met that purge counts as saved', async b => {
    const read = await b.purgedWhileSaving(OLD, () => b.written(JUNE, `${OLD}. ${TRIP}.`, [OLD, TRIP]));
    expect(read).toMatchObject({ inserted: 1, skipped_claims: [{ entity_slug: ALICE, reason: 'purged_content' }] });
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

  if (shape === 'managed') brain('a purge and a correction that land together leave no purged text in the group that is saved again', async b => {
    await corrected(b);
    await b.note(MARCH, `${HOME}. Later.`, [HOME]);
    await b.engine.setConfig('facts.default_visibility', 'private');
    const bikes = 'Alice Example keeps two old bicycles', cello = 'Alice Example plays the cello';
    await b.whileSaving(async () => {
      await b.correctedRow(HOME, MOVED);
      await b.tombstone(bikes, randomUUID(), 'purge', 'world');
      await b.tombstone(cello, null, 'retention purge', 'world');
    }, () => b.note(MARCH, `${HOME}. ${bikes}. ${cello}. ${TRIP}.`, [HOME, bikes, cello, TRIP], { visibility: 'world' }));
    expect(await b.recalled()).toEqual([NEW, MOVED, TRIP].sort());
    expect((await holding(b, MARCH, cello)).filter(request => (request as { state: string }).state === 'committed')).toEqual([]);
  });

  if (shape === 'managed') brain('a purged claim is not stored when its group is refused for another reason', async b => {
    await b.tombstone(OLD, null, 'retention purge');
    const file = join((await b.engine.executeRaw<{ local_path: string }>("SELECT local_path FROM sources WHERE id='default'"))[0]!.local_path, `${ALICE}.md`);
    appendFileSync(file, '\nA line by hand.\n');
    await expect(b.note(JUNE, `${OLD}. ${TRIP}.`, [OLD, TRIP])).rejects.toThrow();
    expect(await holding(b, JUNE)).toEqual([]);
    expect(await holding(b, JUNE, TRIP)).toHaveLength(1);
  });
});

/** A page stored in segments: each run reads the windows no run has read, so an append also reads the window it grew. */
for (const backend of testBackends()) describe(`${backend}, segmented page`, () => {
  const SLUG = 'notes/committee-log-example';
  /** `cap`: the page's budget; `aborted`: the run is cancelled right after it saved a fact; `broken`: the second segment it reads fails. */
  interface ReadOptions { cap?: string; aborted?: boolean; broken?: boolean }
  const lines = (tag: string, count: number) => Array.from({ length: count }, (_, i) => `${tag} ${i}: the committee went through the figures of the quarter once more.`).join('\n');
  const large = (run: (b: { read(opts?: ReadOptions): Promise<NoteRead>; lastSegment(): Promise<string>; segments(): Promise<number>; correct(replacement: string): Promise<void>; append(text: string): Promise<void>; rewrite(text: string): Promise<void>; edit(from: string, to: string): Promise<void>;
    active(): Promise<string[]> }) => Promise<void>, after = 300) => async () => {
    const brain = await openAppendBrain(backend);
    const { engine } = brain;
    const ok = async (name: string, params: Record<string, unknown>) => {
      const result = await brain.call(name, { request_id: randomUUID(), ...params });
      expect(result).toMatchObject({ isError: false });
      return result.body;
    };
    try {
      await engine.setConfig(PAGE_EMBED_CAP_KEY, 'off');
      await engine.setConfig('facts.extraction_model', 'anthropic:claude-sonnet-4-6');
      __setChatTransportForTests((async (o: ChatOpts): Promise<ChatResult> => ({
        text: JSON.stringify({ facts: JSON.stringify(o.messages).includes(OLD) ? [{ fact: OLD, entity: ALICE, kind: 'fact', confidence: 0.95, notability: 'high' }] : [] }),
        blocks: [], stopReason: 'end', model: 'anthropic:claude-sonnet-4-6', providerId: 'anthropic',
        usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 } } as unknown as ChatResult)) as never);
      await brain.seed(ALICE, '---\ntitle: alice-example\ntype: person\n---\nAlice.\n');
      const rewrite = (text: string) => brain.seed(SLUG, `---\ntitle: Committee log\ntype: note\n---\n\n${text}\n`);
      await rewrite(`${lines('Start', 15_000 - after)}\n${OLD}.\n${lines('Middle', after)}`);
      const [page] = await engine.executeRaw<{ id: number; body_storage: string }>('SELECT id,body_storage FROM pages WHERE slug=$1', [SLUG]);
      expect(page!.body_storage).toBe('segmented');
      const read = async (opts: ReadOptions = {}) => {
        await engine.setConfig(PAGE_DERIVATION_CAP_KEY, opts.cap ?? 'off');
        const stopped = new AbortController(), { insertFact, readSegmentTexts } = engine;
        if (opts.aborted) engine.insertFact = async function (this: typeof engine, ...args: Parameters<typeof insertFact>) { const saved = await insertFact.apply(this, args); stopped.abort(); return saved; } as typeof insertFact;
        let first: string | undefined;
        if (opts.broken) engine.readSegmentTexts = async (source, shas) => {
          const asked = shas.map(sha => Buffer.from(sha).toString('hex')).join();
          if ((first ??= asked) !== asked) throw new Error('synthetic read failure');
          return readSegmentTexts.call(engine, source, shas);
        };
        return await runFactsBackstop({ slug: SLUG, type: 'note', compiled_truth: `${OLD}. ${lines('Lead', 3)}`, frontmatter: {}, segmentedPageId: Number(page!.id) },
          { engine, sourceId: 'default', sessionId: null, source: 'mcp:put_page', mode: 'inline', abortSignal: stopped.signal }).finally(() => { Object.assign(engine, { insertFact, readSegmentTexts }); }) as unknown as NoteRead;
      };
      const active = async () => (await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE expired_at IS NULL ORDER BY fact')).map(f => f.fact);
      expect(await read()).toMatchObject({ inserted: 1 });
      const correct = async (replacement: string) => {
        const [old] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1 AND expired_at IS NULL', [OLD]);
        await ok('remember', { fact: replacement, entity: ALICE, provenance: 'user, chat', visibility: 'private', replaces: String(old!.id) });
      };
      await correct(NEW);
      expect(await active()).toEqual([NEW]);
      await run({ read, correct, active, rewrite,
        segments: async () => (await engine.readManifest(Number(page!.id))).length,
        lastSegment: async () => {
          const at = (await engine.readManifest(Number(page!.id))).filter(row => row.region === 'truth').at(-1)!;
          return Buffer.from((await brain.body(SLUG)).truth, 'utf8').subarray(at.byteStart, at.byteStart + at.byteLen).toString('utf8');
        },
        append: async text => { await ok('append_page', { slug: SLUG, text }); },
        edit: async (from, to) => {
          const snapshot = await engine.readPageSnapshot(SLUG, { sourceId: 'default' });
          await ok('edit_page', { slug: SLUG, expected_revision: snapshot!.revision, edits: [{ old_text: from, new_text: to }] });
        } });
    } finally { __setChatTransportForTests(null); await brain.close(); }
  };

  for (const [size, end, segments] of [['', 300, 2], ['also starts another segment and ', 14_000, 3]] as const) test(`an append that ${size}states the old claim again is saved, also when the first run had no budget left`, large(async b => {
    await b.append(`${lines('Added', 300)}\n${OLD}.\n${lines('End', end)}`);
    expect(await b.segments()).toBe(segments);
    expect(await b.read({ cap: '0.000001' })).toMatchObject({ inserted: 0 });
    expect(await b.active()).toEqual([NEW]);
    expect(await b.read()).toMatchObject({ inserted: 1 });
    expect(await b.active()).toEqual([OLD, NEW].sort());
  }), 240_000);

  test('added text that was read before the user corrected it is old text on the next run', large(async b => {
    await b.append(`${lines('Added', 300)}\n${OLD}.\n${lines('End', 300)}`);
    await b.read({ aborted: true });
    expect(await b.active()).toEqual([OLD, NEW].sort());
    await b.correct(NEWER);
    expect(await b.read()).toMatchObject({ inserted: 0, skipped_claims: [replaced(), replaced()] });
    expect(await b.active()).toEqual([NEWER, NEW].sort());
  }), 240_000);

  for (const [where, after] of [['in the last segment', 300], ['in a segment the first run did not reach', 12_000]] as const) test(`an edit beside the old claim ${where} leaves it replaced when the first run had no budget left`, large(async b => {
    await b.edit(`${OLD}.`, `${OLD}. The minutes are signed.`);
    await b.append(lines('Added', 300));
    expect(await b.read({ cap: '0.000001' })).toMatchObject({ inserted: 0 });
    expect(await b.read()).toMatchObject({ inserted: 0, skipped_claims: [replaced()] });
    expect(await b.active()).toEqual([NEW]);
  }, after), 240_000);

  test('an edit beside the old claim leaves it replaced after a run without budget and one that failed halfway', large(async b => {
    await b.edit(`${OLD}.`, `${OLD}. The minutes are signed.`);
    await b.append(lines('Added', 12_000));
    await b.read({ cap: '0.000001' });
    await expect(b.read({ broken: true })).rejects.toThrow('synthetic read failure');
    expect(await b.read()).toMatchObject({ inserted: 0, skipped_claims: [replaced()] });
    expect(await b.active()).toEqual([NEW]);
  }, 12_000), 240_000);

  test('an old claim edited twice while the budget was out stays replaced', large(async b => {
    await b.edit(`${OLD}.`, `${OLD}. The minutes are signed.`);
    await b.append(lines('Added', 3));
    await b.read({ cap: '0.000001' });
    await b.edit(`${OLD}. The minutes are signed.`, `${OLD}. The minutes are signed and filed.`);
    expect(await b.read()).toMatchObject({ inserted: 0, skipped_claims: [replaced()] });
    expect(await b.active()).toEqual([NEW]);
  }, 12_000), 240_000);

  test('added text stays new after a changed section no run could read was deleted', large(async b => {
    const page = (middle: string, end: string) => `${lines('Start', 3_000)}\n${OLD}.\n${lines('More', 7_000)}\n${middle && `## Middle\n${lines('Middle', 4_900)}\n${middle}\n`}## End\n${lines('End', 5_000)}\n${end}`;
    await b.rewrite(page('First draft.', 'Signed.'));
    await b.read();
    await b.rewrite(page('Second draft.', 'Signed and filed.'));
    await b.read({ cap: '0.000001' });
    await expect(b.read({ broken: true })).rejects.toThrow('synthetic read failure');
    await b.rewrite(page('', 'Signed and filed.'));
    await b.read();
    expect(await b.active()).toEqual([NEW]);
    await b.append(`${lines('Added', 300)}\n${OLD}.\n${lines('Last', 300)}`);
    expect(await b.read()).toMatchObject({ inserted: 1 });
  }), 240_000);

  test('added text the budget left unread stays new when a second append moves it to another window', large(async b => {
    const before = await b.lastSegment();
    const texts = Array.from({ length: 8_000 }, (_, pad) => `${lines('Added', 200)}\n${'x'.repeat(pad + 1)}\n${OLD}.`);
    const text = texts.find(added => lineWindows(`${before.trimEnd()}\n\n${added}`, 8_000).at(-1)!.length === 8_000)!;
    await b.append(text);
    expect(lineWindows(await b.lastSegment(), 8_000).at(-1)).toHaveLength(8_000);
    await b.read({ cap: '0.000001' });
    await b.append('Next line for the log.');
    expect(lineWindows(await b.lastSegment(), 8_000).at(-1)).toStartWith(OLD);
    expect(await b.read()).toMatchObject({ inserted: 1 });
    expect(await b.active()).toEqual([OLD, NEW].sort());
  }), 240_000);

  test('a window that grew is read again with its old text, so the old claim in it stays replaced', large(async b => {
    await b.edit(`\n${lines('Middle', 300)}`, '');
    expect(await b.read()).toMatchObject({ inserted: 0, skipped_claims: [replaced()] });
    await b.append('One more line for the log.');
    expect(await b.read()).toMatchObject({ inserted: 0, skipped_claims: [replaced()] });
    expect(await b.active()).toEqual([NEW]);
  }), 240_000);
});
