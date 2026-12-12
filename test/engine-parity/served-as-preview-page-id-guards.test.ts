/**
 * A local `--as <member>` preview reads the way that member reads, down in the served policy.
 *
 * A preview is not a remote caller: it keeps the local write route, so the "remote caller" mark is off. What marks it is
 * its caller access record (`applyRemoteReadPolicy`), which travels with every owner-socket and served-wire call. The
 * brain server's per-member guards used to look only at the remote mark, so a preview's page-id reads (feedback weights,
 * page dates, versions, the segmented head) and its `nextLivePageAfter` scan step ran unguarded and answered pages the
 * previewed member cannot read. Each case runs three callers side by side: a remote member (the existing rule, which must
 * not change), the `--as` preview of the same member, and the trusted local caller (which keeps reading everything).
 *
 * The page-id checks run in process on the non-served arms and on the owner over the wire on the served arms.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { memberClaimOf, withMemberClaim } from '../../src/core/member-claim.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { remoteMemberPolicy } from '../../src/core/rust-engine/served/remote-member-policy.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { createMember, createSource, parityArms, type EngineMethod } from './harness.ts';

const { parityTest } = parityArms(testBackends());
const PAGE = (title: string, readableBy: string[]) => ({ type: 'note', title, compiled_truth: `${title}.`, timeline: '', frontmatter: { readable_by: readableBy } });
const token = (name: string, member: string) => ({ name, token_hash: `r19-${name}`, scopes: ['read', 'write'], permissions: {}, member_id: member,
  source_grant: 'default', source_id: null, federated_read: null, allowed_operations: null, takes_holders: null });

type Who = 'remote' | 'preview' | 'local';
let aliceClientId = '';
const previewAccess = { identity: ['member:alice-example'], audience: null, audienceIdentities: [], hidePrivate: true, owner: false, applyRemoteReadPolicy: true, privateReadableSources: [] };
const remoteAccess = { identity: ['member:alice-example'], audience: null, audienceIdentities: [], hidePrivate: true };

const as = <T>(who: Who, claim: ReturnType<typeof memberClaimOf> | null, fn: () => Promise<T>): Promise<T> => {
  if (who === 'local') return fn();
  if (who === 'preview') return withCallerAccess(previewAccess as never, fn);
  return withRemoteCaller(true, () => withCallerAccess(remoteAccess as never, () => withMemberClaim(claim, fn)));
};

const call = async (engine: BrainEngine, who: Who, claim: ReturnType<typeof memberClaimOf> | null, member: keyof BrainEngine & string, args: unknown[]): Promise<unknown> => {
  const forward = async function (this: BrainEngine, ...callArgs: unknown[]): Promise<unknown> {
    return (this[member] as unknown as (...a: unknown[]) => Promise<unknown>).apply(this, callArgs);
  };
  const served = (engine as unknown as { capabilities?: ReadonlySet<string> }).capabilities?.has('served') === true;
  const target = served ? forward.bind(engine) : remoteMemberPolicy(engine, member, forward);
  return as(who, claim, () => target(...args));
};

/** The answer's shape, or the refusal's code and reason (parity across arms: no ids, no counts that name pages). */
const outcome = async (run: () => Promise<unknown>): Promise<string> => {
  try { await run(); return 'answered'; } catch (e) {
    const err = e as { code?: string; reason?: string };
    return `${err.code ?? 'error'}:${err.reason ?? ''}`;
  }
};

const setup = async (engine: BrainEngine, backend: string) => {
  await createSource(engine, backend as never, 'team', { private_label: 'not-for-callers' });
  await createMember(engine, backend as never, { id: 'alice-example', email: 'alice@example.test' });
  await createMember(engine, backend as never, { id: 'bob-example', email: 'bob@example.test' });
  await engine.putPage('notes/open', PAGE('Shared widget', ['member:alice-example']), { sourceId: 'default' });
  await engine.putPage('notes/hidden', PAGE('Hidden widget', ['member:bob-example']), { sourceId: 'default' });
  const aliceToken = (await engine.insertAccessToken(token('alice', 'alice-example'))).id;
  aliceClientId = aliceToken;
  const ref = async (slug: string) => Number((await engine.getPage(slug, { sourceId: 'default' }))!.id);
  const [openId, hiddenId] = await Promise.all([ref('notes/open'), ref('notes/hidden')]);
  const alice = memberClaimOf({ auth: { clientId: aliceToken, principal: { kind: 'legacy_token', id: aliceToken }, allowedSources: ['default'] }, sourceId: 'default' });
  return { alice, openId, hiddenId };
};

const SINCE = new Date(0).toISOString();
const GUARDED: Array<[EngineMethod & keyof BrainEngine, (id: number) => unknown[]]> = [
  ['readPageFeedbackWeights', id => [[id]]],
  ['readPageDateFieldsByIds', id => [[id]]],
  ['readSegmentedPageHead', id => [id]],
  ['readBriefPageVersions', id => [id, SINCE, 1_000_000, 5]],
];

parityTest('r19 a --as preview reads page ids only for pages the member may read, as a remote member does',
  { methods: ['readPageFeedbackWeights', 'readPageDateFieldsByIds', 'readSegmentedPageHead', 'readBriefPageVersions'] }, async (engine, backend) => {
    const f = await setup(engine, backend);
    const out: Record<string, Record<string, string>> = {};
    for (const [member, args] of GUARDED) {
      out[member] = {
        remoteOpen: await outcome(() => call(engine, 'remote', f.alice, member, args(f.openId))),
        remoteHidden: await outcome(() => call(engine, 'remote', f.alice, member, args(f.hiddenId))),
        previewOpen: await outcome(() => call(engine, 'preview', null, member, args(f.openId))),
        previewHidden: await outcome(() => call(engine, 'preview', null, member, args(f.hiddenId))),
        localHidden: await outcome(() => call(engine, 'local', null, member, args(f.hiddenId))),
      };
    }
    const refused = 'permission_denied:read_out_of_scope';
    const want = { remoteOpen: 'answered', remoteHidden: refused, previewOpen: 'answered', previewHidden: refused, localHidden: 'answered' };
    for (const member of Object.keys(out)) expect({ member, ...out[member] }).toEqual({ member, ...want });
    return out;
  });

parityTest('r19 a --as preview scan step skips pages the member may not read, as a remote member does',
  { methods: ['nextLivePageAfter'] }, async (engine, backend) => {
    const f = await setup(engine, backend);
    const step = async (who: Who, after: number): Promise<string | null> => {
      const row = await call(engine, who, f.alice, 'nextLivePageAfter', [after]) as { slug: string } | null;
      return row ? row.slug : null;
    };
    // The open page is the first of the two (its id is lower): from the cursor before it the first readable page is
    // the open one; from the open page on, the hidden page is the only one left and a reader who may not read it gets none.
    const out = {
      remoteFromStart: await step('remote', 0),
      previewFromStart: await step('preview', 0),
      remotePastOpen: await step('remote', f.openId),
      previewPastOpen: await step('preview', f.openId),
      localPastOpen: await step('local', f.openId),
    };
    expect(out).toEqual({ remoteFromStart: 'notes/open', previewFromStart: 'notes/open', remotePastOpen: null, previewPastOpen: null, localPastOpen: 'notes/hidden' });
    return out;
  });
