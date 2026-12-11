/**
 * The entity and pack reads decide what to hide on the caller's `remote` flag; a local `--as <member>` preview runs with
 * that flag false, so it got what the trusted operator gets. A dated bullet `- **DATE** | <slug> — text` citing a page
 * the member cannot read now stays out of each of them under --as, as it does for the remote member:
 *   entity names[] (the lead), the entity card (its summary, and its open threads and last_timeline_date from a
 *   timeline row whose source is the hidden page) and context_pack (the card summary and the always-loaded core tier).
 * delta's entity card carries only open threads, which no caller gets from a hidden-source row, so it has no case here.
 * Controls on every row: the remote member already gets this; the trusted local caller still reads every bullet; the
 * public line beside the hidden bullet reaches every reader.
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

const { parityTest } = parityArms(testBackends());

const MEMBER = 'bob-example';
const HIDDEN = 'meetings/rowan-as-private';
const ENTITY = 'people/rowan-as-example';
const CORE = 'core/rowan-as-about';
/** The lead and summary bullet, the timeline row and the core-tier bullet: each cites the hidden page. */
const SECRETS = ['zqrowanassummary', 'zqrowanastimeline', 'zqrowanascore'];
const PUBLIC = 'Zqrowanaspublic';

/** A date `n` days before today, as a timeline row stores it. */
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => resetGateway());

async function seed(engine: BrainEngine): Promise<Caller> {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  await engine.setConfig('memory.core.enabled', 'true');
  await engine.putPage(HIDDEN, { type: 'meeting', title: 'Rowan as private', compiled_truth: 'Private.', timeline: '',
    frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } } as never);
  await engine.putPage(ENTITY, { type: 'person', title: 'Rowan As Example',
    compiled_truth: `- **2025-06-18** | ${HIDDEN} — ${SECRETS[0]} remark\n\n${PUBLIC} keeps the ledger.`, timeline: '', frontmatter: {} } as never);
  // Recent rows, so the card lists them as open threads; the hidden-source row is the newer (last_timeline_date).
  await engine.addTimelineEntry(ENTITY, { date: daysAgo(10), source: 'manual', summary: `${PUBLIC} visit` });
  await engine.addTimelineEntry(ENTITY, { date: daysAgo(2), source: HIDDEN, summary: `${SECRETS[1]} remark` });
  await engine.putPage(CORE, { type: 'note', title: 'Rowan as core', compiled_truth: `- **2025-06-20** | ${HIDDEN} — ${SECRETS[2]} remark\n\n${PUBLIC} core notes.`,
    timeline: '', frontmatter: { always_load: true } } as never);
  await addMember(engine, MEMBER);
  const minted = await mintLegacyToken(engine, { name: 'rowan-as-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
  return { token: '', clientId: 'rowan-as-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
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
  const preview = await openAsPreview(engine, MEMBER, tool, true);
  return everything(await preview.run(() => dispatchToolCall(engine, tool, { ...params }, preview.context({ remote: false, sourceId: 'default' }) as never)) as Out);
}

/** Which of `secrets` (and the hidden slug) a reply carries, and whether the public line reached it. */
const view = (text: string, secrets: readonly string[]) => ({ hidden: secrets.filter(s => text.includes(s)).concat(text.includes(HIDDEN) ? [HIDDEN] : []), open: text.includes(PUBLIC) });

/** One read seen by a remote member, a --as preview and the trusted local caller. */
async function readAll(engine: BrainEngine, tool: string, params: Record<string, unknown>, secrets: readonly string[]) {
  const bob = await seed(engine);
  const seen = { remote: view(await call(engine, tool, params, bob), secrets), as: view(await asCall(engine, tool, params), secrets), local: view(await call(engine, tool, params), secrets) };
  expect({ remote: seen.remote.hidden, as: seen.as.hidden }).toEqual({ remote: [], as: [] });
  // The trusted local caller reads every bullet; the public line reaches every reader.
  expect(seen.local.hidden).toEqual([...secrets, HIDDEN]);
  expect([seen.remote.open, seen.as.open, seen.local.open]).toEqual([true, true, true]);
  return seen;
}

const TAIL = ': a hidden citation bullet stays out of a --as preview as it does for a remote member';
parityTest(`entity names[] lead${TAIL}`, { methods: ['putPage'] }, engine => readAll(engine, 'entity', { names: [ENTITY] }, [SECRETS[0]]));
parityTest(`entity card summary and timeline${TAIL}`, { methods: ['putPage', 'addTimelineEntry'] },
  engine => readAll(engine, 'entity', { name: 'Rowan As Example' }, [SECRETS[0], SECRETS[1]]));
// The pack's card is world-only for every caller, so its timeline never holds the hidden-source row; its summary
// and the always-loaded core tier did reach a preview.
parityTest(`context_pack card summary and core tier${TAIL}`, { methods: ['putPage', 'addTimelineEntry', 'setConfig', 'listCorePageRows'] },
  engine => readAll(engine, 'context_pack', { entities: [ENTITY] }, [SECRETS[0], SECRETS[2]]));
