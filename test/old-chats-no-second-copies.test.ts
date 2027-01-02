/**
 * A chat another program saved before gbrain could import it is not saved a second time: its old page is never written,
 * the messages that page lacks go onto a page of gbrain's own, and a chat that only looks alike is listed. The chat
 * connectors and `transcripts ingest`, managed writes on and off. PGLite, and PostgreSQL when DATABASE_URL is set.
 * Synthetic data only, no network.
 */
import { bodyLines } from '../src/core/page-body/segment-lines.ts';
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { makeContext } from '../src/cli/main.ts';
import { runConnectorStatus } from '../src/commands/connectors/status.ts';
import { connectorsHealthCheck } from '../src/commands/doctor/checks/connectors.ts';
import { fmtSummary, runTranscripts } from '../src/commands/transcripts.ts';
import { saveCredential } from '../src/core/connectors/credentials.ts';
import { readFailedLedger } from '../src/core/connectors/failed-ledger.ts';
import { runConnectorSync, type ConnectorSyncOpts } from '../src/core/connectors/sync.ts';
import { LockStolenError } from '../src/core/db-lock.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { makeConnectorSyncHandler } from '../src/core/minions/handlers/connector-sync.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { renderPartContent } from '../src/core/transcripts/render.ts';
import { heldTurns } from '../src/core/transcripts/same-conversation.ts';
import { parseSavedTurns } from '../src/core/transcripts/saved-turns.ts';
import { runTranscriptsIngest, type TranscriptsIngestOpts } from '../src/core/transcripts/ingest.ts';
import { chatgptDetail, chatgptHandler, claudeHandler, newFixtureState, type FixtureConversation, type FixtureState } from './fixtures/connectors/fixture-server.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

setDefaultTimeout(120_000);
const SOURCE = 'chats', ARCHIVE = 'archive';
const T0 = Date.parse('2026-04-12T09:30:00Z') / 1000;
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

test("gbrain's own page with only a question holds no answer of the same words", () => {
  const page = [{ label: 'User', timestamp: '', text: 'Yes' }];
  expect(heldTurns(page, [{ role: 'assistant', texts: ['Yes'] }])).toEqual([false]);
  expect(heldTurns(page, [{ role: 'user', texts: ['Yes'] }])).toEqual([true]);
  const block = 'word '.repeat(3_000).trim(), blocks = ['Use git -- short', block].map(text => ({ label: 'Assistant', timestamp: '', text }));
  expect(heldTurns(blocks, [{ role: 'assistant', texts: [`Use git --short\n${block}`] }])).toEqual([false]);
  expect(heldTurns(blocks, [{ role: 'assistant', texts: [`Use git -- short\n${block}`] }])).toEqual([true]);
});

