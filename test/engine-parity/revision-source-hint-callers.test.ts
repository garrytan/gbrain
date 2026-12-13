/**
 * A write refused for a stale `expected_revision` names the other source whose page sits at exactly that revision ("it was
 * probably read there"), with a fix that re-reads it. Only a `--as <member>` preview hides another member's personal source
 * from that hint (it keeps the trusted local source scope for writes). A remote caller whose own grant covers the personal
 * source, and the unbound stdio MCP pipe, are entitled to read it, so they get the same hint as before the preview filter
 * existed; the grant check (`federatedSearchScope`) still decides what a remote key may be told.
 *
 * Each case compares the hint text each caller gets, byte for byte, against the sentence the refusal has always carried.
 * The two remote legs (the granted key and the stdio pipe) run off the served arm, whose wire refuses a remote caller's write by design;
 * the --as and local legs run on every arm.
 */
import { expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { bindMemberSource } from '../../src/core/access/member-sources.ts';
import { __resetPrivateVisibilityCacheForTests } from '../../src/core/search/private-visibility.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { asText } from '../helpers/as-cli.ts';
import { asCliCallDetail } from '../helpers/as-cli-detail.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { createMember, createSource, parityArms, type ParityBackend } from './harness.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { rustServedRequested } from './rust-arm.ts';

const { parityTest } = parityArms(testBackends());

const MEMBER = 'bob-example';
const OTHER = 'carol-example';
const TEAM = 'team-example';
const PERSONAL = 'dm-carol-example';
const OPS = ['put_page', 'edit_page', 'append_page'] as const;
type Op = typeof OPS[number];
type Who = 'granted' | 'stdio' | 'as' | 'local';

/** The refusal's hint sentence and fix, as the base refusal word for word (src/core/ops/put-page-revision-source.ts). */
const sentence = (slug: string, source: string) => `Page ${slug} is at exactly this expected_revision in source ${source}, so it was probably read there; this write went to source default. `
  + `Re-read it with source_id ${source}; a write to that page must carry source_id ${source} and the revision get_page returns.`;

const content = (text: string) => `---\ntype: note\ntitle: Hint\n---\n\n${text}\n`;
const params = (op: Op, slug: string, expected_revision: string): Record<string, unknown> => ({ slug, request_id: randomUUID(), ...(op === 'edit_page' ? {} : { wait_ms: 5_000 }), expected_revision,
  ...(op === 'put_page' ? { content: content('Rewritten by the write.') } : op === 'edit_page' ? { edits: [{ old_text: 'Held in default', new_text: 'Edited' }] } : { text: '\n\nMore.' }) });

/** What one caller's refusal says: whether it is a revision refusal, the sentence it carries (if any) and the fix's read target. */
function hint(text: string, slug: string, source: string) {
  const compact = text.replace(/\s+/g, '');
  return { refused: /revision_(conflict|changed)/.test(text), names: text.includes(source), sentence: text.includes(sentence(slug, source)),
    fix: compact.includes(`"source_id":"${source}"`) && compact.includes('"tool":"get_page"') };
}

/** One case body: `personal` binds a member's personal source (a store with no typed member-source write stops there). */
async function scenario(engine: BrainEngine, backend: ParityBackend, personal: boolean): Promise<Record<string, unknown>> {
  const readable = personal ? [PERSONAL, TEAM] : [TEAM];
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  try {
    await engine.setConfig('embedding_disabled', 'true');
    await createMember(engine, backend, { id: FIXTURE_OWNER, email: 'owner@example.test' });
    await engine.setConfig('access.owner_member', FIXTURE_OWNER);
    await createMember(engine, backend, { id: MEMBER, email: 'bob@example.test' });
    await createMember(engine, backend, { id: OTHER, email: 'carol@example.test' });
    await createSource(engine, backend, TEAM, { federated: true });
    if (personal) await createSource(engine, backend, PERSONAL, { federated: true });
    if (personal) await bindMemberSource(engine, OTHER, PERSONAL);
    const minted = await mintLegacyToken(engine, { name: 'bob-grant', scopes: ['read', 'write'], sourceGrant: ['default', ...readable], takesHolders: ['world'] });
    await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
    const token = minted.id;
    const bob = { token: '', clientId: token, principal: { kind: 'legacy_token', id: token }, member: { id: MEMBER, groups: [] }, sourceId: 'default',
      allowedSources: ['default', ...readable], hasSourceGrant: true, scopes: ['read', 'write'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as AuthInfo;
    const ctxOf = (who: 'granted' | 'stdio' | 'local') => who === 'granted' ? { remote: true, transport: 'http' as const, auth: bob, sourceId: 'default' }
      : who === 'stdio' ? { remote: true, transport: 'stdio' as const, sourceId: 'default', localSourceImplicit: true, localFederatedSourceIds: ['default', ...readable] }
        : { remote: false, sourceId: 'default', localSourceImplicit: true, localFederatedSourceIds: ['default', ...readable] };
    const call = async (who: Who, op: Op, p: Record<string, unknown>): Promise<string> => {
      __resetPrivateVisibilityCacheForTests();
      if (who === 'as') return asText(await asCliCallDetail(engine, MEMBER, op, p));
      return asText(await dispatchToolCall(engine, op, p, ctxOf(who) as never));
    };
    /** `slug` lives in default and in `other` with different text, so each revision is its own. */
    const seed = async (slug: string, other: string) => {
      await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'Held in default.', timeline: '' }, { sourceId: 'default' });
      await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `Held in ${other}.`, timeline: '' }, { sourceId: other });
      const revision = async (sourceId: string) => (await engine.readPageSnapshot(slug, { sourceId }))!.revision;
      expect(await revision(other)).not.toBe(await revision('default'));
      return revision(other);
    };
    // A remote caller's write is refused on the served arm's wire by design (readWriteRequest: principal_not_caller; the wire admits only the
    // owner's key), so both remote legs run off the served arm. The preview and the local caller run on every arm.
    const whos: Who[] = rustServedRequested() ? ['as', 'local'] : ['granted', 'stdio', 'as', 'local'];
    const out: Record<string, unknown> = {};
    for (const op of OPS) {
      for (const [label, other] of (personal ? [['personal', PERSONAL]] : [['team', TEAM]]) as ReadonlyArray<readonly ['personal' | 'team', string]>) {
        for (const who of whos) {
          const slug = `notes/zqhint-${label}-${op}-${who}`;
          out[`${op}/${label}/${who}`] = hint(await call(who, op, params(op, slug, await seed(slug, other))), slug, other);
        }
      }
    }
    const named = { refused: true, names: true, sentence: true, fix: true };
    const hidden = { refused: true, names: false, sentence: false, fix: false };
    const expected: Record<string, unknown> = {};
    for (const op of OPS) for (const label of personal ? ['personal'] : ['team']) for (const who of whos) expected[`${op}/${label}/${who}`] = who === 'as' && label === 'personal' ? hidden : named;
    expect(out).toEqual(expected);
    return out;
  } finally { resetGateway(); }
}

parityTest('a stale revision that matches a team source the caller reads is named for a granted remote key, the stdio pipe, --as and the local caller',
  { methods: ['putPage', 'readPageSnapshot', 'readTextMentionPages', 'listAllSources', 'insertAccessToken'], timeout: 240_000 }, (engine, backend) => scenario(engine, backend, false));

parityTest('a stale revision that matches another member\'s personal source is named for a key granted it and the stdio pipe, and still hidden for --as',
  { methods: ['putPage', 'readPageSnapshot', 'readTextMentionPages', 'listAllSources', 'insertAccessToken'], timeout: 240_000 }, (engine, backend) => scenario(engine, backend, true));
