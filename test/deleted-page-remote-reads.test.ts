/**
 * What a remote caller can still get from a deleted page that stays stored, and what delete_page tells it.
 *
 * 1. Protects: `include_deleted` and a read as of an earlier time answer for `purge.retention_hours` after a deletion and
 *    then as if the page did not exist, while the owner's machine still reads it; an open loop of a deleted page is listed to
 *    no remote caller and comes back with a restore; a new page saved under a deleted page's name starts without its takes,
 *    and restoring that version brings them back; delete_page says how many pages were made from it, names only those the
 *    caller can read, and prints the purge command.
 * 2. Fails when: a member reads the deleted page past the window, the loop, or an old take under the new page, or the
 *    answer of delete_page counts or names a page the caller can't read.
 * 3. Real seams: tokens through MCP dispatch and delete_page on PGLite and Postgres.
 */
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { bindCredential } from '../src/core/access/members.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { recordDerivationInputs } from '../src/core/facts/derivation-inputs.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { operations } from '../src/core/operations.ts';
import type { AuthInfo, OperationContext } from '../src/core/ops/contract.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { age, raw, unmanagedWhile } from './helpers/concept-rebuild-9653.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const PLAN = 'notes/plan';
type Brain = { engine: BrainEngine; ctx: OperationContext; root: string };
const note = (title: string, body: string, visibility = 'world') => `---\ntitle: ${title}\ntype: note\nvisibility: ${visibility}\n---\n${body}`;
const setup = ({ root }: { root: string }) => {
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'pipe' });
  git('init', '-q', '-b', 'main'); git('commit', '-q', '--allow-empty', '-m', 'start');
};
const revisionOf = async (engine: BrainEngine, slug: string) => (await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true }))?.revision;
async function call({ engine, ctx }: Brain, name: string, params: Record<string, unknown> & { slug: string }): Promise<Record<string, any>> {
  const op = operations.find(entry => entry.name === name)!, revision = 'expected_revision' in op.params ? await revisionOf(engine, params.slug) : undefined;
  return await op.handler({ ...ctx, viaSubagent: false } as OperationContext, { ...('request_id' in op.params ? { request_id: randomUUID() } : {}), ...(revision ? { expected_revision: revision } : {}), ...params }) as Record<string, any>;
}
/** A member's token, and what it gets from one tool. */
async function member(engine: BrainEngine, scopes: string[]) {
  const token = await unmanagedWhile(engine, true, async () => {
    await engine.executeRaw("INSERT INTO access_members (id) VALUES ('bob-example') ON CONFLICT DO NOTHING");
    const minted = await mintLegacyToken(engine, { name: `bob-${randomUUID()}`, scopes, takesHolders: ['world'], sourceGrant: ['default'] });
    await bindCredential(engine, { kind: 'token', id: minted.id }, { member: 'bob-example' });
    return minted.token;
  });
  const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
  const auth = await provider.verifyAccessToken(token) as unknown as AuthInfo;
  return async (tool: string, params: Record<string, unknown>) => {
    __resetPrivateVisibilityCacheForTests();
    const out = await dispatchToolCall(engine, tool, params, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] });
    return out.content.map(part => part.text).join(' ');
  };
}

