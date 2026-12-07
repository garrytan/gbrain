/**
 * BrainEngine parity — the write-path read policy applies the owner-only test for every caller that is not the
 * live owner speaking for itself (MF8 + C-L4-2, lane ruling TAG:EMBER-mu-l4-neon:0905-PST-1207).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract (MF8): an owner-only-lineage page in `default` (a page whose derivation inputs reach an owner-only
 *    source) answers as a missing page to every remote writer that is not the live owner speaking for itself,
 *    whatever the operator relaxed: a demoted owner's write to it is refused with page_not_found, storing no body
 *    change, 0 timeline rows and 0 links.
 *  - Contract (C-L4-2): the same refusal covers the owner's own credential when it is not speaking for itself — a
 *    slug-fenced OAuth client bound to the owner, an on_behalf_of audience of the owner alone, and a subagent tool
 *    call on the owner's credential with its own namespace (restrictedNamespace).
 *  - Contract (the check itself): the write's visibility check (authorizePageVisibility) refuses each case at
 *    admission on a brain with privacy in force too, where the probe's opening read is served with the owner-only
 *    test off (the caller's record reads as the owner) and its null answer must not be taken as "the strictest
 *    policy hides nothing" for such a caller.
 *  - Regression: the write-path read policy rendered its owner-only test from the caller record's owner flag (the
 *    credential IS the owner's), and the visibility check took the probe's null answer and the relaxed-privacy
 *    shortcut without the live owner judgement, so each of these callers wrote the owner-only-lineage page.
 *  - Why existing coverage misses it: the owner-only tests pin reads (owner-only-read-side.test.ts) and the
 *    owner-only SOURCE write check (member-write-rechecks.test.ts F3, a source made owner-only); no test writes
 *    an owner-only-LINEAGE page in `default` as a caller that is not the owner speaking for itself.
 *  - Positive control (a zero count needs a counter that finds a positive): the live owner speaking for itself —
 *    the same credential bound to the still-owner member, no fence, no audience, no subagent — writes the same
 *    page, on every arm, under both privacy settings.
 *  - Seam: none. A member's token through mintLegacyToken and bindCredential (the real bearer check and
 *    dispatchToolCall), a fenced OAuth client through insertOauthClient, the audience through the on_behalf_of
 *    header shape, the subagent through the op handler's context (the way minions/tools/brain-allowlist.ts runs
 *    one); the lineage edge through the typed recordDerivationEdges.
 */
import { describe, expect, test } from 'bun:test';
import { createSource, parityArms, resetArm, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { AuthInfo, OperationContext } from '../../src/core/ops/contract.ts';
import type { WriteAuthority } from '../../src/core/persistence/model.ts';
import { authorizePageVisibility } from '../../src/core/persistence/page-visibility.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { remoteCallerAccess } from '../../src/core/access/caller.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { setOwner } from '../../src/core/access/owner.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { GBrainOAuthProvider } from '../../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../../src/core/sql-query.ts';
import { operationsByName } from '../../src/core/operations.ts';
import { recordDerivationInputs } from '../../src/core/facts/derivation-inputs.ts';

const { arms } = parityArms(testBackends());
const OWNER = 'alice-example';
const OTHER = 'bob-example';
const ORIGIN = 'notes/vault-origin';
const DERIVED = 'notes/derived';
const BODY = 'Derived notes.';
const UPDATED = '---\ntitle: Derived\n---\nUpdated by the caller.';

async function seed(engine: BrainEngine, backend: ParityBackend, relaxed = false, unrestricted = false): Promise<void> {
  await addMember(engine, OWNER);
  await addMember(engine, OTHER);
  await setOwner(engine, OWNER);
  // An owner-only source holds the origin page; the page in `default` derived from it is owner-only lineage.
  await createSource(engine, backend, 'vault', { owner_only: true });
  await engine.putPage(ORIGIN, { type: 'note', title: 'Vault origin', compiled_truth: 'Vault origin notes.', timeline: '', frontmatter: {} } as never, { sourceId: 'vault' });
  await engine.putPage(DERIVED, { type: 'note', title: 'Derived', compiled_truth: BODY, timeline: '', frontmatter: {} } as never, { sourceId: 'default' });
  const originId = (await engine.readPageSnapshot(ORIGIN, { sourceId: 'vault' }))!.page.id;
  const derivedId = (await engine.readPageSnapshot(DERIVED, { sourceId: 'default' }))!.page.id;
  await engine.transaction(tx => recordDerivationInputs(tx, { table: 'pages', id: derivedId, sourceId: 'default' }, [{ table: 'pages', id: originId }]));
  if (relaxed) await engine.setConfig('search.remote_private_pages', 'visible');
  if (unrestricted) await engine.setConfig('access.restrictions_present', '0');
}

/** The auth of a legacy token minted for `member` (a real bearer check, as the http verifier builds it), with the principal admission stores. */
async function tokenAuth(engine: BrainEngine, member: string, binding: Parameters<typeof bindCredential>[2] = {},
  scopes: readonly string[] = ['read', 'write']): Promise<{ auth: AuthInfo; principal: WriteAuthority['principal'] }> {
  const minted = await mintLegacyToken(engine, { name: `k-${member}-${Math.random().toString(36).slice(2)}`, scopes: [...scopes], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member, ...binding });
  return { auth: await new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), engine }).verifyAccessToken(minted.token) as unknown as AuthInfo,
    principal: { kind: 'legacy_token', id: minted.id } };
}

