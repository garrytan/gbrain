/**
 * A dated bullet `- **DATE** | <slug> — text` whose cited page a reader may not read stays out of every answer to that
 * reader, the retrieval trace and the confidence grade included. Two calls read hits before the hidden-citation filter ran:
 *  - explain_target: a hit on the target page that only a hidden bullet produced, dropped inside the search (the result
 *    limit, here), traced `target_beyond_limit` with a keyword rank where an absent word traces `target_not_retrieved`;
 *  - query with search.crag_escalation: the escalated re-run was graded (and its vector-only pages capped) before the
 *    filter, so `crag.escalated_confidence` and `crag.confidence` read `moderate` for a word only a hidden bullet holds.
 * A remote member and a local operator's `--as <member>` preview read the same answer for a hidden word as for an absent
 * word. The trusted local caller keeps its bytes.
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
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { openAsPreview } from '../../src/cli/as-preview.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { parityArms } from './harness.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const ALICE = 'alice-example';
const HIDDEN = 'meetings/rowan-trace-private';
const PUBLIC = 'notes/rowan-trace-public';
const TARGET = 'notes/rowan-trace-target';
const CONTROL = 'notes/rowan-trace-control';
const CRAG = 'notes/rowan-trace-grade';
const SHARED = 'zqrowantraceshared';
// A grade query: its first two words sit together only in a hidden bullet (an OR-relaxed match graded moderate), its third in no page.
const SECRET = 'zqrowantracealpha zqrowantracebeta zqrowantracegamma';
const ABSENT = 'zqrowantracenonea zqrowantracenoneb zqrowantracenonec';
const readers = `readable_by: [${ALICE}, ${FIXTURE_OWNER}]\n`;
const page = (title: string, body: string) => `---\ntitle: ${title}\ntype: note\n${readers}---\n\n${body}\n`;

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };
type Reply = { text: string; meta: { retrieval?: Record<string, unknown> } | null };

afterEach(() => resetGateway());

async function member(engine: BrainEngine): Promise<Caller> {
  await addMember(engine, ALICE);
  const minted = await mintLegacyToken(engine, { name: 'rowan-trace-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: ALICE });
  return { token: '', clientId: 'rowan-trace-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: ALICE, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

/**
 * HIDDEN (private page); PUBLIC (the shared word, repeated, so it ranks first); TARGET (the shared word only in a hidden bullet);
 * CONTROL (the same shape, its hidden bullet holds another word); CRAG (the grade word only in a hidden bullet).
 */
async function seed(engine: BrainEngine): Promise<Caller> {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await engine.putPage(HIDDEN, { type: 'meeting', title: 'Rowan trace private', compiled_truth: 'Private.', timeline: '',
    frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } } as never);
  const bullet = (text: string) => `Plain notes on the ledger.\n\n- **2025-06-18** | ${HIDDEN} — ${text} remark`;
  await importFromContent(engine, PUBLIC, page('Rowan trace public', `${SHARED} ${SHARED} ${SHARED} ${SHARED} public line.`), { noEmbed: true } as never);
  await importFromContent(engine, TARGET, page('Rowan trace target', bullet(SHARED)), { noEmbed: true } as never);
  await importFromContent(engine, CONTROL, page('Rowan trace control', bullet('zqrowantraceother')), { noEmbed: true } as never);
  await importFromContent(engine, CRAG, page('Rowan trace grade', bullet('zqrowantracealpha zqrowantracebeta')), { noEmbed: true } as never);
  await engine.setConfig('search.crag_escalation', 'true');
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

/** The target-page trace the reply carries, without the target's own name. */
const traceOf = async (engine: BrainEngine, tool: string, params: Record<string, unknown>, who: Caller | 'as' | undefined, slug: string): Promise<string> => {
  const meta = (await reply(engine, tool, params, who)).meta;
  return JSON.stringify(meta?.retrieval?.explain_target ?? null).split(slug).join('<target>');
};
const codeOf = (trace: string) => /"code":"([a-z_]+)"/.exec(trace)?.[1] ?? 'none';

