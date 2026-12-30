/**
 * get_page over many pages: a list of slugs, or a pattern with `*`.
 *
 * 1. What it protects: one call reads the same extract of every page the caller may read, says which pages it covers,
 *    which had no match and how to get the rest, and drops nothing in silence; a page the caller may not read is the same
 *    as one that does not exist, in the text and in the counts; one page reads as before.
 * 2. Fails when: a page or a match is lost between two parts, an answer outgrows its size, a hidden page changes a byte.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { operations, OperationError, type OperationContext } from '../src/core/operations.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import { addGroup, addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { flushAccessReadLog } from '../src/core/access/read-log.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { runAccessRules } from '../src/commands/access-rules.ts';
import { formatGetPage } from '../src/cli/page-render.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { buildQuarantineMarker, QUARANTINE_KEY } from '../src/core/quarantine.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { asOwner } from './helpers/owner-tier.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const get_page = operations.find(o => o.name === 'get_page')!;
type Answer = Record<string, any>;

async function put(engine: BrainEngine, slug: string, body: string, o: { sourceId?: string; frontmatter?: Record<string, unknown>; title?: string } = {}) {
  await asOwner(engine, tx => importFromContent(tx, slug, serializeMarkdown(o.frontmatter ?? {}, body, '', { type: 'note', title: o.title ?? `About ${slug}`, tags: [] }),
    { sourceId: o.sourceId ?? 'default', noEmbed: true, forceRechunk: true }));
}

const chat = (n: number, turns = 3) => Array.from({ length: turns }, (_, i) => `**User:** question ${n}-${i} about widget-co\n\n**Assistant:** answer ${n}-${i}`).join('\n\n');
const day = (n: number) => `chats/2026-01-${String(n).padStart(2, '0')}`;

async function open(kind: string): Promise<{ engine: BrainEngine; close: () => Promise<void> }> {
  if (kind === 'postgres') return isolatedPersistencePostgres(process.env.DATABASE_URL!);
  const engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  return { engine, close: () => engine.disconnect() };
}

for (const kind of testBackends()) {
  describe(`get_page over many pages (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    const ctx = (o: Partial<OperationContext> = {}): OperationContext => ({ engine, config: {} as any, logger: { info() {}, warn() {}, error() {} }, dryRun: false,
      remote: true, transport: 'stdio', sourceId: 'default', ...o }) as OperationContext;
    const get = async (p: Record<string, unknown>, c = ctx()) => await get_page.handler(c, p) as Answer;
    const refusal = async (p: Promise<unknown>): Promise<OperationError> => {
      try { await p; } catch (e) { if (e instanceof OperationError) return e; throw e; }
      throw new Error('expected a refusal');
    };
    /** Follows `next` to the end; every part must stay inside `size`. */
    const all = async (p: Record<string, unknown>, size: number) => {
      const parts: Answer[] = [];
      for (let next: Record<string, unknown> | undefined = p; next;) {
        const r = await get(next);
        expect(Buffer.byteLength(JSON.stringify(r))).toBeLessThanOrEqual(size);
        parts.push(r);
        next = r.next?.arguments ?? (r.next ? { ...p, ...r.next.same_call_with } : undefined);
        expect(parts.length).toBeLessThan(200);
      }
      return parts;
    };

    beforeAll(async () => {
      ({ engine, close } = await open(kind));
      for (let n = 1; n <= 20; n++) await put(engine, day(n), chat(n));
      await put(engine, 'chats/2026-01-21', 'Nothing of the kind.');
      await put(engine, 'chats/2026-01-22', chat(22), { frontmatter: { visibility: 'private' } });
      await put(engine, 'long/one', chat(1, 900));
      await put(engine, 'long/wall', `needle ${'x'.repeat(90_000)}\n\nneedle after the wall`);
      await put(engine, 'star/really*', 'The page whose name ends in a star.');
      await put(engine, 'star/really-not', 'Another page.');
      await put(engine, 'plans/a', '# A\n\n## Goals\n\nShip the widget.\n\n## Risks\n\nNone.');
      await put(engine, 'plans/b', '# B\n\n## Risks\n\nSome.');
    }, 120_000);
    afterAll(async () => { await close?.(); });

    test('a pattern reads the matching lines of every page in one call, in order of name', async () => {
      const r = await get({ slug: 'chats/2026-*', grep: '**User:**' });
      expect(r.pages.map((p: Answer) => p.slug)).toEqual(Array.from({ length: 20 }, (_, i) => day(i + 1)));
      expect(r.pages[4].text).toBe('[1] **User:** question 5-0 about widget-co\n\n[5] **User:** question 5-1 about widget-co\n\n[9] **User:** question 5-2 about widget-co');
      expect(r.covered).toBe('Pages 1-21 of 21, in order of name.');
      expect(r.no_match).toBe('chats/2026-01-21');
      expect(r.source_id).toBe('default');
      expect(r.next).toBeUndefined();
      expect(r.pages[0].revision).toBeUndefined();
    });

    test('the paragraphs around a match come when asked for', async () => {
      expect((await get({ slug: [day(5)], grep: 'question 5-1', context: 1 })).pages[0].text).toBe('[3-7] **Assistant:** answer 5-0\n\n**User:** question 5-1 about widget-co\n\n**Assistant:** answer 5-1');
    });

    test('names come back as asked; a missing one is named and the rest are read', async () => {
      const r = await get({ slug: [day(3), 'chats/none', day(1)], grep: 'question' });
      expect(r.pages.map((p: Answer) => p.slug)).toEqual([day(3), day(1)]);
      expect(r.not_found).toBe('chats/none');
      expect(r.covered).toBe('Pages 1-3 of 3, in the order asked.');
      const some = await get({ slug: ['chats/2027-*', day(1)], grep: 'question' });
      expect([some.covered, some.not_found]).toEqual(['Pages 1-1 of 1, in the order asked.', 'chats/2027-*']);
      expect(await get({ slug: ['chats/2027-*'] })).toEqual({ covered: 'No page.', not_found: 'chats/2027-*', pages: [] });
    });

    test('names, beginnings and other spellings mix, and a page is read once', async () => {
      const r = await get({ slug: [day(2), 'Chats/2026-01-0*', 'chats/2026-01-02*'], grep: '-0 about' });
      expect(r.pages.map((p: Answer) => p.slug)).toEqual([day(2), day(1), ...[3, 4, 5, 6, 7, 8, 9].map(day)]);
      const after = await get({ slug: ['chats/2026-01-0*', 'Chats/2026-01-03', day(4), 'chats/2026-01-0x', 'chats/2026-01-22', day(11)], grep: '-0 about' });
      expect(after.pages.map((p: Answer) => p.slug)).toEqual([...[1, 2, 3, 4, 5, 6, 7, 8, 9].map(day), day(11)]);
      expect(after.not_found).toBe('chats/2026-01-0x, chats/2026-01-22');
      expect((await get({ slug: 'CHATS/2026-01-0*', grep: '-0 about' })).pages.length).toBe(9);
    });

    test('a * anywhere stands for any text, and nothing else in a pattern does', async () => {
      expect((await get({ slug: 'chats/*-01-1*', grep: 'question' })).pages.map((p: Answer) => p.slug)).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19].map(day));
      expect((await get({ slug: '*/a', section: 'Goals' })).pages.map((p: Answer) => p.slug)).toEqual(['plans/a']);
      expect((await get({ slug: ['*-01-0*', 'chats/*5', '*'], grep: 'question 1' })).covered).toStartWith('Pages 1-');
      const list = (await get({ slug: ['chats/2026-01-*3', 'chats/*-13'], grep: '-0 about' })).pages.map((p: Answer) => p.slug);
      expect(list).toEqual([day(3), day(13)]);
      for (const slug of ['chats/2026_01-*', 'chats/2026-0%*']) expect((await refusal(get({ slug }))).code).toBe('page_not_found');
    });

    test('a page the caller may not read counts as one that does not exist', async () => {
      expect((await get({ slug: 'chats/2026-*', grep: 'question' })).covered).toBe('Pages 1-21 of 21, in order of name.');
      expect((await get({ slug: 'chats/2026-*', grep: 'question' }, ctx({ remote: false, transport: undefined }))).covered).toBe('Pages 1-22 of 22, in order of name.');
      const hidden = await get({ slug: [day(1), 'chats/2026-01-22'], grep: 'question' });
      const none = await get({ slug: [day(1), 'chats/2026-01-99'], grep: 'question' });
      expect(JSON.stringify(hidden).replaceAll('2026-01-22', '2026-01-99')).toBe(JSON.stringify(none));
      const a = await refusal(get({ slug: 'chats/2026-01-22*' }));
      const b = await refusal(get({ slug: 'chats/2026-01-99*' }));
      expect(a.code).toBe('page_not_found');
      expect(JSON.stringify(a.toJSON()).replaceAll('2026-01-22', '2026-01-99')).toBe(JSON.stringify(b.toJSON()));
    });

    test('what does not fit comes with next, and no page or match is lost', async () => {
      const parts = await all({ slug: 'chats/2026-*', grep: 'question', max_bytes: 6_000 }, 6_000);
      expect(parts.length).toBeGreaterThan(1);
      expect(parts.flatMap(r => r.pages.map((p: Answer) => p.slug))).toEqual(Array.from({ length: 20 }, (_, i) => day(i + 1)));
      expect(parts.at(-1)!.covered).toEndWith('-21 of 21, in order of name.');
      expect(parts.map(r => r.no_match).filter(Boolean)).toEqual(['chats/2026-01-21']);
      const named = await all({ slug: Array.from({ length: 20 }, (_, i) => day(i + 1)), max_bytes: 6_000 }, 6_000);
      expect(named.flatMap(r => r.pages).length).toBe(20);
    });

    test('a page longer than an answer goes on in next: every match, and the whole text', async () => {
      const parts = await all({ slug: ['long/*'], grep: '**User:**', context: 0 }, 45_000);
      const lines = parts.flatMap(r => r.pages).filter((p: Answer) => p.slug === 'long/one').map((p: Answer) => p.text).join('\n\n').split('\n\n');
      expect(lines.length).toBe(900);
      expect(new Set(lines).size).toBe(900);
      const whole = await all({ slug: ['long/one', day(1)] }, 45_000);
      expect(whole.flatMap(r => r.pages).filter((p: Answer) => p.slug === 'long/one').map((p: Answer) => p.text).join('')).toBe(chat(1, 900));
      expect(whole.at(-1)!.pages.at(-1).slug).toBe(day(1));
    });

    test('one paragraph longer than an answer is cut, says so, and the read goes on after it', async () => {
      const parts = await all({ slug: ['long/wall'], grep: 'needle' }, 45_000);
      expect(parts[0]!.pages[0].cut).toContain('is cut');
      expect(parts.at(-1)!.pages[0].text).toContain('needle after the wall');
    });

    test('context without room is left out, said so, and the lines named are the lines returned', async () => {
      const few = async (body: string) => {
        await put(engine, 'narrow/a', body);
        return (await get({ slug: ['narrow/a'], grep: 'needle', context: 1, max_bytes: 5_500 })).pages[0] as Answer;
      };
      const cut = 'A paragraph in or beside a match is longer than the room for it and is cut.';
      expect(await few(`${'x'.repeat(2_000)}\n\nneedle`)).toMatchObject({ text: '[3] needle', cut });
      expect(await few(`${'x'.repeat(1_495)}\n\nneedle\n\nneedle 2`)).toMatchObject({ text: '[3-5] needle\n\nneedle 2', cut });
      expect(await few(`needle\n\n${'x'.repeat(2_000)}`)).toMatchObject({ text: '[1] needle', cut });
      expect((await few('before\n\nneedle\n\nafter')).cut).toBeUndefined();
    });

    test('a section of many pages', async () => {
      const r = await get({ slug: 'plans/*', section: 'Goals' });
      expect(r.pages.map((p: Answer) => [p.slug, p.text])).toEqual([['plans/a', '## Goals\n\nShip the widget.']]);
      expect(r.no_match).toBe('plans/b');
    });

    test('the command line names the command for the rest of a section', async () => {
      await put(engine, 'wide/a', `## Goals\n\n${'x'.repeat(8_000)}`);
      const r = await get({ slug: 'wide/*', section: 'Goals', max_bytes: 6_000 });
      const err = spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        expect(formatGetPage(r)).toBe('== wide/a\n## Goals\n');
        expect(err.mock.calls.join('')).toContain(`wide/a: Read on: gbrain get 'wide/a' --source-id 'default' --body 'window' --lines '{"from":3,"count":1}'`);
      } finally { err.mockRestore(); }
    });

    test('a page whose own name ends in a star is still that page, and one page reads as before', async () => {
      expect((await get({ slug: 'star/really*' })).compiled_truth).toBe('The page whose name ends in a star.');
      expect((await get({ slug: ['star/really*'] })).pages.length).toBe(2);
      expect(Object.keys(await get({ slug: day(1), grep: 'question' }))).toContain('revision');
      expect((await refusal(get({ slug: 'nobody/here*' }))).code).toBe('page_not_found');
    });

    test('options of one page are refused by name, and include_content is set aside', async () => {
      for (const extra of [{ as_of: '2026-01-01' }, { body: 'outline' }, { view: 'markdown' }, { fuzzy: true }, { cursor: 'gpw1.x' }]) {
        const e = await refusal(get({ slug: ['plans/*'], ...extra }));
        expect(e.code).toBe('invalid_params');
        expect(e.message).toContain(Object.keys(extra)[0]!);
      }
      expect((await refusal(get({ slug: [] }))).code).toBe('invalid_params');
      expect((await get({ slug: ['plans/*'], include_content: true })).note).toContain('read it alone');
    });

    test('several sources: each page keeps its source, and a grant reads only its own', async () => {
      for (const id of ['team-a', 'team-b']) {
        await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated":true}'::jsonb) ON CONFLICT DO NOTHING`, [id]);
        for (const slug of ['shared/one', 'shared/two']) await put(engine, slug, `needle of ${id}`, { sourceId: id });
      }
      const grant = (allowedSources: string[]) => ctx({ sourceId: allowedSources[0], auth: { token: 't', clientId: 'c', scopes: ['read'], sourceId: allowedSources[0], allowedSources } as any });
      const both = await get({ slug: 'shared/*', grep: 'needle' }, grant(['team-a', 'team-b']));
      expect(both.pages.map((p: Answer) => [p.slug, p.source_id])).toEqual([['shared/one', 'team-a'], ['shared/one', 'team-b'], ['shared/two', 'team-a'], ['shared/two', 'team-b']]);
      const named = await get({ slug: ['shared/one', 'shared/*'], grep: 'needle' }, grant(['team-a', 'team-b']));
      expect(new Set(named.pages.map((p: Answer) => `${p.source_id}/${p.slug}`)).size).toBe(4);
      const one = await get({ slug: 'shared/*', grep: 'needle' }, grant(['team-b']));
      expect(one.covered).toBe('Pages 1-2 of 2, in order of name.');
      expect(JSON.stringify(one)).not.toContain('team-a');
    });

    test('a trust floor leaves out what a single read leaves out', async () => {
      await engine.executeRaw(`UPDATE pages SET trust_tier = 'agent_written' WHERE slug = $1`, [day(7)]);
      const r = await get({ slug: 'chats/2026-*', grep: 'question', min_trust: 'operator_curated' });
      const single = await get({ slug: day(7), min_trust: 'operator_curated' }).then(() => true, () => false);
      expect(r.pages.some((p: Answer) => p.slug === day(7))).toBe(single);
      expect(r.covered).toBe(`Pages 1-${single ? 21 : 20} of ${single ? 21 : 20}, in order of name.`);
    });

    test('the floor of a connection holds, and a guest note says what it is', async () => {
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('visitors', 'visitors', '{}'::jsonb)`);
      await put(engine, 'visit/one', 'needle left by a visitor', { sourceId: 'visitors' });
      await put(engine, 'visit/two', 'needle of the owner');
      await engine.executeRaw(`INSERT INTO guest_sources (source_id, writers) VALUES ('visitors', ARRAY[]::text[])`);
      for (const minTrust of [undefined, 'unknown', 'agent_written', 'operator_curated']) {
        const c = ctx({ auth: { token: 't', clientId: 'c', scopes: ['read'], sourceId: 'default', allowedSources: ['default', 'visitors'], ...(minTrust ? { minTrust } : {}) } as any });
        const single: Answer[] = [];
        for (const [slug, source_id] of [['visit/one', 'visitors'], ['visit/two', 'default']]) {
          const r = await get({ slug, source_id, grep: 'needle' }, c).catch(e => { if (e instanceof OperationError) return null; throw e; });
          if (r) single.push(r);
        }
        const many = await get({ slug: ['visit/*'], grep: 'needle' }, c);
        const said = (r: Answer, all: Answer = {}) => ['slug', 'source_id', 'trust_tier', 'quoted', 'unconfirmed', 'guest'].map(k => r[k] ?? all[k]);
        expect(many.pages.map((p: Answer) => said(p, many))).toEqual(single.map(r => said(r)));
        expect(many.from_outside !== undefined).toBe(single.some(r => r.from_outside !== undefined));
      }
    });

    test('more pages than one call lists are read on through next, each once', async () => {
      await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth) SELECT 'default', 'bulk/' || lpad(n::text, 5, '0'), 'note', 'n', CASE WHEN n % 500 = 0 THEN 'needle ' || n ELSE 'hay' END FROM generate_series(1, 2100) n`);
      const parts = await all({ slug: 'bulk/*', grep: 'needle' }, 45_000);
      expect(parts[0]!.covered).toContain('of more than 1000');
      expect(parts.at(-1)!.covered).toEndWith('-2100 of 2100, in order of name.');
      expect(parts.flatMap(r => r.pages.map((p: Answer) => p.slug))).toEqual(['bulk/00500', 'bulk/01000', 'bulk/01500', 'bulk/02000']);
    }, 120_000);
  });
}

