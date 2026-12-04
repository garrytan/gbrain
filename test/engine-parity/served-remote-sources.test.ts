/**
 * BrainEngine parity: the source reads a remote caller's operations reach, over the served wire: a source's detail row
 * (getSource), its strictness (getSourceStrictness), the registered local paths (listSourceLocalPaths), the admission row
 * (readAdmissionSource), the owner-only config (readOwnerOnlySourceConfig), the empty-unscoped-read check
 * (readSourcesNotReadable) and the shared skill pack table and roots (sharedSkillPackTablePresent, listSharedSkillPackRoots).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) each read, called by a
 *    remote caller with no identity and by the remote member alice-example, each with the member claim of its credential
 *    (a token grant of the sources it reads), answers what PGLite answers in process for the same caller. Over the served
 *    wire the owner-only config of a source outside the grant, or with no claim, is refused source_not_granted. readSourcesNotReadable applies the remote read floor of the caller in context, so its answer differs by
 *    caller; the other reads do not depend on the caller.
 *  - Regression: a served answer that differs from the in-process one (a source missing, a floor applied for the wrong
 *    caller, or a refusal) fails the harness comparison; a refusal fails the case.
 *  - Why existing coverage misses it: write-misc, cycle-locks, import-path, source-resolver-reads, surfaced-reads and
 *    skill-pack-roots call these members on the arm's own engine, and no served case calls them with a remote caller
 *    (internal/docs/research/served-remote-proof-inventory.tsv). The skill pack roots are read on a brain with no pack: the pack
 *    seed writes the Rust store directly, which a served client cannot reach.
 *  - Seam: none. Sources are written with the harness's createSource and pages with putPage; the reads run inside
 *    withRemoteCaller as the production callers call them.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { isOwnerOnlySourceConfig, OWNER_ONLY_FLAG } from '../../src/core/access/owner-only.ts';
import { hostIdFor } from '../../src/core/persistence/identity.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { memberClaimOf, withMemberClaim, type MemberClaim } from '../../src/core/member-claim.ts';
import { federatedSearchScope } from '../../src/core/ops/context.ts';
import type { OperationContext } from '../../src/core/operations.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { noGrantFederatedScope } from '../../src/core/source-resolver.ts';
import { HIDDEN, seedEntityBrain } from '../helpers/served-remote-brain.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { createSource, parityArms } from './harness.ts';
import { rustServedRequested } from './rust-arm.ts';

const { parityTest } = parityArms(testBackends());

/** A remote caller with no identity, and the member alice-example (a named reader of the `readable_by` pages); privacy on for both. */
const asWorld = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: [], hidePrivate: true }, fn));
const asAlice = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, fn));
/**
 * The source list and the member claim of a remote connection with no source grant acting in `sourceId`, as production
 * builds them: the federated set the HTTP transport computes (serve-http-mcp.ts noGrantFederatedScope), the list the
 * unscoped-read check sends (sources-not-readable.ts: federatedSearchScope) and the claim every remote operation carries
 * (operation-load.ts: memberClaimOf).
 */
async function noGrantRead(engine: BrainEngine, clientId: string, sourceId: string): Promise<{ list: string[]; claim: MemberClaim }> {
  const ctx = { remote: true, sourceId, auth: { clientId, hasSourceGrant: false },
    localFederatedSourceIds: await noGrantFederatedScope(engine, false, sourceId) } as unknown as OperationContext;
  const scope = federatedSearchScope(ctx);
  return { list: scope.sourceIds ?? [scope.sourceId!], claim: memberClaimOf(ctx) };
}

const OPEN = { type: 'note' as const, title: 'Open', compiled_truth: 'Every caller reads this.', timeline: '', frontmatter: {} };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