/** The reply with the caller's own query words named by position, so a hidden query's reply compares to an absent one's. */
const words = (text: string, query: string) => query.split(' ').reduce((out, w, i) => out.split(w).join(`<w${i}>`), text);

const CALLS = [['search', 'search'], ['query', 'query']] as const;
const WHO: Array<['remote member' | 'as preview', (alice: Caller) => Caller | 'as']> = [['remote member', alice => alice], ['as preview', () => 'as']];

parityTest('explain_target on a page only a hidden bullet matched, cut by the result limit, reads as an absent word to a remote member and an --as preview', {
  methods: ['putPage', 'matchTextsToWebsearch'],
}, async engine => {
  const alice = await seed(engine);
  const out: Record<string, string> = {};
  const differs: string[] = [];
  for (const [name, tool] of CALLS) {
    for (const [who, pick] of WHO) {
      const hidden = await traceOf(engine, tool, { query: SHARED, limit: 1, explain_target: TARGET }, pick(alice), TARGET);
      const absent = await traceOf(engine, tool, { query: SHARED, limit: 1, explain_target: CONTROL }, pick(alice), CONTROL);
      if (hidden !== absent || codeOf(hidden) !== 'target_not_retrieved') differs.push(`${name} ${who}\n--- hidden\n${hidden}\n--- absent\n${absent}`);
      out[`${name} ${who}`] = hidden;
    }
  }
  expect(differs).toEqual([]);
  return out;
});

parityTest('explain_target keeps the keyword rank of a page the trusted local caller may read, and still returns a public hit to a remote member', {
  methods: ['putPage'],
}, async engine => {
  const alice = await seed(engine);
  const out: Record<string, string> = {};
  for (const [name, tool] of CALLS) {
    const local = await traceOf(engine, tool, { query: SHARED, limit: 1, explain_target: TARGET }, undefined, TARGET);
    out[`${name} local hidden`] = `${codeOf(local)} ${/"arms":\[\{"arm":"keyword","rank":(\d+)/.exec(local)?.[1] ?? 'no arm'}`;
    out[`${name} remote public`] = codeOf(await traceOf(engine, tool, { query: SHARED, limit: 1, explain_target: PUBLIC }, alice, PUBLIC));
  }
  expect(out).toEqual({
    'search local hidden': 'target_beyond_limit 2', 'search remote public': 'target_returned',
    'query local hidden': 'target_beyond_limit 2', 'query remote public': 'target_returned',
  });
  return out;
});

parityTest('a query for a word only a hidden bullet holds grades and escalates for a remote member and an --as preview as it does for an absent word (crag)', {
  methods: ['putPage', 'getConfig', 'matchTextsToWebsearch'],
}, async engine => {
  const alice = await seed(engine);
  const out: Record<string, string> = {};
  const differs: string[] = [];
  for (const [who, pick] of WHO) {
    const hidden = words(await whole(engine, 'query', { query: SECRET }, pick(alice)), SECRET);
    const absent = words(await whole(engine, 'query', { query: ABSENT }, pick(alice)), ABSENT);
    expect(hidden.includes('zqrowantracealpha')).toBe(false);
    if (hidden !== absent) differs.push(`${who}\n--- hidden\n${hidden}\n--- absent\n${absent}`);
    out[who] = hidden;
  }
  expect(differs).toEqual([]);
  return out;
});

parityTest('the trusted local caller keeps the grade of a hidden query (moderate, no escalation) and escalates an absent one (weak)', {
  methods: ['putPage', 'getConfig'],
}, async engine => {
  await seed(engine);
  const grade = async (word: string) => {
    const crag = (await reply(engine, 'query', { query: word })).meta?.retrieval?.crag as { confidence?: string; escalated?: boolean; escalated_confidence?: string } | undefined;
    return `${crag?.confidence} escalated=${crag?.escalated ?? false} ${crag?.escalated_confidence ?? '-'}`;
  };
  const out = { hidden: await grade(SECRET), absent: await grade(ABSENT) };
  expect(out).toEqual({ hidden: 'moderate escalated=false -', absent: 'weak escalated=true weak' });
  return out;
});
