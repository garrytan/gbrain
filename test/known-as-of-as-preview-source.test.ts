/**
 * A recorded-time read (get_page with known_as_of) that names no source and arrives with no ambient source looks for
 * the one source whose ledger holds the page. When none does, a remote caller is refused `page_not_found`, but the
 * trusted local caller falls back to the `default` source. A local `--as <member>` preview runs with `remote` false, so
 * it took the local fallback, read a source the member's key never names, and answered with that source's refusal
 * instead of the member's `page_not_found`. Under --as the read is now refused as the member's key is refused.
 * Controls: the remote member (granted the page's source), a remote caller with no source grant, and the trusted local
 * caller, which still finds the page. The recorded-time ledger needs a git-backed source (helpers/belief-ledger.ts), so
 * this covers the PGLite and Postgres arms the shared TS runs on.
 */
import { expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo, OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { openAsPreview } from '../src/cli/as-preview.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { testBackends } from './helpers/test-backends.ts';
import { beliefBrain, beliefEngineCase, beliefPage } from './helpers/belief-ledger.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const HIDDEN = 'companies/as-source-private';
const PLAIN = 'companies/as-source-plain';
const ABSENT = 'companies/as-source-absent';
const pause = () => new Promise(resolve => setTimeout(resolve, 20));


for (const engineCase of testBackends().map(beliefEngineCase)) {
  test(`a --as preview of a known_as_of read with no source is refused as the member's key is (${engineCase.name})`, () => beliefBrain(async b => {
    const engine = b.engine as BrainEngine;
    for (const m of [OWNER, MEMBER]) await addMember(engine, m);
    await setOwner(engine, OWNER);
    __resetPrivateVisibilityCacheForTests();
    await b.put(HIDDEN, beliefPage({ title: 'Source private', type: 'company', prose: 'Private source only.', frontmatter: { visibility: 'private', readable_by: `[${OWNER}]` } }));
    await b.enable();
    await pause();
    const [row] = await engine.executeRaw<{ t: string }>(`SELECT date_trunc('milliseconds', clock_timestamp()) + interval '1 millisecond' AS t`);
    await pause();
    const RECORDED = new Date(row!.t).toISOString();
    const grant = async (name: string, sourceGrant?: string[]): Promise<AuthInfo> => {
      const minted = await mintLegacyToken(engine, { name, scopes: ['read'], ...(sourceGrant ? { sourceGrant } : {}), takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
      return { token: '', clientId: name, principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] }, sourceId: b.sourceId,
        ...(sourceGrant ? { allowedSources: sourceGrant, hasSourceGrant: true } : { hasSourceGrant: false }), scopes: ['read'], readsUnscoped: false,
        createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as AuthInfo;
    };
    const grantedLedger = await grant('r19-source-token', [b.sourceId]);
    const grantedDefault = await grant('r19-source-default-token', ['default']);
    const ungranted = await grant('r19-source-ungranted-token');
    const read = (slug: string) => ({ slug, known_as_of: RECORDED });
    const base = { engine, dryRun: false, config: { engine: engine.kind } as never, logger: { info() {}, warn() {}, error() {} } as never };
    const handler = operationsByName.get_page!.handler;
    // The handler is called directly with no ambient source: no `sourceId`, as a context the CLI could not resolve one for.
    const refusal = async (ctx: Partial<OperationContext>, slug: string): Promise<string> => {
      try { await handler({ ...base, ...ctx } as OperationContext, read(slug)); return 'ok'; } catch (e) { return String((e as { code?: unknown }).code ?? e); }
    };
    const remote = (auth: AuthInfo, slug: string) => refusal({ remote: true, transport: 'http', auth, takesHoldersAllowList: ['world'] }, slug);
    const local = (slug: string) => refusal({ remote: false }, slug);
    const as = async (slug: string) => {
      const preview = await openAsPreview(engine, MEMBER, 'get_page', true);
      const local: Partial<OperationContext> = { remote: false };
      return preview.run(() => refusal(preview.context(local), slug));
    };
    // A page the member can read, in the `default` source, that no ledger has recorded.
    await engine.putPage(PLAIN, { type: 'company', title: 'Plain source page', compiled_truth: 'Readable.', timeline: '' }, { sourceId: 'default' });
    // Nothing names a source for the ungranted caller or the preview, so neither is sent to `default`: both are refused as a missing page.
    for (const slug of [HIDDEN, ABSENT, PLAIN]) {
      expect({ slug, ungranted: await remote(ungranted, slug), as: await as(slug) }).toEqual({ slug, ungranted: 'page_not_found', as: 'page_not_found' });
    }
    // A member's key granted one source names it, so it reads that source's ledger: a missing page for the private one, and
    // the ledger's own refusal for a readable page no ledger has recorded.
    expect(await remote(grantedLedger, HIDDEN)).toBe('page_not_found');
    expect(await remote(grantedDefault, PLAIN)).toBe('coverage_from');
    // The trusted local caller finds the private page's source, and falls back to `default` (the ledger's refusal there) for the rest.
    expect(await local(HIDDEN)).toBe('ok');
    expect({ plain: await local(PLAIN), absent: await local(ABSENT) }).toEqual({ plain: 'coverage_from', absent: 'coverage_from' });
  }, { databaseUrl: engineCase.databaseUrl }));
}