parityTest('a remote caller reads source details, strictness, local paths, admission and owner-only config as the in-process read does', {
  methods: ['getSource', 'getSourceStrictness', 'listSourceLocalPaths', 'readAdmissionSource', 'readOwnerOnlySourceConfig'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await createSource(engine, backend, 'alpha', { kind: 'notes', role: 7, canonical: 'git' }, '/srv/brain/alpha');
  await createSource(engine, backend, 'loose', { canonical: 'database' }, '/srv/brain/loose');
  await createSource(engine, backend, 'phone', { kind: 'imessage' }, '');
  await createSource(engine, backend, 'flag', { owner_only: true });
  const ids = ['alpha', 'loose', 'phone', 'flag', 'default', 'no-such-source'];
  // The member claim of a credential whose token grant (auth.allowedSources) names every source the case writes
  // (operation-load.ts memberClaimOf); `no-such-source` stays outside it.
  const granted = (clientId: string) => memberClaimOf({ auth: { clientId, allowedSources: ids.filter(id => id !== 'no-such-source') }, sourceId: 'default' });
  const read = async (as: typeof asWorld, claim: MemberClaim) => {
    const out: Record<string, unknown> = {};
    const call = <T>(fn: () => Promise<T>) => as(() => withMemberClaim(claim, fn));
    for (const id of ids) {
      const detail = await call(() => engine.getSource(id));
      if (detail) expect(detail.created_at).toBeTruthy();
      const admission = await call(() => engine.readAdmissionSource(id));
      if (admission) expect(admission.incarnation).toMatch(UUID);
      out[id] = {
        detail: detail && { ...detail, created_at: 'set', last_sync_at: detail.last_sync_at ? 'set' : null },
        strict: await call(() => engine.getSourceStrictness(id)),
        admission: admission && { ...admission, incarnation: 'uuid' },
        // A source outside the grant is refused over the served wire (asserted below), so only granted sources are compared.
        ...(id === 'no-such-source' ? {} : { ownerOnly: await call(() => engine.readOwnerOnlySourceConfig(id)) }),
      };
    }
    return { sources: out, paths: [...await call(() => engine.listSourceLocalPaths())].sort() };
  };
  const answer = { world: await read(asWorld, granted('client-world')), alice: await read(asAlice, granted('client-alice')) };
  // The brain owner's credential, with the same token grant.
  const asOwner = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: ['member:owner-example'], hidePrivate: true, owner: true },
    () => withMemberClaim(granted('client-owner'), fn)));
  const ownerAlpha = await asOwner(() => engine.readOwnerOnlySourceConfig('alpha'));
  if (rustServedRequested()) {
    // A named difference (internal/docs/research/served-remote-proof-overrides.tsv, functional loss): the server answers only the
    // owner-only mark of a source config (remote-arg-scope.ts ownerOnlyMark), to the owner-bound caller too; in process the
    // whole config comes back. Both sides are then cut to the mark and compared as is.
    const served = backend === 'rust';
    const mark = (v: unknown) => (v && typeof v === 'object' ? { config: isOwnerOnlySourceConfig((v as { config?: unknown }).config) ? { [OWNER_ONLY_FLAG]: true } : {} } : v);
    expect(ownerAlpha).toEqual(served ? { config: {} } : { config: { kind: 'notes', role: 7, canonical: 'git' } });
    for (const who of [answer.world, answer.alice]) {
      for (const [id, entry] of Object.entries(who.sources)) {
        const e = entry as { ownerOnly?: unknown };
        if (!('ownerOnly' in e)) continue;
        expect({ id, cut: JSON.stringify(mark(e.ownerOnly)) === JSON.stringify(e.ownerOnly) }).toEqual({ id, cut: served || id === 'flag' });
        e.ownerOnly = mark(e.ownerOnly);
      }
    }
  } else {
    expect(ownerAlpha).toEqual({ config: { kind: 'notes', role: 7, canonical: 'git' } });
  }
  expect(answer.world.paths).toEqual(['/srv/brain/alpha', '/srv/brain/loose']);
  expect((answer.world.sources.alpha as { strict: boolean }).strict).toBe(true);
  expect((answer.world.sources['no-such-source'] as { detail: unknown }).detail).toBeNull();
  if (backend === 'rust' && rustServedRequested()) {
    // The owner-only config of a source outside the grant, or of any source for a call with no member claim, is refused,
    // which the write check reads as owner-only (access/owner-only.ts sourceIsOwnerOnly): it fails closed.
    const reason = async (fn: () => Promise<unknown>) => { try { await fn(); return 'answered'; } catch (e) { return (e as { reason?: string }).reason; } };
    expect(await reason(() => asWorld(() => withMemberClaim(granted('client-world'), () => engine.readOwnerOnlySourceConfig('no-such-source'))))).toBe('source_not_granted');
    expect(await reason(() => asWorld(() => engine.readOwnerOnlySourceConfig('flag')))).toBe('source_not_granted');
  }
  return answer;
});

