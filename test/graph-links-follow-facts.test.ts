/**
 * A link between two pages is read by the callers who can read the text that states it: one that only a private or
 * forgotten facts row or a closed take states reaches the owner and the local CLI, one that open text states too
 * reaches everybody. Each read runs through MCP dispatch as the caller, on PGLite, and on Postgres when DATABASE_URL is
 * set. Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { bindCredential } from '../src/core/access/members.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';
import { renderTakesFence } from '../src/core/takes-fence.ts';
import { runMentionPass } from '../src/core/mentions/pass.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { readsUnscopedOnPurpose } from './helpers/reads-unscoped.ts';
import { conversationBody } from './helpers/conversation-page.ts';
import { extractStaleFromDB } from '../src/commands/extract.ts';
import { v365 } from '../src/core/schema-migrations/v365-links-marked-since.ts';

const row = (n: number, claim: string, visibility = 'world', more = {}) => ({ rowNum: n, claim, kind: 'fact', confidence: 1, visibility, notability: 'medium', active: true, ...more });
const page = (title: string, body = 'Profile.', type = 'person') => '---\ntype: ' + type + '\ntitle: ' + title + '\n---\n# ' + title + '\n\n' + body + '\n';

const LIA = 'people/lia-example';
/** Named only by text another reader doesn't get. */
const CLOSED = {
  wikilink: ['people/amber-example', 'Amber Example'],
  path: ['people/basil-example', 'Basil Example'],
  take: ['people/cedar-example', 'Cedar Example'],
  name: ['people/quimby-foxglove', 'Quimby Foxglove'],
  employer: ['companies/fennel-example', 'Fennel Example'],
  file: ['people/hazel-example', 'Hazel Example'],
  alias: ['people/isolde-example', 'Isolde Example'],
  typed: ['people/juniper-example', 'Juniper Example'],
} as const;
/** Named by such text first, and by open text further down. */
const BOTH = {
  prose: ['people/delta-example', 'Delta Example'],
  worldRow: ['people/ember-example', 'Ember Example'],
  name: ['people/wilbur-thistle', 'Wilbur Thistle'],
  besideLink: ['people/linden-bramble', 'Linden Bramble'],
} as const;
const closed = Object.values(CLOSED).map(([slug]) => slug);
const both = Object.values(BOTH).map(([slug]) => slug);
const BODY = [
  'Profile.', '', '## Facts', '',
  renderFactsTable([
    row(1, 'Lia owes [[' + CLOSED.wikilink[0] + ']] money', 'private'),
    row(2, 'Lia left ' + CLOSED.path[0] + ' in May', 'private'),
    row(3, 'Lia argued with ' + CLOSED.name[1] + ' about rent', 'private'),
    row(4, 'Lia lent [[' + BOTH.prose[0] + ']] and [[' + BOTH.worldRow[0] + ']] a car', 'private'),
    row(5, 'Lia dislikes ' + BOTH.name[1], 'private'),
    row(6, 'Lia sings with [[' + BOTH.worldRow[0] + ']]'),
    row(7, 'Lia works at [[' + CLOSED.employer[0] + ']] as an engineer', 'private'),
    row(8, 'Lia hides from [[people/nobody-closed]]', 'private'),
    row(9, 'Lia avoids [' + CLOSED.file[1] + '](' + CLOSED.file[0] + ') at work', 'private'),
    row(10, 'Lia knows Marigold Vetch from school', 'private'),
    row(11, 'Lia met [[' + BOTH.besideLink[0] + ']] in court', 'private'),
    row(12, 'Lia married ' + CLOSED.typed[1], 'private'),
  ] as never),
  '', '## Takes', '',
  renderTakesFence([{ rowNum: 1, claim: 'Lia will leave [[' + CLOSED.take[0] + ']]', kind: 'take', holder: 'brain', weight: 0.5, active: true }] as never),
  '', '## Notes', '', 'Lia rows with [[' + BOTH.prose[0] + ']] on Sundays, and with ' + BOTH.name[1] + ' on Mondays. ' + BOTH.besideLink[1] + ' cooks.',
  '', 'x '.repeat(200), '', 'Lia waits for [[people/nobody-open]].',
].join('\n');

