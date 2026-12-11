/**
 * Carbon review round 14, item 4: the `context_pack` core-memory tier (always_load pages) rendered a page's compiled
 * truth as stored, so a citation bullet `- **DATE** | <slug> — text` whose cited page the reader cannot read reached a
 * remote member in `core.text` and `text`. The case checks the hidden words never reach the remote reader, and two
 * controls: the public text next to the bullet still does, and the trusted local caller still reads the bullet.
 */
import { afterEach, expect, test } from 'bun:test';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { operationsByName } from '../../src/core/operations.ts';
import { mentionBrain, ctxFor } from '../helpers/mention-brain.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { parityArms } from './harness.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const ALICE = 'alice-example';
const HIDDEN = 'meetings/rowan-core-private';
const CORE = 'core/rowan-about';
const SECRET = 'zqrowancoresecret';
const PUBLIC = 'Zqrowancorepublic notes on the ledger.';
const BULLET = `- **2025-06-18** | ${HIDDEN} — ${SECRET} remark`;

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => resetGateway());

async function member(engine: BrainEngine): Promise<Caller> {
  await addMember(engine, ALICE);
  const minted = await mintLegacyToken(engine, { name: 'rowan-core-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: ALICE });
  return { token: '', clientId: 'rowan-core-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: ALICE, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

async function call(engine: BrainEngine, params: Record<string, unknown>, auth?: Caller): Promise<string> {
  const out = await dispatchToolCall(engine, 'context_pack', params, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' });
  return out.content.map(c => c.text).join('\n');
}

parityTest('context_pack gives a remote member a core-memory tier without the hidden citation bullet', {
  methods: ['putPage', 'setConfig', 'listCorePageRows'],
}, async engine => {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await engine.setConfig('memory.core.enabled', 'true');
  await engine.putPage(HIDDEN, { type: 'meeting', title: 'Rowan core private', compiled_truth: 'Private.', timeline: '',
    frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } } as never);
  await engine.putPage(CORE, { type: 'note', title: 'Rowan core', compiled_truth: `${BULLET}\n\n${PUBLIC}`, timeline: '', frontmatter: { always_load: true } } as never);
  const alice = await member(engine);
  const remote = await call(engine, {}, alice);
  const local = await call(engine, {});
  const seen = {
    remoteSecret: remote.includes(SECRET), remoteHiddenSlug: remote.includes(HIDDEN), remotePublic: remote.includes('Zqrowancorepublic'),
    localSecret: local.includes(SECRET), localPublic: local.includes('Zqrowancorepublic'),
  };
  expect(seen).toEqual({ remoteSecret: false, remoteHiddenSlug: false, remotePublic: true, localSecret: true, localPublic: true });
  return seen;
});

/** Not remote-reachable (the transports always set the flag), so a plain test: an unset `remote` filters like a remote reader. */
test('context_pack treats an unset remote flag as a remote reader and drops the hidden citation bullet', async () => {
  const engine = await mentionBrain();
  try {
    await engine.setConfig('memory.core.enabled', 'true');
    await engine.putPage(HIDDEN, { type: 'meeting', title: 'Rowan core private', compiled_truth: 'Private.', timeline: '',
      frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } } as never);
    await engine.putPage(CORE, { type: 'note', title: 'Rowan core', compiled_truth: `${BULLET}\n\n${PUBLIC}`, timeline: '', frontmatter: { always_load: true } } as never);
    const run = async (remote: boolean | undefined) => JSON.stringify(await operationsByName.context_pack!.handler(ctxFor(engine, remote as never), {}));
    const unset = await run(undefined);
    const local = await run(false);
    const seen = { unsetSecret: unset.includes(SECRET), unsetPublic: unset.includes('Zqrowancorepublic'), localSecret: local.includes(SECRET) };
    expect(seen).toEqual({ unsetSecret: false, unsetPublic: true, localSecret: true });
  } finally {
    await engine.disconnect();
  }
}, 120_000);