parityTest('a remote caller asks whether its sources hold nothing it can read, under its own read floor, as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'readSourcesNotReadable'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seedEntityBrain(engine);
  await createSource(engine, backend, 'empty');
  await createSource(engine, backend, 'readers');
  await engine.putPage('notes/readers-only', { type: 'note', title: 'Readers only', compiled_truth: 'Only alice-example reads this. zqreadersmark.',
    timeline: '', frontmatter: { readable_by: ['alice-example'] } }, { sourceId: 'readers' });
  // The list and the claim of a connection with no source grant acting in each source, built as production builds them
  // (`default` is federated, so each set holds it): the list equals the grant.
  const read = async (as: typeof asWorld, clientId: string) => {
    const out: Record<string, unknown> = {};
    for (const sourceId of ['default', 'empty', 'readers']) {
      const { list, claim } = await noGrantRead(engine, clientId, sourceId);
      out[`${sourceId}:list`] = list;
      out[`${sourceId}:grant`] = claim.allowedSources ?? [claim.sourceId];
      for (const facts of [false, true]) {
        for (const excludePrivate of [false, true]) {
          out[`${sourceId}:${facts ? 'facts' : 'pages'}:${excludePrivate ? 'floor' : 'all'}`] =
            await as(() => withMemberClaim(claim, () => engine.readSourcesNotReadable(list, { facts, excludePrivate })));
        }
      }
    }
    return out;
  };
  const answer = { world: await read(asWorld, 'client-world'), alice: await read(asAlice, 'client-alice') };
  for (const sourceId of ['default', 'empty', 'readers']) {
    expect(answer.world[`${sourceId}:grant`]).toEqual(answer.world[`${sourceId}:list`]);
    // `default` holds pages every caller reads, so no federated set built here holds nothing.
    for (const form of ['pages:all', 'pages:floor', 'facts:all', 'facts:floor']) expect(answer.world[`${sourceId}:${form}`]).toBe(false);
  }
  expect(answer.world['empty:list']).toEqual(['empty', 'default']);
  expect(JSON.stringify(answer)).not.toMatch(new RegExp(HIDDEN.join('|')));
  return answer;
});

