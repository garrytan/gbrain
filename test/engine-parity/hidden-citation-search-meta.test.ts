/**
 * A remote member's reply, and a local operator's `--as <member>` preview of it, carries retrieval meta the hybrid search
 * built over its pool before the hidden-citation filter ran: the reranker gate's candidate count, the collapse decision
 * (families folded), System One's decide block and the answerability verdict (pages judged). A page only a hidden dated
 * bullet matched sits in that pool, so a word only such a bullet holds read as one more candidate, one folded family and
 * one more page judged where an absent word reads as none. The reply for a hidden word now carries the same meta as the
 * reply for an absent word; the trusted local caller keeps every field. The relational plan reads typed links under the
 * caller's own read policy, never page text: a hop whose only edge ends at a private page reads as one with no edge.
 */
import { afterEach, expect } from 'bun:test';
import type { AuthInfo, OperationContext } from '../../src/core/ops/contract.ts';
import { operations } from '../../src/core/operations.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { NoticeLedger } from '../../src/core/notice-ledger.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests } from '../../src/core/ai/gateway.ts';
import { openAsPreview } from '../../src/cli/as-preview.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { parityArms } from './harness.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const ALICE = 'alice-example';
const HIDDEN = 'meetings/rowan-meta-private';
const PUBLIC = 'notes/rowan-meta-public';
const DOC = 'notes/rowan-meta-doc';
const COPY = 'notes/rowan-meta-doc-summary';
const SECRET = 'zqrowanmetahidden';
const ABSENT = 'zqrowanmetanowhere';
const DIMS = 1536;
const readers = `readable_by: [${ALICE}, ${FIXTURE_OWNER}]\n`;
const page = (title: string, body: string) => `---\ntitle: ${title}\ntype: note\n${readers}---\n\n${body}\n`;

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };
type Reply = { text: string; meta: { retrieval?: Record<string, unknown> } | null };

afterEach(() => { __setEmbedTransportForTests(null); resetGateway(); });

