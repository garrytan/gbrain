/**
 * What GBrain itself makes of a page goes with that page's private mark, also when the mark is set or removed later.
 *
 * 1. Protects: once the owner marks a page private, somebody else he added gets nothing from it: its text, excerpts,
 *    timeline lines, facts, takes, old versions, tags, the words around its links, the event pages, atoms and concepts
 *    made from it, and the open loops found in it. Taking the mark off brings all of it back.
 * 2. Fails when: any read tool returns one of those to him while the page is private, or keeps one back afterwards.
 * 3. Real seams: a member-bound token dispatched through MCP dispatch; pages are saved with put_page.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runChronicleExtract } from '../src/core/chronicle/extract-events.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { AuthInfo, OperationContext } from '../src/core/ops/contract.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const ORIGIN = 'meetings/harbor-review', CHARLIE = 'people/charlie-example', HARBOR = 'companies/harbor-example';
const day = new Date().toISOString().slice(0, 10);
const facts = (claim: string) => `<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
| 1 | ${claim} | fact | 1.0 | world | high | ${day} |  | meeting |  |
<!--- gbrain:facts:end -->`;
const origin = (visibility: string | null, body = 'quayword body') => `---
type: meeting
title: Harbor review
date: ${day}
tags: [harbortag]
${visibility ? `visibility: ${visibility}\n` : ''}---
# Harbor review

The ${body} of the review, with [[${CHARLIE}]] there. ${'We went through the plan and agreed on the next steps. '.repeat(4)}

The anchorword offer went to [[${HARBOR}]] on Monday.

${facts('Charlie signs the factword lease')}

<!--- gbrain:takes:begin -->
| # | claim | kind | who | weight | since | source |
|---|-------|------|-----|--------|-------|--------|
| 1 | The takeword plan holds | take | world | 0.8 | ${day.slice(0, 7)} | meeting |
<!--- gbrain:takes:end -->

---

- **${day}** | Meeting — The lineword was agreed
`;

/** What GBrain made of the page, and the reads that hand it out while the page is open. */
const MADE: Array<[string, string, Array<[string, Record<string, unknown>]>]> = [
  ['its text', 'quayword', [['search', { query: 'quayword', match: 'keyword' }], ['query', { query: 'quayword', expand: false }], ['get_page', { slug: ORIGIN }], ['fetch', { id: ORIGIN }], ['get_chunks', { slug: ORIGIN }]]],
  ['an old version', 'draftword', [['get_versions', { slug: ORIGIN, include_body: true }]]],
  ['its title in lists', 'Harbor review', [['list_pages', { limit: 50 }], ['find_pages', { pattern: 'meetings/' }]]],
  ['its name', ORIGIN, [['resolve_slugs', { partial: 'harbor-review' }]]],
  ['its tag', 'harbortag', [['get_tags', { slug: ORIGIN }]]],
  ['a timeline line', 'lineword', [['get_timeline', { slug: ORIGIN }], ['search', { query: 'lineword', match: 'keyword' }]]],
  ['a fact in it', 'factword', [['recall', { entity: CHARLIE }], ['recall', { query: 'factword' }], ['entity', { name: 'Charlie Example' }], ['query', { query: 'factword lease', expand: false }]]],
  ['a take in it', 'takeword', [['takes_list', { page_slug: ORIGIN }], ['takes_search', { query: 'the takeword plan holds' }]]],
  ['the words around its link', 'anchorword', [['get_backlinks', { slug: HARBOR }], ['search', { query: 'anchorword', match: 'keyword' }]]],
  ['its link', ORIGIN, [['get_backlinks', { slug: CHARLIE }], ['traverse_graph', { slug: ORIGIN, depth: 1 }], ['get_links', { slug: ORIGIN }]]],
  ['an event page', 'eventword', [['search', { query: 'eventword', match: 'keyword' }], ['list_pages', { type: 'event', limit: 50 }], ['chronicle_day', { date: day }], ['chronicle_since', { date: day }], ['get_timeline', { slug: ORIGIN }]]],
  ['an atom', 'atomword', [['search', { query: 'atomword', match: 'keyword' }], ['get_page', { slug: 'atoms/harbor-atom' }]]],
  ['a concept', 'conceptword', [['search', { query: 'conceptword', match: 'keyword' }], ['get_page', { slug: 'concepts/harbor-concept' }]]],
  ['an open loop', 'loopword', [['open_loops', {}]]],
];

