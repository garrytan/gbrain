/**
 * #12976: what a moved brain may do with the writes other people left waiting for the lost machine. Each waiting write is
 * held to what its own writer may do now (its token, its member, the page's readers), and the list of waiting writes never
 * shows a text to an installation, or keep one for a writer, that may not read it. Tokens are verified and dispatched the
 * way `serve --http` does it, on both engines.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { bindCredential, disableMember } from '../../src/core/access/members.ts';
import { GBrainOAuthProvider } from '../../src/core/oauth-provider.ts';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import { deactivatePersistence } from '../../src/core/persistence/deactivation.ts';
import { localHostId, registerLocalWriter } from '../../src/core/persistence/identity.ts';
import { completeWrite } from '../../src/core/persistence/journal.ts';
import type { WriteRequest } from '../../src/core/persistence/model.ts';
import { claimWorktree } from '../../src/core/persistence/ownership.ts';
import { declarePersistenceProtocol } from '../../src/core/persistence/protocol.ts';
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

  /** Retires the old machine from the new one. Postgres refuses that, so there its writes end as on a retired PGLite brain that later graduated. */
  async function takeOver() {
    if (backend === 'pglite') { await deactivatePersistence(engine, { retireLostOwner: { copiedIdentity: false } }); return; }
    await engine.transaction(async tx => {
      await declarePersistenceProtocol(tx);
      for (const row of await tx.executeRaw<WriteRequest>("SELECT * FROM persistence_requests WHERE state='queued' ORDER BY sequence FOR UPDATE"))
        await completeWrite(tx, row, 'failed', {}, { code: 'owner_retired', message: 'Retired.', detail: { origin: 'owner_retired', half_finished: false } });
      await tx.executeRaw('UPDATE persistence_worktrees SET owner_host_id=$1::uuid', [localHostId()]);
      await tx.executeRaw('UPDATE persistence_host_bindings SET host_id=$1::uuid', [localHostId()]);
    });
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
    for (const hidden of ['canaryedit', 'notes/plan']) expect(JSON.stringify(limited)).not.toContain(hidden);
    expect(limited).toMatchObject({ listing: [], residuals: { withheld: 1 } });
    await engine.executeRaw(`UPDATE persistence_local_writers SET grant_ceiling=jsonb_set(grant_ceiling,'{slugPrefixes}','null') WHERE id=$1::uuid`, [own]);
    // Once the page is no longer the writer's to read, its text is hidden from every list.
    await ok(null, 'put_page', { slug: 'notes/plan', content: page('Plan', 'Owner plan.', 'readable_by: [bob-example]\n'), expected_revision: await revision('notes/plan') });
    const after = await repair();
    expect(byWrite(after)).toEqual({ 'notes/plan edit_page': 'no_access' });
    expect(JSON.stringify(after)).not.toContain('canaryedit');
  }), 240_000);

  /** Uploads `text` in parts and commits it while nothing publishes, so its write waits with the text only in the upload. */
  async function queueUpload(who: string, slug: string, mode: 'create' | 'append', text: string): Promise<string> {
    const sha = (part: string) => createHash('sha256').update(part).digest('hex');
    const begun = await ok(who, 'begin_page_upload', { slug, mode, total_bytes: Buffer.byteLength(text), sha256: sha(text), request_id: randomUUID() });
    const upload_id = JSON.parse(begun.text).upload_id as string;
    const size = Math.min(1_000_000, Math.ceil(text.length / 2));
    for (const [part, slice] of Array.from({ length: Math.ceil(text.length / size) }, (_, i) => text.slice(i * size, (i + 1) * size)).entries()) await ok(who, 'upload_page_part', { upload_id, part, text: slice, part_sha256: sha(slice) });
    await call(who, 'commit_page_upload', { upload_id }, 0);
    expect(await engine.executeRaw("SELECT intent ? 'body_ref' AS ref FROM persistence_requests WHERE slug=$1 AND state='queued'", [slug])).toEqual([{ ref: true }]);
    return upload_id;
  }

  if (backend === 'pglite') test('a waiting upload keeps its text through the retirement, after its parts are gone', () => on(newHome, async () => {
    await registerLocalWriter(engine, 'cli');
    const uploaded = page('Upload', `canaryupload ${'word '.repeat(4000)}end.`);
    const created = await queueUpload('alice', 'notes/upload', 'create', uploaded);
    await queueUpload('alice', 'notes/open', 'append', 'canaryappend text.');
    const reserved = async () => (await engine.executeRaw<{ total: string; brain: string; people: string; texts: string }>(`SELECT ((SELECT sum(terminal_reservation) FROM persistence_requests)+(SELECT COALESCE(sum(terminal_bytes),0) FROM persistence_topology_changes))::text AS total, (SELECT terminal_bytes FROM persistence_counters WHERE key='brain')::text AS brain,
      (SELECT sum(terminal_bytes) FROM persistence_counters WHERE key LIKE 'principal:%')::text AS people, (SELECT min(terminal_reservation-octet_length(intent::text)) FROM persistence_requests WHERE slug IN ('notes/upload','notes/open'))::text AS texts`))[0];
    await takeOver();
    // The kept texts are counted: the totals agree with the requests, and each request reserves at least its text.
    const counted = await reserved();
    expect([counted.brain, counted.people, Number(counted.texts) >= 0]).toEqual([counted.total, counted.total, true]);
    // The caller asks again, every upload deadline passes and the sweep runs.
    await call('alice', 'commit_page_upload', { upload_id: created }, 0);
    await engine.executeRaw("UPDATE page_body_stagings SET hard_expires_at=now()-interval '3 days', idle_expires_at=now()-interval '3 days', updated_at=now()-interval '3 days'");
    await engine.sweepSegments({ expireStagings: true });
    expect(await engine.executeRaw('SELECT 1 FROM page_body_staging_parts')).toEqual([]);

    const listed = await repair();
    expect(byWrite(listed)).toEqual({ 'notes/upload put_page': 'replay', 'notes/open append_page': 'review' });
    expect(JSON.stringify(listed.listing)).toContain('canaryappend text.');
    expect((await repair(listed)).outcomes).toEqual({ replayed: 1 });
    expect((await ok('alice', 'get_page', { slug: 'notes/upload' })).text).toContain('canaryupload');
    const [{ body }] = await engine.executeRaw<{ body: string }>("SELECT compiled_truth AS body FROM pages WHERE slug='notes/upload'");
    expect(body.trim()).toBe(uploaded.split('---\n').at(-1)!.trim());
  }), 240_000);

  if (backend === 'pglite') test('an upload over 24 MiB does not hold the retirement up: its text is saved to a file and it is listed for review', () => on(newHome, async () => {
    await registerLocalWriter(engine, 'cli');
    await engine.setConfig('write_gate.agent_mode', 'off');
    const uploaded = page('Large', `canarylarge ${'word '.repeat(5 * 1024 ** 2)}end.`);
    await queueUpload('alice', 'notes/large', 'create', uploaded);
    const preview = await deactivatePersistence(engine, { dryRun: true, retireLostOwner: { copiedIdentity: false } });
    expect(preview.blockers).toEqual([]);
    expect(preview.retirement!.large_uploads).toEqual([expect.stringContaining('default:notes/large (request ')]);
    await takeOver();
    const listed = await repair();
    expect(byWrite(listed)).toEqual({ 'notes/large put_page': 'review' });
    const { upload_copy } = listed.listing![0].write as unknown as { upload_copy: string };
    expect(readFileSync(upload_copy, 'utf8') === uploaded).toBe(true);
    expect(statSync(upload_copy).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(listed).length).toBeLessThan(10_000);
  }), 240_000);

  test('an added text, a take and a capture, whose own kind is not GBrain\'s, are listed with what they say', () => on(newHome, async () => {
    await registerLocalWriter(engine, 'cli');
    await queue('bob', 'append_page', { slug: 'notes/open', text: 'canaryappended text.' });
    await queue('bob', 'takes_add', { slug: 'notes/open', claim: 'canarytake holds.', kind: 'take', holder: 'world' });
    await queue('bob', 'capture', { slug: 'inbox/note', content: 'canarycapture note.', kind: 'managed_note' });
    await takeOver();
    const listed = await repair();
    expect(byWrite(listed)).toEqual({ 'notes/open append_page': 'review', 'notes/open takes_add': 'review', 'inbox/note capture': 'review' });
    for (const text of ['canaryappended', 'canarytake', 'canarycapture']) expect(JSON.stringify(listed.listing)).toContain(text);
  }), 240_000);

  if (backend === 'pglite') test('Git commits the lost owner had turned off stay off in a copied checkout, and a save it had already committed is not made again', () => on(newHome, async () => {
    await registerLocalWriter(engine, 'cli');
    const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    git('init', '-q');
    git('add', 'notes');
    git('commit', '-qm', 'start');
    mkdirSync(join(root, '.git', 'hooks'), { recursive: true });
    writeFileSync(join(root, '.git', 'hooks', 'post-commit'), '#!/bin/sh\n# gbrain brain-durability post-commit hook (v0.42.44+)\nexit 0\n');
    await engine.executeRaw("UPDATE persistence_host_bindings SET git_durability='disabled'");
    await queue('bob', 'put_page', { slug: 'notes/landed', content: page('Landed', 'canarylanded note.') });
    await engine.transaction(async tx => {
      await declarePersistenceProtocol(tx);
      await tx.executeRaw(`UPDATE persistence_requests SET outcome='{"persistence":{"git_state":"committed","git_commit":"abc123","landed_before_row":true}}' WHERE slug='notes/landed'`);
    });
    await takeOver();
    await ok(null, 'put_page', { slug: 'notes/after', content: page('After', 'After the move.') });
    await disposePersistenceConsumer(engine);
    expect(git('log', '--format=%s')).toBe('start');
    expect(await engine.executeRaw('SELECT git_durability FROM persistence_host_bindings')).toEqual([{ git_durability: 'disabled' }]);
    const listed = await repair();
    expect(byWrite(listed)).toEqual({ 'notes/landed put_page': 'review' });
    expect(listed.listing![0].write).toMatchObject({ content: { content: expect.stringContaining('canarylanded') }, git: { git_commit: 'abc123' } });
  }), 240_000);

  test('a source removed and added again shows a writer\'s old text only while that writer still has access', () => on(newHome, async () => {
    await registerLocalWriter(engine, 'cli');
    for (const who of ['bob', 'carol']) {
      await queue(who, 'edit_page', { slug: 'notes/open', expected_revision: await revision('notes/open'), edits: [{ old_text: 'Open to', new_text: `canary${who} to` }] });
      await queue(who, 'put_page', { slug: `notes/${who}`, content: page(who, `canarynew${who} note.`) });
    }
    await takeOver();
    await engine.transaction(async tx => {
      await tx.executeRaw("SELECT set_config('gbrain.topology_change','on',true)");
      await tx.executeRaw('DELETE FROM page_write_guards');
      await tx.executeRaw("UPDATE sources SET incarnation=gen_random_uuid() WHERE id='default'");
    });
    await disableMember(engine, 'carol-example');
    const listed = await repair();
    expect(listed.listing!.map(entry => `${entry.item.split(' ').slice(0, 2).join(' ')} ${entry.class}`)).toEqual([
      'default:notes/open edit_page review', 'default:notes/bob put_page review', 'default:notes/open edit_page no_access', 'default:notes/carol put_page no_access']);
    expect(listed.affected).toBe(0);
    expect(JSON.stringify(listed.listing)).toContain('canarybob to');
    expect(JSON.stringify(listed.listing)).toContain('canarynewbob note.');
    expect(JSON.stringify(listed)).not.toMatch(/canary(new)?carol/);
  }), 240_000);
});