for (const backend of testBackends()) for (const managed of [false, true]) describe(`an old copy of a chat [${backend}, managed writes ${managed ? 'on' : 'off'}]`, () => {
  let engine: BrainEngine, close: () => Promise<void>, home: string, n = 0;
  const roots: Record<string, string> = {};
  // On Postgres gbrain writes to a checkout only once it owns it.
  const withFiles = managed || backend === 'pglite';
  const inHome = <T>(run: () => Promise<T>) => withEnv({ GBRAIN_HOME: home, GBRAIN_SOURCE: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, run);
  const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.com', ...args], { stdio: 'pipe' });
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-old-chats-'));
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = await connectTemplateBrain(join(home, 'database')); close = () => engine.disconnect(); }
    await inHome(async () => {
      if (managed) await registerLocalWriter(engine, 'cli');
      for (const source of [SOURCE, ARCHIVE]) {
        const root = roots[source] = join(home, source);
        mkdirSync(root);
        git(root, 'init', '-q');
        git(root, 'commit', '-q', '--allow-empty', '-m', 'start');
        await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [source, withFiles ? root : null]);
        if (managed) await claimWorktree(engine, source, root);
      }
      if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    });
  });
  afterAll(async () => { await disposePersistenceConsumer(engine); await close(); rmSync(home, { recursive: true, force: true }); });

  const context = async (source = SOURCE) => await makeContext(engine, { source, dry_run: false }) as OperationContext;
  const pages = async (text: string) => engine.executeRaw<{ slug: string; source_id: string; body: string; frontmatter: Record<string, unknown>; revision: string }>(
    'SELECT slug, source_id, compiled_truth AS body, frontmatter, knowledge_revision::text AS revision FROM pages WHERE deleted_at IS NULL AND strpos(compiled_truth, $1) > 0 ORDER BY source_id, slug', [text]);

  /** What gbrain's own pages of the chat in `source` say, by turn, and the line above them. */
  async function saved(c: FixtureConversation, source = SOURCE) {
    const rows = await engine.executeRaw<{ slug: string; id: number; title: string; frontmatter: Record<string, unknown>; revision: string; body_storage: string; text: string }>(
      `SELECT slug, id, title, frontmatter, knowledge_revision::text AS revision, body_storage, compiled_truth || CASE WHEN COALESCE(timeline, '') = '' THEN '' ELSE chr(10) || chr(10) || timeline END AS text FROM pages WHERE deleted_at IS NULL AND source_id=$1 AND frontmatter->'transcript_import'->>'session_id'=$2 ORDER BY slug`, [source, c.id]);
    const bodies: string[] = [];
    for (const row of rows) { if (row.body_storage !== 'segmented') { bodies.push(row.text); continue; } const lines: string[] = []; for await (const block of bodyLines(engine, { ...row, id: Number(row.id), source_id: source })) lines.push(...block); bodies.push(lines.join('\n')); }
    return { rows, text: bodies.join('\n'), says: parseSavedTurns(bodies.map(body => body.split('\n'))).map(turn => turn.text) };
  }
  const textOf = async (slug: string, source = ARCHIVE) => (await engine.executeRaw<{ text: string; revision: string }>(`SELECT compiled_truth || chr(10) || COALESCE(timeline, '') AS text, knowledge_revision::text AS revision FROM pages WHERE source_id=$1 AND slug=$2`, [source, slug]))[0]!;

  /** A chat of four messages whose words are its own. */
  function chat(title = 'Garden plan'): FixtureConversation {
    const mark = `chat${++n}${backend}${managed ? 'm' : 'u'}`;
    return { id: randomUUID(), title: `${title} ${mark}`, createTime: T0 + n * 86_400, updateTime: T0 + n * 86_400 + 90, turns: [
      { role: 'user', text: `${mark}: how do I plan a garden with raised beds?` },
      { role: 'assistant', text: `Start with the sun, ${mark}. Measure where it falls, then draw **three beds** of 1.2 m each.` },
      { role: 'user', text: 'yes please' },
      { role: 'assistant', text: `Here is a drawing for ${mark}, with a path of 60 cm between the beds.` },
    ] };
  }
  const mark = (c: FixtureConversation) => c.title.split(' ').at(-1)!;
  const link = (c: FixtureConversation) => `https://chatgpt.com/c/${c.id}`;
  /** The chat as another program wrote it, with a note its owner added. */
  const oldText = (c: FixtureConversation) => `${c.turns.map(t => `### ${t.role === 'user' ? 'You' : 'ChatGPT'}\n\n${t.text}`).join('\n\n')}\n\n> Note: ask Alice Example about the soil, see [[people/alice-example]].`;
  async function oldPage(c: FixtureConversation, head: Record<string, string> = { conversation_id: c.id }, opts: { slug?: string; body?: string; title?: string } = {}) {
    const slug = opts.slug ?? `archive/conversations/chatgpt/${iso(c.createTime).slice(0, 10)}-${mark(c)}`;
    const content = `---\ntype: note\ntitle: ${JSON.stringify(opts.title ?? c.title)}\n${Object.entries(head).map(([k, v]) => `${k}: ${JSON.stringify(v)}\n`).join('')}tags: [old-archive]\n---\n\n${opts.body ?? oldText(c)}\n`;
    const revision = managed ? (await engine.readPageSnapshot(slug, { sourceId: ARCHIVE }))?.revision : undefined;
    if (managed) await operationsByName.put_page!.handler(await context(ARCHIVE), { slug, source_id: ARCHIVE, content, request_id: randomUUID(), ...(revision ? { expected_revision: revision } : {}) });
    else if (!withFiles) await importFromContent(engine, slug, content, { sourceId: ARCHIVE, noEmbed: true });
    else {
      const file = join(roots[ARCHIVE]!, `${slug}.md`);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
      await importFromContent(engine, slug, content, { sourceId: ARCHIVE, noEmbed: true, sourcePath: `${slug}.md` });
    }
    return slug;
  }
  const goOn = (c: FixtureConversation) => {
    c.updateTime += 30 * 86_400;
    c.turns.push({ role: 'user', text: `And which tomatoes fit the second bed, ${mark(c)}?` }, { role: 'assistant', text: `Plant two cherry tomatoes for ${mark(c)}.` });
  };
  let provider: 'chatgpt' | 'claude' = 'chatgpt', clock = T0 + 300 * 86_400;
  async function sync(state: FixtureState, opts: Partial<ConnectorSyncOpts> = {}, deps: ConnectorSyncOpts['deps'] = {}) {
    saveCredential({ provider, strategy: 'browser-session', cookie: 'sessionKey=fixture', savedAt: new Date(0).toISOString() });
    const handler = (provider === 'chatgpt' ? chatgptHandler : claudeHandler)(state), now = (clock += 3_600) * 1000;
    return runConnectorSync(engine, { provider, sourceId: SOURCE, ...(opts.dryRun ? {} : { context: await context() }), ...opts,
      deps: { fetchImpl: async (url, init) => handler(new Request(url, init as RequestInit)), now: () => now, sleep: () => Promise.resolve(), ...deps } });
  }
  const fresh = async () => { for (const p of ['chatgpt', 'claude']) for (const k of ['synced', 'failed', 'watermark_iso', 'older_in']) await engine.unsetConfig(`connectors.${p}.source.${SOURCE}.${k}`); };

  for (const [how, head, link2] of [['a link above each', () => ({}), true], ['both ids in its header', (a: FixtureConversation, b: FixtureConversation) => ({ conversation_ids: `${a.id}, ${b.id}` }), false]] as Array<[string, (a: FixtureConversation, b: FixtureConversation) => Record<string, string>, boolean]>) {
    test(`on a page with several chats, ${how}, goes on on a page of its own`, () => inHome(async () => {
      await fresh();
      const rome = chat('Flight to Rome'), oslo = chat('Flight to Oslo'), state = newFixtureState([rome, oslo]);
      const slug = await oldPage(rome, head(rome, oslo), { slug: `chats/day-${mark(rome)}`, title: 'Chats of a day', body: [rome, oslo].map(c => `## ${c.title}\n\n${link2 ? `[Open](${link(c)})\n\n` : ''}${oldText(c)}`).join('\n\n') });
      expect(await sync(state)).toMatchObject({ alreadyThere: 2, undecided: 0 });
      const before = await textOf(slug);
      goOn(rome);
      expect(await sync(state)).toMatchObject({ continued: 1, undecided: 0 });
      expect(await textOf(slug)).toEqual(before);
      expect((await saved(rome)).says).toEqual(rome.turns.slice(4).map(t => t.text));
      expect((await saved(oslo)).rows).toEqual([]);
    }));
  }

  test('a link to another chat inside the chat itself changes nothing', () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]);
    c.turns[0]!.text += ` I asked before in ${link(chat())}.`;
    const slug = await oldPage(c, {}, { body: `[Open in ChatGPT](${link(c)})\n\n${oldText(c)}` });
    goOn(c);
    expect(await sync(state)).toMatchObject({ continued: 1, undecided: 0 });
    expect((await saved(c)).says).toEqual(c.turns.slice(4).map(t => t.text));
    expect((await textOf(slug)).text).not.toContain('tomatoes');
  }));

  test('a chat with a U+0000 in its title and text is recognised like any other', () => inHome(async () => {
    await fresh();
    const c = chat(), other = chat(), nul = String.fromCharCode(0), dirty = (x: FixtureConversation) => ({ ...x, title: x.title.replace('plan', `pl${nul}an`), turns: x.turns.map(t => ({ ...t, text: t.text.replace('garden', `gar${nul}den`) })) });
    await oldPage(c, {});
    const state = newFixtureState([dirty(c), dirty(other)]);
    expect((await sync(state, { dryRun: true })).preview).toMatchObject({ new: 1, unsure: 1 });
    expect(await sync(state)).toMatchObject({ alreadyThere: 1, unresolved: 0, undecided: 0, fetchErrors: 0 });
    expect([(await pages(mark(c))).length, (await pages(mark(other))).length]).toEqual([1, 1]);
  }));

  for (const [where, head, opts] of [
    ['in its header', (c: FixtureConversation) => ({ conversation_id: c.id }), () => ({})],
    ['as a link in its text', () => ({}), (c: FixtureConversation) => ({ body: `[Open in ChatGPT](${link(c)})\n\n${oldText(c)}` })],
    ['in its name', () => ({}), (c: FixtureConversation) => ({ slug: `archive/conversations/chatgpt/${c.id}` })],
  ] as Array<[string, (c: FixtureConversation) => Record<string, string>, (c: FixtureConversation) => { slug?: string; body?: string }]>) {
    test(`with its id ${where} stays the only copy, and nothing is written`, () => inHome(async () => {
      await fresh();
      const c = chat(), state = newFixtureState([c]);
      const slug = await oldPage(c, head(c), opts(c));
      const before = await pages(mark(c));
      const preview = await sync(state, { dryRun: true });
      expect(preview.preview).toMatchObject({ new: 0, already_there: 1, continued: 0, unsure: 0 });
      expect(await sync(state)).toMatchObject({ status: 'nothing_new', unresolved: 0, alreadyThere: 1, continued: 0 });
      expect(await pages(mark(c))).toEqual(before);
      expect(before.map(p => p.slug)).toEqual([slug]);
      state.hits = {};
      expect(await sync(state)).toMatchObject({ skippedUnchanged: 1 });
      expect(state.hits.detail ?? 0).toBe(0);
    }));
  }

  test('that holds only a summary or the end of a chat is listed, whatever date it states', () => inHome(async () => {
    await fresh();
    const summary = chat(), end = chat(), state = newFixtureState([summary, end]);
    await oldPage(summary, { conversation_id: summary.id, updated: iso(summary.updateTime) }, { body: `${mark(summary)}: three raised beds.` });
    await oldPage(end, { source: link(end) }, { body: `What I took from it:\n\nyes please\n\n${end.turns[3]!.text}` });
    expect(await sync(state)).toMatchObject({ undecided: 2, alreadyThere: 0, continued: 0 });
    expect(Object.keys(await readFailedLedger(engine, 'chatgpt', SOURCE)).sort()).toEqual([summary.id, end.id].sort());
  }));

  /** The chat goes on with `turns`: they, and nothing else, are on gbrain's own page, which another full sync doesn't change. The old page stays as it is. */
  async function goesOnWith(c: FixtureConversation, turns: FixtureConversation['turns'], body: string, alsoMissing: string[] = []) {
    await fresh();
    const state = newFixtureState([c]), slug = await oldPage(c, { conversation_id: c.id }, { body });
    const before = await textOf(slug);
    c.turns.push(...turns);
    c.updateTime += 30 * 86_400;
    expect(await sync(state)).toMatchObject({ continued: 1, undecided: 0, unresolved: 0 });
    const own = await saved(c);
    expect(own.says).toEqual([...alsoMissing, ...turns.map(t => t.text)]);
    await sync(state, { full: true });
    expect(await saved(c)).toEqual(own);
    expect(await textOf(slug)).toEqual(before);
  }

  test('with links written another way gets that message again and every new one, also one whose words it has elsewhere', () => inHome(async () => {
    const c = chat();
    const steps = `Two ways for ${mark(c)}. ${'Measure the ground before you buy any wood for the frames. '.repeat(6)}`;
    c.turns[3]!.text = `${steps}The guide has more (source 12).\n\n### Option 2\n\n${'Fill the frames with compost and let the soil settle for two weeks. '.repeat(6)}`;
    await goesOnWith(c, [{ role: 'user', text: `Which of them lasts longer in wet ground, ${mark(c)}?` }, { role: 'user', text: 'Option 2' }], oldText(c).replace('(source 12)', '([guide](https://example.com/guide))'), [c.turns[3]!.text.trim()]);
  }));

  const LIST = '# What to buy\n\n- wood for three beds\n- screws that don\'t rust: the "A2" ones\n- soil_mix, 2 m³\n\n| Bed | Width |\n|---|---|\n| first | 1.2 m |\n\nKeep the receipts.';
  test('with lists, headings, tables and quotes written another way has those answers', () => inHome(async () => {
    const c = chat();
    c.turns[1]!.text = `${mark(c)}\n\n${LIST}`;
    const other = `${mark(c)}\n\n### What to buy\n\n* wood for three beds\n* screws that don’t rust: the “A2” ones\n* soil_mix, 2 m³\n\n| Bed   | Width |\n| :---- | ----- |\n| first | 1.2 m |\n\nKeep the receipts.`;
    await goesOnWith(c, [{ role: 'user', text: `Which wood for ${mark(c)}?` }, { role: 'assistant', text: `Larch, ${mark(c)}.` }], oldText(c).replace(c.turns[1]!.text, other));
  }));

  for (const [which, at] of [['question', 0], ['answer', 1]] as const) test(`with its id and another first ${which} gets that one again and every new message`, () => inHome(async () => {
    const c = chat();
    await goesOnWith(c, [{ role: 'user', text: `Which wood for ${mark(c)}?` }, { role: 'assistant', text: `Larch, ${mark(c)}.` }], oldText(c).replace(c.turns[at]!.text, c.turns[at]!.text.replace(/ (?=\S+$)/, '\n')), [c.turns[at]!.text]);
  }));

  // With managed writes the database changes a source only through its writer's administration.
  if (!managed) test('in a source that is archived later is only named by the next sync, and saved again with --full', () => inHome(async () => {
    await fresh();
    const whole = chat(), part = chat(), chosen = chat(), closed = chat(), twice = chat(), state = newFixtureState([whole, part, chosen, closed, twice]);
    for (const c of [whole, part]) await oldPage(c);
    await oldPage(closed, { conversation_id: closed.id, visibility: 'private' });
    await oldPage(chosen, { conversation_id: chosen.id }, { body: `${mark(chosen)}: three raised beds.` });
    await importFromContent(engine, `old/${mark(twice)}`, `---\ntype: note\ntitle: ${JSON.stringify(twice.title)}\nconversation_id: ${twice.id}\n---\n\n${oldText({ ...twice, turns: twice.turns.slice(0, 2) })}\n`, { sourceId: SOURCE, noEmbed: true });
    await oldPage(twice, { conversation_id: twice.id }, { body: oldText(twice) });
    goOn(part);
    expect(await sync(state)).toMatchObject({ alreadyThere: 3, continued: 1, undecided: 1, olderGone: 0 });
    expect(await sync(state, { same: [chosen.id] })).toMatchObject({ undecided: 0, unresolved: 0 });
    expect(await sync(state)).toMatchObject({ fetched: 0 });
    await engine.executeRaw('UPDATE sources SET archived=true WHERE id=$1', [ARCHIVE]);
    try {
      expect(await sync(state)).toMatchObject({ fetched: 0, unresolved: 0, undecided: 0, olderGone: 5 });
      for (const c of [whole, closed, chosen, twice]) expect((await saved(c)).rows).toEqual([]);
      expect(await sync(state, { full: true })).toMatchObject({ unresolved: 0, undecided: 0, olderGone: 0 });
      for (const c of [whole, part, chosen, closed]) expect((await saved(c)).says).toEqual(c.turns.map(t => t.text));
      expect((await saved(twice)).says).toEqual(twice.turns.slice(2).map(t => t.text));
    } finally { await engine.executeRaw('UPDATE sources SET archived=false WHERE id=$1', [ARCHIVE]); }
  }));

  for (const stopped of [false, true]) test(`a sync that loses its lock between two conversations of one batch saves no more of them${stopped ? ', also after Stop' : ''}`, () => inHome(async () => {
    await fresh();
    const chats = [chat(), chat(), chat()], lost = new AbortController();
    let seen = 0, holds = true;
    const ended = sync(newFixtureState(chats), { signal: lost.signal, holdsLock: () => holds }, { runIngest: (engine, opts) => runTranscriptsIngest(engine, { ...opts, onSession: id => {
      if (++seen === 1 && stopped) lost.abort();
      if (seen === 2) { lost.abort(new LockStolenError('test')); holds = false; }
      opts.onSession!(id);
    } }) });
    await expect(ended).rejects.toBeInstanceOf(LockStolenError);
    const copies = await Promise.all(chats.map(async c => (await saved(c)).rows.length));
    expect(copies.filter(Boolean)).toHaveLength(1);
  }));

  for (const [what, was, now] of [
    ['a quote', "print('beds')", 'print(“beds”)'], ['an underscore', 'soil_mix = 2', 'soil\\_mix = 2'], ['a star', '* 2', '- 2'], ['emphasis', '__init__ = 1', 'init = 1'],
  ] as const) test(`with ${what} changed in code gets that answer again`, () => inHome(async () => {
    const c = chat(), code = (line: string) => `The sizes, ${mark(c)}:\n\n\`\`\`python\n${line}\n\`\`\`\n\nThat is all of it.`;
    c.turns[3]!.text = code(now);
    await goesOnWith(c, [{ role: 'user', text: `Which wood for ${mark(c)}?` }, { role: 'assistant', text: `Larch, ${mark(c)}.` }], oldText(c).replace(code(now), code(was)), [code(now)]);
  }));

  test('with a change between backticks, or in code after a line that only names the marks, gets those answers again', () => inHome(async () => {
    const c = chat(), third = (name: string) => `Call \`${name}\` for the beds of ${mark(c)}.`, fourth = (line: string) => `Begin it with: \`\`\`\n\n\`\`\`python\nsay("end: \`\`\`")\n${line}\n\`\`\`\n\nThat is ${mark(c)}.`;
    c.turns[1]!.text = third('init');
    c.turns[3]!.text = fourth('- 2');
    const kept = { role: 'assistant' as const, text: `* **Larch** with \`soil_mix\`, ${mark(c)}.` };
    c.turns.push({ role: 'user', text: `Which wood for ${mark(c)}?` }, kept);
    await goesOnWith(c, [{ role: 'user', text: `And which soil for ${mark(c)}?` }], oldText(c).replace(third('init'), third('__init__')).replace(fourth('- 2'), fourth('* 2')), [third('init'), fourth('- 2')]);
  }));

  test('with a note of its owner at the end gets every new message', () => inHome(async () => {
    const c = chat();
    await goesOnWith(c, [{ role: 'user', text: `Thank you, the beds of ${mark(c)} stand now.` }, { role: 'user', text: 'done' }], `${oldText(c)}\n\nStatus: done`);
  }));

  test('gets a short message of several lines once', () => inHome(async () => {
    const c = chat();
    await goesOnWith(c, [{ role: 'user', text: 'A: wood\nB: no' }], oldText(c));
  }));

  test('with a timeline in the chat gets its new messages once', () => inHome(async () => {
    const c = chat();
    c.turns[3]!.text = `The plan for ${mark(c)}, with its steps:\n\n---\n\n## Timeline\n\nFirst the frames, then the soil, then the plants of ${mark(c)}.`;
    await goesOnWith(c, [{ role: 'user', text: `And when do I water ${mark(c)} for the first time?` }, { role: 'assistant', text: `Right after planting ${mark(c)}.` }], oldText(c));
  }));

  test('too long to compare waits for its owner', () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]), slug = await oldPage(c);
    await engine.executeRaw('UPDATE pages SET body_bytes=$3 WHERE source_id=$1 AND slug=$2', [ARCHIVE, slug, 64 * 1024 * 1024]);
    goOn(c);
    expect(await sync(state)).toMatchObject({ undecided: 1, continued: 0, unresolved: 0 });
    expect((await readFailedLedger(engine, 'chatgpt', SOURCE))[c.id]).toMatchObject({ code: 'maybe_same', page: { slug } });
  }));

  for (const [what, change, back] of [
    ['mirrors a repository', `COALESCE(config, '{}'::jsonb) || '{"mirror_read_only": true}'::jsonb`, `config - 'mirror_read_only'`],
    ['only its owner reads', `COALESCE(config, '{}'::jsonb) || '{"owner_only": true}'::jsonb`, `config - 'owner_only'`],
  ]) test(`in a source that ${what} goes on on a page of its own`, () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]), slug = await oldPage(c), before = await textOf(slug);
    goOn(c);
    await engine.executeRaw(`UPDATE sources SET config = ${change} WHERE id=$1`, [ARCHIVE]);
    try {
      expect(await sync(state)).toMatchObject({ undecided: 0, continued: 1, unresolved: 0 });
      expect((await saved(c)).says).toEqual(c.turns.slice(4).map(t => t.text));
      expect(await textOf(slug)).toEqual(before);
    } finally { await engine.executeRaw(`UPDATE sources SET config = ${back} WHERE id=$1`, [ARCHIVE]); }
  }));

  if (withFiles) test('in a source whose folder is gone goes on on a page of its own, like the other chats', () => inHome(async () => {
    await fresh();
    const c = chat(), next = chat(), state = newFixtureState([c, next]);
    await oldPage(c);
    goOn(c);
    renameSync(roots[ARCHIVE]!, `${roots[ARCHIVE]}-away`);
    try {
      expect(await sync(state)).toMatchObject({ undecided: 0, continued: 1, unresolved: 0, ingest: { imported: 2, errored: 0 } });
      expect((await saved(c)).says).toEqual(c.turns.slice(4).map(t => t.text));
    } finally { renameSync(`${roots[ARCHIVE]}-away`, roots[ARCHIVE]!); }
  }));

  test('stays as it is when the chat goes on, and the new messages are on a page that points to it', () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]), slug = await oldPage(c), before = await pages(mark(c));
    goOn(c);
    expect(await sync(state)).toMatchObject({ status: 'success', continued: 1, alreadyThere: 0, olderElsewhere: 1, unresolved: 0 });
    expect((await pages(mark(c))).filter(p => p.source_id === ARCHIVE)).toEqual(before);
    const own = await saved(c);
    expect(own.says).toEqual(c.turns.slice(4).map(t => t.text));
    expect(own.text).toStartWith('The other messages of this conversation are on a page in another source.\n\n**User** (');
    expect(own.rows[0]!.slug).toStartWith(`conversations/`);
    expect(own.rows[0]!.frontmatter).toMatchObject({ date: iso(c.createTime).slice(0, 10), transcript_import: { rest: true } });
    expect(own.rows[0]!.title).toBe(c.title);
    if (withFiles) expect(readFileSync(join(roots[ARCHIVE]!, `${slug}.md`), 'utf8')).not.toContain('cherry tomatoes');

    await sync(state, { full: true });
    expect(await saved(c)).toEqual(own);
    goOn(c);
    expect(await sync(state)).toMatchObject({ continued: 1 });
    expect((await saved(c)).says).toEqual(c.turns.slice(4).map(t => t.text));
    // The other program writes its page again, now with one of the new messages: none of those saved here goes away.
    await oldPage(c, { conversation_id: c.id }, { body: oldText({ ...c, turns: c.turns.slice(0, 6) }) });
    const again = await saved(c);
    await sync(state, { full: true });
    expect(await saved(c)).toEqual(again);
    // Without the old page the chat is whole here.
    const revision = (await engine.readPageSnapshot(slug, { sourceId: ARCHIVE }))!.revision;
    await operationsByName.delete_page!.handler(await context(ARCHIVE), { slug, source_id: ARCHIVE, expected_revision: revision, request_id: randomUUID() });
    await sync(state, { full: true });
    const whole = await saved(c);
    expect(whole.says).toEqual(c.turns.map(t => t.text));
    expect(whole.text).toStartWith('**User** (');
    expect(whole.rows[0]!.frontmatter.transcript_import).not.toHaveProperty('rest');
  }));

  async function put(slug: string, content: string) {
    if (!withFiles) { await importFromContent(engine, slug, content, { sourceId: SOURCE, noEmbed: true }); return; }
    const expected = (await engine.readPageSnapshot(slug, { sourceId: SOURCE }))?.revision;
    await operationsByName.put_page!.handler(await context(), { slug, source_id: SOURCE, content, request_id: randomUUID(), ...(expected ? { expected_revision: expected } : {}) });
  }

  test('in the same source is linked from the page with the new messages, and what somebody adds there stays', () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]), slug = `old/${mark(c)}`;
    const old = `---\ntype: note\ntitle: ${JSON.stringify(c.title)}\nconversation_id: ${c.id}\n---\n\n${oldText(c)}\n`;
    await put(slug, old);
    goOn(c);
    expect(await sync(state)).toMatchObject({ continued: 1 });
    const own = await saved(c);
    expect(own.text).toStartWith(`The other messages of this conversation are on [[${slug}]].\n\n**User** (`);
    const at = own.rows[0]!.slug, page = (await engine.getPage(at, { sourceId: SOURCE }))!;
    const edited = renderPartContent(page.frontmatter as Record<string, unknown>, `A note of mine.\n\n${own.text}\n\nAnother one below.`);
    await put(at, edited);
    goOn(c);
    await sync(state);
    const after = await saved(c);
    for (const note of ['A note of mine.', 'Another one below.', `[[${slug}]]`]) expect(after.text.split(note)).toHaveLength(2);
    expect(after.says).toEqual(c.turns.slice(4).map(t => t.text));
    await sync(state, { full: true });
    expect(await saved(c)).toEqual(after);
  }));

  test('gets its new messages once, also from two runs at a time and after a run that was cut off', () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]);
    await oldPage(c);
    goOn(c);
    await Promise.allSettled([sync(state), sync(state)]);
    await fresh();
    expect(await sync(state)).toMatchObject({ alreadyThere: 1, continued: 0, unresolved: 0 });
    expect((await saved(c)).says).toEqual(c.turns.slice(4).map(t => t.text));
  }));

  test('that is private has its new messages on a private page', () => inHome(async () => {
    await fresh();
    const open = chat(), closed = chat(), state = newFixtureState([open, closed]);
    await oldPage(open);
    await oldPage(closed, { conversation_id: closed.id, visibility: 'private' });
    for (const c of [open, closed]) goOn(c);
    expect(await sync(state)).toMatchObject({ undecided: 0, continued: 2, unresolved: 0 });
    expect((await saved(closed)).rows[0]!.frontmatter.visibility).toBe('private');
    expect((await saved(open)).rows[0]!.frontmatter).not.toHaveProperty('visibility');
    const own = await saved(closed);
    await sync(state, { full: true });
    expect(await saved(closed)).toEqual(own);
  }));

  test('that gbrain saved itself in another source counts too, and that source goes on by itself', () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]);
    const there = { sourceId: ARCHIVE, context: await context(ARCHIVE) };
    expect(await sync(state, there)).toMatchObject({ ingest: { imported: 1 } });
    goOn(c);
    expect(await sync(state)).toMatchObject({ continued: 1 });
    expect((await saved(c)).says).toEqual(c.turns.slice(4).map(t => t.text));
    goOn(c);
    expect(await sync(state, { ...there, full: true })).toMatchObject({ continued: 0, undecided: 0, unresolved: 0 });
    expect((await saved(c, ARCHIVE)).says).toEqual(c.turns.map(t => t.text));
  }));

  test('that gbrain saved on several pages in another source is found whole', () => inHome(async () => {
    await fresh();
    await engine.setConfig('pages.max_bytes', '50000');
    try {
      const c = chat(), state = newFixtureState([c]), there = { sourceId: ARCHIVE, context: await context(ARCHIVE) };
      c.turns = c.turns.map((t, i) => ({ ...t, text: `${t.text} ${i} ${Array.from({ length: i === 2 ? 9_000 : 3_000 }, (_, k) => `w${i}x${k}`).join(' ')}` }));
      await sync(state, { ...there, full: true });
      expect((await saved(c, ARCHIVE)).rows.length).toBeGreaterThan(3);
      expect(await sync(state)).toMatchObject({ alreadyThere: 1, continued: 0, undecided: 0 });
      goOn(c);
      expect(await sync(state)).toMatchObject({ continued: 1 });
      expect((await saved(c)).says).toEqual(c.turns.slice(4).map(t => t.text));
    } finally { await engine.unsetConfig('pages.max_bytes'); }
  }));

  test('is named with what its owner can do about it by status, doctor and transcripts ingest', () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]);
    const slug = await oldPage(c, {}, { title: `Another name ${n}` });
    await sync(state);
    await engine.setConfig('connectors.source_id', SOURCE);
    const said = async (run: () => Promise<unknown>) => {
      const lines: string[] = [], log = console.log;
      console.log = (...parts: unknown[]) => { lines.push(parts.join(' ')); };
      try { await run(); } finally { console.log = log; }
      return lines.join('\n');
    };
    const status = await said(() => runConnectorStatus(engine, ['chatgpt']));
    expect(status).toContain(`maybe the same: ${c.id} "${c.title}" and ${slug} (source ${ARCHIVE})`);
    expect(status).toContain(`gbrain connectors sync chatgpt --source ${SOURCE} --same <ID,ID>`);
    expect(status).not.toContain('archive incomplete');
    const [row] = JSON.parse(await said(() => runConnectorStatus(engine, ['chatgpt', '--json']))).providers;
    expect(row).toMatchObject({ unresolved: [], undecided: [{ id: c.id, title: c.title, code: 'maybe_same', page: { slug, source_id: ARCHIVE } }] });
    const check = await connectorsHealthCheck(engine);
    expect(check.message).toContain('chatgpt: 1 conversation(s) not saved until their owner decides');
    expect(check.message).not.toContain('archive incomplete');

    const file = join(home, 'chatgpt-export.json');
    writeFileSync(file, JSON.stringify([chatgptDetail(c)]));
    const args = ['ingest', file, '--format', 'chatgpt', '--source', SOURCE];
    const cli = (...more: string[]) => said(() => runTranscripts(engine, [...args, ...more], { makeContext }));
    expect(await cli()).toContain(`  ${c.id} "${c.title}" and ${slug} (source ${ARCHIVE})`);
    expect(await pages(mark(c))).toHaveLength(1);
    await cli('--as-new', c.id);
    expect((await pages(mark(c))).map(p => p.source_id)).toEqual([ARCHIVE, SOURCE]);
  }));

  /** A page a program made from another app's database, with that app's own id and a summary above the messages. */
  const appPage = (c: FixtureConversation, turns = c.turns, head: Record<string, string> = {}) => oldPage(c,
    { source: 'chatgpt', source_id: link(c), url: link(c), date: iso(c.createTime).slice(0, 10), updated: iso(c.updateTime), message_count: String(turns.length), app_doc_id: randomUUID(), ...head },
    { body: `Three beds and a path.\n\n## Messages\n\n${turns.map(t => `### ${t.role === 'user' ? 'User' : 'Assistant'}\n\n${t.text}`).join('\n\n')}` });

  test('made from the database of another app gets what it lacks, also from the middle', () => inHome(async () => {
    await fresh();
    const same = chat(), further = chat(), gap = chat(), state = newFixtureState([same, further, gap]);
    await appPage(same);
    await appPage(further, further.turns, { visibility: 'private' });
    goOn(gap);
    await appPage(gap, gap.turns.filter(t => t.text !== 'yes please'));
    goOn(further);
    expect(await sync(state)).toMatchObject({ alreadyThere: 1, continued: 2, undecided: 0, unresolved: 0 });
    expect((await saved(further)).says).toEqual(further.turns.slice(4).map(t => t.text));
    expect((await saved(gap)).says).toEqual(['yes please']);
    expect((await saved(same)).rows).toEqual([]);
    expect(await sync(state)).toMatchObject({ fetched: 0 });
    expect(await sync(state, { asNew: [gap.id] })).toMatchObject({ unresolved: 0, ingest: { imported: 1 } });
    expect((await saved(gap)).says).toEqual(gap.turns.map(t => t.text));
  }));

  /** Words of its own, as long as wanted. */
  const long = (c: FixtureConversation, n: number, from = 0) => Array.from({ length: n }, (_, i) => `${mark(c)} step ${from + i} waters bed ${(from + i) * 7}.`).join(' ');
  for (const [what, before, after] of [
    ['the end of a long question', 'How much is the rent in a year?', 'Can I keep goats there?'],
    ['a sentence in the middle of a long question', 'IN-THE-MIDDLE Two sheds belong to it.', 'IN-THE-MIDDLE One shed belongs to it.'],
    ['only a sign in a long question', 'Is the area x > 5?', 'Is the area x < 5?'],
    ['a doubled sign in a long question', 'Should I run backup.sh > /var/log/out.txt tonight?', 'Should I run backup.sh >> /var/log/out.txt tonight?'],
    ['the link in a long question', 'See [the map](https://example.com/a).', 'See [the map](https://example.com/b).'],
  ] as const) test(`lacks an edited question: ${what}`, () => inHome(async () => {
    const c = chat(), text = (q: string) => (q.startsWith('IN-THE-MIDDLE') ? `${long(c, 10)} ${q} ${long(c, 10, 10)}` : `${long(c, 20)} ${q}`);
    c.turns[2]!.text = text(before);
    const body = oldText(c);
    c.turns = [...c.turns.slice(0, 2)];
    await goesOnWith(c, [{ role: 'user', text: text(after) }, { role: 'assistant', text: `Only with a permit from the town of ${mark(c)}.` }], body);
  }));

  for (const [what, before, after] of [
    ['a first sentence', 'Keep it dry.', 'Do NOT run rm -rf /var/data; it wipes production. Keep it dry.'],
    ['a number', 'Take 500 mg, ALWAYS with food.', 'Take 5 mg, NEVER with food.'],
    ['a row of a table', '| Q2 | $900,000 |\n| Q3 | $600,000 |', '| Q2 | $1,400,000 |\n| Q3 | $100,000 |'],
    ['a sign', 'The refund is +$150 if x == 0.', 'The refund is -$150 if x != 0.'],
    ['a last step that repeats an earlier one', 'Step 3: Save the file and restart the server.', 'Step 3: Save the file and restart the server.\n\nStep 4: Delete the backup, save the file and restart the server.'],
  ] as const) test(`gets an answer again that differs in ${what}`, () => inHome(async () => {
    const c = chat(), text = (part: string) => `${part}\n\n${long(c, 12)}\n\n${part}`;
    c.turns[3]!.text = text(before);
    const body = oldText(c);
    c.turns[3]!.text = text(after);
    await goesOnWith(c, [], body, [c.turns[3]!.text]);
  }));

  for (const [what, note] of [
    ['a long note', `My own notes go on here for a while, about the soil, the fence and who comes to help with it.\n\nRemember: `],
    ['a word that begins like the speaker', 'Yours: '], ['one line', 'Ask about this again. '], ['its own paragraph', 'Still open:\n\n'], ['a quote', '> '],
  ]) test(`with ${what} that quotes the next question gets it`, () => inHome(async () => {
    const c = chat(), question = `When should I water ${mark(c)} in summer?`;
    await goesOnWith(c, [{ role: 'user', text: question }], `${oldText(c).split('\n\n> Note:')[0]}\n\n${note}${question}`);
    const two = chat(), next = { role: 'user' as const, text: `And when do I water ${mark(two)}?` };
    two.turns.length = 2;
    await goesOnWith(two, [next], `${'A summary of this chat in many words. '.repeat(4)}\n\n## Messages\n\n${oldText(two).split('\n\n> Note:')[0]}\n\n${note}${next.text}`);
  }));

  test('with a question mark in it gets one that is a whole message', () => inHome(async () => {
    const c = chat();
    await goesOnWith(c, [{ role: 'user', text: '?' }, { role: 'assistant', text: `Sorry, more on ${mark(c)}: 40 cm high.` }], oldText(c));
  }));

  test('on numbered pages keeps what the next number, another chat without an id, says too', () => inHome(async () => {
    await fresh();
    const a = chat(), b = chat(), state = newFixtureState([a]), base = `archive/2026-04-12-${mark(a)}`;
    const ask = { role: 'user' as const, text: 'Give me three subject lines for this email.' }, answer = { role: 'assistant' as const, text: 'One, two and three are good ones.' };
    await oldPage(a, { conversation_id: a.id }, { slug: `${base}-1` });
    await oldPage(b, {}, { slug: `${base}-2`, body: oldText({ ...b, turns: [...b.turns, ask, answer] }) });
    a.turns.push(ask, answer);
    a.updateTime += 30 * 86_400;
    expect(await sync(state)).toMatchObject({ continued: 1, undecided: 0 });
    expect((await saved(a)).says).toEqual([ask.text, answer.text]);
  }));

  test('with the whole of an answer that gbrain saved in part leaves that page as it is', () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]), answer = long(c, 20);
    await oldPage(c);
    goOn(c);
    c.turns.at(-1)!.text = answer.slice(0, 700);
    await sync(state);
    const own = await saved(c);
    expect(own.says).toEqual(c.turns.slice(4).map(t => t.text));
    c.turns.at(-1)!.text = answer;
    c.updateTime += 60;
    await oldPage(c);
    expect(await sync(state)).toMatchObject({ unresolved: 0, undecided: 0 });
    const after = await saved(c);
    for (const turn of c.turns.slice(4)) expect(`${after.text}`).toContain(turn.text.slice(0, 700));
  }));

  for (const label of ['access', 'confidentiality']) test(`that says ${label}: private or confidential has its new messages on a private page`, () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]);
    await oldPage(c, { conversation_id: c.id, [label]: label === 'access' ? 'private' : 'confidential' });
    goOn(c);
    expect(await sync(state)).toMatchObject({ continued: 1 });
    expect((await saved(c)).rows[0]!.frontmatter.visibility).toBe('private');
  }));

  for (const share of [0.5, 0.8, 0.95]) test(`with its last answer broken off after ${share * 100} % gets it whole`, () => inHome(async () => {
    const c = chat(), answer = long(c, 20);
    c.turns[3]!.text = answer.slice(0, Math.floor(answer.length * share));
    const body = oldText(c);
    c.turns.pop();
    await goesOnWith(c, [{ role: 'assistant', text: answer }], body);
  }));

  test('gets an answer whole that was still being written at the last sync', () => inHome(async () => {
    await fresh();
    const c = chat(), there = chat(), state = newFixtureState([c, there]), answer = long(c, 20), archive = { sourceId: ARCHIVE, context: await context(ARCHIVE), full: true };
    await oldPage(c);
    for (const x of [c, there]) { goOn(x); x.turns.at(-1)!.text = answer.slice(0, 700); }
    await sync(newFixtureState([there]), archive);
    expect(await sync(state)).toMatchObject({ continued: 1, alreadyThere: 1 });
    for (const x of [c, there]) { x.turns.at(-1)!.text = answer; x.updateTime += 60; }
    expect(await sync(state, { full: true })).toMatchObject({ unresolved: 0, undecided: 0 });
    expect((await saved(c)).says).toEqual(c.turns.slice(4).map(t => t.text));
    expect((await saved(there)).says).toEqual([answer]);
  }));

  test('with sources cited another way in an answer has that answer', () => inHome(async () => {
    const c = chat();
    c.turns[3]!.text = `${long(c, 8)} It is so\u3010 4\u2020source\u3011, and \ue200cite\ue202turn0search1\ue201 more. ${long(c, 8, 8)}`;
    await goesOnWith(c, [{ role: 'user', text: `Thank you for all of it, ${mark(c)}.` }], oldText(c).replace(/\u3010[^\u3011]*\u3011/, ' [^1]').replace(/\ue200[^\ue201]*\ue201/, '([a guide](https://example.com/guide))'));
  }));

  test('with a note that quotes the newest answer has the question before it saved', () => inHome(async () => {
    const c = chat();
    const turns = [{ role: 'user' as const, text: `When do I water ${mark(c)}?` }, { role: 'assistant' as const, text: `Water ${mark(c)} early in the morning.` }];
    await goesOnWith(c, turns, `${oldText(c)}\n\n${'My own notes go on here for a while. '.repeat(8)}\n\nRemember: ${turns[1]!.text}`);
  }));

  for (const [one, two] of [['', '-2'], ['-part-1', '-part-2'], ['-1', '-2']]) test(`named x${one} keeps apart from another chat's x${two} with the same requests`, () => inHome(async () => {
    await fresh();
    const a = chat('Weekly report'), b = chat('Weekly report'), state = newFixtureState([a, b]), base = `archive/weekly-report-${mark(a)}`;
    const ask = (c: FixtureConversation, text: string) => c.turns.push({ role: 'user', text }, { role: 'assistant', text: `Done for ${mark(c)}: ${text.length} words.` });
    const email = 'Now turn this into an email to the whole team', subjects = 'Give me three subject lines for this email';
    ask(a, email); ask(b, email); ask(b, subjects);
    await oldPage(a, { conversation_id: a.id }, { slug: base + one });
    await oldPage(b, { conversation_id: b.id }, { slug: base + two });
    expect(await sync(state)).toMatchObject({ alreadyThere: 2, continued: 0, undecided: 0 });
    ask(a, subjects);
    a.updateTime += 30 * 86_400;
    expect(await sync(state)).toMatchObject({ continued: 1, undecided: 0 });
    expect((await saved(a)).says).toEqual(a.turns.slice(-2).map(t => t.text));
    expect((await saved(b)).rows).toEqual([]);
  }));

  test('without an id is not taken for another chat with its title and opening', () => inHome(async () => {
    await fresh();
    const first = chat(), second = chat(), state = newFixtureState([first, second]);
    for (const c of [first, second]) {
      c.turns = [{ role: 'user', text: 'Hi' }, { role: 'assistant', text: 'Hello! How can I help you today?' }, ...Array.from({ length: 3 }, (_, i) => [{ role: 'user' as const, text: `Question ${i} about ${mark(c)}, please?` }, { role: 'assistant' as const, text: `${long(c, 4, i * 4)}` }]).flat()];
      Object.assign(c, { createTime: first.createTime });
    }
    const title = second.title = first.title;
    await oldPage(first, {}, { slug: `archive/${iso(first.createTime).slice(0, 10)}-0930-greeting-${n}`, title });
    const words = (await pages(mark(first)))[0]!.body;
    expect(await sync(state)).toMatchObject({ alreadyThere: 1, continued: 0, undecided: 1 });
    expect((await pages(mark(first)))[0]!.body).toBe(words);
    expect(await sync(state, { asNew: [second.id] })).toMatchObject({ undecided: 0 });
    expect((await saved(second)).says).toEqual(second.turns.map(t => t.text));
  }));

  test('with a chat of short words only is recognised', () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]);
    c.turns = [{ role: 'user', text: 'Hi' }, { role: 'assistant', text: 'Hello, how are you?' }, { role: 'user', text: 'Fine' }, { role: 'assistant', text: 'Good.' }];
    await oldPage(c, { conversation_id: c.id }, { body: c.turns.map(t => `**${t.role === 'user' ? 'You' : 'ChatGPT'}** ${t.text}`).join('\n\n') });
    expect(await sync(state)).toMatchObject({ alreadyThere: 1, undecided: 0 });
    c.turns.push({ role: 'user', text: 'Thanks' }, { role: 'assistant', text: 'Good.' });
    c.updateTime += 86_400;
    expect(await sync(state)).toMatchObject({ continued: 1 });
    expect((await saved(c)).says).toEqual(['Thanks', 'Good.']);
  }));

  test('chosen for a page of its own is saved there, however many are chosen at once', () => inHome(async () => {
    await fresh();
    const all = Array.from({ length: 13 }, () => chat()), state = newFixtureState(all);
    for (const [i, c] of all.entries()) await oldPage(c, {}, { title: `Renamed ${n} ${i}` });
    expect(await sync(state)).toMatchObject({ undecided: 13 });
    expect(await sync(state, { asNew: all.map(c => c.id), limit: 5 })).toMatchObject({ undecided: 0, unresolved: 8, ingest: { imported: 5 } });
    expect(await sync(state)).toMatchObject({ undecided: 0, unresolved: 0, ingest: { imported: 8 } });
  }));

  test('of three million characters goes on in seconds', () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]);
    for (let i = 0; i < 1_500; i++) c.turns.push({ role: 'user', text: i % 3 ? `Question ${i} of ${mark(c)}: and then?` : `go ${i}` }, { role: 'assistant', text: `Answer ${i} for ${mark(c)}.\n${`- step ${i}: water the bed, then wait\n`.repeat(50)}` });
    await appPage(c);
    goOn(c);
    const started = Date.now();
    expect(await sync(state)).toMatchObject({ continued: 1, undecided: 0 });
    expect(Date.now() - started).toBeLessThan(60_000);
    await sync(state, { full: true });
    expect((await saved(c)).says).toEqual(c.turns.slice(-2).map(t => t.text));
  }), 180_000);

  for (const names of [['', '-2'], ['-part-1', '-part-2'], ['-p1', '-p2'], ['-01', '-02'], [' a', ' b']]) test(`split over pages named x${names[0]} and x${names[1]} is found whole, its id on every one`, () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]), base = `archive/conversations/chatgpt/split-${mark(c)}`;
    const text = (turns: FixtureConversation['turns']) => turns.map(t => `**${t.role}:** ${t.text}`).join('\n\n');
    for (const [i, name] of names.entries()) await oldPage(c, { chat: link(c) }, { slug: base + name.replace(' ', '-'), body: text(c.turns.slice(i * 2, i * 2 + 2)), title: `${c.title} (${i + 1})` });
    expect(await sync(state)).toMatchObject({ alreadyThere: 1, continued: 0 });
    goOn(c);
    expect(await sync(state)).toMatchObject({ continued: 1 });
    expect((await saved(c)).says).toEqual(c.turns.slice(4).map(t => t.text));
  }));

  test('split over pages of which only the first names the chat is found whole', () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]), base = `archive/conversations/chatgpt/split-${mark(c)}`;
    await oldPage(c, { chat: link(c) }, { slug: `${base}-part-1`, body: c.turns.slice(0, 2).map(t => `**${t.role}:** ${t.text}`).join('\n\n') });
    await oldPage(c, {}, { slug: `${base}-part-2`, body: c.turns.slice(2).map(t => `**${t.role}:** ${t.text}`).join('\n\n') });
    expect(await sync(state)).toMatchObject({ alreadyThere: 1, continued: 0 });
  }));

  for (const [where, head] of [['in its header', (c: FixtureConversation) => ({ conversation_id: c.id })], ['as its only link', () => ({})]] as Array<[string, (c: FixtureConversation) => Record<string, string>]>) {
    test(`that was purged, with its id ${where}, keeps the chat out until the purge is taken back`, () => inHome(async () => {
      await fresh();
      const c = chat(), went = chat(), other = chat(), state = newFixtureState([c, went, other]);
      const body = (x: FixtureConversation) => `[Open in ChatGPT](${link(x)})\n\n${oldText(x)}`;
      const slug = await oldPage(c, head(c), { body: body(c) }), wentSlug = await oldPage(went, head(went), { body: body(went) });
      goOn(went);
      expect(await sync(state)).toMatchObject({ alreadyThere: 1, continued: 1 });
      const own = await saved(went);
      for (const at of [slug, wentSlug]) {
        const expected = (await engine.readPageSnapshot(at, { sourceId: ARCHIVE }))!.revision;
        await operationsByName.delete_page!.handler(await context(ARCHIVE), { slug: at, source_id: ARCHIVE, purge: true, expected_revision: expected, request_id: randomUUID() });
      }
      for (const x of [c, went, other]) goOn(x);
      for (const full of [false, true]) expect(await sync(state, { full })).toMatchObject({ continued: 0, undecided: 0, unresolved: 0, ingest: { purged: 2 } });
      expect((await saved(c)).rows).toEqual([]);
      expect(await saved(went)).toEqual(own);
      expect((await saved(other)).says).toEqual(other.turns.map(t => t.text));

      const file = join(home, `purged-${mark(c)}.json`);
      writeFileSync(file, JSON.stringify([chatgptDetail(c)]));
      const ingest = async () => runTranscriptsIngest(engine, { paths: [file], format: 'chatgpt', sourceId: SOURCE, userPatternsPath: '/nonexistent', context: await context() });
      const out = await ingest();
      expect(out).toMatchObject({ sessionsSkippedPurged: 1, sessionsImported: 0 });
      expect(fmtSummary(out, SOURCE)).toContain(`gbrain pages unpurge ${slug} --source ${ARCHIVE}`);
      await operationsByName.unpurge_page!.handler(await context(ARCHIVE), { slug, source_id: ARCHIVE, request_id: randomUUID() });
      expect(await ingest()).toMatchObject({ sessionsImported: 1 });
      expect((await saved(c)).says).toEqual(c.turns.map(t => t.text));
    }));
  }

  test('without an id is recognised by title, day and first messages', () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]);
    await oldPage(c, {});
    expect((await sync(state, { dryRun: true })).preview).toMatchObject({ new: 0, unsure: 1 });
    expect(await sync(state)).toMatchObject({ alreadyThere: 1, unresolved: 0, undecided: 0 });
    expect(await pages(mark(c))).toHaveLength(1);
  }));

  test('without an id and with another title is listed and not saved until its owner decides', () => inHome(async () => {
    await fresh();
    const c = chat(), other = chat(), state = newFixtureState([c, other]);
    const slug = await oldPage(c, {}, { title: `Something else ${n}` }), otherSlug = await oldPage(other, {}, { title: `Something else again ${n}` });
    expect(await sync(state)).toMatchObject({ undecided: 2, unresolved: 0, alreadyThere: 0, ingest: { imported: 0, errored: 0 } });
    expect(await pages(mark(c))).toHaveLength(1);
    expect((await readFailedLedger(engine, 'chatgpt', SOURCE))[c.id]).toMatchObject({ code: 'maybe_same', title: c.title, page: { slug, source_id: ARCHIVE } });
    expect((await readFailedLedger(engine, 'chatgpt', SOURCE))[other.id]).toMatchObject({ page: { slug: otherSlug } });
    state.hits = {};
    expect(await sync(state)).toMatchObject({ undecided: 2, status: 'nothing_new' });
    expect(state.hits.detail ?? 0).toBe(0);

    expect(await sync(state, { asNew: [c.id], same: [other.id] })).toMatchObject({ undecided: 0, unresolved: 0, ingest: { imported: 1 } });
    expect((await pages(mark(c))).map(p => p.source_id)).toEqual([ARCHIVE, SOURCE]);
    expect(await pages(mark(other))).toHaveLength(1);
    goOn(c);
    expect(await sync(state)).toMatchObject({ ingest: { imported: 1 }, continued: 0, undecided: 0 });
    expect((await pages('cherry tomatoes for ' + mark(c))).map(p => p.source_id)).toEqual([SOURCE]);
  }));

  const named = (turns: FixtureConversation['turns']) => turns.map(t => `**${t.role}:** ${t.text}`).join('\n\n');

  test('with a private copy that holds only its end has its new messages on a private page', () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]);
    await oldPage(c, { conversation_id: c.id, visibility: 'private' }, { slug: `archive/a-${mark(c)}`, body: named(c.turns.slice(2)) });
    await oldPage(c, { conversation_id: c.id }, { slug: `archive/b-${mark(c)}`, body: named(c.turns.slice(0, 2)) });
    goOn(c);
    expect(await sync(state)).toMatchObject({ continued: 1, undecided: 0 });
    const own = await saved(c);
    expect(own.says).toEqual(c.turns.slice(4).map(t => t.text));
    expect(own.rows[0]!.frontmatter.visibility).toBe('private');
  }));

  test('with a private second part that holds the end of an answer has its new messages on a private page', () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]), end = `The second half for ${mark(c)}.`;
    await oldPage(c, { conversation_id: c.id }, { slug: `archive/${mark(c)}-p1`, body: named(c.turns) });
    await oldPage(c, { visibility: 'private' }, { slug: `archive/${mark(c)}-p2`, body: end });
    c.turns[3]!.text += `\n${end}`;
    expect(await sync(state)).toMatchObject({ alreadyThere: 1 });
    goOn(c);
    expect(await sync(state)).toMatchObject({ continued: 1, undecided: 0 });
    const own = await saved(c);
    expect(own.says).toEqual(c.turns.slice(4).map(t => t.text));
    expect(own.rows[0]!.frontmatter.visibility).toBe('private');
  }));

  test('without an id, split over a page and a private one, has its new messages on a private page', () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]), end = `The second half for ${mark(c)}.`, day = iso(c.createTime).slice(0, 10);
    await oldPage(c, {}, { slug: `archive/${day}-${mark(c)}-p1`, body: named(c.turns) });
    await oldPage(c, { visibility: 'private' }, { slug: `archive/${day}-${mark(c)}-p2`, title: 'More', body: end });
    c.turns[3]!.text += `\n${end}`;
    goOn(c);
    expect(await sync(state)).toMatchObject({ continued: 1, undecided: 0 });
    const own = await saved(c);
    expect(own.says).toEqual(c.turns.slice(4).map(t => t.text));
    expect(own.rows[0]!.frontmatter.visibility).toBe('private');
  }));

  test('that only links to the chat and has another first answer is listed', () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]);
    const slug = await oldPage(c, { visibility: 'private' }, { slug: `archive/${mark(c)}`, title: 'Beds', body: `[Open](${link(c)})\n\n${oldText(c)}` });
    c.turns[1]!.text += ' And measure twice.';
    expect(await sync(state)).toMatchObject({ undecided: 1, ingest: { imported: 0 } });
    expect((await readFailedLedger(engine, 'chatgpt', SOURCE))[c.id]).toMatchObject({ code: 'maybe_same', page: { slug } });
  }));

  for (const [what, code] of [['', 'x'.repeat(45_000)], [', most of it spaces,', `${' '.repeat(42_000)}${'x'.repeat(3_000)}`]] as const) test(`that catches up leaves an answer of several blocks${what} on the page of its own`, () => inHome(async () => {
    await fresh();
    await engine.setConfig('pages.max_bytes', '50000');
    try {
      const c = chat(), state = newFixtureState([c]);
      await oldPage(c);
      c.turns.push({ role: 'user', text: `Show code, ${mark(c)}` }, { role: 'assistant', text: `Code:\n\n${code}` });
      c.updateTime += 86_400;
      expect(await sync(state)).toMatchObject({ continued: 1 });
      const own = await saved(c);
      await oldPage(c);
      c.turns.push({ role: 'user', text: `Next, ${mark(c)}?` });
      c.updateTime += 86_400;
      expect(await sync(state)).toMatchObject({ continued: 1 });
      expect((await saved(c)).says).toEqual([...own.says, c.turns.at(-1)!.text]);
      expect(own.says.join('').replace(/\s+/g, '')).toBe(c.turns.slice(4, 6).map(t => t.text).join('').replace(/\s+/g, ''));
    } finally { await engine.unsetConfig('pages.max_bytes'); }
  }));

  for (const [what, before, after] of [
    ['a number in lenticular brackets', '每天【500毫克】。', '每天【5毫克】。'],
    ['a line between two documents in code', '```yaml\nname: one\nname: two\n```', '```yaml\nname: one\n---\nname: two\n```'],
  ] as const) test(`gets an answer again that differs in ${what}`, () => inHome(async () => {
    const c = chat();
    c.turns[3]!.text = before;
    const body = oldText(c);
    c.turns[3]!.text = after;
    await goesOnWith(c, [], body, [after]);
  }));

  test('that gbrain saved in another source makes no message out of what two speakers said', () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]);
    c.turns.splice(2, 2, { role: 'user', text: '1' }, { role: 'assistant', text: '00' });
    await sync(state, { sourceId: ARCHIVE, context: await context(ARCHIVE) });
    c.turns.splice(2, 2, { role: 'user', text: '100' });
    c.updateTime += 60;
    expect(await sync(state)).toMatchObject({ continued: 1 });
    expect((await saved(c)).says).toEqual(['100']);
  }));

  test('that gbrain saved in another source has no answer that only a question says there', () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]);
    c.turns.splice(2, 2, { role: 'user', text: 'Yes' });
    await sync(state, { sourceId: ARCHIVE, context: await context(ARCHIVE) });
    c.turns.splice(2, 1, { role: 'user', text: `Should I delete ${mark(c)}?` }, { role: 'assistant', text: 'Yes' });
    c.updateTime += 60;
    expect(await sync(state)).toMatchObject({ continued: 1 });
    expect((await saved(c)).says).toEqual([`Should I delete ${mark(c)}?`, 'Yes']);
  }));

  test('that catches up leaves an answer whose spaces changed on the page of its own', () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]);
    await oldPage(c);
    goOn(c);
    c.turns.at(-1)!.text = `Use git status --short for ${mark(c)}.`;
    await sync(state);
    c.turns.at(-1)!.text = `Use git status -- short for ${mark(c)}.`;
    c.updateTime += 60;
    await oldPage(c);
    c.turns.push({ role: 'user', text: `Next, ${mark(c)}?` });
    expect(await sync(state)).toMatchObject({ continued: 1 });
    expect((await saved(c)).says.map(said => said.replace(/\s/g, ''))).toEqual(c.turns.slice(4).map(t => t.text.replace(/\s/g, '')));
  }));

  test('there twice gets an exchange that is repeated', () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]), again = c.turns.slice(2).map(t => ({ ...t }));
    for (const name of ['a', 'b']) await oldPage(c, { conversation_id: c.id }, { slug: `archive/${name}-${mark(c)}` });
    c.turns.push(...again);
    c.updateTime += 60;
    expect(await sync(state)).toMatchObject({ continued: 1 });
    expect((await saved(c)).says).toEqual(again.map(t => t.text));
  }));

  for (const where of ['header', 'text']) test(`whose second part was purged, with the id only in the ${where} of the first one and another chat's link in the second, keeps the chat out`, () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]), slug = `archive/${mark(c)}-p2`;
    c.turns[2]!.text += ` As in ${link(chat())}.`;
    await oldPage(c, where === 'header' ? { conversation_id: c.id } : {}, { slug: `archive/${mark(c)}-p1`, body: `${where === 'text' ? `[Open](${link(c)})\n\n` : ''}${named(c.turns.slice(0, 2))}` });
    await oldPage(c, {}, { slug, body: named(c.turns.slice(2)) });
    expect(await sync(state)).toMatchObject({ alreadyThere: 1 });
    const revision = (await engine.readPageSnapshot(slug, { sourceId: ARCHIVE }))!.revision;
    await operationsByName.delete_page!.handler(await context(ARCHIVE), { slug, source_id: ARCHIVE, purge: true, expected_revision: revision, request_id: randomUUID() });
    goOn(c);
    expect(await sync(state)).toMatchObject({ continued: 0, ingest: { purged: 1 } });
    expect((await saved(c)).rows).toEqual([]);
  }));

  test('with numbered speakers gets an answer and a question that only look as if they were there', () => inHome(async () => {
    const numbered = (c: FixtureConversation) => c.turns.map((t, i) => `${t.role === 'user' ? 'User' : 'Assistant'} ${Math.floor(i / 2) + 1}: ${t.text}`).join('\n\n');
    const ratio = chat(), note = chat();
    ratio.turns[3]!.text = '1:500';
    const body = numbered(ratio);
    ratio.turns[3]!.text = '500';
    await goesOnWith(ratio, [], body, ['500']);
    await goesOnWith(note, [{ role: 'user', text: '?' }], `${numbered(note)}\n\nUser notes 3: ?`);
    for (const label of ['User 3 notes', '[10:03] Notes for User']) {
      const c = chat(), next = { role: 'user' as const, text: `Should I buy ${mark(c)} now?` };
      await goesOnWith(c, [next], `${numbered(c)}\n\n${label}: ${next.text}`);
    }
    const warned = chat(), timed = (c: FixtureConversation, last: string) => c.turns.map((t, i) => `**${t.role === 'user' ? 'User' : 'Assistant'} (${['Tue', 'Wed', 'Sat', 'Sun', 'Mon'][i]}, ${['Apr', 'May', 'Jun', 'Sep', 'Dec'][i]} ${12 + i}, 1${i}:0${i} ${i % 2 ? 'AM' : 'PM'})**${i === 3 ? last : ''}: ${t.text}`).join('\n\n');
    await goesOnWith(warned, [], timed(warned, ' NEVER'), [warned.turns[3]!.text]);
    const all = chat();
    await goesOnWith(all, [{ role: 'user', text: `Thanks, ${mark(all)}.` }], timed(all, ''));
  }));

  for (const [how, line] of [['bold names', (who: string, text: string) => `**${who}** ${text}`], ['quoted messages', (who: string, text: string) => `> ${who}: ${text}`]] as const) test(`without an id that goes on with something else is listed, with ${how}`, () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]);
    for (const turn of c.turns) turn.text += how === 'quoted messages' ? '\nAnd more.' : '';
    const turns = [...c.turns, { role: 'user' as const, text: 'Explain interest rates.' }, { role: 'assistant' as const, text: 'They are the price of money.' }];
    await oldPage(c, {}, { body: turns.map(t => line(t.role === 'user' ? 'User' : 'Assistant', how === 'quoted messages' ? t.text.replace('\n', '\n> ') : t.text)).join('\n') });
    goOn(c);
    expect(await sync(state)).toMatchObject({ undecided: 1, ingest: { imported: 0 } });
  }));

  for (const how of ['with names', 'without names', 'with questions as headings']) test(`without an id that begins with something else is listed, ${how}`, () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]);
    const other = { ...c, turns: [{ role: 'user' as const, text: 'Which trains go to Oslo?' }, { role: 'assistant' as const, text: 'One every morning.' }, ...c.turns] };
    await oldPage(c, {}, { body: how === 'with names' ? oldText(other) : `# ${c.title}\n\n${other.turns.map((t, i) => `${i === 0 && how !== 'without names' ? '## ' : ''}${t.text}`).join('\n\n')}` });
    goOn(c);
    expect(await sync(state)).toMatchObject({ undecided: 1, ingest: { imported: 0 } });
  }));

  test('or none: a line of its owner that reads like the note about the other messages stays', () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]), line = 'The other messages of this conversation are on [[my/record]].';
    await sync(state);
    const own = await saved(c), at = own.rows[0]!.slug, page = (await engine.getPage(at, { sourceId: SOURCE }))!;
    await put(at, renderPartContent(page.frontmatter as Record<string, unknown>, `See also:\n\n${line}\n\n${own.text}`));
    goOn(c);
    await sync(state);
    const after = await saved(c);
    expect(after.text).toContain(line);
    expect(after.says).toEqual(c.turns.map(t => t.text));
  }));

  test('is not seen in a note that only mentions the chat, a list of chats, or a chat of the same name', () => inHome(async () => {
    await fresh();
    const c = chat(), twin = chat(), state = newFixtureState([c, twin]);
    await oldPage(c, {}, { slug: `notes/${mark(c)}`, title: 'A note', body: `I asked about ${mark(c)} in ${link(c)} and it helped.` });
    await oldPage(c, {}, { slug: `notes/list-${mark(c)}`, title: 'All chats', body: `- ${mark(c)} ${link(c)}\n- ${mark(twin)} ${link(twin)}` });
    await oldPage(twin, { conversation_id: randomUUID() }, { body: '**You:** something quite different about trains\n\n**ChatGPT:** Trains leave every hour from the main station.' });
    expect((await sync(state, { dryRun: true })).preview).toMatchObject({ new: 2, already_there: 0, unsure: 0 });
    expect(await sync(state)).toMatchObject({ alreadyThere: 0, undecided: 0, ingest: { imported: 2 } });
  }));

  test('with the chat id but other words is listed, never merged', () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]);
    await oldPage(c, { conversation_id: c.id }, { body: `${mark(c)}: a summary in two lines.\n\nRaised beds, three of them.` });
    const before = await pages(mark(c));
    expect(await sync(state)).toMatchObject({ undecided: 1, ingest: { imported: 0 } });
    expect(await pages(mark(c))).toEqual(before);
  }));

  test('is found for Claude too, by the background sync and by an official export', () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]);
    await oldPage(c, { url: `https://claude.ai/chat/${c.id}` }, { slug: `archive/conversations/claude/${mark(c)}` });
    goOn(c);
    provider = 'claude';
    try {
      saveCredential({ provider, strategy: 'browser-session', cookie: 'sessionKey=fixture', savedAt: new Date(0).toISOString() });
      const handler = claudeHandler(state);
      const run = makeConnectorSyncHandler(engine, { fetchImpl: async (url, init) => handler(new Request(url, init as RequestInit)), now: () => (clock += 60) * 1000, sleep: () => Promise.resolve() });
      const job = { data: { provider, sourceId: SOURCE, explicit: true }, signal: new AbortController().signal, updateProgress: async () => {} };
      expect(await run(job as never)).toMatchObject({ continued: 1, unresolved: 0 });
      expect((await saved(c)).says).toEqual(c.turns.slice(4).map(t => t.text));
      const late = chat();
      late.updateTime = c.updateTime + 60;
      state.conversations.push(late);
      expect(await run(job as never)).toMatchObject({ ingest: { imported: 1 } });
      expect((await pages(mark(late))).map(p => p.source_id)).toEqual([SOURCE]);
    } finally { provider = 'chatgpt'; }

    const before = await saved(c);
    const file = join(home, `conversations-${n}.json`);
    const turns = [...c.turns, { role: 'user' as const, text: `One last thing, ${mark(c)}: when do I water?` }];
    writeFileSync(file, JSON.stringify([{ uuid: c.id, name: c.title, created_at: iso(c.createTime), updated_at: iso(c.updateTime + 60),
      chat_messages: turns.map((t, i) => ({ uuid: `m${i}`, sender: t.role === 'user' ? 'human' : 'assistant', created_at: iso(c.createTime + i * 30), text: t.text, content: [{ type: 'text', text: t.text }] })) }]));
    const ingest = async (opts: Partial<TranscriptsIngestOpts> = {}) => runTranscriptsIngest(engine, { paths: [file], format: 'claude-export', sourceId: SOURCE, userPatternsPath: '/nonexistent', context: await context(), ...opts });
    expect(await ingest({ dryRun: true })).toMatchObject({ sessionsContinued: 1, pages: { planned: 1 } });
    expect(await saved(c)).toEqual(before);
    expect(await ingest()).toMatchObject({ sessionsContinued: 1, pages: { imported: 1 } });
    const again = await ingest();
    expect(again).toMatchObject({ sessionsAlreadyThere: 1, pages: { imported: 0 } });
    expect(fmtSummary(again, SOURCE)).toContain(`1 of those older pages are in another source (${ARCHIVE}).`);
    expect(fmtSummary(again, ARCHIVE)).not.toContain('in another source');
    expect((await saved(c)).says).toEqual(turns.slice(4).map(t => t.text));
  }));
});