for (const backend of testBackends()) {
  const options = { databaseUrl: backend === 'postgres' ? requirePostgresTestDatabase() : undefined, setup };

  test(`${backend}: a remote read of a deleted page ends with the window; the owner's does not`, async () => {
    await managedBrain(async brain => {
      const { engine } = brain, ask = await member(engine, ['read']);
      await call(brain, 'put_page', { slug: PLAN, content: note('Plan', 'canaryplan text') });
      const saved = new Date(Date.now() + 1_000).toISOString();
      await new Promise(done => setTimeout(done, 1_200));
      await call(brain, 'delete_page', { slug: PLAN });
      const reads: Array<[string, Record<string, unknown>]> = [['get_page', { slug: PLAN, include_deleted: true }], ['get_page', { slug: PLAN, include_deleted: true, known_as_of: saved }],
        ['get_versions', { slug: PLAN, known_as_of: saved, include_body: true }], ['list_pages', { include_deleted: true }]];
      const sees = async () => Promise.all(reads.map(async ([tool, params]) => { const text = await ask(tool, params); return text.includes('canaryplan') || (tool === 'list_pages' && text.includes(`"${PLAN}"`)); }));
      await age(engine, PLAN, 71);
      expect((await sees())[0]).toBe(true);
      expect((await sees())[3]).toBe(true);
      await age(engine, PLAN, 73);
      expect(await sees()).toEqual([false, false, false, false]);
      expect(await ask('get_page', { slug: PLAN })).not.toContain('include_deleted');
      expect(await ask('get_page', { slug: PLAN, include_deleted: true })).toBe((await ask('get_page', { slug: 'notes/never', include_deleted: true })).replaceAll('notes/never', PLAN));
      await raw(engine, "INSERT INTO config (key, value) VALUES ('purge.retention_hours', '200') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value");
      expect((await sees())[0]).toBe(true);
      expect((await call(brain, 'get_page', { slug: PLAN, include_deleted: true })).compiled_truth).toContain('canaryplan');
    }, options);
  }, 240_000);

  test(`${backend}: an open loop of a deleted page is listed to no remote caller until the page is restored`, async () => {
    await managedBrain(async brain => {
      const { engine } = brain, ask = await member(engine, ['read']);
      await call(brain, 'put_page', { slug: PLAN, content: note('Plan', 'The plan.') });
      await call(brain, 'put_page', { slug: 'notes/other', content: note('Other', 'Another note.') });
      await raw(engine, `INSERT INTO open_loops (source_id, dedup_key, loop_type, summary, detector, page_slug) VALUES ('default', 'k1', 'commitment_owed_by_me', 'canaryloop', 'manual', $1), ('default', 'k2', 'commitment_owed_by_me', 'canaryother', 'manual', 'notes/other')`, [PLAN]);
      const loops = async () => { const text = await ask('open_loops', {}); return [text.includes('canaryloop'), text.includes('canaryother')]; };
      expect(await loops()).toEqual([true, true]);
      await call(brain, 'delete_page', { slug: PLAN });
      expect(await loops()).toEqual([false, true]);
      await call(brain, 'restore_page', { slug: PLAN });
      expect(await loops()).toEqual([true, true]);
    }, options);
  }, 240_000);

  test(`${backend}: a new page under a deleted page's name starts without its takes, and the old version brings them back`, async () => {
    await managedBrain(async brain => {
      const { engine } = brain, ask = await member(engine, ['read']);
      await call(brain, 'put_page', { slug: PLAN, content: note('Plan', 'The old plan.') });
      await call(brain, 'takes_add', { slug: PLAN, claim: 'canarytake claim', kind: 'take', holder: 'world' });
      await settleManagedGitEffects(engine);
      const takes = async () => (await ask('takes_list', { page_slug: PLAN })).includes('canarytake');
      expect(await takes()).toBe(true);
      await call(brain, 'delete_page', { slug: PLAN });
      const [version] = await engine.executeRaw<{ id: number }>('SELECT v.id FROM page_versions v JOIN pages p ON p.id = v.page_id WHERE p.slug = $1 ORDER BY v.id DESC LIMIT 1', [PLAN]);
      await call(brain, 'put_page', { slug: PLAN, content: note('Plan', 'A new plan.') });
      expect(await takes()).toBe(false);
      expect((await engine.getPage(PLAN, { sourceId: 'default' }))!.compiled_truth).not.toContain('canarytake');
      await call(brain, 'takes_add', { slug: PLAN, claim: 'new claim', kind: 'take', holder: 'world' });
      expect(await ask('takes_list', { page_slug: PLAN })).toContain('new claim');
      expect(await takes()).toBe(false);
      await settleManagedGitEffects(engine);
      await call(brain, 'revert_version', { slug: PLAN, version_id: Number(version!.id) });
      expect(await takes()).toBe(true);
    }, options);
  }, 240_000);

  test(`${backend}: delete_page says what was made from the page, to each caller only what it can read`, async () => {
    await managedBrain(async brain => {
      const { engine, ctx } = brain, ask = await member(engine, ['read', 'write']);
      for (const slug of [PLAN, 'notes/second']) await call(brain, 'put_page', { slug, content: note('Plan', `The plan ${slug}.`) });
      await call(brain, 'put_page', { slug: 'reports/open', content: note('Open', 'An open report.') });
      await call(brain, 'put_page', { slug: 'reports/closed', content: note('Closed', 'A closed report.', 'private') });
      const id = async (slug: string) => Number((await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [slug]))[0]!.id);
      for (const made of ['reports/open', 'reports/closed']) await unmanagedWhile(engine, true, async () => recordDerivationInputs(engine, { table: 'pages', id: await id(made), sourceId: 'default' },
        [{ table: 'pages', id: await id(PLAN) }, { table: 'pages', id: await id('notes/second') }]));
      const mine = await call(brain, 'delete_page', { slug: PLAN });
      expect(mine.made_from_it).toEqual({ count: 2, pages: ['reports/closed', 'reports/open'], note: 'Pages gbrain made from it stay until you delete it for good.', delete_for_good: `gbrain delete ${PLAN} --purge --source-id default --expected-revision ${await revisionOf(engine, PLAN)}` });
      const theirs = await ask('delete_page', { slug: 'notes/second', request_id: randomUUID(), expected_revision: await revisionOf(engine, 'notes/second') });
      expect(JSON.parse(theirs).made_from_it).toMatchObject({ count: 1, pages: ['reports/open'] });
      expect(theirs).not.toContain('closed');
      const purged = await call({ ...brain, ctx }, 'delete_page', { slug: PLAN, purge: true });
      expect(purged.status).toBe('purged');
      expect(purged.made_from_it).toEqual({ count: 2, pages: ['reports/closed', 'reports/open'], note: 'The pages gbrain made from it are hidden. Events copied to other pages and pages that name it as their source stay.' });
      expect(await engine.getPage('reports/open', { sourceId: 'default' })).toBeNull();
    }, options);
  }, 240_000);

  test(`${backend}: past the window a member saves a new page under the deleted name without a revision, and does not get the old text`, async () => {
    await managedBrain(async brain => {
      const { engine } = brain, ask = await member(engine, ['read', 'write']);
      await call(brain, 'put_page', { slug: PLAN, content: note('Plan', 'canaryplan text') });
      await call(brain, 'delete_page', { slug: PLAN });
      const save = () => ask('put_page', { slug: PLAN, request_id: randomUUID(), content: '---\ntitle: New plan\ntype: note\n---\nA new plan.' });
      await age(engine, PLAN, 10);
      expect(await save()).toContain('revision_required');
      await age(engine, PLAN, 100);
      expect(await save()).toContain('created_or_updated');
      const read = await ask('get_page', { slug: PLAN });
      expect(read).toContain('A new plan.');
      expect(read).not.toContain('canaryplan');
      expect((await engine.executeRaw("SELECT 1 FROM page_versions v JOIN pages p ON p.id = v.page_id WHERE p.slug = $1 AND v.compiled_truth LIKE '%canaryplan%'", [PLAN])).length).toBeGreaterThan(0);
    }, options);
  }, 240_000);
}
