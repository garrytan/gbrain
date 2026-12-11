/**
 * Capy 01M9HTGAVBKEMEJBG8YKNBQG3E (recall-citation.ts:13): the question-path visibility
 * recheck parsed the raw question with websearch OR semantics while the keyword statement
 * compiles it with sanitizeLiteralWebsearchQuery (AND, standalone `or` removed) — the merge
 * that brought GST-5929 introduced the split. Trace: a keyless brain, a question holding
 * "Alice or Bob", a page whose visible text names Alice and whose hidden citation names Bob.
 * The statement matches the page only through the hidden "bob", and an OR-witness accepts
 * it through the visible "alice", so the page's presence disclosed the hidden "bob".
 * Fixed: the recheck compiles the same query as the statement on every path.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { flushAccessReadLog } from '../src/core/access/read-log.ts';

const OWNER = 'qor-owner', READER = 'qor-reader';
const SOURCE = 'notes/qor-private-source';
const PARENT = 'notes/qor-public-parent';
const QUESTION = 'Is Alice or Bob the owner?';
const ABSENT_QUESTION = 'Is Alice or Zeke the owner?';

type Auth = { token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] }; scopes: string[]; sourceId: string; allowedSources: string[] };
type Recall = { results: Array<{ slug: string; chunk?: string }> };

for (const backend of testBackends()) describe(`recall question-path visibility witness (${backend})`, () => {
  let engine: BrainEngine;
  let close: (() => Promise<void>) | undefined;
  let owner: Auth, reader: Auth;

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else {
      const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema();
      engine = lite; close = () => lite.disconnect();
    }
    await addMember(engine, OWNER); await addMember(engine, READER); await setOwner(engine, OWNER);
    __resetPrivateVisibilityCacheForTests();
    await engine.setConfig('embedding_disabled', 'true');
    const credential = async (member: string): Promise<Auth> => {
      const t = await mintLegacyToken(engine, { name: member, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: t.id }, { member });
      return { token: t.token, principal: { kind: 'legacy_token', id: t.id }, member: { id: member, groups: [] },
        scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
    };
    owner = await credential(OWNER); reader = await credential(READER);
    await engine.putPage(SOURCE, { type: 'note', title: 'Restricted source', compiled_truth: 'Restricted origin.', timeline: '',
      frontmatter: { readable_by: [OWNER] } }, { sourceId: 'default' });
    // Visible text names Alice; the hidden citation bullet (reader cannot read SOURCE) names Bob.
    const body = `Alice is the owner of the ledger.\n\n- **2026-12-01** | ${SOURCE} — Bob countersigned the owner transfer`;
    await engine.putPage(PARENT, { type: 'note', title: 'Public parent', compiled_truth: body, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await installFixtureChunks(engine, PARENT, [{ chunk_index: 0, chunk_text: body, chunk_source: 'compiled_truth', token_count: 30 }]);
  }, 180_000);
  afterAll(async () => { await flushAccessReadLog(); await close?.(); }, 120_000);

  /** The parsed recall payload minus volatile timing fields, so two answers compare whole. */
  const recall = async (auth: Auth, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const out = await dispatchToolCall(engine, 'recall', { limit: 10, ...params }, {
      remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'],
    } as never);
    expect(out.isError).not.toBe(true);
    const parsed = JSON.parse(out.content[0]!.text) as Record<string, unknown>;
    for (const volatile of ['latency_ms', 'timings', 'took_ms']) delete parsed[volatile];
    return parsed;
  };
  const resultRows = (payload: Record<string, unknown>): Recall['results'] => (payload.results ?? []) as Recall['results'];

  test('a question naming a hidden "Bob" answers exactly like one naming a word that is absent', async () => {
    const bob = await recall(reader, { question: QUESTION });
    const absent = await recall(reader, { question: ABSENT_QUESTION });
    expect(bob).toEqual(absent);
    // The readable "Alice ... owner" still matches the relaxed any-word query, so the parent stays; only the hidden text must not appear.
    expect(resultRows(bob).map(r => r.slug)).toContain(PARENT);
    expect(JSON.stringify(bob)).not.toContain('Bob countersigned');
  }, 120_000);

  test('the owner, who can read the citation, keeps the page on the same question', async () => {
    const allowed = await recall(owner, { question: QUESTION });
    expect(resultRows(allowed).map(r => r.slug)).toContain(PARENT);
  }, 120_000);

  test('an explicit query with operators keeps its compiled OR semantics on the same fixture', async () => {
    const orQuery = await recall(reader, { query: 'alice or bob' });
    expect(resultRows(orQuery).map(r => r.slug)).toContain(PARENT);
    expect(JSON.stringify(resultRows(orQuery))).not.toContain('Bob countersigned');
  }, 120_000);
});