async function member(engine: BrainEngine): Promise<Caller> {
  await addMember(engine, ALICE);
  const minted = await mintLegacyToken(engine, { name: 'rowan-trace-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: ALICE });
  return { token: '', clientId: 'rowan-trace-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: ALICE, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

/**
 * HIDDEN (private page); PUBLIC (embedded, so the vector arm finds it for any word); DOC and COPY (identical bodies, one
 * folded into the other, never embedded: the keyword arm alone finds them, and only through the hidden bullet that holds
 * the secret word). System One's evidence and answerable slots and the reranker gate are on (the slots read the decide
 * receipts table through raw SQL, which the Rust engine refuses, so its arm runs the gate and collapse only).
 */
async function seed(engine: BrainEngine): Promise<Caller> {
  configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: DIMS, env: { OPENAI_API_KEY: 'sk-test', TYPESAFE_API_KEY: 'sk-test-typesafe' } });
  __setEmbedTransportForTests((async (o: { values: string[] }) => ({ embeddings: o.values.map(() => Array.from({ length: DIMS }, (_, i) => (i === 0 ? 1 : 0.01))) })) as never);
  await engine.putPage(HIDDEN, { type: 'meeting', title: 'Rowan meta private', compiled_truth: 'Private.', timeline: '',
    frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } } as never);
  const body = `Plain notes on the ledger.\n\n- **2025-06-18** | ${HIDDEN} — ${SECRET} remark`;
  await importFromContent(engine, PUBLIC, page('Rowan meta public', 'An ordinary public line.'), {} as never);
  await importFromContent(engine, DOC, page('Rowan meta doc', body), { noEmbed: true } as never);
  await importFromContent(engine, COPY, page('Rowan meta doc summary', body), { noEmbed: true } as never);
  const decideOn = engine.kind !== 'rust';
  for (const [k, v] of Object.entries({
    ...(decideOn ? {
      'decide.provider': 'typesafe:jev-1.13.0', 'decide.egress.typesafe.query': 'allow', 'decide.egress.typesafe.candidates': 'allow',
      'decide.slots.answerable.mode': 'on', 'decide.slots.answerable.threshold': '0.5', 'decide.slots.answerable.force_on': 'true',
      'decide.slots.evidence.mode': 'on', 'decide.slots.evidence.threshold': '0.5', 'decide.slots.evidence.force_on': 'true', 'decide.slots.evidence.min_keep': '1',
    } : {}),
    'search.reranker.gate': 'shadow',
  })) await engine.setConfig(k, v);
  return member(engine);
}

const opOf = (tool: string) => operations.find(o => o.name === tool)!;
const clean = (out: unknown): Reply['meta'] => {
  const meta = JSON.parse(JSON.stringify(out ?? null)) as Reply['meta'];
  if (meta?.retrieval) delete meta.retrieval.timings; // wall-clock time differs between any two calls
  return meta;
};

/** One call as the trusted local caller (no auth), a remote member (auth) or a local `--as` preview of the member (preview). */
async function reply(engine: BrainEngine, tool: string, params: Record<string, unknown>, who?: Caller | 'as'): Promise<Reply> {
  if (who === 'as') {
    const preview = await openAsPreview(engine, ALICE, tool, true);
    let retrieval: unknown = null;
    const notices: unknown[] = [];
    const p = { ...params };
    const base = { engine, config: {}, remote: false, dryRun: false, sourceId: 'default', logger: { info() {}, warn() {}, error() {} },
      emitResponseMeta: (key: string, value: unknown) => { if (key === 'retrieval') retrieval = value; }, emitNotice: (n: unknown) => { notices.push(n); } } as unknown as OperationContext;
    const rows = await preview.run(async () => opOf(tool).handler(preview.context(base, p), p));
    return { text: JSON.stringify({ rows, notices }), meta: clean({ retrieval }) };
  }
  const out = await dispatchToolCall(engine, tool, { ...params, include_meta: true }, who
    ? { remote: true, transport: 'http', auth: who, sourceId: 'default', takesHoldersAllowList: ['world'], noticeLedger: new NoticeLedger() }
    : { remote: false, sourceId: 'default', noticeLedger: new NoticeLedger() }); // a fresh ledger: an info notice shows once per ledger
  return { text: out.content.map(c => c.text).join('\n'), meta: clean((out as { _meta?: unknown })._meta) };
}

const whole = async (engine: BrainEngine, tool: string, params: Record<string, unknown>, who?: Caller | 'as'): Promise<string> => {
  const r = await reply(engine, tool, params, who);
  return `${r.text}\n${JSON.stringify(r.meta)}`;
};

/** The reply with the caller's own query words named by position, so a hidden query's reply compares to an absent one's. */
const words = (text: string, query: string) => query.split(' ').reduce((out, w, i) => out.split(w).join(`<w${i}>`), text);

const CALLS = [['search', 'search'], ['query', 'query']] as const;
const FIELDS = ['rerank_gate', 'collapse', 'decide', 'answerability'] as const;
const WHO: Array<['remote member' | 'as preview', (alice: Caller) => Caller | 'as']> = [['remote member', alice => alice], ['as preview', () => 'as']];


const retrievalOf = async (engine: BrainEngine, tool: string, query: string, who?: Caller | 'as'): Promise<Record<string, unknown>> =>
  (await reply(engine, tool, { query, limit: 5 }, who)).meta?.retrieval ?? {};
const named = (value: unknown, query: string) => JSON.stringify(value ?? null).split(query).join('<w>');

parityTest('a word only a hidden bullet holds leaves no trace in the retrieval meta a remote member or an --as preview reads', {
  methods: ['putPage', 'matchTextsToWebsearch', 'searchVector'],
}, async engine => {
  const alice = await seed(engine);
  const out: Record<string, string> = {};
  const differs: string[] = [];
  for (const [name, tool] of CALLS) {
    for (const [who, pick] of WHO) {
      const hidden = await retrievalOf(engine, tool, SECRET, pick(alice));
      const absent = await retrievalOf(engine, tool, ABSENT, pick(alice));
      for (const field of FIELDS) {
        if (tool === 'search' && field === 'answerability') continue; // the query op alone asks the answerable slot
        const [h, a] = [named(hidden[field], SECRET), named(absent[field], ABSENT)];
        if (h !== a) differs.push(`${name} ${who} ${field}\n--- hidden ${h}\n--- absent ${a}`);
      }
      const [h, a] = [words(await whole(engine, tool, { query: SECRET, limit: 5 }, pick(alice)), SECRET), words(await whole(engine, tool, { query: ABSENT, limit: 5 }, pick(alice)), ABSENT)];
      if (h !== a) differs.push(`${name} ${who} whole reply\n--- hidden ${h.slice(0, 1500)}\n--- absent ${a.slice(0, 1500)}`);
      out[`${name} ${who}`] = JSON.stringify([hidden.rerank_gate, hidden.collapse]); // empty on both: the same on every arm
    }
  }
  expect(differs).toEqual([]);
  return out;
});

parityTest('the trusted local caller keeps the gate, collapse, decide and answerability meta of a word only a hidden bullet holds', {
  methods: ['putPage', 'searchVector'],
}, async engine => {
  await seed(engine);
  const out: Record<string, string> = {};
  for (const [name, tool] of CALLS) {
    const hidden = await retrievalOf(engine, tool, SECRET);
    const absent = await retrievalOf(engine, tool, ABSENT);
    const gate = (m: Record<string, unknown>) => (m.rerank_gate as { candidates?: number } | undefined)?.candidates;
    const families = (m: Record<string, unknown>) => (m.collapse as { families?: number } | undefined)?.families ?? 0;
    const judged = (m: Record<string, unknown>) => (m.answerability as { k_used?: number } | undefined)?.k_used ?? 0;
    out[name] = `candidates ${gate(hidden)}/${gate(absent)} families ${families(hidden)}/${families(absent)}`;
    expect(out[name]).toBe('candidates 2/1 families 1/0');
    if (engine.kind !== 'rust') expect(`judged ${judged(hidden)}/${judged(absent)} decide ${hidden.decide ? 'kept' : 'none'}`).toBe(`judged ${tool === 'query' ? '2/1' : '0/0'} decide kept`);
  }
  return out;
});

parityTest('the relational plan a remote member or an --as preview reads for an anchor whose only edge ends at a private page matches an anchor with no edge', {
  methods: ['putPage', 'addLink'],
}, async engine => {
  const alice = await seed(engine);
  await engine.setConfig('search.relational_retrieval', 'true');
  await engine.setConfig('search.relational_planner', 'true');
  await engine.putPage('companies/rowan-meta-secret', { type: 'company', title: 'Rowan Meta Secret', compiled_truth: 'Secret.', timeline: '',
    frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } } as never);
  for (const [slug, title] of [['people/rowan-meta-linked', 'Rowan Linked'], ['people/rowan-meta-alone', 'Rowan Alone']]) {
    await importFromContent(engine, slug, page(title, 'An investor.'), { noEmbed: true } as never);
  }
  await engine.addLink('people/rowan-meta-linked', 'companies/rowan-meta-secret', 'backed', 'invested_in');
  const ask = (name: string) => `Who founded the companies that ${name} invested in?`;
  const out: Record<string, string> = {};
  const differs: string[] = [];
  for (const [name, tool] of CALLS) {
    for (const [who, pick] of WHO) {
      const linked = named((await retrievalOf(engine, tool, ask('Rowan Linked'), pick(alice))).relational_plan, 'Rowan Linked').split('rowan-meta-linked').join('<w>');
      const alone = named((await retrievalOf(engine, tool, ask('Rowan Alone'), pick(alice))).relational_plan, 'Rowan Alone').split('rowan-meta-alone').join('<w>');
      if (linked !== alone || (linked === 'null' && engine.kind !== 'rust')) differs.push(`${name} ${who}\n--- linked ${linked}\n--- alone ${alone}`);
      out[`${name} ${who}`] = 'the same plan as for an anchor with no edge';
    }
  }
  expect(differs).toEqual([]);
  return out;
});
