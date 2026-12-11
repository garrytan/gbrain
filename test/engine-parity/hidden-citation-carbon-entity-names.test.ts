/**
 * Carbon review round 14, item 1: `entity` with `names: [...]` gave a remote member the opening lines (`lead`) of a page
 * and of each identity sibling as stored, so a citation bullet `- **DATE** | <slug> — text` whose cited page the reader
 * cannot read reached them (the single-name card already drops it). Each case checks the hidden words never reach the
 * remote reader, and two controls: the public text next to the bullet still does, and the trusted local caller still
 * reads the bullets (same bytes as before).
 */
import { afterEach, expect } from 'bun:test';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { parityArms } from './harness.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const ALICE = 'alice-example';
const HIDDEN = 'meetings/rowan-names-private';
const PRIMARY = 'accounts/rowan-co-sheet';
const SIBLING = 'crm/rowan-co-record';
const SECRET_A = 'zqrowannamesecreta';
const SECRET_B = 'zqrowannamesecretb';
const BULLET_A = `- **2025-06-18** | ${HIDDEN} — ${SECRET_A} remark`;
const BULLET_B = `- **2025-06-19** | ${HIDDEN} — ${SECRET_B} remark`;

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => resetGateway());

async function member(engine: BrainEngine): Promise<Caller> {
  await addMember(engine, ALICE);
  const minted = await mintLegacyToken(engine, { name: 'rowan-names-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: ALICE });
  return { token: '', clientId: 'rowan-names-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: ALICE, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

/** A private cited page; two same-subject pages of one type (identity siblings) whose first prose line is a hidden bullet. */
async function seed(engine: BrainEngine): Promise<Caller> {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await engine.putPage(HIDDEN, { type: 'meeting', title: 'Rowan names private', compiled_truth: 'Private.', timeline: '',
    frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } } as never);
  await importFromContent(engine, PRIMARY, `---\ntitle: "Account sheet: Rowan Co"\ntype: company\n---\n\n${BULLET_A}\n\nZqrowannamepublica sheet notes.\n`, { noEmbed: true } as never);
  await importFromContent(engine, SIBLING, `---\ntitle: "CRM record: Rowan Co"\ntype: company\n---\n\n${BULLET_B}\n\nZqrowannamepublicb record notes.\n`, { noEmbed: true } as never);
  return member(engine);
}

async function call(engine: BrainEngine, params: Record<string, unknown>, auth?: Caller): Promise<string> {
  const out = await dispatchToolCall(engine, 'entity', params, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' });
  return out.content.map(c => c.text).join('\n');
}

parityTest('entity names[] gives a remote member a lead and a sibling lead without the hidden bullets', {
  methods: ['putPage'],
}, async engine => {
  const alice = await seed(engine);
  const remote = await call(engine, { names: [PRIMARY] }, alice);
  const local = await call(engine, { names: [PRIMARY] });
  const seen = {
    remoteSecretA: remote.includes(SECRET_A), remoteSecretB: remote.includes(SECRET_B), remoteHiddenSlug: remote.includes(HIDDEN),
    remotePage: remote.includes('Zqrowannamepublica'), remoteSibling: remote.includes('Zqrowannamepublicb'),
    localSecretA: local.includes(SECRET_A), localSecretB: local.includes(SECRET_B),
  };
  expect(seen).toEqual({
    remoteSecretA: false, remoteSecretB: false, remoteHiddenSlug: false,
    remotePage: true, remoteSibling: true,
    localSecretA: true, localSecretB: true,
  });
  return seen;
});
