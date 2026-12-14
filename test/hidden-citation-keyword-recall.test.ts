/** Keyword and recall must not let a hidden cited word alter a readable parent's answer. */
import { beforeAll, afterAll, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests, resolveExcludePrivatePages } from '../src/core/search/private-visibility.ts';
import { visibleKeywordFor } from '../src/core/search/visible-keyword.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import type { SearchOpts } from '../src/core/types.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { publishCitedSegmentedPage } from './helpers/page-body-fixtures.ts';

const OWNER = 'owner-example', READER = 'reader-example', UNLISTED = 'unlisted-example';
const HIDDEN = 'notes/keyword-private', PARENT = 'people/keyword-parent', OTHER = 'people/other-public';
const HIDDEN_WORD = 'canaryhiddenkeyword', PUBLIC_WORD = 'canarypublickeyword', ABSENT_WORD = 'canaryabsentkeyword';
// Segmented pages: a parent whose manifest marks its hidden citation, one written with no citation marks (judged from
// the segment stream), and a page that cites only a readable page, under its own word.
const SEG_PARENT = 'people/keyword-seg-parent', SEG_UNMARKED = 'people/keyword-seg-unmarked', SEG_CLEAN = 'notes/keyword-seg-clean';
const SEG_WORD = 'canarysegmentedkeyword';
// A page a hidden citation line lifts above a neighbour that wins on readable text (BOOST_WORD, four hits against two).
const BOOST_WORD = 'canaryboostkeyword', BOOSTED = 'people/keyword-boosted', PLAIN = 'people/keyword-plain';
// CJK pages under their own words (the CJK keyword statement scores the whole chunk, hidden citation included).
const CJK_PUBLIC = '公开词汇', CJK_HIDDEN = '秘密词汇', CJK_ABSENT = '不存在词汇', CJK_PARENT = 'people/keyword-cjk-parent', CJK_OTHER = 'people/keyword-cjk-other';
type Auth = { token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] }; scopes: string[]; sourceId: string; allowedSources: string[] };
async function search(engine: BrainEngine, auth: Auth, query: string, match: 'keyword' | 'recall' = 'keyword') {
  const out = await dispatchToolCall(engine, match === 'recall' ? 'recall' : 'search', { query, ...(match === 'keyword' ? { match } : {}), limit: 10 }, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
  return { error: out.isError === true, text: out.content.map(x => x.text).join('\n') };
}
for (const kind of testBackends()) {
  let engine: BrainEngine; let close: () => Promise<void>; let unlisted: Auth; let owner: Auth;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    for (const member of [OWNER, READER, UNLISTED]) await addMember(engine, member);
    await setOwner(engine, OWNER); __resetPrivateVisibilityCacheForTests();
    const mint = async (name: string, member: string): Promise<Auth> => {
      const t = await mintLegacyToken(engine, { name, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: t.id }, { member });
      return { token: t.token, principal: { kind: 'legacy_token', id: t.id }, member: { id: member, groups: [] }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
    };
    unlisted = await mint('keyword-unlisted', UNLISTED);
    owner = await mint('keyword-owner', OWNER);
    await engine.putPage(HIDDEN, { type: 'note', title: 'Keyword hidden', compiled_truth: 'hidden source', timeline: '', frontmatter: { readable_by: [OWNER, READER] } }, { sourceId: 'default' });
    const body = `${PUBLIC_WORD} xy\n\n- **2026-12-01** | ${HIDDEN} — ${HIDDEN_WORD}`;
    await engine.putPage(PARENT, { type: 'person', title: 'Keyword parent', compiled_truth: body, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await installFixtureChunks(engine, PARENT, [{ chunk_index: 0, chunk_text: body, chunk_source: 'compiled_truth', token_count: 20 }]);
    // A second readable page that shares the public word, so an exclusion and a relaxed retry have a neighbour to rank against.
    await engine.putPage(OTHER, { type: 'person', title: 'Other', compiled_truth: `${PUBLIC_WORD} other thing`, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await installFixtureChunks(engine, OTHER, [{ chunk_index: 0, chunk_text: `${PUBLIC_WORD} other thing`, chunk_source: 'compiled_truth', token_count: 5 }]);
    const boosted = `${BOOST_WORD} xy\n\n- **2026-12-01** | ${HIDDEN} — ${BOOST_WORD} ${BOOST_WORD} ${BOOST_WORD}`;
    await engine.putPage(BOOSTED, { type: 'person', title: 'Keyword boosted', compiled_truth: boosted, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await installFixtureChunks(engine, BOOSTED, [{ chunk_index: 0, chunk_text: boosted, chunk_source: 'compiled_truth', token_count: 20 }]);
    const plain = `${BOOST_WORD} ${BOOST_WORD} plain thing`;
    await engine.putPage(PLAIN, { type: 'person', title: 'Keyword plain', compiled_truth: plain, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await installFixtureChunks(engine, PLAIN, [{ chunk_index: 0, chunk_text: plain, chunk_source: 'compiled_truth', token_count: 5 }]);
    const cjkParent = `${CJK_PUBLIC} 测试\n\n- **2026-12-01** | ${HIDDEN} — ${CJK_HIDDEN}`;
    await engine.putPage(CJK_PARENT, { type: 'person', title: 'Keyword cjk parent', compiled_truth: cjkParent, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await installFixtureChunks(engine, CJK_PARENT, [{ chunk_index: 0, chunk_text: cjkParent, chunk_source: 'compiled_truth', token_count: 20 }]);
    const cjkOther = `${CJK_PUBLIC} 其他内容`;
    await engine.putPage(CJK_OTHER, { type: 'person', title: 'Keyword cjk other', compiled_truth: cjkOther, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await installFixtureChunks(engine, CJK_OTHER, [{ chunk_index: 0, chunk_text: cjkOther, chunk_source: 'compiled_truth', token_count: 5 }]);
    const segParent = [`# Seg parent\n${PUBLIC_WORD} seg\n`, `- **2026-12-01** | ${HIDDEN} — ${HIDDEN_WORD}\n`];
    await publishCitedSegmentedPage(engine, SEG_PARENT, [{ text: segParent[0]!, cite: [] }, { text: segParent[1]!, cite: [HIDDEN] }]);
    await publishCitedSegmentedPage(engine, SEG_UNMARKED, segParent.map(text => ({ text })));
    await publishCitedSegmentedPage(engine, SEG_CLEAN, [{ text: `# Seg clean\n${SEG_WORD} clean segment\n`, cite: [] }, { text: `- **2026-12-02** | ${OTHER} — public\n`, cite: [OTHER] }]);
  }, 180_000);
  afterAll(async () => { await close(); });
  // One call, one word: a word only hidden text holds must read as a word nothing holds, in every tool that decides on keyword rows
  // (the strict statement, the any-word retry, the identifier probe, the keyless fill, an exclusion, recall's question form).
  const tools: Array<[string, string, (q: string) => Record<string, unknown>]> = [
    ['search', 'hybrid', q => ({ query: q, limit: 10 })],
    ['search', 'keyword mode', q => ({ query: q, limit: 10, match: 'keyword' })],
    ['query', 'query', q => ({ query: q, limit: 10 })],
    ['recall', 'recall query', q => ({ query: q, limit: 10 })],
    ['recall', 'recall question', q => ({ question: q, limit: 10 })],
  ];
  const shapes: Array<[string, (w: string) => string]> = [
    ['the word alone', w => w], ['a readable word and the word', w => `${PUBLIC_WORD} ${w}`], ['a readable word, excluding the word', w => `${PUBLIC_WORD} -${w}`],
    ['the word, a readable word and an identifier', w => `${w} ${PUBLIC_WORD} #412`], ['a short word and the word', w => `xy ${w}`],
  ];
  for (const [tool, label, args] of tools) for (const [shape, query] of shapes) {
    test(`${label}: ${shape} gives a hidden-only word the response of an absent word (${kind})`, async () => {
      const call = async (word: string) => {
        const out = await dispatchToolCall(engine, tool, args(query(word)), { remote: true, transport: 'http', auth: unlisted, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
        expect(out.isError).not.toBe(true);
        return out.content.map(x => x.text).join('\n').split(word).join('WORD');
      };
      const hidden = await call(HIDDEN_WORD);
      expect(hidden).toBe(await call(ABSENT_WORD));
      expect(hidden).not.toContain('__keywordCandidateSuperset');
    }, 180_000);
  }
  // The operator's keyword-only route counts the pages a query matches: a word only hidden text holds must neither add a page to that
  // count nor leave a count above zero beside an empty result.
  for (const [shape, query] of [['excluding the word', (w: string) => `${PUBLIC_WORD} -${w}`], ['the word alone', (w: string) => w], ['the word, excluding a readable word', (w: string) => `${w} -${PUBLIC_WORD}`]] as const) {
    test(`keyword-only search ${shape} gives a hidden-only word the results and keyword_total of an absent word (${kind})`, async () => {
      await engine.setConfig('search.mcp_keyword_only', 'true');
      try {
        const call = async (word: string) => {
          const out = await dispatchToolCall(engine, 'search', { query: query(word), limit: 10 }, { remote: true, transport: 'http', auth: unlisted, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
          expect(out.isError).not.toBe(true);
          const rows = JSON.parse(out.content[0]!.text) as unknown[];
          const total = Number(/Keyword matches: (\d+)/.exec(out.content.map(x => x.text).join('\n'))?.[1] ?? 0);
          return { rows, total, text: out.content.map(x => x.text).join('\n').split(word).join('WORD') };
        };
        const hidden = await call(HIDDEN_WORD), absent = await call(ABSENT_WORD);
        expect(hidden.text).toBe(absent.text);
        expect(hidden.rows).toEqual(absent.rows);
        expect(hidden.total).toBe(absent.total);
        for (const r of [hidden, absent]) if (r.rows.length === 0) expect(r.total).toBe(0);
      } finally { await engine.setConfig('search.mcp_keyword_only', 'false'); }
    }, 180_000);
  }
  // A page stored in segments is read only by the brain owner: the owner's credential keeps the hit on a segmented page that
  // cites only readable pages, bytes unchanged; anyone else finds nothing of it, and the hidden word finds neither parent.
  test(`a segmented page citing only readable pages keeps its keyword hit for the owner and is closed to anyone else (${kind})`, async () => {
    const out = await search(engine, owner, SEG_WORD);
    expect(out.error).toBe(false);
    expect(out.text).toContain(SEG_CLEAN);
    expect(out.text).toContain(`${SEG_WORD} clean segment`);
    const closed = await search(engine, unlisted, SEG_WORD);
    expect(closed.error).toBe(false);
    expect([closed.text.includes(SEG_CLEAN), closed.text.includes(`${SEG_WORD} clean segment`)]).toEqual([false, false]);
    const hidden = await search(engine, unlisted, HIDDEN_WORD);
    expect(hidden.error).toBe(false);
    expect([hidden.text.includes(SEG_PARENT), hidden.text.includes(SEG_UNMARKED), hidden.text.includes(HIDDEN_WORD)]).toEqual([false, false, false]);
  }, 180_000);
  for (const mode of ['keyword', 'recall hidden', 'recall public', 'oracle', 'short oracle']) test(`${mode} ignores hidden citation terms (${kind})`, async () => {
    if (mode === 'oracle' || mode === 'short oracle') {
      const prefix = mode === 'oracle' ? PUBLIC_WORD : 'xy';
      const a = await search(engine, unlisted, `${prefix} ${HIDDEN_WORD}`);
      const b = await search(engine, unlisted, `${prefix} ${ABSENT_WORD}`);
      expect(a.error).toBe(false); expect(b.error).toBe(false);
      expect(a.text).toBe(b.text);
    } else {
      const out = await search(engine, unlisted, mode === 'recall public' ? PUBLIC_WORD : HIDDEN_WORD, mode.startsWith('recall') ? 'recall' : 'keyword');
      expect(out.error).toBe(false);
      expect(out.text.includes(HIDDEN_WORD)).toBe(false);
      if (mode === 'recall public') expect(out.text).toContain('keyword-parent');
    }
  }, 180_000);
  // A hidden citation line lifts a page's canonical score above a neighbour that wins on readable text: with room for one row the
  // caller must get the readable winner, not the page the hidden word put in the window.
  test(`a hidden citation word never decides which page a small keyword window keeps (${kind})`, async () => {
    const ctx = { engine, config: { engine: kind }, remote: true, transport: 'stdio', dryRun: false, sourceId: 'default', takesHoldersAllowList: ['world'],
      logger: { info() {}, warn() {}, error() {} }, emitNotice() {} } as unknown as OperationContext;
    const opts = { excludePrivate: await resolveExcludePrivatePages(engine, true), requireSafeChunks: true, ...visibleKeywordFor(ctx) } as SearchOpts;
    // The engine ranks BOOSTED first (four hits to PLAIN's two), but only because of the hidden line: on readable text PLAIN wins.
    expect((await engine.searchKeyword(BOOST_WORD, { ...opts, limit: 1 })).map(r => r.slug)).toEqual([PLAIN]);
    expect((await engine.searchKeyword(BOOST_WORD, { ...opts, limit: 2 })).map(r => r.slug)).toEqual([PLAIN, BOOSTED]);
    expect((await engine.searchKeyword(BOOST_WORD, { ...opts, limit: 1, offset: 1 })).map(r => r.slug)).toEqual([BOOSTED]);
  }, 180_000);
  // The CJK keyword statement scores the whole chunk, so a row that lost a hidden citation line to redaction carries a score
  // earned by the hidden text. For a remote caller such a row is dropped; a row with nothing redacted keeps its score.
  const cjkModes: Array<[string, Record<string, unknown>]> = [['keyword mode', { match: 'keyword' }], ['hybrid', {}]];
  for (const [mode, extra] of cjkModes) for (const [label, query] of [['the readable word alone', (w: string) => `${CJK_PUBLIC} ${w}`], ['the readable word or the word', (w: string) => `${CJK_PUBLIC} OR ${w}`], ['the word or the readable word', (w: string) => `${w} OR ${CJK_PUBLIC}`]] as const) {
    test(`a CJK ${mode} search for ${label} gives a hidden-only word the response of an absent word (${kind})`, async () => {
      const call = async (word: string) => {
        const out = await dispatchToolCall(engine, 'search', { query: query(word), limit: 10, ...extra }, { remote: true, transport: 'http', auth: unlisted, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
        expect(out.isError).not.toBe(true);
        return out.content.map(x => x.text).join('\n').split(word).join('WORD');
      };
      const hidden = await call(CJK_HIDDEN);
      expect(hidden).toBe(await call(CJK_ABSENT));
      expect(hidden.includes(CJK_PARENT)).toBe(false);
    }, 180_000);
  }
  test(`a CJK keyword search keeps a row with no hidden citation, and drops the row that lost one (${kind})`, async () => {
    for (const tool of [{ query: CJK_PUBLIC, limit: 10, match: 'keyword' }, { query: CJK_PUBLIC, limit: 10 }]) {
      const out = await dispatchToolCall(engine, 'search', tool, { remote: true, transport: 'http', auth: unlisted, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
      expect(out.isError).not.toBe(true);
      const text = out.content.map(x => x.text).join('\n');
      expect([text.includes(CJK_OTHER), text.includes(CJK_PARENT)]).toEqual([true, false]);
    }
  }, 180_000);
}
