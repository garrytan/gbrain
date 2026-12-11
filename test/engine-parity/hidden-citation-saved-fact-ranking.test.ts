/**
 * A word held only by a hidden citation bullet `- **DATE** | <slug> — text` of a saved fact (a bullet citing a page
 * the caller cannot read) must not steer what a remote member or a local `--as <member>` preview gets back. Two
 * rankers scored the raw fact text before the bullet was cut: query's fact source pages (search/facts-arm.ts
 * applyFactSourcePages pulled in the conversation the matching fact came from) and recall's question ranking
 * (facts/question-recall.ts rankFactsByQuestion: its relevance and below-floor count answered for the hidden word).
 * For both readers the hidden word now answers exactly as a word no fact holds; the trusted local caller still
 * ranks on the whole fact.
 */
import { afterEach, expect } from 'bun:test';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine, NewFact } from '../../src/core/engine.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { parityArms } from './harness.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { SF, savedFactSeed } from '../helpers/saved-fact-citations.ts';
import { openAsPreview } from '../../src/cli/as-preview.ts';

const { parityTest } = parityArms(testBackends());

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => resetGateway());

/** A conversation page that never holds the hidden word, and the saved fact extracted from it. */
const CHAT = 'chat/sf-chat';
const HIDDEN_WORD = 'brindlewick';
const NO_WORD = 'quoxantel';
const CHAT_FACT = `- **2027-07-02** | ${SF.PRIVATE} — sf H005 holds the ${HIDDEN_WORD} note`;

async function setup(engine: BrainEngine): Promise<Caller> {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  await addMember(engine, SF.READER);
  await savedFactSeed(engine);
  await addMember(engine, SF.MEMBER);
  await importFromContent(engine, CHAT, `---\ntype: conversation\ntitle: Lantern Chat\n---\nWe talked about the lantern repairs.`, { noEmbed: true } as never);
  await engine.insertFacts([{ fact: CHAT_FACT, entity_slug: null, visibility: 'world', source: 'fixture', embedding: null,
    valid_from: new Date('2027-07-02T00:00:00Z'), row_num: 1, source_markdown_slug: CHAT } as NewFact & { row_num: number; source_markdown_slug: string }], { source_id: 'default' });
  const minted = await mintLegacyToken(engine, { name: `sfk-${SF.MEMBER}`, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: SF.MEMBER });
  return { token: '', clientId: `sfk-${SF.MEMBER}`, principal: { kind: 'legacy_token', id: minted.id }, member: { id: SF.MEMBER, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

type Out = { content: Array<{ text: string }>; _meta?: Record<string, unknown> };
const everything = (out: Out) => `${out.content.map(c => c.text).join('\n')}\n${JSON.stringify(out._meta ?? {})}`;

async function call(engine: BrainEngine, tool: string, params: Record<string, unknown>, auth?: Caller): Promise<string> {
  return everything(await dispatchToolCall(engine, tool, params, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' }) as Out);
}

/** The operator's local `--as <member>` preview of one read op, composed as src/cli/main.ts composes it. */
async function asCall(engine: BrainEngine, tool: string, params: Record<string, unknown>): Promise<string> {
  const preview = await openAsPreview(engine, SF.MEMBER, tool, true);
  return everything(await preview.run(() => dispatchToolCall(engine, tool, { ...params }, preview.context({ remote: false, sourceId: 'default' }) as never)) as Out);
}

parityTest('query fact source pages: a word only a hidden citation bullet holds pulls in no conversation for a remote member or a --as preview', {
  methods: ['putPage', 'insertFacts', 'setConfig', 'listFactSourcePages'],
}, async engine => {
  const bob = await setup(engine);
  await engine.setConfig('search.fact_source_pages', 'true');
  await engine.setConfig('search.query_facts_arm', 'false');
  const params = { query: HIDDEN_WORD, limit: 10 };
  const seen = { remote: (await call(engine, 'query', params, bob)).includes(CHAT), as: (await asCall(engine, 'query', params)).includes(CHAT), local: (await call(engine, 'query', params)).includes(CHAT) };
  // The local caller ranks on the whole fact, so its conversation comes in (the control).
  expect(seen).toEqual({ remote: false, as: false, local: true });
  return seen;
});

parityTest('recall question ranking: a word only a hidden citation bullet holds answers as a word no fact holds, for a remote member and a --as preview', {
  methods: ['putPage', 'insertFacts'],
}, async engine => {
  const bob = await setup(engine);
  // SF.ORACLE_FACT: a public line, then a hidden bullet that alone holds SF.ORACLE. Cutting the bullet after ranking
  // still hands back the public line for the hidden word; ranking on the cut text answers as for an absent word.
  const ask = (word: string) => ({ query: word, limit: 10 });
  const norm = (text: string, word: string) => text.split(word).join('<word>');
  // The keyword-only notice shows once per process: spend it first so it marks neither answer.
  await call(engine, 'recall', ask(NO_WORD), bob);
  await asCall(engine, 'recall', ask(NO_WORD));
  const answers = {
    remote: [norm(await call(engine, 'recall', ask(SF.ORACLE), bob), SF.ORACLE), norm(await call(engine, 'recall', ask(NO_WORD), bob), NO_WORD)],
    as: [norm(await asCall(engine, 'recall', ask(SF.ORACLE)), SF.ORACLE), norm(await asCall(engine, 'recall', ask(NO_WORD)), NO_WORD)],
  };
  expect({ remote: answers.remote[0], as: answers.as[0] }).toEqual({ remote: answers.remote[1], as: answers.as[1] });
  // The local caller still finds the fact by its hidden word.
  expect((await call(engine, 'recall', ask(SF.ORACLE))).includes(`${SF.ORACLE} detail`)).toBe(true);
  return { remote: answers.remote[0] === answers.remote[1], as: answers.as[0] === answers.as[1] };
});