parityTest('a remote caller whose federated sources hold nothing it can read gets the notice answer, as the in-process read does', {
  methods: ['putPage', 'readSourcesNotReadable'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  // A brain whose `default` holds no page: the federated set of a connection with no source grant decides the answer.
  // The member answers true only when pages exist elsewhere, so a source outside every set holds one.
  await createSource(engine, backend, 'elsewhere');
  await engine.putPage('notes/elsewhere', { ...OPEN }, { sourceId: 'elsewhere' });
  await createSource(engine, backend, 'empty', { federated: true });
  // The remote read floor (resolveExcludePrivatePages for a remote caller on a brain with default privacy) is on.
  const read = async (as: typeof asWorld, clientId: string) => {
    const { list, claim } = await noGrantRead(engine, clientId, 'default');
    const out: Record<string, unknown> = { list, grant: claim.allowedSources ?? [claim.sourceId] };
    for (const facts of [false, true]) {
      out[facts ? 'facts' : 'pages'] = await as(() => withMemberClaim(claim, () => engine.readSourcesNotReadable(list, { facts, excludePrivate: true })));
    }
    return out;
  };
  const emptySet = { world: await read(asWorld, 'client-world'), alice: await read(asAlice, 'client-alice') };
  await createSource(engine, backend, 'readers', { federated: true });
  await engine.putPage('notes/readers-only', { type: 'note', title: 'Readers only', compiled_truth: 'Only alice-example reads this.',
    timeline: '', frontmatter: { readable_by: ['alice-example'] } }, { sourceId: 'readers' });
  const readersSet = { world: await read(asWorld, 'client-world'), alice: await read(asAlice, 'client-alice') };
  for (const at of [emptySet.world, emptySet.alice, readersSet.world, readersSet.alice]) {
    expect(at.grant).toEqual(at.list);
    expect([at.pages, at.facts]).toEqual([true, true]);
  }
  expect(emptySet.world.list).toEqual(['default', 'empty']);
  expect(readersSet.world.list).toEqual(['default', 'empty', 'readers']);
  return { emptySet, readersSet };
});

parityTest('a remote caller that names a source outside its grant learns nothing about that source over the served wire', {
  methods: ['putPage', 'readSourcesNotReadable'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  // `default` holds no page and `second` is not federated, so the grant is `default` alone. The caller names `second`.
  // The member answers true only when pages exist outside the list; `elsewhere` holds one from the start, so that part of
  // the answer does not change when `second` gains a page.
  await createSource(engine, backend, 'elsewhere');
  await engine.putPage('notes/elsewhere', { ...OPEN }, { sourceId: 'elsewhere' });
  await createSource(engine, backend, 'second');
  const read = async (as: typeof asWorld, clientId: string) => {
    const { claim } = await noGrantRead(engine, clientId, 'default');
    const out: Record<string, unknown> = { grant: claim.allowedSources ?? [claim.sourceId] };
    for (const facts of [false, true]) {
      out[facts ? 'facts' : 'pages'] = await as(() => withMemberClaim(claim, () => engine.readSourcesNotReadable(['second'], { facts, excludePrivate: true })));
    }
    return out;
  };
  const secondEmpty = { world: await read(asWorld, 'client-world'), alice: await read(asAlice, 'client-alice') };
  await engine.putPage('notes/open', { ...OPEN }, { sourceId: 'second' });
  const secondHolds = { world: await read(asWorld, 'client-world'), alice: await read(asAlice, 'client-alice') };
  expect(secondEmpty.world.grant).toEqual(['default']);
  if (backend === 'rust' && rustServedRequested()) {
    // The server reads the grant, not the list: the answer is the same whether `second` holds a page or not.
    expect(secondHolds).toEqual(secondEmpty);
    expect([secondEmpty.world.pages, secondEmpty.world.facts]).toEqual([true, true]);
  } else {
    // In process there is no server: the member reads the list it is given, so the seed changes the answer.
    expect([secondEmpty.world.pages, secondHolds.world.pages]).toEqual([true, false]);
  }
  return { grant: secondEmpty.world.grant };
});

parityTest('a remote caller reads whether the shared skill pack table exists and the pack roots of a brain with no pack, as the in-process read does', {
  methods: ['sharedSkillPackTablePresent', 'listSharedSkillPackRoots'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await createSource(engine, backend, 'skills', {}, '/srv/brain/skills');
  const host = hostIdFor(engine);
  const read = async () => ({
    present: await engine.sharedSkillPackTablePresent(),
    roots: await engine.listSharedSkillPackRoots(host),
    otherHost: await engine.listSharedSkillPackRoots('00000000-0000-4000-8000-000000000001'),
  });
  const answer = { world: await asWorld(read), alice: await asAlice(read) };
  expect(answer.world).toEqual({ present: true, roots: [], otherHost: [] });
  return answer;
});
