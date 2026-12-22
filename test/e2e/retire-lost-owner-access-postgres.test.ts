/**
 * #12976: what a moved brain may do with the writes other people left waiting for the lost machine. Each waiting write is
 * held to what its own writer may do now (its token, its member, the page's readers), and the list of waiting writes never
 * shows a text to an installation, or keep one for a writer, that may not read it. Tokens are verified and dispatched the
 * way `serve --http` does it, on both engines.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { bindCredential, disableMember } from '../../src/core/access/members.ts';
import { GBrainOAuthProvider } from '../../src/core/oauth-provider.ts';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import { runPersistenceAdministration } from '../../src/core/persistence/administration.ts';
import { writerAdminState } from '../../src/core/persistence/admin-intent.ts';
import { deactivatePersistence } from '../../src/core/persistence/deactivation.ts';
import { registerLocalWriter } from '../../src/core/persistence/identity.ts';
import { claimWorktree } from '../../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { activateSharedSkillPersistence } from '../../src/core/persistence/skill-activation.ts';
import { resolveRepairScope, type RepairResult } from '../../src/core/repair/core.ts';
import { repairRunner } from '../../src/core/repair/registry.ts';
import { __resetPrivateVisibilityCacheForTests } from '../../src/core/search/private-visibility.ts';
import { sqlQueryForEngine } from '../../src/core/sql-query.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { movedBrainEngine } from '../helpers/moved-brain.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';

const logger = { info() {}, warn() {}, error() {} };
const page = (title: string, body: string, extra = '') => `---\ntitle: ${title}\ntype: note\n${extra}---\n\n${body}\n`;
const FOR_ALICE = 'readable_by: [alice-example]\n';

for (const backend of testBackends()) describe(`#12976 other people's waiting writes after a move (${backend})`, () => {
  let engine: BrainEngine, close: () => Promise<void>, oldHome: string, newHome: string, root: string;
  const tokens: Record<string, { id: string; token: string }> = {};
  const dirs: string[] = [];
  const temp = (name: string) => { const dir = mkdtempSync(join(tmpdir(), `gb-access-${name}-`)); dirs.push(dir); return dir; };
  const on = <T>(home: string, fn: () => Promise<T>) => withEnv({ GBRAIN_HOME: home, GBRAIN_ACCEPT_PENDING: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, fn);

  async function call(who: string | null, op: string, params: Record<string, unknown>, writeWaitMs = 8000) {
    const auth = who === null ? undefined : await new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) })
      .verifyAccessToken(tokens[who].token) as unknown as AuthInfo;
    const out = await dispatchToolCall(engine, op, params, { remote: who !== null, ...(auth ? { transport: 'http', auth, takesHoldersAllowList: ['world'] } : {}), sourceId: 'default', writeWaitMs } as never);
    const text = out.content.map(part => part.text).join('\n');
    return { isError: out.isError === true, text, code: (() => { try { return JSON.parse(text).code; } catch { return undefined; } })() };
  }
  const ok = async (who: string | null, op: string, params: Record<string, unknown>) => {
    const out = await call(who, op, params);
    expect({ op, isError: out.isError, text: out.isError ? out.text : '' }).toEqual({ op, isError: false, text: '' });
    return out;
  };
  const queue = async (who: string, op: string, params: Record<string, unknown>) => {
    await call(who, op, { ...params, request_id: randomUUID() }, 0);
    expect(await engine.executeRaw("SELECT operation FROM persistence_requests WHERE slug=$1 AND state='queued' AND principal_id=$2 AND operation=$3", [params.slug, tokens[who].id, op])).toHaveLength(1);
  };
  const revision = async (slug: string) => (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
  const mint = async (name: string, member?: string) => {
    const minted = await mintLegacyToken(engine, { name, scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: ['default'] } as never);
    tokens[name] = { id: minted.id, token: minted.token };
    if (member) await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
  };
  async function repair(apply?: RepairResult): Promise<RepairResult> {
    return (await repairRunner(engine, { apply: !!apply, logger })).run('failed-writes', await resolveRepairScope(engine, 'default'),
      { explicit: true, sourceFlag: 'default', ...(apply ? { expect: apply.preview_hash } : {}) });
  }
  const byWrite = (result: RepairResult) => Object.fromEntries((result.listing ?? []).map(entry => [entry.item.split(' ').slice(0, 2).join(' ').split(':').slice(1).join(':'), entry.class]));

  /** Retires the old machine from the new one, which then owns the checkout. */
  async function takeOver() {
    await engine.executeRaw("UPDATE persistence_consumers SET renewed_at=now()-interval '1 day'");
    await deactivatePersistence(engine, { retireLostOwner: { copiedIdentity: false } });
    if (backend === 'postgres') await runPersistenceAdministration(engine, 'writer_claim' as never,
      { source_id: 'default', path: root, admin_intent: 'writer_claim', expected_state: await writerAdminState(engine) });
  }

  beforeEach(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase()));
    else { const opened = await movedBrainEngine(); engine = opened; close = () => opened.disconnect(); }
    __resetPrivateVisibilityCacheForTests();
    oldHome = temp('old'); newHome = temp('new'); root = temp('root');
    await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
    for (const id of ['alice-example', 'bob-example', 'carol-example']) await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1)', [id]);
    await mint('alice', 'alice-example'); await mint('bob', 'bob-example'); await mint('carol', 'carol-example'); await mint('leaver'); await mint('reader');
    await on(oldHome, async () => {
      await claimWorktree(engine, 'default', root);
      await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
      await ok(null, 'put_page', { slug: 'notes/plan', content: page('Plan', 'First plan.', FOR_ALICE) });
      await ok(null, 'put_page', { slug: 'notes/open', content: page('Open', 'Open to the team.') });
      await disposePersistenceConsumer(engine);
    });
  }, 120_000);
  afterEach(async () => { await disposePersistenceConsumer(engine); await close(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  test('each waiting write is resubmitted only as far as its own writer may write now', () => on(newHome, async () => {
    await registerLocalWriter(engine, 'cli');
    await queue('alice', 'put_page', { slug: 'notes/plan', content: page('Plan', 'canaryplan second plan.', FOR_ALICE), expected_revision: await revision('notes/plan') });
    await queue('bob', 'put_page', { slug: 'notes/bob', content: page('Bob', 'canarybob note.') });
    await queue('bob', 'put_page', { slug: 'notes/open', content: page('Open', 'canaryopen rewrite.'), expected_revision: await revision('notes/open') });
    await queue('carol', 'put_page', { slug: 'notes/carol', content: page('Carol', 'canarycarol note.') });
    await queue('leaver', 'put_page', { slug: 'notes/left', content: page('Left', 'canaryleft note.') });
    await queue('leaver', 'put_page', { slug: 'notes/left-later', content: page('Later', 'canarylater note.') });
    await queue('reader', 'put_page', { slug: 'notes/reader', content: page('Reader', 'canaryreader note.') });
    // A page its writer cannot read is refused before anything waits.
    expect((await call('bob', 'put_page', { slug: 'notes/plan', content: page('Plan', 'Bob was here.'), expected_revision: await revision('notes/plan') }, 0)).code).toBe('page_not_found');

    await takeOver();
    await ok(null, 'put_page', { slug: 'notes/open', content: page('Open', 'Now only for Alice.', FOR_ALICE), expected_revision: await revision('notes/open') });
    await disableMember(engine, 'carol-example');
    await engine.executeRaw("UPDATE access_tokens SET scopes=ARRAY['read'] WHERE id=$1::uuid", [tokens.reader.id]);
    const early = await repair();
    expect(byWrite(early)).toEqual({ 'notes/plan put_page': 'replay', 'notes/bob put_page': 'replay', 'notes/open put_page': 'no_access', 'notes/carol put_page': 'no_access',
      'notes/left put_page': 'replay', 'notes/left-later put_page': 'replay', 'notes/reader put_page': 'no_access' });
    expect(JSON.stringify(early)).not.toMatch(/canary(open|carol|reader)/);

    // The token goes between the preview and the apply: the approved set still writes nothing for it.
    await engine.executeRaw('UPDATE access_tokens SET revoked_at=now() WHERE id=$1::uuid', [tokens.leaver.id]);
    expect((await repair(early)).outcomes).toEqual({ replayed: 2, authority_revoked: 2 });
    const late = await repair();
    expect(byWrite(late)).toMatchObject({ 'notes/left put_page': 'no_access', 'notes/left-later put_page': 'no_access' });
    expect(late.affected).toBe(0);
    expect(JSON.stringify(late)).not.toMatch(/canary(open|carol|reader|left|later)/);

    // What landed is each writer's own write, once, and the page kept its readers.
    expect(await engine.executeRaw(`SELECT slug, principal_id FROM persistence_requests WHERE state='committed' AND intent->>'content' LIKE '%canary%' ORDER BY slug`))
      .toEqual([{ slug: 'notes/bob', principal_id: tokens.bob.id }, { slug: 'notes/plan', principal_id: tokens.alice.id }]);
    expect(await engine.executeRaw("SELECT slug FROM pages WHERE deleted_at IS NULL AND compiled_truth LIKE '%canary%' ORDER BY slug")).toEqual([{ slug: 'notes/bob' }, { slug: 'notes/plan' }]);
    expect((await ok('alice', 'get_page', { slug: 'notes/plan' })).text).toContain('canaryplan');
    expect(await call('bob', 'get_page', { slug: 'notes/plan' })).toMatchObject({ code: 'page_not_found', text: expect.not.stringContaining('canary') });
  }), 240_000);

  test('a private page\'s waiting text is listed for the owner and withheld from a limited installation', () => on(newHome, async () => {
    const own = (await registerLocalWriter(engine, 'cli')).id;
    await queue('alice', 'edit_page', { slug: 'notes/plan', expected_revision: await revision('notes/plan'), edits: [{ old_text: 'First plan.', new_text: 'canaryedit plan.' }] });
    await takeOver();
    const owner = await repair();
    expect(byWrite(owner)).toEqual({ 'notes/plan edit_page': 'review' });
    expect(owner.affected).toBe(0);
    expect(JSON.stringify(owner.listing)).toContain('canaryedit');
    await engine.executeRaw(`UPDATE persistence_local_writers SET grant_ceiling=jsonb_set(grant_ceiling,'{slugPrefixes}','["team/"]') WHERE id=$1::uuid`, [own]);
    const limited = await repair();
    expect(JSON.stringify(limited)).not.toContain('canaryedit');
    expect(limited.listing).toMatchObject([{ class: 'review', write: { withheld: expect.any(String) } }]);
    await engine.executeRaw(`UPDATE persistence_local_writers SET grant_ceiling=jsonb_set(grant_ceiling,'{slugPrefixes}','null') WHERE id=$1::uuid`, [own]);
    // Once the page is no longer the writer's to read, its text is hidden from every list.
    await ok(null, 'put_page', { slug: 'notes/plan', content: page('Plan', 'Owner plan.', 'readable_by: [bob-example]\n'), expected_revision: await revision('notes/plan') });
    const after = await repair();
    expect(byWrite(after)).toEqual({ 'notes/plan edit_page': 'no_access' });
    expect(JSON.stringify(after)).not.toContain('canaryedit');
  }), 240_000);
});
