/**
 * `think` and `synthesize` gather a page's text, its saved takes and its facts into the answer, and into the extractive
 * digest when no model answers. The gather decided what a reader may see on the caller's `remote` flag; an operator's local
 * `--as <member>` preview runs with that flag false, so the gather read as the trusted operator does: a citation bullet
 * whose cited page the member cannot read, a private fact, and a take held by someone other than the world reached
 * the output. Under --as they now stay out, as they do for the remote member.
 * Controls on every row: the remote member already gets none of them; the trusted local caller still reads all of them;
 * the public text of the same page reaches every reader.
 *
 * Keyless: the chat model is a recording fake transport that fails (no provider call, a placeholder key that is never used),
 * so the answer is the extractive digest and every request the model was sent is recorded; the embedder is unconfigured,
 * so the gather runs on keyword search.
 */
import { afterEach, expect } from 'bun:test';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { renderFactsTable, type ParsedFact } from '../../src/core/facts-fence.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { configureGateway, resetGateway, __setGenerateTextTransportForTests } from '../../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { openAsPreview } from '../../src/cli/as-preview.ts';
import { parityArms } from './harness.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const MEMBER = 'bob-example';
const ENTITY = 'people/nora-think-example';
const FACTS = 'companies/nora-think-facts';
const FACT_PUBLIC = 'zqnorathinkfactpage';
const HIDDEN = 'meetings/nora-think-private';
const PUBLIC = 'zqnorathinkpublic';
const SECRET = 'zqnorathinksecret';
const DETAIL = 'zqnorathinkdetail';
const PRIV = 'zqnorathinkprivrow';
const WORLD = 'zqnorathinkworldrow';
const TAKE = 'zqnorathinktake';
const BULLET = `- **2025-06-18** | ${HIDDEN} — ${SECRET} remark\n  ${DETAIL} continuation line`;

const row = (rowNum: number, claim: string, visibility: 'world' | 'private'): ParsedFact => ({
  rowNum, claim, kind: 'fact', confidence: 1, visibility, notability: 'medium', validFrom: '2024-01-01', source: 'user', active: true,
});
// The second row's table cell says world, but the owner stored the fact private: the page text holds it from a world-only reader.
const ROWS = [row(1, `Nora keeps ${WORLD} bees`, 'world'), row(2, `Nora paints ${PRIV} murals`, 'world')];
const STORED_VISIBILITY = ['world', 'private'];

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

const CHAT_MODEL = 'anthropic:claude-opus-4-7';

afterEach(() => { __setGenerateTextTransportForTests(null); resetGateway(); });

