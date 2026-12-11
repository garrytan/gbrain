/**
 * A local `--as <member>` preview runs with `remote` false and the member's read policy. Three reads keyed on the bare
 * `remote` flag instead: takes_list read every take holder (the member's key reads world takes unless it stores a
 * wider list), whois matched a private page by name, and questions_list showed the owner's pinned questions to a member
 * who is not the owner. Each now answers the preview as it answers the member's own key. Controls on every row: the
 * remote member gets the narrow answer, the trusted local caller still reads all of it, and the preview of the owner
 * still reads every holder and the pinned question.
 */
import { afterEach, expect } from 'bun:test';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { openAsPreview } from '../../src/cli/as-preview.ts';
import { parityArms } from './harness.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { rustServedRequested } from './rust-arm.ts';

const { parityTest } = parityArms(testBackends());

const MEMBER = 'bob-example';
const WORLD_CLAIM = 'zqholderworldclaim';
const PRIVATE_CLAIM = 'zqholderprivateclaim';
const WHOIS_NAME = 'Zq Whois Hidden Example';
const QUESTION = 'zqpinnedquestion who leads the example';
// A served Rust arm answers the remote member's read in its own process, past this dispatch: the remote way is asked only in process.
const REMOTE = !rustServedRequested();

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };
type Out = { isError?: boolean; content: Array<{ text: string }> };
const text = (out: Out): string => out.content.map(c => c.text).join('\n');

afterEach(() => resetGateway());

async function seed(engine: BrainEngine): Promise<Caller> {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  const page = await engine.putPage('notes/holders-example', { type: 'note', title: 'Holders Example', compiled_truth: 'Holders keep claims.', timeline: '' });
  await engine.addTakesBatch([
    { page_id: page.id, row_num: 1, claim: WORLD_CLAIM, kind: 'take', holder: 'world', weight: 0.5 },
    { page_id: page.id, row_num: 2, claim: PRIVATE_CLAIM, kind: 'take', holder: 'garry-example', weight: 0.5 },
  ]);
  await engine.putPage('people/whois-hidden-example', { type: 'person', title: WHOIS_NAME, compiled_truth: 'Kept private.', timeline: '', frontmatter: { visibility: 'private' } });
  await engine.putPage('questions/q1', { type: 'question', title: 'Pinned question', compiled_truth: QUESTION, timeline: '', frontmatter: { pinned_question: { id: 'q1' } } });
  await engine.insertPinnedQuestion({ sourceId: 'default', slug: 'questions/q1', question: QUESTION, scopeSlugPrefix: null, scopeEntity: null,
    state: 'active', inactiveReason: null, publishMode: 'publish', createdBy: FIXTURE_OWNER });
  await addMember(engine, MEMBER);
  const minted = await mintLegacyToken(engine, { name: 'holders-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
  return { token: '', clientId: 'holders-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

async function call(engine: BrainEngine, op: string, params: Record<string, unknown>, auth?: Caller): Promise<string> {
  return text(await dispatchToolCall(engine, op, params, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' }) as Out);
}

/** The operator's local `--as <member>` preview of `op`, composed as src/cli/main.ts composes it. */
async function asCall(engine: BrainEngine, member: string, op: string, params: Record<string, unknown>): Promise<string> {
  const preview = await openAsPreview(engine, member, op, true);
  return text(await preview.run(() => dispatchToolCall(engine, op, { ...params }, preview.context({ remote: false, sourceId: 'default' }) as never)) as Out);
}

async function threeWays<T>(engine: BrainEngine, op: string, params: Record<string, unknown>, view: (t: string) => T) {
  const bob = await seed(engine);
  const as = view(await asCall(engine, MEMBER, op, params));
  return { remote: REMOTE ? view(await call(engine, op, params, bob)) : as, as, local: view(await call(engine, op, params)) };
}

const claims = (t: string) => ({ world: t.includes(WORLD_CLAIM), other: t.includes(PRIVATE_CLAIM) });

parityTest('takes_list: a --as preview reads world takes alone for a member with no stored holders list, as the member\'s key does',
  { methods: ['putPage', 'addTakesBatch', 'listTakes'] }, async engine => {
    const seen = await threeWays(engine, 'takes_list', {}, claims);
    expect(seen).toEqual({ remote: { world: true, other: false }, as: { world: true, other: false }, local: { world: true, other: true } });
    return seen;
  });

parityTest('takes_list: a --as preview of the owner still reads every holder',
  { methods: ['putPage', 'addTakesBatch', 'listTakes'] }, async engine => {
    await seed(engine);
    const seen = claims(await asCall(engine, FIXTURE_OWNER, 'takes_list', {}));
    expect(seen).toEqual({ world: true, other: true });
    return seen;
  });

parityTest('whois: a --as preview finds no private page by name, as a remote member finds none',
  { methods: ['putPage', 'listExactIdentityCandidates'] }, async engine => {
    const seen = await threeWays(engine, 'whois', { query: WHOIS_NAME }, t => t.includes('whois-hidden-example'));
    expect(seen).toEqual({ remote: false, as: false, local: true });
    return seen;
  });

parityTest('questions_list: a --as preview of a member who is not the owner lists no pinned question, as a remote member is refused',
  { methods: ['insertPinnedQuestion', 'listPinnedQuestions'] }, async engine => {
    const seen = await threeWays(engine, 'questions_list', {}, t => ({ lists: t.includes(QUESTION), refused: t.includes('question_owner_only') }));
    expect(seen).toEqual({ remote: { lists: false, refused: true }, as: { lists: false, refused: true }, local: { lists: true, refused: false } });
    return seen;
  });

parityTest('questions_list: a --as preview of the owner still lists the pinned question',
  { methods: ['insertPinnedQuestion', 'listPinnedQuestions'] }, async engine => {
    await seed(engine);
    const seen = (await asCall(engine, FIXTURE_OWNER, 'questions_list', {})).includes(QUESTION);
    expect(seen).toBe(true);
    return seen;
  });
