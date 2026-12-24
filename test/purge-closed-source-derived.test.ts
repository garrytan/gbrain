/**
 * What a job makes from a closed source is as closed as that source, wherever it was saved.
 *
 * 1. Protects: while a restore keeps a source closed, its owner's own jobs still read it. A saved `think` answer, and a take, a fact or a
 *    timeline row made from it, can land in an open source, with the words that may have been purged. No other connection reads any of them there,
 *    not in the text of the page that holds such a fact, take or row either, also when it was made from another such page, by whichever of its two names that was recorded, or when the page it came from is gone by then, and the owner's own login elsewhere doesn't either.
 *    What was made from open pages stays readable, and so does everything on a brain without a closed source.
 * 2. Fails when: another connection gets the words through the open source while the other one is closed, or no longer gets them once its owner opened it.
 * 3. PGLite, and PostgreSQL when DATABASE_URL is set (test/postgres-unit-arms.txt).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openCli } from '../src/commands/beliefs-hidden.ts';
import { runExport } from '../src/commands/export.ts';
import { __setChatTransportForTests } from '../src/core/ai/gateway.ts';
import { bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { closeAfterReplay } from '../src/core/belief/closed-sources.ts';
import { assembleTurnContext } from '../src/core/context/turn-context.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { recordDerivationInputs, type DerivationRef } from '../src/core/facts/derivation-inputs.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { persistSynthesis, runThink } from '../src/core/think/index.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { openCopyableBrain, type CopyableBrain } from './helpers/copyable-brain.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const ERIN = 'people/erin-example';
const root = mkdtempSync(join(tmpdir(), 'gbrain-closed-derived-'));
const env = { GBRAIN_HOME: join(root, 'home'), OPENAI_API_KEY: undefined, VOYAGE_API_KEY: undefined, ANTHROPIC_API_KEY: undefined };
const DEVON = 'people/devon-example', TEAM = 'notes/team-example', HELD = ['notes/with-fact', 'notes/with-take', 'notes/with-row'] as const, FACT = 'Devon keeps the QUARTZTOKEN in a blue locker.';
const text = (title: string, body: string) => `---\ntype: note\ntitle: ${title}\n---\n# ${title}\n\n${body}\n`;

afterAll(() => rmSync(root, { recursive: true, force: true }));

for (const kind of testBackends()) {
  describe(`what was made from a closed source (${kind})`, () => {
    let brain: CopyableBrain, engine: BrainEngine, answer: string, later: string;
    const tokens: Record<string, string> = {};
    let pushes = 0;
    const one = async (sql: string, params: unknown[]) => Number((await engine.executeRaw<{ id: number }>(sql, params))[0]!.id);
    const pageId = (slug: string, source: string) => one('SELECT id FROM pages WHERE slug = $1 AND source_id = $2', [slug, source]);
    const made = (table: string, id: number, from: DerivationRef, recorded = 'team') => recordDerivationInputs(engine, { table, id, sourceId: recorded }, [from]);
    const read = async (who: 'reader' | 'owner', name: string, params: Record<string, unknown>) => {
      const auth = await new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) }).verifyAccessToken(tokens[who]!);
      const result = await dispatchToolCall(engine, name, params, { remote: true, transport: 'http', sourceId: 'team', auth: auth as unknown as AuthInfo, takesHoldersAllowList: ['world'] });
      return JSON.stringify(result.content);
    };
    /** Which reads of the open source give the words. */
    const giving = async (who: 'reader' | 'owner') => {
      const answers = {
        think: await read(who, 'get_page', { slug: answer }),
        again: await read(who, 'get_page', { slug: 'notes/again' }),
        gone: await read(who, 'get_page', { slug: 'notes/gone' }),
        named: await read(who, 'get_page', { slug: 'notes/named' }),
        renamed: await read(who, 'get_page', { slug: 'notes/renamed' }),
        fact: await read(who, 'get_page', { slug: HELD[0] }),
        take: await read(who, 'get_page', { slug: HELD[1] }),
        row: await read(who, 'get_page', { slug: HELD[2] }),
        from: await read(who, 'get_page', { slug: 'notes/from-held' }),
        person: await read(who, 'get_page', { slug: ERIN }),
        chunks: await read(who, 'get_chunks', { slug: HELD[0] }),
        search: await read(who, 'search', { query: 'Devon locker', match: 'keyword', fields: 'full', limit: 50 }),
        list: await read(who, 'list_pages', { limit: 50 }),
        find: await read(who, 'find_pages', { pattern: 'notes/' }),
        recall: await read(who, 'recall', { entity: TEAM }),
        takes: await read(who, 'takes_list', { page_slug: HELD[1] }),
        timeline: await read(who, 'get_timeline', { slug: HELD[2] }),
        later: await read(who, 'get_page', { slug: later }),
      };
      return Object.entries(answers).filter(([, said]) => /QUARTZTOKEN|blue locker/i.test(said)).map(([name]) => name);
    };
    const ASKS = 'AS marks FROM access_pending_coverage';
    /** The same brain, with `on` in front of each plain statement. */
    const withRaw = (on: (sql: string, read: () => Promise<unknown[]>) => Promise<unknown[]>) => new Proxy(engine, { get: (target, key) => {
      const value = Reflect.get(target, key, target) as unknown;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const run = () => Reflect.apply(value, target, args);
        return key === 'executeRaw' ? on(String(args[0]), run) : run();
      };
    } });
    /** Which of the pushes at the start of a session and of a turn give the words. `from` stands in for a connection that can't ask whether a source is closed. */
    const pushing = async (from = engine, sessionId = `push-${++pushes}`) => {
      const at = { sourceId: 'team', sessionId };
      const answers = {
        pack: await assembleTurnContext(from, { ...at, mode: 'pack', entities: [TEAM, ERIN] }),
        turn: await assembleTurnContext(from, { ...at, window: [{ role: 'user', text: 'What does Erin say about the Blue locker?' }] }),
      };
      expect(answers.pack.cards?.length).toBeGreaterThan(0);
      return Object.entries(answers).filter(([, said]) => /QUARTZTOKEN|blue locker/i.test(JSON.stringify(said))).map(([name]) => name);
    };
    const everything = ['think', 'again', 'gone', 'named', 'renamed', 'fact', 'take', 'row', 'from', 'person', 'chunks', 'search', 'list', 'find', 'recall', 'takes', 'timeline'];

    beforeAll(() => withEnv(env, async () => {
      brain = await openCopyableBrain(kind, root);
      engine = brain.engine;
      const folder = join(root, `team-${kind}`), erin = text('Erin', 'Erin plays chess.');
      mkdirSync(join(folder, 'people'), { recursive: true });
      writeFileSync(join(folder, `${ERIN}.md`), erin);
      await engine.executeRaw("INSERT INTO sources(id,name,local_path) VALUES('team','team',$1)", [folder]);
      await importFromContent(engine, ERIN, erin, { noEmbed: true, sourceId: 'team', sourcePath: `${ERIN}.md` });
      for (const [who, member] of [['reader', 'bob-example'], ['owner', 'owner-example']] as const) {
        await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1)', [member]);
        const minted = await mintLegacyToken(engine, { name: who, scopes: ['read'], takesHolders: ['world'], sourceGrant: ['team'] });
        tokens[who] = minted.token;
        await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
      }
      await setOwner(engine, 'owner-example');
      await importFromContent(engine, DEVON, text('Devon', FACT), { noEmbed: true });
      await importFromContent(engine, 'notes/leaves', text('Leaves', FACT), { noEmbed: true });
      await importFromContent(engine, TEAM, text('Team', 'The team meets on Fridays.'), { noEmbed: true, sourceId: 'team' });
    }), 240_000);
    afterAll(() => withEnv(env, () => brain?.close()), 60_000);

    test('the owner\'s jobs write it to an open source, and nobody else reads it there until the owner opens the closed one', () => withEnv(env, async () => {
      const result = await runThink(engine, { question: 'Where is the locker of Devon?', remote: false, allowedSources: ['default', 'team'],
        stubResponse: { answer: FACT, citations: [], gaps: [] } });
      expect(result.pagesGathered).toBeGreaterThan(0);
      answer = (await persistSynthesis(engine, result, { sourceId: 'team' })).slug;
      // As an earlier version saved it: now an answer from another source is private from the start (trust/hidden-inputs.ts).
      await engine.executeRaw("UPDATE pages SET frontmatter = frontmatter - 'visibility' WHERE source_id = 'team' AND slug = $1", [answer]);
      // The owner's agent takes a fact from that answer, and GBrain writes it on the page of the person it's about.
      const usage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 };
      __setChatTransportForTests(async () => ({ text: JSON.stringify({ facts: [{ fact: FACT, kind: 'fact', entity: ERIN, confidence: 1, notability: 'high' }] }), blocks: [], stopReason: 'end', usage, model: 'test:stub', providerId: 'test' }));
      try {
        const taken = await dispatchToolCall(engine, 'extract_facts', { turn_text: `The answer was: ${FACT}`, source_slug: answer, visibility: 'world' }, { remote: false, sourceId: 'team' });
        expect(JSON.parse(taken.content[0]!.text)).toMatchObject({ inserted: 1 });
      } finally { __setChatTransportForTests(null); }
      const close = () => closeAfterReplay(engine, 'run', { default: { at: '2026-01-01T00:00:00.000Z', purges: {} } });
      // The source closes right after a push asked, so that push may still give the words. It may not keep them for the next one.
      await engine.setConfig('context.hot_memory.ranking', 'recent');
      const during = withRaw(async (sql, read) => { const rows = await read(); if (sql.includes(ASKS)) await close(); return rows; });
      expect(await pushing(during, 'during')).toEqual(['pack']);
      expect(await pushing(during, 'during')).toEqual([]);
      await engine.unsetConfig('context.hot_memory.ranking');
      // As this version saves it, it's private: once the source is open, only its owner's logins read it.
      const meanwhile = await runThink(engine, { question: 'Which locker does Devon use now?', remote: false, allowedSources: ['default', 'team'],
        stubResponse: { answer: FACT, citations: [], gaps: [] } });
      later = (await persistSynthesis(engine, meanwhile, { sourceId: 'team' })).slug;
      expect(later).not.toBe(answer);
      const devon = await pageId(DEVON, 'default'), team = await pageId(TEAM, 'team');
      for (const [slug, from] of [['notes/again', await pageId(answer, 'team')], ['notes/gone', await pageId('notes/leaves', 'default')], ['notes/named', 'team:notes/again'], ['notes/renamed', 'team:notes/was'], ['notes/open', team]] as const) {
        await importFromContent(engine, slug, text(slug === 'notes/open' ? 'Open' : `Blue locker, from ${slug}`, slug === 'notes/open' ? 'Fridays, says the team.' : FACT), { noEmbed: true, sourceId: 'team' });
        // An edge that says the wrong source for the row it made closes that row too.
        await made('pages', await pageId(slug, 'team'), { table: 'pages', id: from }, slug === 'notes/again' ? 'default' : 'team');
      }
      // The words of a fact, a take or a row also stand on the page it's written on, which nothing else says was made from the closed source.
      for (const slug of HELD) await importFromContent(engine, slug, text('Friday notes', `Notes for Friday.\n\n${FACT}`), { noEmbed: true, sourceId: 'team' });
      await importFromContent(engine, 'notes/from-held', text('Blue locker again', FACT), { noEmbed: true, sourceId: 'team' });
      await made('pages', await pageId('notes/from-held', 'team'), { table: 'pages', id: await pageId(HELD[0], 'team') });
      await made('facts', await one("INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, row_num) VALUES ('team', $1, $2, 'fact', 'world', 'test', $3, 1) RETURNING id", [TEAM, FACT, HELD[0]]), { table: 'pages', id: `default:${DEVON}` });
      await made('takes', await one("INSERT INTO takes (page_id, row_num, claim, kind, holder, weight) VALUES ($1, 1, $2, 'take', 'world', 0.5) RETURNING id", [await pageId(HELD[1], 'team'), FACT]), { table: 'pages', id: devon });
      await made('timeline_entries', await one("INSERT INTO timeline_entries (page_id, date, summary, source) VALUES ($1, '2026-01-02', $2, 'test') RETURNING id", [await pageId(HELD[2], 'team'), FACT]), { table: 'pages', id: devon });
      // `notes/again` was called `notes/was` when that edge was recorded, and an unrelated page has the name now.
      await engine.executeRaw("INSERT INTO slug_rename_history (source_id, old_slug, new_slug) VALUES ('team', 'notes/was', 'notes/again')");
      await importFromContent(engine, 'notes/was', text('Was', 'A page of its own.'), { noEmbed: true, sourceId: 'team' });
      await engine.executeRaw("DELETE FROM pages WHERE slug = 'notes/leaves'");

      for (const who of ['reader', 'owner'] as const) {
        expect({ who, giving: await giving(who) }).toEqual({ who, giving: [] });
        expect(JSON.parse(JSON.parse(await read(who, 'find_pages', { pattern: 'notes/' }))[0].text)).toMatchObject({ total: 3, complete: true });
        for (const [slug, words] of [[TEAM, 'on Fridays'], ['notes/open', 'says the team'], ['notes/was', 'of its own']] as const) expect(await read(who, 'get_page', { slug })).toContain(words);
      }
      expect(await pushing()).toEqual([]);
      let asked = 0;
      expect(await pushing(withRaw((sql, read) => sql.includes(ASKS) && ++asked ? Promise.reject(new Error('no answer')) : read()))).toEqual([]);
      expect(asked).toBe(2);
      for (const slug of [answer, later]) expect(JSON.stringify((await dispatchToolCall(engine, 'get_page', { slug }, { remote: false, sourceId: 'team' })).content)).toContain('QUARTZTOKEN');

      const dir = join(root, `export-${kind}`);
      expect(await runExport(engine, ['--dir', dir, '--source', 'team'])).toMatchObject({ made_from_closed_sources: 11 });
      expect(readdirSync(join(dir, 'notes')).sort()).toEqual(['open.md', 'team-example.md', 'was.md']);

      await openCli(engine, 'default', { interactive: () => true, print: () => {}, ask: async () => 'open' });
      for (const who of ['reader', 'owner'] as const) expect({ who, giving: await giving(who) }).toEqual({ who, giving: who === 'owner' ? [...everything, 'later'] : everything });
      expect(await pushing()).toEqual(['pack', 'turn']);
      expect(await engine.executeRaw('SELECT 1 FROM owner_only_marks')).toEqual([]);
    }), 180_000);
  });
}