async function seed(engine: BrainEngine): Promise<Caller> {
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  await engine.putPage(HIDDEN, { type: 'meeting', title: 'Nora private', compiled_truth: 'Private.', timeline: '',
    frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } } as never);
  const body = `---\ntitle: Nora Example\ntype: person\n---\n\n${BULLET}\n\nNora Example keeps the ${PUBLIC} ledger.\n\n`;
  await importFromContent(engine, ENTITY, body, { noEmbed: true } as never);
  const factsBody = `---\ntitle: Nora Facts\ntype: company\n---\n\nThe ${FACT_PUBLIC} ledger.\n\n## Facts\n\n${renderFactsTable(ROWS)}\n`;
  await importFromContent(engine, FACTS, factsBody, { noEmbed: true } as never);
  await engine.insertFacts(ROWS.map(r => ({ fact: r.claim, entity_slug: FACTS, source_markdown_slug: FACTS, row_num: r.rowNum, kind: 'fact',
    visibility: STORED_VISIBILITY[r.rowNum - 1], source: 'fence' })) as never, { source_id: 'default' });
  const id = Number((await engine.getPage(ENTITY))!.id);
  await engine.addTakesBatch([{ page_id: id, row_num: 1, claim: `Nora ${TAKE} view of the ${PUBLIC} ledger`, kind: 'take', holder: 'garry', weight: 0.9 }]);
  await addMember(engine, MEMBER);
  const minted = await mintLegacyToken(engine, { name: 'nora-think-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
  return { token: '', clientId: 'nora-think-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

type Out = { isError?: boolean; content: Array<{ text: string }> };
const text = (out: Out): string => out.content.map(c => c.text).join('\n');

/** A chat model that records every request it is sent and fails; no provider is ever called. */
function fakeChat(): string[] {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, chat_model: CHAT_MODEL, env: { ANTHROPIC_API_KEY: 'fake-anthropic' } });
  const prompts: string[] = [];
  __setGenerateTextTransportForTests((async (args: unknown) => {
    prompts.push(JSON.stringify(args));
    throw new Error('simulated upstream failure');
  }) as never);
  return prompts;
}

async function call(engine: BrainEngine, tool: string, params: Record<string, unknown>, auth?: Caller): Promise<string> {
  return text(await dispatchToolCall(engine, tool, { ...params }, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' }) as Out);
}

/** The operator's local `--as <member>` preview of one op, composed as src/cli/main.ts composes it. */
async function asCall(engine: BrainEngine, tool: string, params: Record<string, unknown>): Promise<string> {
  const preview = await openAsPreview(engine, MEMBER, tool, true);
  return text(await preview.run(() => dispatchToolCall(engine, tool, { ...params }, preview.context({ remote: false, sourceId: 'default' }) as never)) as Out);
}

/** What one reader got: the reply and every model request, less the caller's own question (the reply echoes it). */
const view = (reply: string, prompts: string[], question: string) => {
  const all = [reply, ...prompts].join('\n').split(question).join('').split(JSON.stringify(question).slice(1, -1)).join('');
  const gathered = /"takesGathered":(\d+)/.exec(reply);
  return {
    open: all.includes(PUBLIC), secret: all.includes(SECRET), detail: all.includes(DETAIL), world: all.includes(WORLD), priv: all.includes(PRIV), take: all.includes(TAKE),
    takesGathered: gathered ? Number(gathered[1]) : -1,
  };
};

async function threeWays(engine: BrainEngine, tool: string, params: Record<string, unknown>) {
  const bob = await seed(engine);
  await engine.setConfig('models.think', CHAT_MODEL);
  await engine.setConfig('think.return_unit', 'page');
  const prompts = fakeChat();
  const q = String(params.question);
  const leg = async (run: () => Promise<string>) => { prompts.length = 0; const reply = await run(); return view(reply, prompts, q); };
  return {
    remote: await leg(() => call(engine, tool, params, bob)),
    as: await leg(() => asCall(engine, tool, params)),
    local: await leg(() => call(engine, tool, params)),
  };
}

const MEMBER_SEES = { open: true, secret: false, detail: false, take: false };
const LOCAL_SEES = { open: true, secret: true, detail: true, take: true };
const pick = (v: ReturnType<typeof view>) => ({ open: v.open, secret: v.secret, detail: v.detail, take: v.take });

parityTest('think: a --as preview gets no citation bullet of a page the member cannot read and no held take, as a remote member does', {
  methods: ['putPage', 'addTakesBatch', 'setConfig'],
}, async engine => {
  const seen = await threeWays(engine, 'think', { question: `Who keeps the ${PUBLIC} ledger?` });
  expect({ remote: pick(seen.remote), as: pick(seen.as), local: pick(seen.local) }).toEqual({ remote: MEMBER_SEES, as: MEMBER_SEES, local: LOCAL_SEES });
  // The count of gathered takes is told too: the member's preview must not report a take the member cannot read.
  expect([seen.remote.takesGathered, seen.as.takesGathered, seen.local.takesGathered]).toEqual([0, 0, 1]);
  return seen;
});

parityTest('think anchored: a --as preview gets no citation bullet in the lead of an anchored page, as a remote member does', {
  methods: ['putPage', 'setConfig'],
}, async engine => {
  const seen = await threeWays(engine, 'think', { question: 'Nothing matches this wording at all', anchor: ENTITY });
  expect({ remote: pick(seen.remote), as: pick(seen.as) }).toEqual({ remote: { ...MEMBER_SEES, take: false }, as: { ...MEMBER_SEES, take: false } });
  expect(pick(seen.local)).toEqual({ open: true, secret: true, detail: true, take: false });
  return seen;
});

parityTest('think: a --as preview gets no fact the owner stored private (a control: already held back), as a remote member does', {
  methods: ['putPage', 'insertFacts', 'setConfig'],
}, async engine => {
  const seen = await threeWays(engine, 'think', { question: `What is the ${FACT_PUBLIC} ledger?` });
  const facts = (v: ReturnType<typeof view>) => ({ world: v.world, priv: v.priv });
  expect({ remote: facts(seen.remote), as: facts(seen.as), local: facts(seen.local) }).toEqual({
    remote: { world: true, priv: false }, as: { world: true, priv: false }, local: { world: true, priv: true },
  });
  return seen;
});

parityTest('synthesize: a --as preview gets no citation bullet and no held take in the digest, as a remote member does', {
  methods: ['putPage', 'addTakesBatch', 'setConfig'],
}, async engine => {
  const seen = await threeWays(engine, 'synthesize', { question: `Who keeps the ${PUBLIC} ledger?` });
  expect({ remote: pick(seen.remote), as: pick(seen.as), local: pick(seen.local) }).toEqual({ remote: MEMBER_SEES, as: MEMBER_SEES, local: LOCAL_SEES });
  return seen;
});