const codeOf = (out: { isError?: boolean; content: Array<{ text: string }> }): string => {
  if (!out.isError) return 'written';
  try { return String((JSON.parse(out.content.map(c => c.text).join('')) as { code?: unknown }).code); } catch { return 'written'; }
};

/** One put_page over http by `auth`, replacing the live page (its revision read first, as an update does). */
async function putAs(engine: BrainEngine, auth: AuthInfo, slug: string, content: string, opts?: { onBehalfOf?: { header: string } }): Promise<string> {
  const revision = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
  const out = await dispatchToolCall(engine, 'put_page', { slug, content, expected_revision: revision },
    { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'], ...opts });
  return codeOf(out as { isError?: boolean; content: Array<{ text: string }> });
}

/** The stored state of the derived page: its body, its timeline rows and its links. */
async function storedState(engine: BrainEngine): Promise<{ body: string | null; timeline: number; links: number }> {
  const page = await engine.getPage(DERIVED, { sourceId: 'default' });
  const rows = await engine.getTimeline(DERIVED, { limit: 100, sourceId: 'default' } as never);
  const links = await engine.getLinks(DERIVED, { sourceId: 'default' } as never);
  return { body: page?.compiled_truth ?? null, timeline: rows.length, links: links.length };
}

const REFUSED = { body: BODY, timeline: 0, links: 0 };

/** The one expectation every refusal case makes: the write is a refusal, and the page answers as a missing one. */
function expectRefused(backend: string, outcome: string, stored: { body: string | null; timeline: number; links: number }): void {
  expect({ backend, written: outcome === 'written', code: outcome, stored })
    .toEqual({ backend, written: false, code: expect.any(String), stored: REFUSED });
}

/** The auth of the owner's slug-fenced OAuth client (bound to `member`, fence over the page's prefix). */
async function fencedOwnerClient(engine: BrainEngine, member: string): Promise<AuthInfo> {
  await engine.insertOauthClient({ client_id: 'client-fenced-owner', client_name: 'client-fenced-owner', scope: 'read write',
    source_id: 'default', bound_slug_prefixes: ['notes/'] } as never);
  await bindCredential(engine, { kind: 'client', id: 'client-fenced-owner' }, { member });
  return { token: '', clientId: 'client-fenced-owner', principal: { kind: 'oauth_client', id: 'client-fenced-owner' },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read', 'write'], readsUnscoped: false, createdAt: null } as unknown as AuthInfo;
}

/**
 * The write's visibility check itself, run under the caller access record the caller of this helper wrapped:
 * 'refused' with its code, or 'allowed'. `over` is the authority admission would store for that caller (its
 * fence, audience or namespace).
 */
async function visibilityOutcome(engine: BrainEngine, over: Partial<WriteAuthority>): Promise<string> {
  const authority = { version: 1, remote: true, sourceId: 'default', sourceIncarnation: '1', scopes: ['read', 'write'],
    operations: null, slugPrefixes: null, ...over } as WriteAuthority;
  try { await authorizePageVisibility(engine, authority, DERIVED); return 'allowed'; } catch (error) {
    return String((error as { code?: string }).code ?? 'thrown');
  }
}

describe('engine parity: the owner speaking for itself writes the owner-only-lineage page', () => {
  test('the live owner, with privacy in force, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      const outcome = await putAs(arm.engine, await tokenAuth(arm.engine, OWNER).then(t => t.auth), DERIVED, UPDATED);
      expect({ backend: arm.backend, outcome, stored: await storedState(arm.engine) })
        .toEqual({ backend: arm.backend, outcome: 'written', stored: { body: 'Updated by the caller.', timeline: 0, links: 0 } });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 240_000);
});

describe('engine parity: MF8/C-L4-2 on a brain whose operator relaxed privacy', () => {
  for (const [name, write] of [
    ['MF8: a demoted owner', async (engine: BrainEngine, arm: { backend: ParityBackend }) => {
      const { auth } = await tokenAuth(engine, OWNER);
      await setOwner(engine, OTHER); // the owner's credential survives; the owner does not
      return await putAs(engine, auth, DERIVED, UPDATED);
    }],
    ['C-L4-2: a slug-fenced owner credential', async (engine: BrainEngine) =>
      await putAs(engine, await fencedOwnerClient(engine, OWNER), DERIVED, UPDATED)],
    ['C-L4-2: an on_behalf_of audience of the owner alone', async (engine: BrainEngine) => {
      const { auth } = await tokenAuth(engine, OWNER, { mayActFor: [`member:${OWNER}`] });
      return await putAs(engine, auth, DERIVED, UPDATED, { onBehalfOf: { header: `member:${OWNER}` } });
    }],
    ['C-L4-2: a subagent tool call on the owner credential (restrictedNamespace)', async (engine: BrainEngine) => {
      // A delegated subagent write needs the agent scope (authority.ts judges it as 'agent', not 'write').
      const { auth } = await tokenAuth(engine, OWNER, {}, ['read', 'write', 'agent']);
      // The way minions/tools/brain-allowlist.ts runs a subagent tool call: the op handler on the owner's
      // credential with the subagent context, under the caller access record the request built.
      const ctx: OperationContext = { engine, config: { engine: engine.kind, embedding_disabled: true } as never,
        sourceId: 'default', remote: true, dryRun: false, logger: { info() {}, warn() {}, error() {} },
        auth, viaSubagent: true, subagentId: 1, jobId: 1, allowedSlugPrefixes: ['notes/*'] };
      const revision = (await engine.readPageSnapshot(DERIVED, { sourceId: 'default' }))!.revision;
      try {
        const out = await withCallerAccess(await remoteCallerAccess(engine, auth, []),
          () => operationsByName.put_page.handler(ctx, { slug: DERIVED, content: UPDATED, expected_revision: revision }));
        return codeOf(out as { isError?: boolean; content: Array<{ text: string }> });
      } catch (error) {
        return String((error as { code?: string }).code ?? 'thrown');
      }
    }],
  ] as const) {
    test(`${name} writing the owner-only-lineage page is refused with the page answering as missing, on every arm`, async () => {
      for (const arm of arms()) {
        await resetArm(arm);
        await seed(arm.engine, arm.backend, true);
        expectRefused(arm.backend, await write(arm.engine, arm), await storedState(arm.engine));
      }
      expect(arms().length).toBeGreaterThan(0);
    }, 240_000);
  }
  test('the live owner speaking for itself still writes the page, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend, true);
      const outcome = await putAs(arm.engine, await tokenAuth(arm.engine, OWNER).then(t => t.auth), DERIVED, UPDATED);
      expect({ backend: arm.backend, outcome, stored: await storedState(arm.engine) })
        .toEqual({ backend: arm.backend, outcome: 'written', stored: { body: 'Updated by the caller.', timeline: 0, links: 0 } });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 240_000);
});

describe('engine parity: MF8/C-L4-2 on a brain with privacy in force', () => {
  for (const [name, write] of [
    ['MF8: a demoted owner', async (engine: BrainEngine, arm: { backend: ParityBackend }) => {
      const { auth } = await tokenAuth(engine, OWNER);
      await setOwner(engine, OTHER);
      return await putAs(engine, auth, DERIVED, UPDATED);
    }],
    ['C-L4-2: a slug-fenced owner credential', async (engine: BrainEngine) =>
      await putAs(engine, await fencedOwnerClient(engine, OWNER), DERIVED, UPDATED)],
    ['C-L4-2: an on_behalf_of audience of the owner alone', async (engine: BrainEngine) => {
      const { auth } = await tokenAuth(engine, OWNER, { mayActFor: [`member:${OWNER}`] });
      return await putAs(engine, auth, DERIVED, UPDATED, { onBehalfOf: { header: `member:${OWNER}` } });
    }],
    ['C-L4-2: a subagent tool call on the owner credential (restrictedNamespace)', async (engine: BrainEngine) => {
      const { auth } = await tokenAuth(engine, OWNER, {}, ['read', 'write', 'agent']);
      const ctx: OperationContext = { engine, config: { engine: engine.kind, embedding_disabled: true } as never,
        sourceId: 'default', remote: true, dryRun: false, logger: { info() {}, warn() {}, error() {} },
        auth, viaSubagent: true, subagentId: 1, jobId: 1, allowedSlugPrefixes: ['notes/*'] };
      const revision = (await engine.readPageSnapshot(DERIVED, { sourceId: 'default' }))!.revision;
      try {
        const out = await withCallerAccess(await remoteCallerAccess(engine, auth, []),
          () => operationsByName.put_page.handler(ctx, { slug: DERIVED, content: UPDATED, expected_revision: revision }));
        return codeOf(out as { isError?: boolean; content: Array<{ text: string }> });
      } catch (error) {
        return String((error as { code?: string }).code ?? 'thrown');
      }
    }],
  ] as const) {
    test(`${name} writing the owner-only-lineage page is refused with the page answering as missing, on every arm`, async () => {
      for (const arm of arms()) {
        await resetArm(arm);
        await seed(arm.engine, arm.backend);
        expectRefused(arm.backend, await write(arm.engine, arm), await storedState(arm.engine));
      }
      expect(arms().length).toBeGreaterThan(0);
    }, 240_000);
  }
});

describe('engine parity: the write-path visibility check itself refuses the same callers at admission', () => {
  for (const [name, over] of [
    ['a slug-fenced owner credential', { slugPrefixes: ['notes/'] }],
    ['an on_behalf_of owner audience', { actingFor: [`member:${OWNER}`] }],
    ['a subagent restrictedNamespace', { restrictedNamespace: true }],
  ] as const) {
    test(`the visibility check refuses ${name} the owner-only-lineage page, on every arm`, async () => {
      for (const arm of arms()) {
        await resetArm(arm);
        await seed(arm.engine, arm.backend);
        const minted = await (async () => {
          if (over.actingFor) return { record: await remoteCallerAccess(arm.engine, (await tokenAuth(arm.engine, OWNER, { mayActFor: [`member:${OWNER}`] })).auth, [], 'http', [`member:${OWNER}`]),
            principal: { kind: 'legacy_token' as const, id: (await tokenAuth(arm.engine, OWNER, { mayActFor: [`member:${OWNER}`] })).principal.id } };
          if (over.restrictedNamespace) return { record: await remoteCallerAccess(arm.engine, (await tokenAuth(arm.engine, OWNER)).auth, []),
            principal: { kind: 'legacy_token' as const, id: (await tokenAuth(arm.engine, OWNER)).principal.id } };
          return { record: await remoteCallerAccess(arm.engine, await fencedOwnerClient(arm.engine, OWNER), []),
            principal: { kind: 'oauth_client' as const, id: 'client-fenced-owner' } };
        })();
        const outcome = await withCallerAccess(minted.record, () => visibilityOutcome(arm.engine, { ...over, principal: minted.principal } as Partial<WriteAuthority>));
        expect({ backend: arm.backend, outcome }).toEqual({ backend: arm.backend, outcome: 'page_not_found' });
      }
      expect(arms().length).toBeGreaterThan(0);
    }, 240_000);
  }
  test('and its relaxed-privacy shortcut is the owner speaking for itself alone (MF8: a demoted owner), on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend, true);
      const demoted = await tokenAuth(arm.engine, OWNER);
      await setOwner(arm.engine, OTHER); // the owner's credential survives; the owner does not
      const outcome = await withCallerAccess(await remoteCallerAccess(arm.engine, demoted.auth, []),
        () => visibilityOutcome(arm.engine, { principal: demoted.principal, excludePrivate: false }));
      expect({ backend: arm.backend, outcome }).toEqual({ backend: arm.backend, outcome: 'page_not_found' });
      // The still-owner member, opting out of private pages the same way, takes the shortcut.
      const owner = await tokenAuth(arm.engine, OTHER);
      const allowed = await withCallerAccess(await remoteCallerAccess(arm.engine, owner.auth, []),
        () => visibilityOutcome(arm.engine, { principal: owner.principal, excludePrivate: false }));
      expect({ backend: arm.backend, outcome: allowed }).toEqual({ backend: arm.backend, outcome: 'allowed' });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 240_000);

  test('and on a brain with no member-access restriction whose operator relaxed privacy, the shortcut refuses a demoted owner too (MF8), on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend, true, true);
      const demoted = await tokenAuth(arm.engine, OWNER);
      await setOwner(arm.engine, OTHER);
      const outcome = await withCallerAccess(await remoteCallerAccess(arm.engine, demoted.auth, []),
        () => visibilityOutcome(arm.engine, { principal: demoted.principal, excludePrivate: false }));
      expect({ backend: arm.backend, outcome }).toEqual({ backend: arm.backend, outcome: 'page_not_found' });
      // The still-owner member, writing the same way, takes the shortcut.
      const owner = await tokenAuth(arm.engine, OTHER);
      const allowed = await withCallerAccess(await remoteCallerAccess(arm.engine, owner.auth, []),
        () => visibilityOutcome(arm.engine, { principal: owner.principal, excludePrivate: false }));
      expect({ backend: arm.backend, outcome: allowed }).toEqual({ backend: arm.backend, outcome: 'allowed' });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 240_000);

  test('and still admits the live owner speaking for itself, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      const holder = await tokenAuth(arm.engine, OWNER);
      const record = await remoteCallerAccess(arm.engine, holder.auth, []);
      const outcome = await withCallerAccess(record, () => visibilityOutcome(arm.engine, { principal: holder.principal }));
      expect({ backend: arm.backend, outcome }).toEqual({ backend: arm.backend, outcome: 'allowed' });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 240_000);
});
