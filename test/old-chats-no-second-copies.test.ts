/**
 * A chat another program saved before gbrain could import it stays one page: an unchanged one is left as it is, one that
 * went on gets its new messages on the old page, and one that only looks alike is listed and not saved. The chat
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
import { runTranscripts } from '../src/commands/transcripts.ts';
import { saveCredential } from '../src/core/connectors/credentials.ts';
import { readFailedLedger } from '../src/core/connectors/failed-ledger.ts';
import { runConnectorSync, type ConnectorSyncOpts } from '../src/core/connectors/sync.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { makeConnectorSyncHandler } from '../src/core/minions/handlers/connector-sync.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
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
    if (managed) await operationsByName.put_page!.handler(await context(ARCHIVE), { slug, source_id: ARCHIVE, content, request_id: randomUUID() });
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
  async function sync(state: FixtureState, opts: Partial<ConnectorSyncOpts> = {}) {
    saveCredential({ provider, strategy: 'browser-session', cookie: 'sessionKey=fixture', savedAt: new Date(0).toISOString() });
    const handler = (provider === 'chatgpt' ? chatgptHandler : claudeHandler)(state), now = (clock += 3_600) * 1000;
    return runConnectorSync(engine, { provider, sourceId: SOURCE, ...(opts.dryRun ? {} : { context: await context() }), ...opts,
      deps: { fetchImpl: async (url, init) => handler(new Request(url, init as RequestInit)), now: () => now, sleep: () => Promise.resolve() } });
  }
  const fresh = async () => { for (const p of ['chatgpt', 'claude']) for (const k of ['synced', 'failed', 'watermark_iso']) await engine.unsetConfig(`connectors.${p}.source.${SOURCE}.${k}`); };

  test('new messages never go onto a page that holds other chats too', () => inHome(async () => {
    await fresh();
    const rome = chat('Flight to Rome'), oslo = chat('Flight to Oslo'), state = newFixtureState([rome, oslo]);
    const slug = await oldPage(rome, {}, { slug: `chats/day-${mark(rome)}`, title: 'Chats of a day', body: [rome, oslo].map(c => `## ${c.title}\n\n[Open](${link(c)})\n\n${oldText(c)}`).join('\n\n') });
    expect(await sync(state)).toMatchObject({ alreadyThere: 2, undecided: 0 });
    const before = await pages(mark(rome));
    goOn(rome);
    expect(await sync(state)).toMatchObject({ continued: 0, undecided: 1 });
    expect((await readFailedLedger(engine, 'chatgpt', SOURCE))[rome.id]).toMatchObject({ code: 'older_page_not_writable', page: { slug } });
    expect(await pages(mark(rome))).toEqual(before);
    await sync(state, { asNew: [rome.id] });
    expect((await pages(`tomatoes fit the second bed, ${mark(rome)}`)).map(p => p.source_id)).toEqual([SOURCE]);
  }));

  test('a link to another chat inside the chat itself changes nothing', () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]);
    c.turns[0]!.text += ` I asked before in ${link(chat())}.`;
    const slug = await oldPage(c, {}, { body: `[Open in ChatGPT](${link(c)})\n\n${oldText(c)}` });
    goOn(c);
    expect(await sync(state)).toMatchObject({ continued: 1, undecided: 0 });
    expect((await pages(`tomatoes fit the second bed, ${mark(c)}`)).map(p => p.slug)).toEqual([slug]);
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

  /** The chat goes on with `turns`; every one of them is on its old page afterwards, once, also after another full sync. */
  async function goesOnWith(c: FixtureConversation, turns: FixtureConversation['turns'], body: string) {
    await fresh();
    const state = newFixtureState([c]), slug = await oldPage(c, { conversation_id: c.id }, { body });
    const text = async () => (await engine.executeRaw<{ text: string }>(`SELECT compiled_truth || chr(10) || COALESCE(timeline, '') AS text FROM pages WHERE source_id=$1 AND slug=$2`, [ARCHIVE, slug]))[0]!.text;
    const before = await text();
    c.turns.push(...turns);
    c.updateTime += 30 * 86_400;
    expect(await sync(state)).toMatchObject({ continued: 1, undecided: 0, unresolved: 0 });
    const after = await text();
    const at = turns.map(t => after.lastIndexOf(`): ${t.text}`));
    expect(at.every((p, i) => p > before.trimEnd().length && p > (at[i - 1] ?? 0))).toBe(true);
    await sync(state, { full: true });
    expect(await text()).toBe(after);
  }

  test('with links written another way gets every new message, also one whose words it has elsewhere', () => inHome(async () => {
    const c = chat();
    const steps = `Two ways for ${mark(c)}. ${'Measure the ground before you buy any wood for the frames. '.repeat(6)}`;
    c.turns[3]!.text = `${steps}The guide has more (source 12).\n\n### Option 2\n\n${'Fill the frames with compost and let the soil settle for two weeks. '.repeat(6)}`;
    await goesOnWith(c, [{ role: 'user', text: `Which of them lasts longer in wet ground, ${mark(c)}?` }, { role: 'user', text: 'Option 2' }], oldText(c).replace('(source 12)', '[guide](https://example.com/guide)'));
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

  test('in a mirror of a repository, or too long to compare, waits for its owner', () => inHome(async () => {
    await fresh();
    const c = chat(), long = chat(), state = newFixtureState([c, long]);
    await oldPage(c);
    const slug = await oldPage(long);
    await engine.executeRaw('UPDATE pages SET body_bytes=$3 WHERE source_id=$1 AND slug=$2', [ARCHIVE, slug, 64 * 1024 * 1024]);
    const before = await pages(mark(c));
    for (const chat of [c, long]) goOn(chat);
    await engine.executeRaw(`UPDATE sources SET config = COALESCE(config, '{}'::jsonb) || '{"mirror_read_only": true}'::jsonb WHERE id=$1`, [ARCHIVE]);
    try {
      expect(await sync(state)).toMatchObject({ undecided: 2, continued: 0, unresolved: 0 });
      expect(await pages(mark(c))).toEqual(before);
      const failed = await readFailedLedger(engine, 'chatgpt', SOURCE);
      expect([failed[c.id]!.code, failed[long.id]!.code]).toEqual(['older_page_not_writable', 'maybe_same']);
    } finally { await engine.executeRaw(`UPDATE sources SET config = config - 'mirror_read_only' WHERE id=$1`, [ARCHIVE]); }
  }));

  if (managed) test('in a source whose folder is gone waits for its owner and does not stop the other chats', () => inHome(async () => {
    await fresh();
    const c = chat(), next = chat(), state = newFixtureState([c, next]);
    await oldPage(c);
    goOn(c);
    renameSync(roots[ARCHIVE]!, `${roots[ARCHIVE]}-away`);
    try {
      expect(await sync(state)).toMatchObject({ undecided: 1, unresolved: 0, ingest: { imported: 1, errored: 0 } });
      expect((await readFailedLedger(engine, 'chatgpt', SOURCE))[c.id]).toMatchObject({ code: 'older_page_not_writable' });
    } finally { renameSync(`${roots[ARCHIVE]}-away`, roots[ARCHIVE]!); }
  }));

  test('gets the messages that came later, keeps what its owner added, and can be taken back', () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]);
    const slug = await oldPage(c);
    const [before] = await pages(mark(c));
    goOn(c);
    expect(await sync(state)).toMatchObject({ status: 'success', continued: 1, alreadyThere: 0, unresolved: 0 });
    const after = await pages(mark(c));
    expect(after.map(p => [p.source_id, p.slug])).toEqual([[ARCHIVE, slug]]);
    expect(after[0]!.body.startsWith(before!.body.trimEnd())).toBe(true);
    expect(after[0]!.frontmatter).toMatchObject(before!.frontmatter);
    const added = after[0]!.body.slice(before!.body.trimEnd().length);
    expect(added).toContain('And which tomatoes fit the second bed');
    expect(added).toContain('Plant two cherry tomatoes');
    expect(added).not.toContain('yes please');
    if (withFiles) expect(readFileSync(join(roots[ARCHIVE]!, `${slug}.md`), 'utf8')).toContain('Plant two cherry tomatoes');

    await sync(state, { full: true });
    expect(await pages(mark(c))).toEqual(after);

    const versions = await engine.getVersions(slug, { sourceId: ARCHIVE });
    const old = versions.find(v => !String(v.compiled_truth).includes('cherry tomatoes'))!;
    await operationsByName.revert_version!.handler(await context(ARCHIVE), { slug, source_id: ARCHIVE, version_id: old.id, expected_revision: after[0]!.revision, request_id: randomUUID() });
    expect((await pages(mark(c)))[0]!.body.trimEnd()).toBe(before!.body.trimEnd());
  }));

  if (!withFiles) test('in files gbrain does not own waits for its owner and does not stop the other chats', () => inHome(async () => {
    await fresh();
    await engine.executeRaw('UPDATE sources SET local_path=$2 WHERE id=$1', [ARCHIVE, roots[ARCHIVE]]);
    try {
      const c = chat(), next = chat(), state = newFixtureState([c, next]);
      const slug = await oldPage(c);
      const before = await pages(mark(c));
      goOn(c);
      expect(await sync(state)).toMatchObject({ undecided: 1, unresolved: 0, ingest: { imported: 1, errored: 0 } });
      expect(await pages(mark(c))).toEqual(before);
      expect((await readFailedLedger(engine, 'chatgpt', SOURCE))[c.id]).toMatchObject({ code: 'older_page_not_writable', page: { slug } });
    } finally { await engine.executeRaw('UPDATE sources SET local_path=NULL WHERE id=$1', [ARCHIVE]); }
  }));

  test('gets its new messages once, also from two runs at a time and after a run that was cut off', () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]);
    await oldPage(c);
    goOn(c);
    await Promise.allSettled([sync(state), sync(state)]);
    await fresh();
    expect(await sync(state)).toMatchObject({ alreadyThere: 1, unresolved: 0 });
    expect((await pages(mark(c))).map(p => p.body.split('two cherry tomatoes').length)).toEqual([2]);
  }));

  test('that others can read gets no new messages from a source only its owner reads', () => inHome(async () => {
    await fresh();
    await engine.executeRaw(`UPDATE sources SET config = COALESCE(config, '{}'::jsonb) || '{"owner_only": true}'::jsonb WHERE id=$1`, [SOURCE]);
    try {
      const open = chat(), closed = chat(), state = newFixtureState([open, closed]);
      await oldPage(open);
      await oldPage(closed, { conversation_id: closed.id, visibility: 'private' });
      const before = await pages(mark(open));
      for (const c of [open, closed]) goOn(c);
      expect(await sync(state)).toMatchObject({ undecided: 2, continued: 0, unresolved: 0 });
      expect(await pages(mark(open))).toEqual(before);
      expect((await pages(mark(closed)))[0]!.body).not.toContain('two cherry tomatoes');
    } finally { await engine.executeRaw(`UPDATE sources SET config = config - 'owner_only' WHERE id=$1`, [SOURCE]); }
  }));

  test('in a source whose readers cannot be told gets no new messages', () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]);
    await oldPage(c);
    goOn(c);
    await engine.executeRaw(`UPDATE sources SET config = COALESCE(config, '{}'::jsonb) || '{"owner_only": true}'::jsonb WHERE id=$1`, [SOURCE]);
    const read = engine.readOwnerOnlySourceConfig;
    engine.readOwnerOnlySourceConfig = async function (id: string) { if (id === ARCHIVE) throw new Error('timeout'); return read.call(engine, id); };
    try {
      expect(await sync(state)).toMatchObject({ undecided: 1, continued: 0 });
    } finally {
      engine.readOwnerOnlySourceConfig = read;
      await engine.executeRaw(`UPDATE sources SET config = config - 'owner_only' WHERE id=$1`, [SOURCE]);
    }
  }));

  test('in another source gets no new messages when other people use the brain, unless it is private', () => inHome(async () => {
    await fresh();
    const open = chat(), closed = chat(), state = newFixtureState([open, closed]);
    await oldPage(open);
    await oldPage(closed, { conversation_id: closed.id, visibility: 'private' });
    const before = await pages(mark(open));
    for (const c of [open, closed]) goOn(c);
    await engine.executeRaw(`INSERT INTO access_members (id) VALUES ('alice-example')`);
    try {
      expect(await sync(state)).toMatchObject({ undecided: 1, continued: 1, unresolved: 0 });
      expect(await pages(mark(open))).toEqual(before);
      const [page, ...rest] = await pages(mark(closed));
      expect(rest).toEqual([]);
      expect(page!.frontmatter.visibility).toBe('private');
      expect(page!.body).toContain('two cherry tomatoes');
    } finally { await engine.executeRaw(`DELETE FROM access_members WHERE id='alice-example'`); }
  }));

  test('that gbrain saved itself in another source goes on there, and that source can still sync it', () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]);
    const there = { sourceId: ARCHIVE, context: await context(ARCHIVE) };
    expect(await sync(state, there)).toMatchObject({ ingest: { imported: 1 } });
    goOn(c);
    expect(await sync(state)).toMatchObject({ continued: 1 });
    goOn(c);
    expect(await sync(state, { ...there, full: true })).toMatchObject({ continued: 0, undecided: 0, unresolved: 0 });
    const held = await pages(mark(c));
    expect(held.map(p => p.source_id)).toEqual([ARCHIVE]);
    expect(held[0]!.body.split('two cherry tomatoes')).toHaveLength(3);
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

  test('made from the database of another app goes on, and says which messages it did not find there', () => inHome(async () => {
    await fresh();
    const same = chat(), further = chat(), gap = chat(), state = newFixtureState([same, further, gap]);
    await appPage(same);
    await appPage(further, further.turns, { visibility: 'private' });
    await appPage(gap, [gap.turns[0]!, gap.turns[1]!, gap.turns[3]!]);
    goOn(further);
    expect(await sync(state)).toMatchObject({ alreadyThere: 2, continued: 1, undecided: 0, unresolved: 0,
      unmatched: [{ id: gap.id, title: gap.title, page: { source_id: ARCHIVE }, messages: 1 }] });
    const [page] = await pages(mark(further));
    expect(page!.frontmatter).toMatchObject({ visibility: 'private', source_id: link(further) });
    expect(page!.body).toContain('two cherry tomatoes');
    expect((await pages(mark(gap)))[0]!.body).not.toContain('yes please');
    expect(await sync(state)).toMatchObject({ fetched: 0, unmatched: [] });
    expect(await sync(state, { asNew: [gap.id] })).toMatchObject({ unresolved: 0, ingest: { imported: 1 } });
    expect((await pages(mark(gap))).map(p => p.source_id)).toEqual([ARCHIVE, SOURCE]);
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
    expect(await sync(state)).toMatchObject({ continued: 1, unmatched: [] });
    expect(Date.now() - started).toBeLessThan(60_000);
    await sync(state, { full: true });
    const [page] = await engine.executeRaw<{ id: number; slug: string; source_id: string }>(`SELECT id, slug, source_id FROM pages WHERE frontmatter->>'source_id'=$1`, [link(c)]);
    let text = '';
    for await (const lines of bodyLines(engine, { ...page!, id: Number(page!.id) })) text += `${lines.join('\n')}\n`;
    expect(text.split('two cherry tomatoes')).toHaveLength(2);
    expect(text.length).toBeGreaterThan(2_800_000);
  }), 180_000);

  test('split over several pages goes on on its last one', () => inHome(async () => {
    await fresh();
    const c = chat(), state = newFixtureState([c]);
    const base = `archive/conversations/chatgpt/split-${mark(c)}`;
    const text = (turns: FixtureConversation['turns']) => turns.map(t => `**${t.role}:** ${t.text}`).join('\n\n');
    await oldPage(c, { chat: link(c) }, { slug: base, body: text(c.turns.slice(0, 2)) });
    await oldPage(c, { chat: link(c) }, { slug: `${base}-2`, body: text(c.turns.slice(2)), title: `${c.title} (2)` });
    goOn(c);
    expect(await sync(state)).toMatchObject({ continued: 1 });
    expect((await pages('cherry tomatoes for ' + mark(c))).map(p => p.slug)).toEqual([`${base}-2`]);
    expect(await pages(mark(c))).toHaveLength(2);
  }));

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
      expect((await pages(mark(c))).map(p => p.source_id)).toEqual([ARCHIVE]);
      const late = chat();
      late.updateTime = c.updateTime + 60;
      state.conversations.push(late);
      expect(await run(job as never)).toMatchObject({ ingest: { imported: 1 } });
      expect((await pages(mark(late))).map(p => p.source_id)).toEqual([SOURCE]);
    } finally { provider = 'chatgpt'; }

    const before = await pages(mark(c));
    const file = join(home, `conversations-${n}.json`);
    const turns = [...c.turns, { role: 'user' as const, text: `One last thing, ${mark(c)}: when do I water?` }];
    writeFileSync(file, JSON.stringify([{ uuid: c.id, name: c.title, created_at: iso(c.createTime), updated_at: iso(c.updateTime + 60),
      chat_messages: turns.map((t, i) => ({ uuid: `m${i}`, sender: t.role === 'user' ? 'human' : 'assistant', created_at: iso(c.createTime + i * 30), text: t.text, content: [{ type: 'text', text: t.text }] })) }]));
    const ingest = async (opts: Partial<TranscriptsIngestOpts> = {}) => runTranscriptsIngest(engine, { paths: [file], format: 'claude-export', sourceId: SOURCE, userPatternsPath: '/nonexistent', context: await context(), ...opts });
    expect(await ingest({ dryRun: true })).toMatchObject({ sessionsContinued: 1, pages: { planned: 0 } });
    expect(await pages(mark(c))).toEqual(before);
    expect(await ingest()).toMatchObject({ sessionsContinued: 1, pages: { imported: 1 } });
    expect(await ingest()).toMatchObject({ sessionsAlreadyThere: 1, pages: { imported: 0 } });
    const [after] = await pages(mark(c));
    expect(after!.source_id).toBe(ARCHIVE);
    expect(after!.body.split('when do I water?')).toHaveLength(2);
  }));
});