for (const kind of testBackends()) {
  describe('links read as the text that states them (' + kind + ')', () => {
    let engine: BrainEngine; let close: () => Promise<void>;
    const tokens: Record<string, string> = {};
    const provider = () => new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
    async function call(who: string, op: string, params: Record<string, unknown>): Promise<string> {
      __resetPrivateVisibilityCacheForTests();
      let out;
      if (who === 'local') out = await dispatchToolCall(engine, op, { ...params }, { remote: false, sourceId: 'default' });
      else {
        const auth = await provider().verifyAccessToken(tokens[who]!) as unknown as AuthInfo;
        out = await dispatchToolCall(engine, op, { ...params }, { remote: true, transport: 'http', auth, sourceId: auth.sourceId ?? 'default', takesHoldersAllowList: ['world'] });
      }
      const text = out.content.map(c => c.text).join('\n');
      expect(out.isError, who + ' ' + op + ': ' + text.slice(0, 300)).toBeFalsy();
      return text;
    }
    const parsed = async (who: string, op: string, params: Record<string, unknown>) => JSON.parse((await call(who, op, params)).split('\n[gbrain')[0]!);
    const mentionsRead = async () => { for (let i = 0; i < 20; i++) if ((await runMentionPass(engine)).state === 'complete') return; throw new Error('The mention pass did not finish'); };
    const put = (slug: string, content: string) => call('local', 'put_page', { slug, content, request_id: randomUUID() });

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await registerLocalWriter(engine, 'cli');
      for (const [slug, title] of [...Object.values(CLOSED), ...Object.values(BOTH)]) await put(slug, page(title, 'Profile.', slug.startsWith('companies/') ? 'company' : 'person').replace('\ntitle:', slug === CLOSED.alias[0] ? '\naliases: [Marigold Vetch]\ntitle:' : '\ntitle:'));
      await put(LIA, page('Lia Example', BODY));
      await mentionsRead();
      await engine.executeRaw(`UPDATE links l SET link_kind = 'typed_ner', link_type = 'knows' FROM pages t WHERE t.id = l.to_page_id AND t.slug = $1 AND l.link_source = 'mentions'`, [CLOSED.typed[0]]);
      for (const id of ['owner-example', 'bob-example']) await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1)', [id]);
      const mint = async (name: string, member?: string) => {
        const m = await mintLegacyToken(engine, { name, scopes: ['read'], takesHolders: ['world'] });
        tokens[name] = m.token;
        if (member) await bindCredential(engine, { kind: 'token', id: m.id }, { member }); else await readsUnscopedOnPurpose(engine, m.id);
      };
      await mint('owner', 'owner-example'); await mint('bob', 'bob-example'); await mint('unbound');
      const granted = await mintLegacyToken(engine, { name: 'granted', scopes: ['read'], takesHolders: ['world'], sourceGrant: ['default'] });
      tokens.granted = granted.token;
      await readsUnscopedOnPurpose(engine, granted.id);
      await engine.executeRaw(`UPDATE access_tokens SET private_facts = 'granted_sources' WHERE id = $1`, [granted.id]);
      await setOwner(engine, 'owner-example');
    }, 300_000);
    afterAll(async () => { await disposePersistenceConsumer(engine); await close?.(); }, 60_000);

    /** Reads from the page that states the links, and reads from a page they lead to. */
    const outward: Array<[string, Record<string, unknown>]> = [
      ['get_links', { slug: LIA }],
      ['traverse_graph', { slug: LIA, depth: 1 }],
      ['traverse_graph', { slug: LIA, hops: [{ link_type: 'works_at', toward: 'object' }] }],
      ['entity', { name: LIA, include_meta: true }],
      ['context_pack', { entities: LIA }],
      ['volunteer_context', { window: 'What about Lia Example?' }],
    ];
    const inward = (slug: string): Array<[string, Record<string, unknown>]> => [
      ['get_backlinks', { slug }],
      ['get_backlinks', { slug, group: 'page' }],
      ['traverse_graph', { slug, depth: 1, direction: 'in' }],
      ['entity', { name: slug, include_meta: true }],
      ['context_pack', { entities: slug }],
    ];
    const seen = async (who: string) => {
      const out: string[] = [];
      for (const [op, params] of outward) {
        const text = await call(who, op, params);
        for (const slug of closed) if (text.includes(slug)) out.push(op + ' ' + JSON.stringify(params) + ' names ' + slug);
      }
      for (const slug of closed) for (const [op, params] of inward(slug)) {
        const text = await call(who, op, params);
        // The pack's newest facts name pages of their own accord: a fact everybody reads is no link.
        if ((op === 'context_pack' ? JSON.stringify(JSON.parse(text).cards) : text).includes(LIA)) out.push(op + ' ' + JSON.stringify(params) + ' names ' + LIA);
      }
      if ((await call(who, 'search', { query: 'Who works at Fennel Example?' })).includes(LIA)) out.push('search names ' + LIA);
      if ((await call(who, 'wanted_pages', {})).includes('people/nobody-closed')) out.push('wanted_pages names people/nobody-closed');
      const orphans = await call(who, 'find_orphans', {});
      for (const slug of closed) if (!orphans.includes(slug)) out.push('find_orphans counts a link to ' + slug);
      const ranked: { entities: Array<{ slug: string; inbound: number }> } = await parsed(who, 'rank_entities', { types: ['person', 'company'], include_mentions: true, limit: 50 });
      for (const row of ranked.entities) if (row.inbound > 0 && (closed as string[]).includes(row.slug)) out.push('rank_entities counts a link to ' + row.slug);
      return out;
    };

    test('another reader gets no link that only closed text states', async () => {
      for (const who of ['bob', 'unbound']) expect({ who, seen: await seen(who) }).toEqual({ who, seen: [] });
    }, 180_000);

    test('the owner and the local CLI keep those links', async () => {
      for (const who of ['owner', 'local']) {
        const links = await call(who, 'get_links', { slug: LIA });
        const walk = await call(who, 'traverse_graph', { slug: LIA, depth: 1 });
        for (const slug of closed) {
          expect(links).toContain(slug);
          expect(walk).toContain(slug);
          expect(await call(who, 'get_backlinks', { slug })).toContain(LIA);
        }
        expect(await call(who, 'traverse_graph', { slug: LIA, hops: [{ link_type: 'works_at', toward: 'object' }] })).toContain(CLOSED.employer[0]);
        expect(await call(who, 'search', { query: 'Who works at Fennel Example?' })).toContain(LIA);
      }
    }, 120_000);

    test('a caller who may read private facts gets the links they state, and not those of a take', async () => {
      const links = await call('granted', 'get_links', { slug: LIA });
      for (const slug of closed) expect({ slug, named: links.includes(slug) }).toEqual({ slug, named: slug !== CLOSED.take[0] });
    }, 60_000);

    test('a link that open text states as well reaches everybody', async () => {
      for (const who of ['owner', 'local', 'bob', 'unbound']) {
        const links = await call(who, 'get_links', { slug: LIA });
        const walk = await call(who, 'traverse_graph', { slug: LIA, depth: 1 });
        for (const slug of both) {
          expect(links).toContain(slug);
          expect(walk).toContain(slug);
          expect(await call(who, 'get_backlinks', { slug })).toContain(LIA);
        }
      }
    }, 120_000);

    test('a page kept in segments gives the same links', async () => {
      const slug = 'conversations/mona-example';
      await engine.setConfig('pages.segmented_storage', 'on');
      await put(slug, page('Talks with Mona', BODY + '\n\n' + conversationBody(2_400_000, { seed: 3 }), 'conversation'));
      expect((await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.page.body_storage).toBe('segmented');
      await mentionsRead();
      const links = await call('bob', 'get_links', { slug }), all = await call('owner', 'get_links', { slug });
      for (const target of closed) { expect(links).not.toContain(target); expect(all).toContain(target); }
      for (const target of both) expect(links).toContain(target);
    }, 300_000);

    test('links stored before an upgrade stay closed until their page is read again, then the open ones are back', async () => {
      const marks = () => engine.executeRaw(`SELECT f.slug AS from_slug, t.slug AS to_slug, l.link_type, l.link_source, l.origin_field FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id ORDER BY 1, 2, 3, 4`);
      const wanted = () => engine.executeRaw('SELECT target_ref, context FROM wanted_links ORDER BY 1, 2');
      const sweep = () => extractStaleFromDB(engine, { dryRun: false, jsonMode: false, quiet: true, catchUp: true });
      expect((await sweep()).staleRemaining).toBe(0);
      const before = [await marks(), await wanted()];
      expect(JSON.stringify(before)).toContain('private_fact');
      const revisions = () => engine.executeRaw('SELECT slug, updated_at, content_hash, knowledge_revision, links_extracted_at FROM pages ORDER BY slug');
      await engine.executeRaw(`UPDATE links SET origin_field = NULL WHERE origin_field IN ('private_fact', 'closed_text')`);
      await engine.executeRaw(`UPDATE wanted_links SET context = regexp_replace(context, '^\\[(private_fact|closed_text)\\] ', '')`);
      await engine.executeRaw('UPDATE page_mention_state SET mention_version = 8');
      await engine.executeRaw(`UPDATE links l SET context = 'markdown link: [Hazel Example]' FROM pages t WHERE t.id = l.to_page_id AND t.slug = $1`, [CLOSED.file[0]]);
      await engine.setConfig('version', '364');
      expect({ pending: await seen('bob') }).toEqual({ pending: [] });
      const pages = await revisions();
      await engine.executeRaw(v365.sql!);
      await engine.setConfig('version', '365');
      expect(await revisions()).toEqual(pages);
      for (const who of ['bob', 'unbound']) expect({ who, seen: await seen(who) }).toEqual({ who, seen: [] });
      expect(await call('owner', 'get_links', { slug: LIA })).toContain(CLOSED.wikilink[0]);

      // The mention pass finds the pages that hold such text, and the next run reads only those again.
      expect((await sweep()).pagesProcessed).toBe(0);
      const due = await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE links_extracted_at IS NULL ORDER BY slug');
      expect(due.map(p => p.slug)).toEqual(['conversations/mona-example', LIA]);
      expect({ due: await seen('bob') }).toEqual({ due: [] });
      const swept = await sweep();
      expect([swept.pagesProcessed, swept.staleRemaining]).toEqual([2, 0]);
      expect((await engine.executeRaw(`SELECT slug FROM pages WHERE links_extracted_at < (SELECT value::timestamptz FROM config WHERE key = '_internal.links_marked_since') AND slug = ANY($1::text[])`, [due.map(p => p.slug)]))).toEqual([]);
      expect([await marks(), await wanted()]).toEqual(before);
      expect(await seen('bob')).toEqual([]);
      const links = await call('bob', 'get_links', { slug: LIA });
      for (const slug of both) expect(links).toContain(slug);
    }, 300_000);
  });
}