for (const kind of testBackends()) {
  describe(`what GBrain made of a page follows its mark (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    const tokens: Record<string, string> = {};
    /** Saved as the owner does with the command: page, facts, takes, timeline and links are written together. */
    async function put(slug: string, content: string): Promise<void> {
      const ctx = { engine, remote: false, sourceId: 'default', config: { engine: engine.kind, embedding_disabled: true }, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
      const revision = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))?.revision;
      await operationsByName.put_page.handler(ctx, { slug, content, ...(revision ? { expected_revision: revision } : {}) });
    }

    async function read(who: string, op: string, params: Record<string, unknown>): Promise<string> {
      const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
      const auth = await provider.verifyAccessToken(tokens[who]!) as unknown as AuthInfo;
      const out = await dispatchToolCall(engine, op, params, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] });
      return out.content.map(c => c.text).join('\n');
    }
    /** `op what` for every read that returns the word. */
    async function found(who: string): Promise<string[]> {
      const out: string[] = [];
      for (const [what, word, reads] of MADE) for (const [op, params] of reads) {
        const text = (await read(who, op, params)).replaceAll(JSON.stringify(params).slice(1, -1), '');
        const echo = Object.values(params).some(v => String(v) === word);
        const rows = echo ? text.split('\n').filter(l => !l.includes('"query"')).join('\n') : text;
        if ((echo ? rows.split(word).length > 2 || /chunk_text|snippet/.test(rows) && rows.includes(word) : rows.includes(word)) && !/not_found/.test(rows)) out.push(`${op}: ${what}`);
      }
      return out;
    }
    const ALL = MADE.flatMap(([what, , reads]) => reads.map(([op]) => `${op}: ${what}`));

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      __resetPrivateVisibilityCacheForTests();
      for (const id of ['owner-example', 'ben-example']) await addMember(engine, id);
      await setOwner(engine, 'owner-example');
      for (const who of ['owner-example', 'ben-example']) {
        const minted = await mintLegacyToken(engine, { name: who, scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: ['default'] });
        tokens[who] = minted.token;
        await bindCredential(engine, { kind: 'token', id: minted.id }, { member: who });
      }
      await put(CHARLIE, `---\ntype: person\ntitle: Charlie Example\n---\n# Charlie Example\n\nWorks on the harbor.\n`);
      await put(HARBOR, `---\ntype: company\ntitle: Harbor Example\n---\n# Harbor Example\n\nRuns the harbor.\n`);
      await put(ORIGIN, origin(null, 'draftword body'));
      await put(ORIGIN, origin(null));
      await engine.executeRaw(`UPDATE facts SET entity_slug=$1 WHERE source_markdown_slug=$2`, [CHARLIE, ORIGIN]);
      const events = await runChronicleExtract(engine, { slug: ORIGIN, judge: async () => ({ events: [{ when: day, who: [], what: 'The eventword contract was signed', kind: 'decision' }] }) });
      expect(events.status).toBe('extracted');
      await put('atoms/harbor-atom', `---\ntype: atom\ntitle: Harbor atom\nvisibility: world\nsource_slug: ${ORIGIN}\n---\nThe atomword of the review.\n`);
      await put('concepts/harbor-concept', `---\ntype: concept\ntitle: Harbor concept\nvisibility: world\nsynthesized_by: synthesize_concepts-v0.41\n---\nThe conceptword in short.\n`);
      await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source) SELECT c.id, a.id, 'synthesized_from', '', 'concept-provenance' FROM pages c, pages a WHERE c.slug='concepts/harbor-concept' AND a.slug='atoms/harbor-atom'`);
      await engine.executeRaw(`INSERT INTO open_loops (source_id, dedup_key, loop_type, counterparty_slug, summary, page_slug, detector) VALUES ('default', 'harbor', 'commitment_owed_by_me', $1, 'Send the loopword', $2, 'llm_extract')`, [CHARLIE, ORIGIN]);
    }, 240_000);
    afterAll(async () => { await close?.(); }, 60_000);

    test('open: he gets all of it', async () => { expect(await found('ben-example')).toEqual(ALL); }, 120_000);
    test('marked private afterwards: he gets none of it, the owner still gets all', async () => {
      await put(ORIGIN, origin('private'));
      expect(await found('ben-example')).toEqual([]);
      expect(await found('owner-example')).toEqual(ALL);
    }, 120_000);
    test('the mark removed again: he gets all of it back', async () => {
      await put(ORIGIN, origin('world'));
      expect(await found('ben-example')).toEqual(ALL);
    }, 120_000);
  });
}
