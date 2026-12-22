/**
 * What a job makes from a closed source is as closed as that source, wherever it was saved.
 *
 * 1. Protects: while a restore keeps a source closed, its owner's own jobs still read it. A saved `think` answer, and a take, a fact or a
 *    timeline row made from it, can land in an open source, with the words that may have been purged. No other connection reads any of them there,
 *    also when it was made from another such page, by whichever of its two names that was recorded, or when the page it came from is gone by then, and the owner's own login elsewhere doesn't either.
 *    What was made from open pages stays readable, and so does everything on a brain without a closed source.
 * 2. Fails when: another connection gets the words through the open source while the other one is closed, or no longer gets them once its owner opened it.
 * 3. PGLite, and PostgreSQL when DATABASE_URL is set (test/postgres-unit-arms.txt).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openCli } from '../src/commands/beliefs-hidden.ts';
import { runExport } from '../src/commands/export.ts';
import { bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { closeAfterReplay } from '../src/core/belief/closed-sources.ts';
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

const root = mkdtempSync(join(tmpdir(), 'gbrain-closed-derived-'));
const env = { GBRAIN_HOME: join(root, 'home'), OPENAI_API_KEY: undefined, VOYAGE_API_KEY: undefined, ANTHROPIC_API_KEY: undefined };
const DEVON = 'people/devon-example', TEAM = 'notes/team-example', FACT = 'Devon keeps the QUARTZTOKEN in a blue locker.';
const text = (title: string, body: string) => `---\ntype: note\ntitle: ${title}\n---\n# ${title}\n\n${body}\n`;

afterAll(() => rmSync(root, { recursive: true, force: true }));

for (const kind of testBackends()) {
  describe(`what was made from a closed source (${kind})`, () => {
    let brain: CopyableBrain, engine: BrainEngine, answer: string;
    const tokens: Record<string, string> = {};
    const one = async (sql: string, params: unknown[]) => Number((await engine.executeRaw<{ id: number }>(sql, params))[0]!.id);
    const pageId = (slug: string, source: string) => one('SELECT id FROM pages WHERE slug = $1 AND source_id = $2', [slug, source]);
    const made = (table: string, id: number, from: DerivationRef) => recordDerivationInputs(engine, { table, id, sourceId: 'team' }, [from]);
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
        search: await read(who, 'search', { query: 'Devon locker', match: 'keyword', fields: 'full', limit: 50 }),
        list: await read(who, 'list_pages', { limit: 50 }),
        find: await read(who, 'find_pages', { pattern: 'notes/' }),
        recall: await read(who, 'recall', { entity: TEAM }),
        takes: await read(who, 'takes_list', { page_slug: TEAM }),
        timeline: await read(who, 'get_timeline', { slug: TEAM }),
      };
      return Object.entries(answers).filter(([, said]) => /QUARTZTOKEN|blue locker/i.test(said)).map(([name]) => name);
    };
    const everything = ['think', 'again', 'gone', 'named', 'search', 'list', 'find', 'recall', 'takes', 'timeline'];

    beforeAll(() => withEnv(env, async () => {
      brain = await openCopyableBrain(kind, root);
      engine = brain.engine;
      await engine.executeRaw("INSERT INTO sources(id,name) VALUES('team','team')");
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
      await closeAfterReplay(engine, 'run', { default: { at: '2026-01-01T00:00:00.000Z', purges: {} } });
      const result = await runThink(engine, { question: 'Where is the locker of Devon?', remote: false, allowedSources: ['default', 'team'],
        stubResponse: { answer: FACT, citations: [], gaps: [] } });
      expect(result.pagesGathered).toBeGreaterThan(0);
      answer = (await persistSynthesis(engine, result, { sourceId: 'team' })).slug;
      const devon = await pageId(DEVON, 'default'), team = await pageId(TEAM, 'team');
      for (const [slug, from] of [['notes/again', await pageId(answer, 'team')], ['notes/gone', await pageId('notes/leaves', 'default')], ['notes/named', 'team:notes/again'], ['notes/open', team]] as const) {
        await importFromContent(engine, slug, text(slug === 'notes/open' ? 'Open' : `Blue locker, from ${slug}`, slug === 'notes/open' ? 'Fridays, says the team.' : FACT), { noEmbed: true, sourceId: 'team' });
        await made('pages', await pageId(slug, 'team'), { table: 'pages', id: from });
      }
      await made('facts', await one("INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source) VALUES ('team', $1, $2, 'fact', 'world', 'test') RETURNING id", [TEAM, FACT]), { table: 'pages', id: `default:${DEVON}` });
      await made('takes', await one("INSERT INTO takes (page_id, row_num, claim, kind, holder, weight) VALUES ($1, 1, $2, 'take', 'world', 0.5) RETURNING id", [team, FACT]), { table: 'pages', id: devon });
      await made('timeline_entries', await one("INSERT INTO timeline_entries (page_id, date, summary, source) VALUES ($1, '2026-01-02', $2, 'test') RETURNING id", [team, FACT]), { table: 'pages', id: devon });
      await engine.executeRaw("DELETE FROM pages WHERE slug = 'notes/leaves'");

      for (const who of ['reader', 'owner'] as const) {
        expect({ who, giving: await giving(who) }).toEqual({ who, giving: [] });
        expect(JSON.parse(JSON.parse(await read(who, 'find_pages', { pattern: 'notes/' }))[0].text)).toMatchObject({ total: 2, complete: true });
        for (const [slug, words] of [[TEAM, 'on Fridays'], ['notes/open', 'says the team']] as const) expect(await read(who, 'get_page', { slug })).toContain(words);
      }
      expect(JSON.stringify((await dispatchToolCall(engine, 'get_page', { slug: answer }, { remote: false, sourceId: 'team' })).content)).toContain('QUARTZTOKEN');

      const dir = join(root, `export-${kind}`);
      expect(await runExport(engine, ['--dir', dir, '--source', 'team'])).toMatchObject({ made_from_closed_sources: 4 });
      expect(readdirSync(join(dir, 'notes')).sort()).toEqual(['open.md', 'team-example.md']);

      await openCli(engine, 'default', { interactive: () => true, print: () => {}, ask: async () => 'open' });
      for (const who of ['reader', 'owner'] as const) expect({ who, giving: await giving(who) }).toEqual({ who, giving: everything });
      expect(await engine.executeRaw('SELECT 1 FROM owner_only_marks')).toEqual([]);
    }), 180_000);
  });
}
