/**
 * A local `--as <member>` preview reads a soft-deleted guest note's mark the way that member's own key does, down in the
 * served policy.
 *
 * A guest mark rides on a soft-deleted page the caller may read too (get_page include_deleted). The brain server's page-id
 * guard first checks the ids against the caller's live pages, then sends the ids it did not admit (the deleted pages) to
 * `readableDeleted`, which read them under a remote caller's scope with the remote mark hard-coded on. A `--as` preview has
 * no member claim and no grant, so that scope was the empty grant: no deleted page was ever admitted and the preview was
 * refused a mark its member's key reads. The preview now reads deleted guest refs under its own floor: not another
 * member's personal source, and not a page private to the member's view. Each case runs the remote member (which must not
 * change), the preview of the same member and the trusted local caller side by side.
 *
 * The page-id checks run in process on the non-served arms and on the owner over the wire on the served arms.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { memberClaimOf, withMemberClaim } from '../../src/core/member-claim.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { remoteMemberPolicy } from '../../src/core/rust-engine/served/remote-member-policy.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { bindMemberSource } from '../../src/core/access/member-sources.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { createMember, createSource, parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());
const PAGE = (title: string, readableBy: string[]) => ({ type: 'note', title, compiled_truth: `${title}.`, timeline: '', frontmatter: { readable_by: readableBy } });
const token = (name: string, member: string) => ({ name, token_hash: `r23-${name}`, scopes: ['read', 'write'], permissions: {}, member_id: member,
  source_grant: 'default', source_id: null, federated_read: null, allowed_operations: null, takes_holders: null });

type Who = 'remote' | 'preview' | 'local';
const previewAccess = { identity: ['member:alice-example'], audience: null, audienceIdentities: [], hidePrivate: true, owner: false, applyRemoteReadPolicy: true, privateReadableSources: [] };
const remoteAccess = { identity: ['member:alice-example'], audience: null, audienceIdentities: [], hidePrivate: true };

const as = <T>(who: Who, claim: ReturnType<typeof memberClaimOf> | null, fn: () => Promise<T>): Promise<T> => {
  if (who === 'local') return fn();
  if (who === 'preview') return withCallerAccess(previewAccess as never, fn);
  return withRemoteCaller(true, () => withCallerAccess(remoteAccess as never, () => withMemberClaim(claim, fn)));
};

/** readGuestMarks of `ids`: how many marks came back, or the refusal's code and reason. */
const marks = async (engine: BrainEngine, who: Who, claim: ReturnType<typeof memberClaimOf> | null, ids: number[]): Promise<string> => {
  const forward = async function (this: BrainEngine, ...args: unknown[]): Promise<unknown> { return this.readGuestMarks(...(args as [number[]])); };
  const served = (engine as unknown as { capabilities?: ReadonlySet<string> }).capabilities?.has('served') === true;
  const target = served ? forward.bind(engine) : remoteMemberPolicy(engine, 'readGuestMarks', forward);
  try { return `answered:${((await as(who, claim, () => target(ids))) as unknown[]).length}`; } catch (e) {
    const err = e as { code?: string; reason?: string };
    return `${err.code ?? 'error'}:${err.reason ?? ''}`;
  }
};

/** Seed one live page in `sourceId` with a guest mark on it, then soft-delete it; the page's id is what `readGuestMarks` takes. */
async function seedDeleted(engine: BrainEngine, slug: string, sourceId: string, readableBy: string[], n: number): Promise<number> {
  await engine.putPage(slug, PAGE(slug, readableBy), { sourceId });
  await engine.insertGuestMark({ sourceId, slug, audienceMember: 'alice-example', groupSlug: 'group-a', senderLabel: `Sender ${n}`,
    writerKind: 'oauth_client', writerId: `writer-${n}`, requestId: `00000000-0000-4000-8000-00000000010${n}` });
  const id = Number((await engine.getPage(slug, { sourceId }))!.id);
  await engine.softDeletePage(slug, { sourceId });
  return id;
}
const refused = 'permission_denied:read_out_of_scope';

/**
 * The default-source half: pages in the default source need no member source, so this runs on every arm, the served
 * wire and the config route included (the Rust store cannot bind a member's personal source: next case).
 */
parityTest('r23 a --as preview reads a soft-deleted guest mark only on a page the member may read, as a remote member does: default source',
  { methods: ['putPage', 'insertGuestMark', 'softDeletePage', 'readGuestMarks'], timeout: 240_000 }, async (engine, backend) => {
    await createMember(engine, backend, { id: 'alice-example', email: 'alice@example.test' });
    await createMember(engine, backend, { id: 'bob-example', email: 'bob@example.test' });
    const open = await seedDeleted(engine, 'notes/open', 'default', ['member:alice-example'], 1);
    const hidden = await seedDeleted(engine, 'notes/hidden', 'default', ['member:bob-example'], 2);
    const aliceToken = (await engine.insertAccessToken(token('alice', 'alice-example'))).id;
    const alice = memberClaimOf({ auth: { clientId: aliceToken, principal: { kind: 'legacy_token', id: aliceToken }, allowedSources: ['default'] }, sourceId: 'default' });
    const out = {
      remoteOpen: await marks(engine, 'remote', alice, [open]),
      remoteHidden: await marks(engine, 'remote', alice, [hidden]),
      previewOpen: await marks(engine, 'preview', null, [open]),
      previewHidden: await marks(engine, 'preview', null, [hidden]),
      localHidden: await marks(engine, 'local', null, [hidden]),
    };
    expect(out).toEqual({ remoteOpen: 'answered:1', remoteHidden: refused, previewOpen: 'answered:1', previewHidden: refused, localHidden: 'answered:1' });
    return out;
  });

/**
 * The personal-source half: another member's personal source needs `bindMemberSource`, which is raw SQL. The Rust store
 * refuses it by design (no typed member-source write), so this case stops there on the Rust arms, as it did before the split.
 */
parityTest('r23 a --as preview never reads a soft-deleted guest mark on another member\'s personal source, as the trusted local caller does',
  { methods: ['putPage', 'insertGuestMark', 'softDeletePage', 'readGuestMarks'], timeout: 240_000 }, async (engine, backend) => {
    await createSource(engine, backend, 'dm-bob-example');
    await createMember(engine, backend, { id: 'alice-example', email: 'alice@example.test' });
    await createMember(engine, backend, { id: 'bob-example', email: 'bob@example.test' });
    await bindMemberSource(engine, 'bob-example', 'dm-bob-example');
    const personal = await seedDeleted(engine, 'notes/personal', 'dm-bob-example', ['member:alice-example'], 3);
    const out = {
      previewPersonal: await marks(engine, 'preview', null, [personal]),
      localPersonal: await marks(engine, 'local', null, [personal]),
    };
    expect(out).toEqual({ previewPersonal: refused, localPersonal: 'answered:1' });
    return out;
  });