/** The same call through the MCP dispatch, as people with their own keys. */
for (const kind of testBackends()) {
  describe(`get_page over many pages, by caller (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    const tokens: Record<string, string> = {};
    const call = async (who: string, params: Record<string, unknown>, o: { surface?: 'starter'; room?: string } = {}) => {
      const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
      const out = await dispatchToolCall(engine, 'get_page', { ...params }, {
        remote: true, transport: 'http', auth: await provider.verifyAccessToken(tokens[who]!) as any, sourceId: 'team', takesHoldersAllowList: ['world'],
        config: { engine: kind } as any, ...(o.surface ? { surface: o.surface } : {}), ...(o.room ? { room: { header: o.room, requestMeta: undefined } } : {}),
      } as any);
      return { error: out.isError === true, json: JSON.parse(out.content[0]!.text) as Answer, meta: out._meta as Answer | undefined, text: out.content.map(c => c.text).join('\n') };
    };

    beforeAll(async () => {
      ({ engine, close } = await open(kind));
      await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('team', 'team') ON CONFLICT DO NOTHING`);
      for (const id of ['owner-example', 'alice-example', 'bob-example']) await addMember(engine, id);
      await addGroup(engine, 'team-a', ['bob-example', 'owner-example']);
      await setOwner(engine, 'owner-example');
      for (const [name, member] of [['owner', 'owner-example'], ['alice', 'alice-example'], ['bob', 'bob-example']] as const) {
        const minted = await mintLegacyToken(engine, { name, scopes: ['read'], takesHolders: ['world'], sourceGrant: ['team'] });
        tokens[name] = minted.token;
        await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
      }
      const at = { sourceId: 'team' };
      await put(engine, 'logs/1', 'needle one', at);
      await put(engine, 'logs/2', 'needle for the owner', { ...at, frontmatter: { readable_by: ['owner-example'] } });
      await put(engine, 'logs/3', 'needle for alice', { ...at, frontmatter: { readable_by: ['alice-example'] } });
      await put(engine, 'logs/4', 'needle kept private', { ...at, frontmatter: { visibility: 'private' } });
      await put(engine, 'logs/5', `needle five\n\n## Facts\n\n${renderFactsTable([{ rowNum: 1, claim: 'needle in a private fact', kind: 'fact', confidence: 1, visibility: 'private', notability: 'medium', active: true }] as never)}\n`, at);
      await put(engine, 'logs/6', 'needle in quarantine', at);
      await engine.executeRaw(`UPDATE pages SET frontmatter = COALESCE(frontmatter, '{}'::jsonb) || jsonb_build_object($1::text, $2::text::jsonb) WHERE slug = 'logs/6'`,
        [QUARANTINE_KEY, JSON.stringify(buildQuarantineMarker('junk_pattern', 'cloudflare_ray_id'))]);
    }, 240_000);
    afterAll(async () => { await close?.(); });

    test('each caller gets the pages a single read gives him, and the counts hold no other page', async () => {
      const slugs = [1, 2, 3, 4, 5, 6].map(n => `logs/${n}`);
      for (const who of ['owner', 'alice', 'bob']) {
        const single: string[] = [];
        for (const slug of slugs) if (!(await call(who, { slug })).error) single.push(slug);
        const many = (await call(who, { slug: 'logs/*' })).json;
        expect(many.pages.map((p: Answer) => p.slug)).toEqual(single);
        expect(many.covered).toBe(`Pages 1-${single.length} of ${single.length}, in order of name.`);
        const named = (await call(who, { slug: slugs })).json;
        expect(named.pages.map((p: Answer) => p.slug)).toEqual(single);
        expect(named.not_found ?? '').toBe(slugs.filter(s => !single.includes(s)).join(', '));
      }
      expect((await call('bob', { slug: 'logs/*' })).json.pages.map((p: Answer) => p.slug)).toEqual(['logs/1', 'logs/5', 'logs/6']);
      expect((await call('alice', { slug: 'logs/*' })).json.pages.length).toBe(4);
    });

    test('a page under a folder rule is there for its readers only, and is not counted for others', async () => {
      await put(engine, 'plans/hr/one', 'needle of hr', { sourceId: 'team' });
      await put(engine, 'plans/open', 'needle for all', { sourceId: 'team' });
      const spy = spyOn(console, 'log').mockImplementation(() => {});
      try {
        const args = ['add', '--source', 'team', '--prefix', 'plans/hr/', '--readers', 'alice-example,owner-example'];
        await runAccessRules(engine, 'rule', [...args, '--json'], true);
        const { expect: count } = JSON.parse(String(spy.mock.calls.at(-1)![0]));
        await runAccessRules(engine, 'rule', [...args, '--yes', '--expect', String(count), '--json'], true);
      } finally { spy.mockRestore(); }
      expect((await call('alice', { slug: 'plans/*' })).json.pages.map((p: Answer) => p.slug)).toEqual(['plans/hr/one', 'plans/open']);
      const bob = await call('bob', { slug: 'plans/*' });
      expect(bob.json.covered).toBe('Pages 1-1 of 1, in order of name.');
      expect(bob.text).not.toContain('hr');
      const [hidden, none] = [await call('bob', { slug: 'plans/hr/*' }), await call('bob', { slug: 'plans/xx/*' })];
      expect(hidden.json.error).toBe('page_not_found');
      expect(JSON.stringify(hidden.json).replaceAll('plans/hr', 'plans/xx')).toBe(JSON.stringify(none.json));
    });

    test('text a single read strips or holds back is stripped and held back here', async () => {
      const r = await call('bob', { slug: 'logs/*', grep: 'needle' });
      expect(r.text).not.toContain('private fact');
      expect(r.text).not.toContain('in quarantine');
      expect(r.text).not.toContain('for the owner');
      expect(r.text).not.toContain('logs/2');
    });

    test('the read log of a member names every page returned', async () => {
      await call('alice', { slug: 'logs/*', grep: 'needle' });
      await flushAccessReadLog();
      const [row] = await engine.executeRaw<{ page_ids: number[] }>(`SELECT page_ids FROM access_read_log WHERE member = 'alice-example' ORDER BY id DESC LIMIT 1`);
      const ids = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug IN ('logs/1', 'logs/3', 'logs/5')`);
      for (const { id } of ids) expect(row!.page_ids.map(Number)).toContain(Number(id));
    });

    test('in a declared room each page has its own mark', async () => {
      const r = await call('owner', { slug: ['logs/1', 'logs/2'] }, { room: 'group:team-a' });
      expect(r.json.pages.map((p: Answer) => p.room_access)).toEqual([{ readable: true }, { readable: false, reason: 'readers' }]);
      expect(r.meta?.room).toMatchObject({ counts: { items: 2, readable: 1, above: 1, unknown: 0 } });
    });

    test('the starter surface takes grep, a list and a beginning', async () => {
      const r = await call('bob', { slug: ['logs/*'], grep: 'five' }, { surface: 'starter' });
      expect(r.json.pages.map((p: Answer) => [p.slug, p.text?.split('\n')[0], p.body_omitted])).toEqual([['logs/5', '[1] needle five', undefined], ['logs/6', undefined, true]]);
      expect(r.json.no_match).toBe('logs/1');
    });
  });
}
