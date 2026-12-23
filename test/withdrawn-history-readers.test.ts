/**
 * Withdrawn facts read as history to the brain owner and the trusted local CLI only: recall's include_expired, the
 * whole-page reads, versions and recorded-time reads leave them out for every other caller, who still reads replaced
 * and plainly expired facts. A page such a caller saves back keeps the withdrawn row it did not see, as stored.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { bindCredential } from '../src/core/access/members.ts';
import type { AuthInfo, OperationContext } from '../src/core/ops/contract.ts';
import { enableBeliefLedger } from '../src/core/belief/coverage.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { operationsByName } from '../src/core/operations.ts';
import { checkEnforcedWrite, enforcedRead, ENFORCED_MEMBER_ENV } from '../src/cli/enforced-member.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { readsUnscopedOnPurpose } from './helpers/reads-unscoped.ts';
import { withEnv } from './helpers/with-env.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const OWNER = 'owner-example', STAFF = 'staff-example';
const READERS = ['staff', 'unbound'] as const, FULL = ['owner', 'local'] as const;
type Who = (typeof READERS)[number] | (typeof FULL)[number];
const PAGE = 'people/ada-example', UNFILED = 'people/no-page-example';
const GONE = 'Ada plays chess heronmark', UNFILED_GONE = 'No Page plays chess ibismark';
const OLD = 'Ada works at Acme Example egretmark', NEW = 'Ada works at Widget Example ternmark';
const LAPSED = 'Ada rents a desk plovermark';
const PRESENT = { heronmark: false, egretmark: true, ternmark: true };

for (const kind of testBackends()) {
  describe('withdrawn facts in history reads (' + kind + ')', () => {
    let engine: BrainEngine; let close: () => Promise<void>;
    const tokens: Record<string, string> = {};
    const provider = () => new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
    async function blocks(who: Who, op: string, params: Record<string, unknown>): Promise<string[]> {
      __resetPrivateVisibilityCacheForTests();
      const auth = who === 'local' ? null : await provider().verifyAccessToken(tokens[who]!) as unknown as AuthInfo;
      const out = await dispatchToolCall(engine, op, { ...params }, auth
        ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] } : { remote: false, sourceId: 'default' });
      const texts = out.content.map(c => String(c.text));
      if (out.isError) throw new Error(op + ' as ' + who + ': ' + texts.join('\n'));
      return texts;
    }
    const call = async (who: Who, op: string, params: Record<string, unknown>) => (await blocks(who, op, params)).join('\n');
    const page = async (who: Who, slug: string) => JSON.parse(await call(who, 'get_page', { slug, include_content: true })) as { content: string; revision: string };
    const rowsOf = async (slug: string) => (await page('local', slug)).content.split('\n').filter(l => /^\| \d+ \|/.test(l));
    const unwrap = (c: string) => c.includes('```text\n') ? c.slice(c.indexOf('```text\n') + 8, c.lastIndexOf('\n```')) : c;
    const idOf = async (fact: string) => Number((await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1 ORDER BY id DESC LIMIT 1', [fact]))[0]!.id);
    const remember = (fact: string, entity: string, extra: Record<string, unknown> = {}) =>
      call('local', 'remember', { fact, entity, provenance: 'chat', visibility: 'world', request_id: randomUUID(), ...extra });
    const forget = async (fact: string) => call('local', 'forget', { id: String(await idOf(fact)), request_id: randomUUID() });
    const recall = async (who: Who, params: Record<string, unknown>) =>
      (JSON.parse((await blocks(who, 'recall', { include_expired: true, limit: 100, ...params }))[0]!) as { facts: Array<{ fact: string }> }).facts.map(f => unwrap(f.fact));
    /** A page holding a live row, a row withdrawn after it and a live last row. */
    async function seedPage(slug: string, name: string) {
      await call('local', 'put_page', { slug, content: '---\ntype: person\ntitle: ' + name + '\nvalid_from: 2020-01-01\n---\n# ' + name + '\n\nProfile.\n\n## Notes\n\nSomething here.\n', request_id: randomUUID() });
      for (const f of [name + ' likes tea', name + ' plays go heronmark', name + ' likes jazz']) await remember(f, slug);
      await forget(name + ' plays go heronmark');
      expect((await rowsOf(slug)).filter(r => r.includes('heronmark'))).toEqual([expect.stringContaining('forgotten:')]);
    }

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await registerLocalWriter(engine, 'cli');
      await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1), ($2)', [OWNER, STAFF]);
      for (const [name, member] of [['staff', STAFF], ['owner', OWNER], ['unbound', null]] as const) {
        const token = await mintLegacyToken(engine, { name, scopes: ['read', 'write'], takesHolders: ['world'] });
        if (member) await bindCredential(engine, { kind: 'token', id: token.id }, { member }); else await readsUnscopedOnPurpose(engine, token.id);
        tokens[name] = token.token;
      }
      await setOwner(engine, OWNER);
      await enableBeliefLedger(engine, 'default');
      await call('local', 'put_page', { slug: PAGE, content: '---\ntype: person\ntitle: Ada Example\nvalid_from: 2020-01-01\n---\n# Ada Example\n\nProfile.\n', request_id: randomUUID() });
      for (const f of [GONE, OLD, LAPSED]) await remember(f, PAGE);
      await remember(UNFILED_GONE, UNFILED);
      await remember(NEW, PAGE, { replaces: String(await idOf(OLD)) });
      await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw("UPDATE facts SET valid_until = now() - interval '1 day' WHERE fact=$1", [LAPSED]), TEST_WRITE_ATTRIBUTION));
      await forget(GONE);
      await forget(UNFILED_GONE);
    }, 300_000);
    afterAll(async () => { await disposePersistenceConsumer(engine); await close(); }, 60_000);

    const RECALLS: Array<[Record<string, unknown>, string]> = [
      [{ entity: PAGE }, GONE], [{ entity: UNFILED }, UNFILED_GONE], [{}, GONE], [{}, UNFILED_GONE], [{ grep: 'chess' }, GONE], [{ since: '2000-01-01T00:00:00Z', include_undated: true }, GONE],
      [{ question: 'does Ada play chess' }, GONE], [{ question: 'does Ada play chess', entity: PAGE }, GONE],
    ];
    test('recall with include_expired leaves a withdrawn fact to the owner and the local CLI', async () => {
      for (const [params, gone] of RECALLS) {
        for (const who of READERS) expect({ who, params, shown: (await recall(who, params)).includes(gone) }).toEqual({ who, params, shown: false });
        for (const who of FULL) expect({ who, params, shown: (await recall(who, params)).includes(gone) }).toEqual({ who, params, shown: true });
      }
    }, 180_000);

    test('replaced and lapsed facts stay in every caller\'s history', async () => {
      for (const who of [...READERS, ...FULL]) {
        const shown = await recall(who, { entity: PAGE });
        for (const f of [OLD, NEW, LAPSED]) expect({ who, f, shown: shown.includes(f) }).toEqual({ who, f, shown: true });
        expect(await recall(who, { question: 'where does Ada work Example' })).toContain(OLD);
        expect(await call(who, 'recall', { entity: PAGE, supersessions: true })).toContain('egretmark');
      }
    }, 180_000);

    test('a replaced fact whose claim is withdrawn later leaves the history of other callers', async () => {
      const slug = 'people/cy-example', claim = 'Cy lives in Turin storkmark';
      await call('local', 'put_page', { slug, content: '---\ntype: person\ntitle: Cy Example\n---\n# Cy Example\n\nProfile.\n', request_id: randomUUID() });
      await remember(claim, slug);
      const first = await idOf(claim);
      await remember('Cy lives in Milan', slug, { replaces: String(first) });
      for (const who of READERS) expect(await recall(who, { entity: slug })).toContain(claim);
      await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw(
        "INSERT INTO fact_withdrawals(source_id,visibility,subject,fact_hash) VALUES ('default','world',$1,gbrain_fact_fingerprint($2))", [slug, claim]), TEST_WRITE_ATTRIBUTION));
      for (const who of READERS) {
        expect(await recall(who, { entity: slug })).not.toContain(claim);
        expect(await call(who, 'recall', { entity: slug, supersessions: true })).not.toContain('storkmark');
      }
      for (const who of FULL) expect(await recall(who, { entity: slug })).toContain(claim);
    }, 120_000);

    test('page, version and recorded-time reads leave a withdrawn row out, also from text recorded before the withdrawal', async () => {
      const at = new Date((await engine.executeRaw<{ t: string }>("SELECT (date_trunc('milliseconds', clock_timestamp()) + interval '1 millisecond')::text AS t"))[0]!.t).toISOString();
      const [before] = await engine.executeRaw<{ t: Date | string }>('SELECT min(withdrawn_at) - interval \'1 millisecond\' AS t FROM fact_withdrawals');
      await new Promise(resolve => setTimeout(resolve, 50));
      const early = new Date(before!.t).toISOString();
      const reads: Array<[string, Record<string, unknown>]> = [
        ['get_page', { slug: PAGE }], ['get_page', { slug: PAGE, include_content: true }], ['get_page', { slug: PAGE, body: 'full' }], ['get_page', { slug: PAGE, as_of: '2099-01-01' }],
        ['fetch', { id: PAGE }], ['get_versions', { slug: PAGE, include_body: true }], ['get_page', { slug: PAGE, known_as_of: at }], ['get_page', { slug: PAGE, known_as_of: early }],
        ['get_versions', { slug: PAGE, known_as_of: at, include_body: true }], ['get_versions', { slug: PAGE, known_as_of: at, diff: true }],
      ];
      for (const [op, params] of reads) {
        for (const who of READERS) {
          const out = await call(who, op, params);
          const seen = Object.fromEntries(Object.keys(PRESENT).map(m => [m, out.includes(m)]));
          expect({ who, op, params, ...seen }).toEqual({ who, op, params, ...PRESENT });
        }
        expect({ op, params, local: (await call('local', op, params)).includes('heronmark') }).toEqual({ op, params, local: true });
      }
      for (const [op, params] of reads.slice(0, 5)) expect({ op, params, owner: (await call('owner', op, params)).includes('heronmark') }).toEqual({ op, params, owner: true });
    }, 180_000);

    test('a page saved back by such a caller keeps the withdrawn row as stored, and the claim stays withdrawn', async () => {
      for (const who of READERS) {
        const slug = 'people/bo-' + who + '-example', name = 'Bo ' + who;
        await seedPage(slug, name);
        const stored = await rowsOf(slug);
        const cur = await page(who, slug);
        expect(cur.content).not.toContain('heronmark');
        await call(who, 'put_page', { slug, content: unwrap(cur.content).replace('Something here.', 'Something else.'), expected_revision: cur.revision, request_id: randomUUID() });
        expect((await page('local', slug)).content).toContain('Something else.');
        expect(await rowsOf(slug)).toEqual(stored);
        const next = await page(who, slug);
        const row2 = stored[0]!.replace('| 1 |', '| 2 |').replace('likes tea', 'likes rowing');
        await call(who, 'put_page', { slug, content: unwrap(next.content).replace(stored[0]!, stored[0]! + '\n' + row2), expected_revision: next.revision, request_id: randomUUID() });
        const after = await rowsOf(slug);
        expect(after).toEqual(expect.arrayContaining(stored));
        expect(after.filter(r => r.includes('likes rowing'))).toEqual([expect.stringMatching(/^\| 4 \|/)]);
        const edited = JSON.parse(await call(who, 'edit_page', { slug, expected_revision: (await page(who, slug)).revision, edits: [{ old_text: '## Notes', new_text: '## More notes' }], request_id: randomUUID() }));
        expect(JSON.stringify(edited)).not.toContain('heronmark');
        expect((await rowsOf(slug)).filter(r => r.includes('heronmark'))).toEqual(stored.filter(r => r.includes('heronmark')));
        expect(await recall('local', { entity: slug, include_expired: false })).not.toContain(name + ' plays go heronmark');
      }
    }, 240_000);

    test('the CLI bound to a member reads and saves pages as that member', async () => {
      const slug = 'people/di-example';
      await seedPage(slug, 'Di');
      const stored = await rowsOf(slug);
      const ctx = { engine, config: { engine: engine.kind, embedding_disabled: true }, sourceId: 'default', dryRun: false, remote: false, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
      await withEnv({ [ENFORCED_MEMBER_ENV]: STAFF }, async () => {
        __resetPrivateVisibilityCacheForTests();
        const history = await enforcedRead(engine, 'recall', 'recall', { entity: slug, include_expired: true }, { sourceId: 'default' });
        expect(JSON.stringify(history)).toContain('Di likes tea');
        expect(JSON.stringify(history)).not.toContain('heronmark');
        const read = await enforcedRead(engine, 'get', 'get_page', { slug, include_content: true }, { sourceId: 'default' }) as { content: string; revision: string };
        expect(read.content).not.toContain('heronmark');
        const params: Record<string, unknown> = { slug, content: unwrap(read.content).replace('Something here.', 'Something else.'), expected_revision: read.revision, request_id: randomUUID() };
        await checkEnforcedWrite(engine, 'put', 'put_page', params, 'default');
        await operationsByName.put_page!.handler(ctx, params);
      });
      expect((await page('local', slug)).content).toContain('Something else.');
      expect(await rowsOf(slug)).toEqual(stored);
    }, 180_000);
  });
}
