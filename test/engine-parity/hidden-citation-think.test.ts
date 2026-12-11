/**
 * carbon 2: `think` and `synthesize` are remote-callable and gather page text into an LLM prompt and, when the model
 * fails or is absent, into an extractive digest. The gather passed a hidden citation bullet (a dated line
 * `- **DATE** | <slug> — text` whose cited page the reader cannot read, with its indented detail line) to both: a hybrid
 * hit's chunk text, the lead of an anchored page, and the delivered evidence all quoted it. Each case checks the hidden
 * words never reach the remote reader's digest or the prompt material, and the controls: the public text next to the
 * bullet still does, and the trusted local caller still reads the bullet.
 *
 * Keyless: the chat model is a recording fake transport (no provider call, a placeholder key that is never used) or
 * absent; the embedder is unconfigured, so the gather runs on keyword search.
 */
import { afterEach, expect } from 'bun:test';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { configureGateway, resetGateway, __setGenerateTextTransportForTests } from '../../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { parityArms } from './harness.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const ALICE = 'alice-example';
const ENTITY = 'people/rowan-example';
const HIDDEN = 'meetings/rowan-think-private';
const SECRET = 'zqrowanthinksecret';
const DETAIL = 'zqrowanthinkdetail';
const PUBLIC = 'zqrowanthinkpublic';
const BULLET = `- **2025-06-18** | ${HIDDEN} — ${SECRET} remark\n  ${DETAIL} continuation line`;
const CHAT_MODEL = 'anthropic:claude-opus-4-7';

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => { __setGenerateTextTransportForTests(null); resetGateway(); });

async function member(engine: BrainEngine): Promise<Caller> {
  await addMember(engine, ALICE);
  const minted = await mintLegacyToken(engine, { name: 'rowan-think-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: ALICE });
  return { token: '', clientId: 'rowan-think-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: ALICE, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

/** The cited private page, and an entity page whose first lines are the hidden bullet and then public prose. */
async function seed(engine: BrainEngine): Promise<Caller> {
  await engine.putPage(HIDDEN, { type: 'meeting', title: 'Rowan private', compiled_truth: 'Private.', timeline: '',
    frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } } as never);
  await importFromContent(engine, ENTITY, `---\ntitle: Rowan Example\ntype: person\n---\n\n${BULLET}\n\nRowan Example keeps the ${PUBLIC} ledger.\n`, { noEmbed: true } as never);
  return member(engine);
}

async function ask(engine: BrainEngine, tool: string, params: Record<string, unknown>, auth?: Caller): Promise<string> {
  const out = await dispatchToolCall(engine, tool, params, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' });
  return out.content.map(c => c.text).join('\n');
}

/** A chat model that records every request it is sent and answers (or fails) as told; no provider is ever called. */
function fakeChat(fails: boolean): { prompts: string[] } {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, chat_model: CHAT_MODEL, env: { ANTHROPIC_API_KEY: 'fake-anthropic' } });
  const prompts: string[] = [];
  __setGenerateTextTransportForTests((async (args: unknown) => {
    prompts.push(JSON.stringify(args));
    if (fails) throw new Error('simulated upstream failure');
    return { content: [{ type: 'text', text: JSON.stringify({ answer: 'Rowan keeps the ledger.', citations: [], gaps: [] }) }], finishReason: 'stop', usage: { inputTokens: 3, outputTokens: 2 } };
  }) as never);
  return { prompts };
}

const view = (text: string) => ({ secret: text.includes(SECRET), detail: text.includes(DETAIL), publicWord: text.includes(PUBLIC) });

parityTest('a keyless think quotes the public text of a page and no hidden bullet, for a hit and for an anchored lead', {
  methods: ['putPage'],
}, async engine => {
  const alice = await seed(engine);
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  // The question names the public word: the hit's chunk holds the bullet too. The unrelated question anchors the page, so its lead row is the only source.
  const hit = await ask(engine, 'think', { question: `Who keeps the ${PUBLIC} ledger?` }, alice);
  const anchored = await ask(engine, 'think', { question: 'Nothing matches this wording at all', anchor: ENTITY }, alice);
  // The reply echoes the caller's own question; only what follows it is page text.
  const secretQuestion = `What did ${SECRET} say?`;
  const hiddenOnly = (await ask(engine, 'think', { question: secretQuestion }, alice)).split(secretQuestion).join('');
  const local = await ask(engine, 'think', { question: `Who keeps the ${PUBLIC} ledger?` });
  const seen = { hit: view(hit), anchored: view(anchored), hiddenOnly: view(hiddenOnly).secret, local: view(local) };
  expect(seen).toEqual({
    hit: { secret: false, detail: false, publicWord: true },
    anchored: { secret: false, detail: false, publicWord: true },
    hiddenOnly: false,
    local: { secret: true, detail: true, publicWord: true },
  });
  return seen;
});

parityTest('think sends a model no hidden bullet, whether it delivers the hit chunk or the whole page', {
  methods: ['putPage', 'setConfig'],
}, async engine => {
  const alice = await seed(engine);
  await engine.setConfig('models.think', CHAT_MODEL);
  const question = `Who keeps the ${PUBLIC} ledger?`;
  const chat = fakeChat(false);
  await ask(engine, 'think', { question }, alice);
  await engine.setConfig('think.return_unit', 'page');
  await ask(engine, 'think', { question }, alice);
  await engine.setConfig('think.return_unit', 'auto');
  const anchoredAt = chat.prompts.length;
  await ask(engine, 'think', { question: 'Nothing matches this wording at all', anchor: ENTITY }, alice);
  const remote = chat.prompts.map(view);
  const remoteAnchored = chat.prompts.slice(anchoredAt).map(view);
  chat.prompts.length = 0;
  await ask(engine, 'think', { question });
  const local = chat.prompts.map(view);
  const seen = { remote: remote.map(v => v.secret || v.detail), remotePublic: remote.map(v => v.publicWord), anchored: remoteAnchored.map(v => v.secret || v.detail),
    anchoredPublic: remoteAnchored.map(v => v.publicWord), local: local.map(v => v.secret && v.detail && v.publicWord) };
  expect(seen).toEqual({ remote: [false, false, false], remotePublic: [true, true, true], anchored: [false], anchoredPublic: [true], local: [true] });
  return seen;
});

parityTest('synthesize falls back to an extractive digest of the public text, never a hidden bullet', {
  methods: ['putPage', 'setConfig'],
}, async engine => {
  const alice = await seed(engine);
  await engine.setConfig('models.think', CHAT_MODEL);
  fakeChat(true);
  const question = `Who keeps the ${PUBLIC} ledger?`;
  const remote = await ask(engine, 'synthesize', { question }, alice);
  const local = await ask(engine, 'synthesize', { question });
  const seen = { remote: view(remote), remoteFallback: remote.includes('extractive_fallback'), local: view(local) };
  expect(seen).toEqual({ remote: { secret: false, detail: false, publicWord: true }, remoteFallback: true, local: { secret: true, detail: true, publicWord: true } });
  return seen;
});
