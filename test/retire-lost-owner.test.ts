/**
 * #12976 in process: what `deactivate --retire-lost-owner` does with the work a lost owner left (many writes of several
 * callers, a half-finished publication, unfinished follow-up work), how the database fences the old machine's id, and
 * that a kept write survives receipt cleanup. The CLI journey is test/retire-lost-owner-cli.test.ts.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { statSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { runPersistenceAdministration } from '../src/core/persistence/administration.ts';
import { deactivatePersistence } from '../src/core/persistence/deactivation.ts';
import { graduationBlockers } from '../src/core/persistence/graduation-drain.ts';
import { localHostId, registerLocalWriter } from '../src/core/persistence/identity.ts';
import { compactWriteReceipts } from '../src/core/persistence/journal.ts';
import { recoveryStagingFile } from '../src/core/persistence/staging.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { submitForgetMutation, submitRememberMutation } from '../src/core/persistence/memory-mutations.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { claimPhysicalRoot } from '../src/core/persistence/physical-root.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { activeWorktreeRefreshes } from '../src/core/persistence/worktree-refresh.ts';
import { activateSharedSkillPersistence } from '../src/core/persistence/skill-activation.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { disposePersistenceConsumer, startPersistenceConsumer } from '../src/core/persistence/service.ts';
import { carryLegacyFailCounts } from '../src/core/connectors/item-holds.ts';
import { connectorCheckpointKey, connectorIdentity } from '../src/core/persistence/connector-identity.ts';
import { submitSharedSkillMutation } from '../src/core/shared-skills/publication.ts';
import { resolveRepairScope, type RepairResult } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { movedBrainEngine } from './helpers/moved-brain.ts';
import { AFTER, PRIOR, stuckRecoveryFixture } from './helpers/stuck-recovery-fixture.ts';
import { withEnv } from './helpers/with-env.ts';
import { runManagedSourceLifecycle, SOURCE_RETIRE_BATCH_PAGES } from '../src/core/persistence/source-lifecycle.ts';

const logger = { info() {}, warn() {}, error() {} };
const page = (title: string, body: string) => `---\ntitle: ${title}\ntype: note\n---\n\n${body}\n`;
const temporary: string[] = [];
const temp = (name: string) => { const dir = mkdtempSync(join(tmpdir(), `gb-retire-${name}-`)); temporary.push(dir); return dir; };
let engine: BrainEngine;
let oldHome: string, newHome: string;
beforeEach(async () => {
  engine = await movedBrainEngine();
  oldHome = temp('old'); newHome = temp('new');
}, 120_000);
afterEach(async () => { await disposePersistenceConsumer(engine); await engine.disconnect(); });
afterAll(() => { for (const dir of temporary) rmSync(dir, { recursive: true, force: true }); });

const on = <T>(home: string, fn: () => Promise<T>) => withEnv({ GBRAIN_HOME: home, GBRAIN_ACCEPT_PENDING: undefined }, fn);
const ctxFor = (sourceId: string, remote = false) => ({ engine, sourceId, remote, config: { engine: engine.kind, embedding_disabled: true }, dryRun: false, logger, writeWaitMs: 0 }) as unknown as OperationContext;
const write = (sourceId: string, operation: string, params: Record<string, unknown>, remote = false) =>
  submitPageMutation({ ...ctxFor(sourceId, remote), writeWaitMs: 5000 } as OperationContext, { operation, params: { ...params, request_id: randomUUID() } });
const queue = (sourceId: string, operation: string, params: Record<string, unknown>, remote = false) => {
  const ctx = ctxFor(sourceId, remote), body = { ...params, request_id: randomUUID() };
  const sent: Promise<unknown> = operation === 'remember' ? submitRememberMutation(ctx, body, 0)
    : operation === 'forget' ? submitForgetMutation(ctx, 'forget', body, 0) : submitPageMutation(ctx, { operation, params: body, waitMs: 0 });
  return sent.catch(error => { if (error?.code !== 'write_pending') throw error; });
};
const count = async (sql: string, params: unknown[] = []) => Number((await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, params))[0].n);
const retire = (opts: Parameters<typeof deactivatePersistence>[1] = {}) => deactivatePersistence(engine, { retireLostOwner: { copiedIdentity: false }, ...opts });
async function repair(sourceId: string, apply?: RepairResult): Promise<RepairResult> {
  return (await repairRunner(engine, { apply: !!apply, logger })).run('failed-writes', await resolveRepairScope(engine, sourceId),
    { explicit: true, sourceFlag: sourceId, ...(apply ? { expect: apply.preview_hash } : {}) });
}
const classes = (result: RepairResult) => Object.fromEntries((result.listing ?? []).map(entry => [entry.item.split(' ').slice(0, 2).join(' ').split(':').slice(1).join(':'), entry.class]));

describe('#12976 the work a lost owner left', () => {
  test('every waiting write of every caller is ended once, resubmitted as its author or listed with its content', async () => {
    const fixture = stuckRecoveryFixture(engine, temporary);
    const half = await on(oldHome, async () => {
      const at = await fixture.source();
      await write(at.sourceId, 'put_page', { slug: 'people/bob-example', content: page('Bob Example', 'Bob.') });
      await write(at.sourceId, 'put_page', { slug: 'notes/doomed', content: page('Doomed', 'Still here.') });
      await write(at.sourceId, 'put_page', { slug: 'notes/edited', content: page('Edited', 'Original line.') });
      await disposePersistenceConsumer(engine);
      const stuck = await fixture.stuck({ prior: PRIOR, after: AFTER, disk: AFTER.slice(0, -4), slug: 'half', at });
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      return stuck;
    });
    const source = half.sourceId;
    // A crash can leave whole texts in hidden files beside the page, where no purge looks: each is named before and after the takeover, also under its in-progress name.
    const [publication, restoration, before] = [AFTER, PRIOR, PRIOR].map(text => recoveryStagingFile(half.path, text));
    const copies = [publication.path, `${publication.path}.streaming`, restoration.path, `${before.path}.copying`];
    await engine.executeRaw("UPDATE persistence_requests SET recovery=jsonb_set(recovery,'{staging}',$2::text::jsonb) WHERE id=$1::uuid", [half.id, JSON.stringify({ publication, restoration, before })]);
    await on(newHome, async () => {
      await registerLocalWriter(engine, 'cli');
      for (let i = 0; i < 30; i++) await queue(source, 'put_page', { slug: `notes/w${i}`, content: page(`W${i}`, `Waiting ${i}.`) }, i % 2 === 1);
      await queue(source, 'add_timeline_entry', { slug: 'people/bob-example', date: '2026-12-01', summary: 'Waiting event' });
      const edited = await engine.readPageSnapshot('notes/edited', { sourceId: source });
      await queue(source, 'edit_page', { slug: 'notes/edited', expected_revision: edited!.revision, edits: [{ old_text: 'Original line.', new_text: 'Edited line.' }] });
      await queue(source, 'add_tag', { slug: 'people/bob-example', tag: 'waiting' });
      await queue(source, 'delete_page', { slug: 'notes/doomed' });
      // One of them waits for a pull its owner had started.
      const [held] = await engine.executeRaw<{ id: string; worktree: string }>("SELECT id::text AS id, worktree_id::text AS worktree FROM persistence_requests WHERE slug='notes/w0'");
      const token = randomUUID();
      await engine.stampWriteClaim(held.id, token, 60_000, '{}');
      await engine.executeRaw(`UPDATE persistence_requests SET state='deferred',deferred_import_from='',execution_token=NULL,claim_expires_at=NULL,claim_phase=NULL
        WHERE id=$1::uuid AND set_config('gbrain.persistence_protocol','2',true)='2' AND set_config('gbrain.refresh_barrier','1',true)='1'`, [held.id]);
      await engine.executeRaw(`INSERT INTO persistence_worktree_refreshes(worktree_id,source_ids,principal_id,owner_epoch,topology_generation,state,old_head,target_head,upstream_ref)
        VALUES($1::uuid,ARRAY[$2],gen_random_uuid(),1,1,'merged','a','b','origin/main')`, [held.worktree, source]);
      const waiting = await count("persistence_requests WHERE state IN ('queued','deferred','recovering')");
      expect(waiting).toBe(35);
      expect(await count("persistence_requests WHERE state='deferred'")).toBe(1);

      await engine.executeRaw("UPDATE persistence_consumers SET renewed_at=now()-interval '1 day'");
      const preview = await retire({ dryRun: true });
      expect(preview.blockers).toEqual([]);
      expect(preview.retirement!.writes).toMatchObject({ waiting: 35, half_finished: 1 });
      expect(preview.retirement!.effects.map(entry => entry.kind).length).toBeGreaterThan(0);
      expect(preview.retirement!.unfinished_copies).toEqual(copies);

      const markers = () => readdirSync(half.root).filter(name => name.startsWith('.gbrain-owner')).map(name => [name, readFileSync(join(half.root, name), 'utf8')]);
      const owned = markers();
      expect(owned).not.toEqual([]);
      const transaction = engine.transaction;
      engine.transaction = function (this: BrainEngine, fn: any, ...rest: any[]) { return transaction.call(this, async (tx: any) => {
        const result = await fn(tx);
        if ((await tx.executeRaw("SELECT 1 FROM persistence_brain WHERE retired_hosts<>'{}'")).length) throw new Error('crash');
        return result;
      }, ...rest as []) as any; };
      try { await expect(retire()).rejects.toThrow('crash'); } finally { engine.transaction = transaction; }
      expect(await count("persistence_requests WHERE state IN ('queued','deferred','recovering')")).toBe(35);
      expect(await count("persistence_brain WHERE retired_hosts<>'{}'")).toBe(0);
      expect(markers()).toEqual(owned);

      const done = await retire();
      expect(done.retirement!.writes).toMatchObject({ waiting: 35, half_finished: 1 });
      expect(await count("persistence_requests WHERE state='failed' AND error_code='owner_retired' AND intent IS NOT NULL")).toBe(35);
      expect(await count("persistence_effects WHERE state IN ('queued','running') OR recovery IS NOT NULL")).toBe(0);
      expect(await activeWorktreeRefreshes(engine)).toEqual([]);
      const [totals] = await engine.executeRaw<{ outstanding: string; recovery: string; intent: string }>('SELECT max(outstanding_count)::text AS outstanding, max(recovery_bytes)::text AS recovery, max(intent_bytes)::text AS intent FROM persistence_counters');
      expect(totals).toEqual({ outstanding: '0', recovery: '0', intent: '0' });

      await compactWriteReceipts(engine, 0);
      const listed = await repair(source);
      const seen = classes(listed);
      expect(Object.keys(seen)).toHaveLength(35);
      expect(seen).toMatchObject({ 'half put_page': 'review', 'notes/edited edit_page': 'review', 'people/bob-example add_tag': 'review', 'notes/doomed delete_page': 'review',
        'people/bob-example add_timeline_entry': 'replay', 'notes/w0 put_page': 'replay', 'notes/w29 put_page': 'replay' });
      const kept = listed.listing!.find(entry => entry.item.includes(':half '))!.write as any;
      expect(kept.content.content).toBe(AFTER);
      expect(kept.files).toEqual([expect.objectContaining({ path: half.path, unfinished_copies: copies, before_hash: expect.any(String), after_hash: expect.any(String) })]);
      // The file on disk is cut off, so the version it was replacing is kept, readable by this user only.
      expect(readFileSync(kept.files[0].before_copy, 'utf8')).toBe(PRIOR);
      expect(statSync(kept.files[0].before_copy).mode & 0o777).toBe(0o600);

      const applied = await repair(source, listed);
      expect(applied.outcomes).toEqual({ replayed: 31 });
      expect(await count("pages WHERE source_id=$1 AND slug LIKE 'notes/w%' AND deleted_at IS NULL", [source])).toBe(30);
      expect(readFileSync(half.path, 'utf8')).toBe(AFTER.slice(0, -4));
      expect(readFileSync(join(half.root, 'notes', 'doomed.md'), 'utf8')).toContain('Still here.');
      expect(readFileSync(join(half.root, 'notes', 'edited.md'), 'utf8')).toContain('Original line.');
      const authors = await engine.executeRaw<{ principal_kind: string; n: number }>(`SELECT principal_kind, count(*)::int AS n FROM persistence_requests
        WHERE source_id=$1 AND state='committed' AND slug LIKE 'notes/w%' GROUP BY 1 ORDER BY 1`, [source]);
      expect(authors.map(row => row.n)).toEqual([15, 15]);

      expect((await repair(source)).affected).toBe(0);
      expect(await engine.getTimeline('people/bob-example', { sourceId: source })).toHaveLength(1);
      expect(await count("persistence_requests WHERE state='committed' AND slug='notes/w0'")).toBe(1);
    });
  }, 180_000);

  test('a write that had committed while its file was still being checked stays committed and names its page', async () => {
    const fixture = stuckRecoveryFixture(engine, temporary);
    const done = await on(oldHome, async () => { await registerLocalWriter(engine, 'cli'); return fixture.stuck({ prior: PRIOR, after: AFTER, disk: AFTER.slice(0, -4), slug: 'committed' }); });
    await engine.transaction(async tx => {
      await declarePersistenceProtocol(tx);
      await tx.executeRaw("UPDATE persistence_requests SET state='committed',completed_at=now() WHERE slug='committed' AND recovery IS NOT NULL");
    });
    await on(newHome, async () => {
      await registerLocalWriter(engine, 'cli');
      const setCopy = (sql: string) => engine.transaction(async tx => { await declarePersistenceProtocol(tx); await tx.executeRaw(`UPDATE persistence_requests SET recovery=${sql} WHERE slug='committed'`); });
      // A very large page's earlier version waits in a file beside it, which only the old machine's cleanup removes.
      await setCopy(`recovery||'{"staging":{"before":{"path":"/old/brain/.committed.before"}}}'`);
      await expect(retire()).rejects.toThrow('1 item(s) block it');
      expect((await retire({ dryRun: true })).blockers).toMatchObject([{ detail: expect.stringContaining('had not finished removing private text from its files (large-file cleanup effect committed): committed') }]);
      await setCopy("recovery-'staging'");
      expect((await retire()).retirement).toMatchObject({ writes: { waiting: 0 }, check_files: [`${done.sourceId}:committed`] });
      expect(await count("persistence_requests WHERE slug='committed' AND state='committed' AND recovery IS NULL")).toBe(1);
      expect(await count('persistence_counters WHERE recovery_bytes<>0')).toBe(0);
      expect(readFileSync(done.path, 'utf8')).toBe(AFTER.slice(0, -4));
      // Its earlier version may be text the person purged with this write: no copy is made of it.
      expect(JSON.stringify(await engine.executeRaw("SELECT error_detail FROM persistence_requests WHERE slug='committed'"))).not.toContain('before_copy');
      expect(existsSync(join(newHome, '.gbrain', 'persistence', 'retired'))).toBe(false);
    });
  }, 120_000);

  test('a fact and a forget: the fact is saved once, the forget is only listed', async () => {
    const root = temp('facts');
    await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
    let fact = '';
    await on(oldHome, async () => {
      await claimWorktree(engine, 'default', root);
      await write('default', 'put_page', { slug: 'people/alice-example', content: page('Alice Example', 'Alice.') });
      await submitRememberMutation({ ...ctxFor('default'), writeWaitMs: 5000 } as OperationContext, { fact: 'Alice likes tea.', entity: 'people/alice-example', provenance: 'chat', request_id: randomUUID() });
      [{ id: fact }] = await engine.executeRaw<{ id: string }>('SELECT id::text AS id FROM facts LIMIT 1');
      await disposePersistenceConsumer(engine);
    });
    await on(newHome, async () => {
      await registerLocalWriter(engine, 'cli');
      await queue('default', 'remember', { fact: 'Alice moved to Lisbon.', entity: 'people/alice-example', provenance: 'chat' });
      await queue('default', 'forget', { fact_id: Number(fact), id: Number(fact), reason: 'asked' });
      await retire();
      const listed = await repair('default');
      expect(classes(listed)).toMatchObject({ 'people/alice-example remember': 'replay', 'people/alice-example forget': 'review' });
      await repair('default', listed);
      expect(await count("facts WHERE fact='Alice moved to Lisbon.'")).toBe(1);
      expect(await count("facts WHERE fact='Alice likes tea.' AND expired_at IS NULL")).toBe(1);
    });
  }, 120_000);

  test('private text the old machine was still removing from its files holds the retirement up, by page', async () => {
    const root = temp('removal');
    await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
    await on(oldHome, async () => { await claimWorktree(engine, 'default', root); await write('default', 'put_page', { slug: 'notes/a', content: page('A', 'Kept.') }); await disposePersistenceConsumer(engine); });
    await on(newHome, async () => {
      await registerLocalWriter(engine, 'cli');
      await engine.executeRaw(`INSERT INTO persistence_effects(request_id,kind,data,source_id,source_incarnation,worktree_id)
        SELECT id,'withdrawal-mirror','{"version":2,"mode":"purge","targets":[{"slug":"notes/b"}]}',source_id,source_incarnation,worktree_id FROM persistence_requests WHERE slug='notes/a'`);
      for (const state of ['queued', 'failed']) {
        await engine.executeRaw("UPDATE persistence_effects SET state=$1 WHERE kind='withdrawal-mirror'", [state]);
        const { blockers } = await retire({ dryRun: true });
        expect(blockers.map(blocker => blocker.detail)).toEqual([expect.stringContaining('git effect queued'), expect.stringMatching(/withdrawal-mirror effect .*notes\/b/)]);
        expect(blockers[1].exit).toContain('copy the brain again');
        await expect(retire()).rejects.toMatchObject({ code: 'writer_not_quiesced' });
        expect(await engine.executeRaw("SELECT state FROM persistence_effects WHERE kind='withdrawal-mirror'")).toEqual([{ state }]);
        expect(await count("persistence_brain WHERE retired_hosts<>'{}'")).toBe(0);
      }
      // The files are clean now, but Git still has the text in its last commit.
      await engine.executeRaw("UPDATE persistence_effects SET state='committed' WHERE kind='withdrawal-mirror'");
      await expect(retire()).rejects.toMatchObject({ code: 'writer_not_quiesced' });
      await engine.executeRaw("UPDATE persistence_effects SET state='committed' WHERE kind='git'");
      expect((await retire()).mode).toBe('classic');
    });
  }, 120_000);

  for (const managed of [false, true]) for (const state of ['queued', 'running']) test(`a fact that waits for the database only stays through a takeover and is saved once, also when the brain moves back (${managed ? 'activated' : 'not activated'}, ${state})`, async () => {
    const root = temp('db-only');
    await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
    const waits = async (fact: string) => {
      await queue('default', 'remember', { fact, entity: 'people/example', provenance: 'test', visibility: 'private' });
      await disposePersistenceConsumer(engine);
      const [row] = await engine.executeRaw<{ id: string }>("SELECT id::text AS id FROM persistence_requests WHERE state='queued' AND worktree_id IS NULL");
      if (state === 'running') await engine.stampWriteClaim(row.id, randomUUID(), 1, '{}');
      await engine.executeRaw('UPDATE persistence_brain SET enabled=$1', [managed]);
    };
    const takeOver = async (note: string, facts: string[]) => {
      expect((await retire({ dryRun: true })).blockers).toEqual([]);
      await retire();
      expect(await count("persistence_requests WHERE state=$1 AND worktree_id IS NULL", [state])).toBe(1);
      await claimWorktree(engine, 'default', root);
      await write('default', 'put_page', { slug: `notes/${note}`, content: page(note, 'Saved after the takeover.') });
      for (let i = 0; i < 100 && await count("persistence_requests WHERE state<>'committed'"); i++) await Bun.sleep(100);
      expect((await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts ORDER BY fact')).map(row => row.fact)).toEqual(facts);
    };
    await on(oldHome, async () => { await claimWorktree(engine, 'default', root); await waits('Example A waits'); });
    await on(newHome, async () => { await registerLocalWriter(engine, 'cli'); await takeOver('b', ['Example A waits']); await waits('Example B waits'); });
    await on(oldHome, async () => { await registerLocalWriter(engine, 'cli'); await takeOver('a', ['Example A waits', 'Example B waits']); });
  }, 120_000);

  test('a brain without any folder is taken back while a fact waits, and the fact is saved once', async () => {
    await on(oldHome, () => claimWorktree(engine, 'default', temp('gone')));
    await on(newHome, async () => {
      await registerLocalWriter(engine, 'cli');
      await retire();
      await engine.executeRaw("UPDATE sources SET local_path=NULL WHERE id='default'");
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true');
      await queue('default', 'remember', { fact: 'Example waits', entity: 'people/example', provenance: 'test', visibility: 'private' });
      await disposePersistenceConsumer(engine);
    });
    await on(oldHome, async () => {
      await registerLocalWriter(engine, 'cli');
      expect(await retire({ dryRun: true })).toMatchObject({ blockers: [], retirement: { owners: [] } });
      await retire();
      await write('default', 'put_page', { slug: 'notes/back', content: page('Back', 'Saved after the takeover.') });
      for (let i = 0; i < 100 && await count("persistence_requests WHERE state<>'committed'"); i++) await Bun.sleep(100);
      expect(await engine.executeRaw('SELECT fact FROM facts')).toEqual([{ fact: 'Example waits' }]);
    });
  }, 120_000);

  test('two waiting saves of one page never overwrite each other silently', async () => {
    const root = temp('twice');
    await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
    await on(oldHome, () => claimWorktree(engine, 'default', root));
    await on(newHome, async () => {
      await registerLocalWriter(engine, 'cli');
      await queue('default', 'put_page', { slug: 'notes/twice', content: page('Twice', 'First.') });
      await queue('default', 'put_page', { slug: 'notes/twice', content: page('Twice', 'Second.') });
      await retire();
      const listed = await repair('default');
      await repair('default', listed);
      const body = (await engine.getPage('notes/twice', { sourceId: 'default' }))!.compiled_truth;
      const rest = (await repair('default')).listing!.filter(entry => entry.class !== 'already_written');
      const kept = JSON.stringify(rest.map(entry => entry.write));
      for (const text of ['First.', 'Second.']) expect(body.includes(text) || kept.includes(text)).toBe(true);
    });
  }, 120_000);

  test('a write whose author lost access is never resubmitted and its text is not shown', async () => {
    const root = temp('access');
    await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
    await on(oldHome, () => claimWorktree(engine, 'default', root));
    await on(newHome, async () => { await registerLocalWriter(engine, 'cli'); await queue('default', 'put_page', { slug: 'notes/kept', content: page('Kept', 'Kept text.') }); });
    await on(temp('leaver'), async () => {
      await registerLocalWriter(engine, 'cli');
      await queue('default', 'put_page', { slug: 'notes/left', content: page('Left', 'Left text.') });
      await queue('default', 'add_tag', { slug: 'notes/left', tag: 'left-tag' });
    });
    await on(newHome, async () => {
      await retire();
      const before = await repair('default');
      expect(classes(before)).toEqual({ 'notes/kept put_page': 'replay', 'notes/left put_page': 'replay', 'notes/left add_tag': 'review' });
      await engine.executeRaw(`UPDATE persistence_local_writers SET grant_ceiling=jsonb_set(grant_ceiling,'{slugPrefixes}','["elsewhere/"]')
        WHERE id=(SELECT principal_id::uuid FROM persistence_requests WHERE slug='notes/left' LIMIT 1)`);
      // A set previewed before the access ended writes only what is still allowed.
      expect((await repair('default', before)).outcomes).toEqual({ replayed: 1, authority_revoked: 1 });
      expect(await count("pages WHERE slug='notes/left'")).toBe(0);
      const after = await repair('default');
      expect(classes(after)).toMatchObject({ 'notes/left put_page': 'no_access', 'notes/left add_tag': 'no_access' });
      expect(after.affected).toBe(0);
      expect(JSON.stringify(after.listing)).not.toMatch(/Left text|left-tag/);
    });
  }, 120_000);

  test('a queued shared-skill change ends with its files kept and is never republished', async () => {
    const root = temp('skills');
    await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
    await on(oldHome, async () => {
      await claimWorktree(engine, 'default', root); await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
      // The old machine accepted the change and stopped before it published it.
      let release = () => {};
      installFaultHook(point => point === 'consumer:claiming' ? new Promise<void>((_, reject) => { release = () => reject(new Error('stopped')); }) : undefined);
      const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id='default'");
      const sent = await submitSharedSkillMutation(ctxFor('default'), 'put_skill', { request_id: randomUUID(), expected_revision: null, source_id: 'default', source_incarnation: incarnation, pack_id: 'example', name: 'weekly-brief',
        files: [{ path: 'skills/weekly-brief/SKILL.md', file_class: 'prose', content: '---\nname: weekly-brief\ndescription: Prepare a weekly brief\ntriggers: [weekly brief]\n---\n\nQueued skill text.\n' }] }).then(() => 'sent', error => error.code);
      expect(sent).toBe('write_pending');
      release(); await disposePersistenceConsumer(engine).finally(() => installFaultHook(undefined));
    });
    await on(newHome, async () => {
      await registerLocalWriter(engine, 'cli');
      expect((await retire()).retirement?.writes.waiting).toBe(1);
      const listed = await repair('default');
      expect(listed.affected).toBe(0);
      expect(listed.listing).toMatchObject([{ class: 'review' }]);
      const file = (listed.listing![0].write as any).content.proposals[0].files[0];
      expect(Buffer.from(file.content, 'base64').toString()).toContain('Queued skill text.');
      expect(existsSync(join(root, 'skills', 'weekly-brief'))).toBe(false);
    });
  }, 120_000);

  test('a source removal that stopped partway is dropped by the takeover, never finished, and can be started again', async () => {
    const source = `removal-${randomUUID().slice(0, 8)}`, root = temp('removal'), requestId = randomUUID();
    const remove = (id: string) => runManagedSourceLifecycle(engine, { operation: 'remove', sourceId: source, confirmDestructive: true, requestId: id });
    await on(oldHome, async () => {
      await registerLocalWriter(engine, 'cli');
      await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [source, root]);
      await claimWorktree(engine, source, root);
      await engine.executeRaw(`INSERT INTO pages(source_id,slug,type,title,compiled_truth) SELECT $1,'notes/p-'||g,'note','Page '||g,'Body '||g FROM generate_series(1,$2::int) g`, [source, SOURCE_RETIRE_BATCH_PAGES + 3]);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      await engine.executeRaw("CREATE FUNCTION stop_removal() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF OLD.slug=(SELECT max(slug) FROM pages WHERE source_id=OLD.source_id) AND (SELECT count(*) FROM pages WHERE source_id=OLD.source_id)<=3 THEN RAISE EXCEPTION 'stopped partway'; END IF; RETURN OLD; END $$");
      await engine.executeRaw('CREATE TRIGGER stop_removal BEFORE DELETE ON pages FOR EACH ROW EXECUTE FUNCTION stop_removal()');
      await expect(remove(requestId)).rejects.toThrow('stopped partway');
      await engine.executeRaw('DROP TRIGGER stop_removal ON pages');
    });
    const left = await count('pages WHERE source_id=$1', [source]);
    expect(left).toBeGreaterThan(0);
    await on(newHome, async () => {
      await registerLocalWriter(engine, 'cli');
      const named = [`remove of ${source} (request ${requestId})`];
      // However many removals stopped, a change that only its own machine can finish still refuses the takeover.
      const extra = Array.from({ length: 21 }, () => randomUUID());
      for (const [i, id] of extra.entries()) await engine.executeRaw(`INSERT INTO persistence_topology_changes SELECT (jsonb_populate_record(t, jsonb_build_object('id',$1::text,'request_id',$1::text,'created_at',now()+$2::int*interval '1 second')
        || CASE WHEN $2::int=20 THEN '{"operation":"reclone","recovery":{}}'::jsonb ELSE '{}'::jsonb END)).* FROM persistence_topology_changes t WHERE request_id=$3::uuid`, [id, i, requestId]);
      expect((await retire({ dryRun: true })).blockers).toMatchObject([{ kind: 'topology_recovery', id: extra[20] }]);
      await expect(retire()).rejects.toThrow('1 item(s) block it');
      await engine.executeRaw('DELETE FROM persistence_topology_changes WHERE id=ANY($1::uuid[])', [extra]);
      expect(await retire({ dryRun: true })).toMatchObject({ blockers: [], retirement: { stopped_removals: named } });
      expect((await retire()).retirement?.stopped_removals).toEqual(named);
      expect(await count('pages WHERE source_id=$1', [source])).toBe(left);
      expect(await count("persistence_topology_changes WHERE state='recovering'")).toBe(0);
      await claimWorktree(engine, source, root);
      expect(await remove(randomUUID())).toMatchObject({ state: 'committed' });
      expect(await count('sources WHERE id=$1', [source])).toBe(0);
    });
  }, 120_000);

  test('an archived source and shared-skill settings do not hold up a retirement', async () => {
    const root = temp('skills'), archived = temp('archived');
    await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
    await engine.executeRaw("INSERT INTO sources(id,name,local_path) VALUES('old-notes','old-notes',$1)", [archived]);
    await on(oldHome, async () => {
      await claimWorktree(engine, 'default', root);
      await claimWorktree(engine, 'old-notes', archived);
      await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false');
      await engine.executeRaw("UPDATE sources SET archived=true WHERE id='old-notes'");
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true');
    });
    await on(newHome, async () => {
      await registerLocalWriter(engine, 'cli');
      expect((await retire()).retirement!.owners[0].source_ids).toEqual(expect.arrayContaining(['default', 'old-notes']));
      await write('default', 'put_page', { slug: 'notes/after', content: page('After', 'After.') });
      expect(readFileSync(join(root, 'notes', 'after.md'), 'utf8')).toContain('After.');
      // No folder of the lost owner is left behind to stop a later move to Postgres or to be named in a Git message.
      expect((await graduationBlockers(engine, localHostId())).filter(blocker => blocker.kind === 'foreign_host_binding')).toEqual([]);
      expect(await engine.executeRaw('SELECT DISTINCT host_id::text AS host FROM persistence_host_bindings')).toEqual([{ host: localHostId() }]);
    });
  }, 120_000);

  test('an archived source in the same checkout holds up neither the retirement nor the claim at the same path', async () => {
    const root = temp('shared');
    for (const id of ['notes', 'old-notes']) { mkdirSync(join(root, id)); writeFileSync(join(root, id, 'readme.md'), page(id, id)); }
    for (const args of [['init', '-q', '-b', 'main'], ['add', '.'], ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'start']]) execFileSync('git', ['-C', root, ...args]);
    for (const id of ['notes', 'old-notes']) await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [id, join(root, id)]);
    await on(oldHome, async () => { for (const id of ['notes', 'old-notes']) await claimWorktree(engine, id, join(root, id)); });
    expect(await count("persistence_worktrees WHERE state='active'")).toBe(1);
    await engine.executeRaw("UPDATE sources SET archived=true WHERE id='old-notes'");
    await on(newHome, async () => {
      await registerLocalWriter(engine, 'cli');
      await retire();
      await write('notes', 'put_page', { slug: 'after', content: page('After', 'After.') });
      expect(readFileSync(join(root, 'notes', 'after.md'), 'utf8')).toContain('After.');
      expect(await engine.executeRaw('SELECT source_id FROM persistence_source_bindings')).toEqual([{ source_id: 'notes' }]);
      await engine.executeRaw("UPDATE sources SET archived=false WHERE id='old-notes'");
      await write('old-notes', 'put_page', { slug: 'back', content: page('Back', 'Back.') });
      expect(readFileSync(join(root, 'old-notes', 'back.md'), 'utf8')).toContain('Back.');
    });
  }, 120_000);

  test('held connector items of a lost owner are carried to this machine', async () => {
    const dir = temp('holds');
    const config = { kind: 'google', g_account: 'reader@example.com', g_services: 'gmail', g_access: 'env', g_token_env: 'CONNECTOR_TEST_TOKEN' };
    await engine.executeRaw('INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, $3::text::jsonb)', ['gmail-a', dir, JSON.stringify(config)]);
    await on(oldHome, () => claimWorktree(engine, 'gmail-a', dir));
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id='gmail-a'");
    await engine.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES('managed-connector',$1,$2::text::jsonb)`,
      [connectorCheckpointKey('gmail-a', incarnation, connectorIdentity('google', config, dir)), JSON.stringify([{ state: { item_holds: carryLegacyFailCounts(undefined, { 'thread-1': 3 }, id => id, '2026-10-01T00:00:00.000Z') } }])]);
    await on(newHome, async () => {
      await registerLocalWriter(engine, 'cli');
      expect((await deactivatePersistence(engine, { dryRun: true })).blockers.map(blocker => blocker.kind)).toEqual(['connector_holds']);
      renameSync(dir, `${dir}-moved`);
      expect((await retire({ dryRun: true })).blockers).toMatchObject([{ kind: 'connector_holds', exit: expect.stringContaining(dir) }]);
      await expect(retire()).rejects.toMatchObject({ code: 'writer_not_quiesced' });
      expect(existsSync(dir)).toBe(false);
      // Another brain's folder at that path is left alone.
      mkdirSync(dir);
      const other = JSON.stringify({ cursor: 'another brain', item_holds: { 'their-item': {} } });
      writeFileSync(join(dir, '.google-source.json'), other);
      expect((await retire({ dryRun: true })).blockers).toMatchObject([{ kind: 'connector_holds', exit: expect.stringContaining(dir) }]);
      await expect(retire()).rejects.toMatchObject({ code: 'writer_not_quiesced' });
      expect(readFileSync(join(dir, '.google-source.json'), 'utf8')).toBe(other);
      rmSync(dir, { recursive: true });
      renameSync(`${dir}-moved`, dir);
      expect((await retire()).carried_holds).toMatchObject([{ source_id: 'gmail-a', items: 1 }]);
      expect(JSON.parse(readFileSync(join(dir, '.google-source.json'), 'utf8')).item_holds).toBeDefined();
    });
  });
});

describe('#12976 the fence', () => {
  async function movedAway(): Promise<{ root: string; old: string }> {
    const root = temp('root');
    await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
    await on(oldHome, () => claimWorktree(engine, 'default', root));
    await on(newHome, async () => { await registerLocalWriter(engine, 'cli'); await retire(); });
    return { root, old: await on(oldHome, async () => localHostId()) };
  }

  test('the old id cannot claim, save to a source without a folder, end the new owner\'s waiting fact, or write after the new claim', async () => {
    const { root, old } = await movedAway();
    await on(oldHome, async () => {
      await expect(claimWorktree(engine, 'default', root)).rejects.toMatchObject({ code: 'owner_retired' });
      await expect(engine.executeRaw('INSERT INTO persistence_worktrees(id,owner_host_id,owner_epoch) VALUES(gen_random_uuid(),$1::uuid,1)', [old])).rejects.toThrow('owner_retired');
      await engine.executeRaw("INSERT INTO sources(id,name) VALUES('no-folder','no-folder')");
      const refused = await write('no-folder', 'put_page', { slug: 'notes/x', content: page('X', 'X.') }).then(() => null, error => error);
      expect(`${refused?.code} ${refused?.message}`).toContain('owner_retired');
      expect(await count("pages WHERE source_id='no-folder'")).toBe(0);
      await disposePersistenceConsumer(engine);
    });
    await on(newHome, async () => {
      await claimWorktree(engine, 'default', root);
      await write('default', 'put_page', { slug: 'notes/new-owner', content: page('New', 'New.') });
      let release = () => {};
      installFaultHook(point => point === 'consumer:claiming' ? new Promise<void>((_, reject) => { release = () => reject(new Error('stopped')); }) : undefined);
      await queue('default', 'remember', { fact: 'Example waits here', entity: 'people/example', provenance: 'test', visibility: 'private' });
      release(); await disposePersistenceConsumer(engine).finally(() => installFaultHook(undefined));
      expect(await count("persistence_requests WHERE operation='remember' AND state='queued' AND worktree_id IS NULL")).toBe(1);
    });
    // As an older gbrain on the old machine, which opens the database without asking whether it was retired.
    await on(oldHome, async () => {
      startPersistenceConsumer(engine, ctxFor('default').config);
      for (let i = 0; i < 100 && !await count("persistence_requests WHERE operation='remember' AND state<>'queued'"); i++) await Bun.sleep(50);
      await Bun.sleep(500); await disposePersistenceConsumer(engine);
      expect(await count("persistence_requests WHERE operation='remember' AND state IN ('committed','conflict','failed','cancelled')")).toBe(0);
      expect(await count("facts WHERE fact='Example waits here'")).toBe(0);
    });
    await on(newHome, async () => {
      await engine.executeRaw("UPDATE persistence_requests SET claim_expires_at=now()-interval '1 minute' WHERE operation='remember' AND state='running' AND set_config('gbrain.persistence_protocol','2',true)='2'");
      await write('default', 'put_page', { slug: 'notes/next', content: page('Next', 'Next.') });
      for (let i = 0; i < 200 && !await count("persistence_requests WHERE operation='remember' AND state='committed'"); i++) await Bun.sleep(50);
      expect(await count("facts WHERE fact='Example waits here'")).toBe(1);
      await disposePersistenceConsumer(engine);
    });
    await expect(engine.executeRaw("UPDATE persistence_worktrees SET owner_host_id=$1::uuid WHERE state='active'", [old])).rejects.toThrow('owner_retired');
  }, 120_000);

  test('a transfer prepared for the old id does not open the brain to it; the retirement run there takes the brain back', async () => {
    const { root, old } = await movedAway();
    await on(newHome, () => claimWorktree(engine, 'default', root));
    await engine.executeRaw("UPDATE persistence_worktrees SET state='draining' WHERE state='active'");
    await on(oldHome, async () => {
      await expect(deactivatePersistence(engine)).rejects.toMatchObject({ code: 'owner_retired' });
      await expect(claimWorktree(engine, 'default', root)).rejects.toMatchObject({ code: 'owner_retired' });
      await expect(engine.executeRaw("UPDATE persistence_worktrees SET owner_host_id=$1::uuid,state='active' WHERE state='draining'", [old])).rejects.toThrow('owner_retired');
      await registerLocalWriter(engine, 'cli');
      await retire();
      await write('default', 'put_page', { slug: 'notes/back', content: page('Back', 'Back.') });
    });
    expect(readFileSync(join(root, 'notes', 'back.md'), 'utf8')).toContain('Back.');
    await on(newHome, async () => { await expect(claimWorktree(engine, 'default', root)).rejects.toMatchObject({ code: 'owner_retired' }); });
  }, 120_000);

  for (const managed of [false, true]) test(`Git commits the lost owner had turned off stay off when the source joins a checkout this machine already owns (${managed ? 'activated' : 'not activated'})`, async () => {
    const [apart, checkout] = [temp('apart'), temp('checkout')];
    for (const dir of [apart, checkout]) execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'main']);
    for (const id of ['notes', 'work']) mkdirSync(join(checkout, id));
    await engine.executeRaw("INSERT INTO sources(id,name,local_path) VALUES('notes','notes',$1),('work','work',$2)", [join(checkout, 'notes'), apart]);
    await on(oldHome, async () => {
      await claimWorktree(engine, 'notes', join(checkout, 'notes')); await claimWorktree(engine, 'work', apart);
      await engine.executeRaw("UPDATE persistence_host_bindings SET git_durability='disabled' WHERE local_path=$1", [realpathSync(apart)]);
    });
    const setting = () => engine.executeRaw('SELECT git_durability AS git FROM persistence_host_bindings');
    await on(newHome, async () => {
      await registerLocalWriter(engine, 'cli');
      await retire();
      await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='work'", [join(checkout, 'work')]);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=$1', [managed]);
      await claimWorktree(engine, 'notes', join(checkout, 'notes'));
      expect(await setting()).toEqual([{ git: null }]);
      await claimWorktree(engine, 'work', join(checkout, 'work'));
      expect(await setting()).toEqual([{ git: 'disabled' }]);
      // Turned on again by the person, it stays on.
      await engine.executeRaw("UPDATE persistence_host_bindings SET git_durability='enabled'");
      await claimWorktree(engine, 'work', join(checkout, 'work'));
      expect(await setting()).toEqual([{ git: 'enabled' }]);
    });
  }, 120_000);

  for (const managed of [false, true]) test(`Git commits this machine had turned off for its own checkout stay off when it retires another owner (${managed ? 'activated' : 'not activated'})`, async () => {
    const [theirs, mine, busy] = [temp('theirs'), temp('mine'), temp('busy')];
    for (const dir of [theirs, mine, busy]) execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'main']);
    await engine.executeRaw("INSERT INTO sources(id,name,local_path) VALUES('theirs','theirs',$1),('mine','mine',$2),('busy','busy',$3)", [theirs, mine, busy]);
    await on(oldHome, () => claimWorktree(engine, 'theirs', theirs));
    const settings = () => engine.executeRaw('SELECT b.source_id AS source, h.git_durability AS git FROM persistence_host_bindings h JOIN persistence_source_bindings b USING (worktree_id) ORDER BY 1');
    await on(newHome, async () => {
      await registerLocalWriter(engine, 'cli');
      await claimWorktree(engine, 'mine', mine); await claimWorktree(engine, 'busy', busy);
      await engine.executeRaw("UPDATE persistence_host_bindings SET git_durability='disabled' WHERE local_path=$1", [realpathSync(mine)]);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=$1', [managed]);
      await retire();
      expect(await settings()).toEqual([]);
      for (const [id, dir] of [['theirs', theirs], ['mine', mine], ['busy', busy]] as const) await claimWorktree(engine, id, dir);
      expect(await settings()).toEqual([{ source: 'busy', git: null }, { source: 'mine', git: 'disabled' }, { source: 'theirs', git: null }]);
    });
  }, 120_000);

  test('text the owner purged is not kept by a retirement, and a later purge still removes kept text', async () => {
    const root = temp('purged');
    await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
    await on(oldHome, async () => { await claimWorktree(engine, 'default', root); await write('default', 'put_page', { slug: 'notes/secret', content: page('Secret', 'First.') }); await disposePersistenceConsumer(engine); });
    await on(newHome, async () => {
      await registerLocalWriter(engine, 'cli');
      await queue('default', 'put_page', { slug: 'notes/purged', content: page('Purged', `Text.\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | Purged example fact | fact | 1.0 | world | medium | 2026-01-01 |  | chat |  |\n<!--- gbrain:facts:end -->`) });
      await queue('default', 'put_page', { slug: 'notes/secret', content: page('Secret', 'Kept secret.') });
      const [{ hash }] = await engine.executeRaw<{ hash: string }>("SELECT gbrain_fact_fingerprint('Purged example fact') AS hash");
      await engine.insertFactPurge({ sourceId: 'default', visibility: 'world', subject: '*', factHash: hash, requestId: randomUUID(), actor: 'test', reason: 'test' });
      await retire();
      const kept = () => engine.executeRaw("SELECT slug, intent IS NOT NULL AS kept FROM persistence_requests WHERE error_code='owner_retired' ORDER BY sequence");
      expect(await kept()).toEqual([{ slug: 'notes/purged', kept: false }, { slug: 'notes/secret', kept: true }]);
      const { revision } = (await engine.readPageSnapshot('notes/secret', { sourceId: 'default' }))!;
      await operationsByName.delete_page!.handler({ ...ctxFor('default'), writeWaitMs: 8000 } as OperationContext, { slug: 'notes/secret', purge: true, request_id: randomUUID(), expected_revision: revision });
      expect(await kept()).toEqual([{ slug: 'notes/purged', kept: false }, { slug: 'notes/secret', kept: false }]);
      expect(await count("persistence_requests r WHERE r::text LIKE '%Kept secret.%'")).toBe(0);
    });
  }, 120_000);

  test('the command refuses without a lost owner and with stray flags', async () => {
    const root = temp('own');
    await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
    const admin = (params: Record<string, unknown>) => runPersistenceAdministration(engine, 'writer_deactivate' as never, params);
    await on(newHome, async () => {
      await expect(admin({ retire_lost_owner: true, dry_run: true })).rejects.toThrow('nothing to retire');
      await claimWorktree(engine, 'default', root);
      await expect(admin({ retire_lost_owner: true, dry_run: true })).rejects.toThrow('same gbrain id');
      await expect(admin({ copied_identity: true })).rejects.toThrow('only with --retire-lost-owner');
    });
  });

  test('an installation whose CLI writer is limited cannot retire an owner or read other callers\' kept content', async () => {
    const root = temp('limited');
    await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
    await on(oldHome, () => claimWorktree(engine, 'default', root));
    await on(newHome, async () => {
      await registerLocalWriter(engine, 'cli');
      await on(temp('author'), async () => { await registerLocalWriter(engine, 'cli'); await queue('default', 'put_page', { slug: 'private/plan', content: page('Plan', 'Secret plan.') });
        await queue('default', 'remember', { fact: 'The example fact is secret', provenance: 'test', visibility: 'private' }); });
      const own = (await registerLocalWriter(engine, 'cli')).id;
      await engine.executeRaw(`UPDATE persistence_local_writers SET grant_ceiling=jsonb_set(grant_ceiling,'{slugPrefixes}','["notes/"]') WHERE id=$1::uuid`, [own]);
      await expect(retire({ dryRun: true })).rejects.toMatchObject({ code: 'permission_denied' });
      await engine.executeRaw(`UPDATE persistence_local_writers SET grant_ceiling=grant_ceiling||'{"slugPrefixes":null,"scopes":["read"]}' WHERE id=$1::uuid`, [own]);
      for (const dryRun of [true, false]) await expect(retire({ dryRun })).rejects.toMatchObject({ code: 'permission_denied' });
      expect(await count("persistence_requests WHERE state='queued'")).toBe(2);
      await engine.executeRaw(`UPDATE persistence_local_writers SET grant_ceiling=jsonb_set(grant_ceiling,'{scopes}','["read","write"]') WHERE id=$1::uuid`, [own]);
      await engine.executeRaw(`UPDATE persistence_local_writers SET grant_ceiling=jsonb_set(grant_ceiling,'{slugPrefixes}','null') WHERE id=$1::uuid`, [own]);
      await retire();
      const approved = await repair('default');
      expect(approved.affected).toBe(1);
      expect(JSON.stringify(await engine.executeRaw('SELECT completed_keys FROM op_checkpoints'))).not.toContain('ecret'); // a purge would miss a copy here
      const limit = (prefixes: string) => engine.executeRaw(`UPDATE persistence_local_writers SET grant_ceiling=jsonb_set(grant_ceiling,'{slugPrefixes}',$2::text::jsonb) WHERE id=$1::uuid`, [own, prefixes]);
      await limit('["notes/"]');
      expect(await repair('default')).toMatchObject({ affected: 0, listing: [], residuals: { withheld: 2 } });
      expect((await repair('default', approved)).outcomes).toEqual({ refused: 1 });
      expect(await count("pages WHERE slug='private/plan'")).toBe(0);
      await limit('null');
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw(`UPDATE persistence_requests SET error_detail=error_detail||'{"half_finished":true}' WHERE error_code='owner_retired'`);
      });
      const full = JSON.stringify((await repair('default')).listing);
      for (const text of ['Secret plan.', 'example fact is secret']) expect(full).toContain(text);
      // Also with the prefix the waiting fact itself is stored under.
      for (const prefix of ['notes/', 'memory/', 'people/']) {
        await engine.executeRaw(`UPDATE persistence_local_writers SET grant_ceiling=jsonb_set(grant_ceiling,'{slugPrefixes}',jsonb_build_array($2::text)) WHERE id=$1::uuid`, [own, prefix]);
        const limited = JSON.stringify(await repair('default'));
        expect(limited).toContain('withheld');
        for (const text of ['Secret plan.', 'example fact is secret', 'private/plan']) expect(limited).not.toContain(text);
      }
    });
  }, 120_000);

  test('an activated brain is taken over from a home that never wrote to it', async () => {
    const root = temp('activated');
    await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
    await on(oldHome, () => claimWorktree(engine, 'default', root));
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true');
    await on(newHome, async () => {
      expect(await retire()).toMatchObject({ mode: 'classic', deactivated: true });
      await write('default', 'put_page', { slug: 'notes/fresh', content: page('Fresh', 'Fresh.') });
    });
    expect(readFileSync(join(root, 'notes', 'fresh.md'), 'utf8')).toContain('Fresh.');
  }, 120_000);

  test('once an owner is retired, an older gbrain on any machine can no longer change pages, facts or sources', async () => {
    const root = temp('older');
    await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
    await engine.executeRaw("INSERT INTO sources(id,name) VALUES('extra','extra')");
    await on(oldHome, async () => { await claimWorktree(engine, 'default', root); await write('default', 'put_page', { slug: 'notes/kept', content: page('Kept', 'Kept.') }); await disposePersistenceConsumer(engine); });
    // An older gbrain does not say that it knows retired owners. It saves an import straight to the database, with no machine id.
    const asOlder = (known: string) => engine.executeRaw("SELECT set_config('gbrain.retired_owner_aware',$1,false)", [known]);
    const overwrite = () => engine.executeRaw("UPDATE pages SET compiled_truth='From the old computer.' WHERE slug='notes/kept'");
    await asOlder('');
    await engine.transaction(async tx => { await tx.executeRaw("UPDATE pages SET compiled_truth='x' WHERE slug='notes/kept'"); throw new Error('undo'); }).catch(error => expect(error.message).toBe('undo'));
    await asOlder('1');
    await on(newHome, async () => { await registerLocalWriter(engine, 'cli'); await retire(); });
    const changes = [overwrite, () => engine.executeRaw("DELETE FROM pages WHERE slug='notes/kept'"), () => engine.executeRaw("UPDATE sources SET archived=true WHERE id='extra'"),
      () => engine.executeRaw("DELETE FROM sources WHERE id='extra'"), () => engine.executeRaw('DELETE FROM facts'),
      () => engine.executeRaw("INSERT INTO access_tokens(name,token_hash) VALUES('late','x')"), () => engine.executeRaw('UPDATE persistence_local_writers SET revoked_at=now()'), () => engine.executeRaw("INSERT INTO oauth_clients(client_id,client_name) VALUES('late','late')"), () => engine.executeRaw("INSERT INTO sources(id,name) VALUES('new','new')")];
    const refused = async () => { await asOlder(''); try { for (const change of changes) await expect(change()).rejects.toThrow('owner_retired: this brain moved to another machine'); } finally { await asOlder('1'); } };
    await refused(); // before this machine's first save
    await on(oldHome, () => retire()); // moved back at once, so no machine is retired any more
    await refused();
    await on(newHome, async () => { await claimWorktree(engine, 'default', root); await write('default', 'put_page', { slug: 'notes/first', content: page('First', 'First.') }); });
    await refused(); // and after it
    expect(await engine.executeRaw("SELECT slug FROM pages WHERE compiled_truth LIKE '%Kept.%'")).toEqual([{ slug: 'notes/kept' }]);
    expect(await engine.executeRaw('SELECT id, archived FROM sources ORDER BY id')).toEqual([{ id: 'default', archived: false }, { id: 'extra', archived: false }]);
  }, 120_000);

  test('a claim a retired machine began and the database refused does not keep the new owner out of the folder', async () => {
    const { old, root } = await movedAway();
    await expect(engine.transaction(async tx => {
      const left = await claimPhysicalRoot(tx, root, { hostId: old });
      await tx.executeRaw('INSERT INTO persistence_worktrees(id,owner_host_id) VALUES($1::uuid,$2::uuid)', [left.worktreeId, old]);
    })).rejects.toThrow('owner_retired');
    await on(newHome, () => write('default', 'put_page', { slug: 'notes/a', content: page('A', 'A.') }));
    expect(await engine.executeRaw("SELECT slug FROM pages WHERE slug='notes/a'")).toHaveLength(1);
  });

  test('a transaction that names the old id as the publisher is refused by the database', async () => {
    const { old } = await movedAway();
    await on(newHome, () => write('default', 'put_page', { slug: 'notes/a', content: page('A', 'A.') }));
    await expect(engine.transaction(async tx => {
      await declarePersistenceProtocol(tx);
      await tx.executeRaw("UPDATE persistence_requests SET state='failed' WHERE slug='notes/a'");
      await tx.executeRaw("UPDATE persistence_requests SET state='committed',consumer_host_id=$1::uuid WHERE slug='notes/a'", [old]);
    })).rejects.toThrow('owner_retired');
  });
});
