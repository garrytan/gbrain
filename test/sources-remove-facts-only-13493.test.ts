/**
 * #13493: `sources_remove` counted pages only, so a source that held facts or attachments and no page was deleted with
 * everything in it, without `confirm_destructive`, and its dry run said `pages_deleted: 0`.
 *
 * Protects, through the tool dispatch agents use (local and remote callers, a brain without managed persistence):
 * - without the confirmation nothing is deleted, and the refusal tells the agent to ask the user and what would be lost;
 * - memory proposals, take proposals, open loops and stored secrets count as well, here and for `gbrain sources remove`;
 * - the preview and the receipt count facts and attachments; on a managed brain `gbrain sources remove` and `purge` count them
 *   too, in the preview and in the refusal, say that the files may not hold the values of stored secrets, name contact facts
 *   on people's pages as retired and not deleted, and still ask for the confirmation when the count fails;
 * - a fact saved while the removal runs is not lost, nor is a source that takes the place of the one being removed;
 * - the refusal's next step keeps `keep_storage`, and files the source committed to its folder count too.
 * Controls: a source with pages still refuses, a confirmed removal and an empty source still go.
 * PGLite always; Postgres too when DATABASE_URL is set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { assessDestructiveImpact, checkDestructiveConfirmation, formatImpact } from '../src/core/destructive-guard.ts';
import { writeOwnedState } from '../src/core/owned-folder/writer.ts';
import { runManagedSourceLifecycle } from '../src/core/persistence/source-lifecycle.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { removeSource } from '../src/core/sources-ops.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const SOURCE = 'agent-notes';
const OTHER_SAVED = [
  ['memory_proposals', '1 memory proposals', `INSERT INTO memory_proposals (principal_kind, principal_id, request_id, system, external_id, member_id, source_id, source_incarnation, kind, operation, slug, payload_digest, authority, expires_at)
    SELECT 'oauth_client', 'client-example', gen_random_uuid(), 'example', 'x-1', 'bob-example', id, incarnation, 'timeline', 'add_timeline_entry', 'people/bob-example', 'digest', '{}', now() + interval '1 day' FROM sources WHERE id = $1`],
  ['take_proposals', '1 take proposals', `INSERT INTO take_proposals (source_id, page_slug, content_hash, prompt_version, proposal_run_id, claim_text, kind, holder, weight, model_id)
    VALUES ($1, 'notes/widget-co', 'hash', 'v1', 'run-1', 'Widget Co will grow.', 'take', 'people/bob-example', 0.5, 'model-example')`],
  ['open_loops', '1 open loops', `INSERT INTO open_loops (source_id, dedup_key, loop_type, summary, detector) VALUES ($1, 'loop-1', 'commitment_owed_by_me', 'Send the contract to Bob Example.', 'manual')`],
  ['secret_store', '1 stored secrets', `INSERT INTO secret_store (id, source_id, rule, ciphertext, nonce, tag, key_id, value_mac) VALUES ('ss_0123456789ab', $1, 'example', 'c', 'n', 't', repeat('a', 16), repeat('b', 64))`],
] as const;
const backends = testBackends();
const engines = new Map<string, BrainEngine>();
let closePostgres: (() => Promise<void>) | undefined;

beforeAll(async () => {
  if (backends.includes('pglite')) { const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); engines.set('pglite', pglite); }
  if (backends.includes('postgres')) { const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!); engines.set('postgres', pg.engine); closePostgres = pg.close; }
}, 120_000);
afterAll(async () => { await engines.get('pglite')?.disconnect(); await closePostgres?.(); });

for (const backend of backends) describe(`[${backend}] sources_remove on a source with no page`, () => {
  const engine = () => engines.get(backend)!;
  const count = async (table: 'facts' | 'files' | 'pages' | 'sources') =>
    (await engine().executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE ${table === 'sources' ? 'id' : 'source_id'} = $1`, [SOURCE]))[0]!.n;
  const addFact = (fact: string) => engine().insertFact({ fact, kind: 'fact', entity_slug: 'people/bob-example', source: 'test', visibility: 'world' }, { source_id: SOURCE });
  const addFacts = async () => { await addFact('Bob Example prefers morning calls.'); await addFact('The widget-co contract ends in June.'); };
  const addFile = () => engine().executeRaw(`INSERT INTO files (source_id, filename, storage_path, mime_type, content_hash)
    VALUES ($1, 'contract.pdf', 'agent-notes/contract.pdf', 'application/pdf', 'hash-example')`, [SOURCE]);
  const call = async (remote: boolean, params: Record<string, unknown> = {}) => {
    const result = await dispatchToolCall(engine(), 'sources_remove', { id: SOURCE, ...params }, { remote, ...(remote
      ? { transport: 'http' as const, sourceId: SOURCE, auth: { token: 'token-example', clientId: 'client-example', scopes: ['read', 'write', 'sources_admin'], sourceId: SOURCE } } : {}) });
    return { isError: result.isError === true, body: JSON.parse(result.content[0]!.text) as Record<string, any> };
  };

  beforeEach(async () => {
    await engine().executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
    await engine().executeRaw('DELETE FROM sources WHERE id = $1', [SOURCE]);
    await engine().executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [SOURCE]);
  });

  for (const remote of [false, true]) {
    test(`facts only, remote=${remote}: refused with a question for the user, and the facts stay`, async () => {
      await addFacts();
      const { isError, body } = await call(remote);
      expect([await count('sources'), await count('facts')]).toEqual([1, 2]);
      expect(isError).toBe(true);
      expect(body).toMatchObject({ code: 'confirmation_required', fix: { next: 'ask_user', consent: ['destructive'] } });
      expect(body.message).toContain('2 facts');
      expect(body.fix.user_message).toContain('permanently deletes 2 facts');
    });

    test(`an attachment only, remote=${remote}: refused, and it stays`, async () => {
      await addFile();
      const { body } = await call(remote);
      expect([await count('sources'), await count('files')]).toEqual([1, 1]);
      expect(body).toMatchObject({ code: 'confirmation_required', fix: { next: 'ask_user' } });
      expect(body.message).toContain('1 files');
    });

    test(`the preview counts facts and attachments and deletes nothing, remote=${remote}`, async () => {
      await addFacts();
      await addFile();
      const { isError, body } = await call(remote, { dry_run: true });
      expect(isError).toBe(false);
      expect(body).toMatchObject({ dryRun: true, pages_deleted: 0, facts_deleted: 2, files_deleted: 1 });
      expect([await count('sources'), await count('facts'), await count('files')]).toEqual([1, 2, 1]);
    });
  }

  test.each(OTHER_SAVED)('%s only: refused, counted in the preview, and gbrain sources remove asks too', async (table, words, insert) => {
    await engine().executeRaw(insert, [SOURCE]);
    const rows = async () => (await engine().executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE source_id = $1`, [SOURCE]))[0]!.n;
    const { body } = await call(false);
    expect([await count('sources'), await rows()]).toEqual([1, 1]);
    expect(body).toMatchObject({ code: 'confirmation_required', fix: { next: 'ask_user' } });
    expect(body.message).toContain(words);
    expect((await call(false, { dry_run: true })).body).toMatchObject({ dryRun: true, other_deleted: { [table]: 1 } });
    const impact = (await assessDestructiveImpact(engine(), SOURCE))!;
    expect(impact.summary).toContain(words);
    for (const opts of [{}, { yes: true }]) expect(checkDestructiveConfirmation(impact, opts)).toContain('--confirm-destructive');
    expect(checkDestructiveConfirmation(impact, { confirmDestructive: true })).toBeNull();
    expect((await call(false, { confirm_destructive: true })).body).toMatchObject({ dryRun: false, other_deleted: { [table]: 1 } });
    expect([await count('sources'), await rows()]).toEqual([0, 0]);
  });

  test('a fact saved after the count and before the delete is not lost', async () => {
    let saved = false;
    const racing = new Proxy(engine(), { get: (target, key) => {
      const value = Reflect.get(target, key, target) as unknown;
      if (key === 'transaction') return async (...args: Parameters<BrainEngine['transaction']>) => {
        const result = await target.transaction(...args);
        if (!saved) { saved = true; await addFact('Saved while the removal ran.'); }
        return result;
      };
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    await expect(removeSource(racing, { id: SOURCE, remote: false })).rejects.toMatchObject({ code: 'confirmation_required' });
    expect(saved).toBe(true);
    expect([await count('sources'), await count('facts')]).toEqual([1, 1]);
    const [claims] = await engine().executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM episode_source_cleanup_claims WHERE source_id = $1', [SOURCE]);
    expect(claims!.n).toBe(0);
  });

  test('a source that replaces the one being removed is not deleted unasked', async () => {
    let locked = false, deleting = false;
    const during = (tx: BrainEngine): BrainEngine => new Proxy(tx, { get: (target, key) => {
      const value = Reflect.get(target, key, target) as unknown;
      if (key === 'executeRaw') return async (sql: string, params?: unknown[]) => {
        if (sql.includes('DELETE FROM sources')) deleting = true;
        if (!/^SELECT id FROM sources .* FOR UPDATE$/.test(sql)) return target.executeRaw(sql, params);
        locked = true;
        await target.executeRaw('DELETE FROM sources WHERE id = $1', [SOURCE]);
        const rows = await target.executeRaw(sql, params);
        await target.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [SOURCE]);
        return rows;
      };
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    const racing = new Proxy(engine(), { get: (target, key) => {
      const value = Reflect.get(target, key, target) as unknown;
      if (key === 'transaction') return (fn: (tx: BrainEngine) => Promise<unknown>) => target.transaction(tx => fn(during(tx)));
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    await expect(removeSource(racing, { id: SOURCE, remote: false })).rejects.toMatchObject({ code: 'not_found' });
    expect([locked, deleting]).toEqual([true, false]);
  });

  test('the refusal keeps keep_storage in every command it offers', async () => {
    await addFacts();
    const { fix } = (await call(true, { keep_storage: true })).body;
    expect(fix.mcp.arguments).toEqual({ id: SOURCE, confirm_destructive: true, keep_storage: true });
    expect([fix.argv.includes('--keep-storage'), fix.preview_argv.includes('--keep-storage')]).toEqual([true, true]);
    expect((await call(true)).body.fix.mcp.arguments).toEqual({ id: SOURCE, confirm_destructive: true });
  });

  test('files a source committed to its folder need the confirmation, unless they stay', async () => {
    await engine().executeRaw(`UPDATE sources SET config = '{"kind":"imessage"}'::jsonb WHERE id = $1`, [SOURCE]);
    const [{ incarnation }] = await engine().executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id = $1', [SOURCE]) as [{ incarnation: string }];
    await writeOwnedState(engine(), SOURCE, 'imessage', { incarnation, push_urls: [], files: { 'chat/2026-01-02.md': 'blob-example' } });
    const refused = await call(false);
    expect(await count('sources')).toBe(1);
    expect(refused.body).toMatchObject({ code: 'confirmation_required' });
    expect(refused.body.message).toContain('1 files in its folder');
    expect((await call(false, { keep_storage: true })).isError).toBe(false);
    expect(await count('sources')).toBe(0);
  });

  test('a folder that holds only its OWNER.json and README needs the confirmation, so they are not left behind', async () => {
    await engine().executeRaw(`UPDATE sources SET config = '{"kind":"imessage"}'::jsonb WHERE id = $1`, [SOURCE]);
    const [{ incarnation }] = await engine().executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id = $1', [SOURCE]) as [{ incarnation: string }];
    await writeOwnedState(engine(), SOURCE, 'imessage', { incarnation, push_urls: [], files: { 'OWNER.json': 'blob-example', 'README.md': 'blob-example' } });
    const { body } = await call(false);
    expect(await count('sources')).toBe(1);
    expect(body).toMatchObject({ code: 'confirmation_required' });
    expect(body.message).toContain('2 files in its folder');
    expect((await call(false, { confirm_destructive: true })).isError).toBe(false);
    expect(await count('sources')).toBe(0);
  });

  test('contact facts on people\'s pages need the confirmation', async () => {
    await engine().executeRaw(`UPDATE sources SET config = '{"kind":"apple-contacts"}'::jsonb WHERE id = $1`, [SOURCE]);
    const { id } = await engine().insertFact({ fact: 'Works at widget-co.', kind: 'fact', entity_slug: 'people/bob-example', source: `apple-contacts:${SOURCE}`, visibility: 'world' }, { source_id: 'default' });
    try {
      const { body } = await call(false);
      expect(body).toMatchObject({ code: 'confirmation_required' });
      expect(body.message).toContain("1 contact facts on people's pages");
      expect(body.fix.user_message).toBe(`Removing source '${SOURCE}' permanently deletes no saved data from the brain. It also retires 1 contact facts on people's pages, which are not erased. Do you want to go ahead?`);
      const [fact] = await engine().executeRaw<{ active: boolean }>('SELECT expired_at IS NULL AS active FROM facts WHERE id = $1', [id]);
      expect([await count('sources'), fact!.active]).toEqual([1, true]);
      const remote = (await call(true)).body;
      expect(remote).toMatchObject({ code: 'confirmation_required' });
      expect(remote.message).toContain("holds contact facts on people's pages");
      expect(JSON.stringify(remote)).not.toContain('1 contact');
    } finally { await engine().executeRaw('DELETE FROM facts WHERE id = $1', [id]); }
  });

  test('contact facts that arrive while the removal runs are not retired when it refuses', async () => {
    await engine().executeRaw(`UPDATE sources SET config = '{"kind":"apple-contacts"}'::jsonb WHERE id = $1`, [SOURCE]);
    await engine().putPage('people/bob-example', { type: 'person', title: 'Bob Example', compiled_truth: 'A contact.' }, { sourceId: 'default' });
    let id: number | undefined, transactions = 0;
    const arrive = async () => {
      if (id !== undefined) return;
      ({ id } = await engine().insertFact({ fact: 'Works at widget-co.', kind: 'fact', entity_slug: 'people/bob-example', source: `apple-contacts:${SOURCE}`, visibility: 'world' }, { source_id: 'default' }));
      await addFact('Saved while the removal ran.');
    };
    const racing = new Proxy(engine(), { get: (target, key) => {
      const value = Reflect.get(target, key, target) as unknown;
      if (key === 'transaction') return async (...args: Parameters<BrainEngine['transaction']>) => { if (++transactions > 1) await arrive(); return target.transaction(...args); };
      if (key === 'executeRaw') return async (sql: string, params?: unknown[]) => { if (sql.includes('kind FROM sources WHERE id=$1')) await arrive(); return target.executeRaw(sql, params); };
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    try {
      await expect(removeSource(racing, { id: SOURCE, remote: false })).rejects.toMatchObject({ code: 'confirmation_required' });
      const [fact] = await engine().executeRaw<{ active: boolean }>('SELECT expired_at IS NULL AS active FROM facts WHERE id = $1', [id]);
      expect([await count('sources'), fact!.active]).toEqual([1, true]);
    } finally {
      await engine().executeRaw('DELETE FROM facts WHERE id = $1', [id]);
      await engine().deletePage('people/bob-example', { sourceId: 'default' });
    }
  });

  test('an empty source on a brain with an older client table is still removed', async () => {
    let gone: boolean | undefined;
    await engine().transaction(async tx => {
      await tx.executeRaw('ALTER TABLE oauth_clients RENAME COLUMN deleted_at TO deleted_at_away_13493');
      gone = (await removeSource(tx, { id: SOURCE, remote: false })).dryRun === false;
      throw new Error('roll back');
    }).catch((error: Error) => { if (error.message !== 'roll back') throw error; });
    expect(gone).toBe(true);
  });

  test('attachments count wherever the files table is on the search path', async () => {
    await addFile();
    let counted: number | undefined;
    await engine().transaction(async tx => {
      await tx.executeRaw('CREATE SCHEMA elsewhere_13493');
      await tx.executeRaw('ALTER TABLE files SET SCHEMA elsewhere_13493');
      await tx.executeRaw("SELECT set_config('search_path', current_setting('search_path') || ', elsewhere_13493', true)");
      counted = (await assessDestructiveImpact(tx, SOURCE))?.fileCount;
      throw new Error('roll back');
    }).catch((error: Error) => { if (error.message !== 'roll back') throw error; });
    expect(counted).toBe(1);
  });

  test('a managed brain\'s preview counts pages and facts, and its removal still asks first', async () => {
    await engine().putPage('notes/widget-co', { type: 'note', title: 'Widget Co', compiled_truth: 'Notes.' }, { sourceId: SOURCE });
    await addFacts();
    const home = mkdtempSync(join(tmpdir(), 'sources-remove-13493-'));
    try {
      await withEnv({ GBRAIN_HOME: home }, async () => {
        await registerLocalWriter(engine(), 'cli');
        await engine().executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
        expect((await call(false, { dry_run: true })).body).toMatchObject({ dryRun: true, pages_deleted: 1, facts_deleted: 2 });
        expect((await call(false)).body).toMatchObject({ fix: { next: 'ask_user', consent: ['destructive'] } });
      });
    } finally { rmSync(home, { recursive: true, force: true }); }
    expect([await count('sources'), await count('facts')]).toEqual([1, 2]);
  });

  for (const operation of ['remove', 'purge'] as const) test(`a managed brain, gbrain sources ${operation}: the preview and the refusal say what goes`, async () => {
    const secret = OTHER_SAVED.find(([table]) => table === 'secret_store')!;
    await engine().putPage('notes/widget-co', { type: 'note', title: 'Widget Co', compiled_truth: 'The code is <REDACTED:example:ss_0123456789ab>.' }, { sourceId: SOURCE });
    await addFacts();
    await addFile();
    await engine().executeRaw(secret[2], [SOURCE]);
    if (operation === 'purge') await engine().executeRaw('UPDATE sources SET archived = true, archived_at = now() WHERE id = $1', [SOURCE]);
    const home = mkdtempSync(join(tmpdir(), 'sources-remove-13493-'));
    try {
      await withEnv({ GBRAIN_HOME: home }, async () => {
        await registerLocalWriter(engine(), 'cli');
        await engine().executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
        const preview = await runManagedSourceLifecycle(engine(), { operation, sourceId: SOURCE, dryRun: true });
        expect(preview).toMatchObject({ dry_run: true, pages_deleted: 1, facts_deleted: 2, files_deleted: 1, other_deleted: { secret_store: 1 },
          deletes: '1 pages, 2 facts, 1 files, 1 stored secrets', stored_secrets_note: expect.stringContaining(`gbrain secrets list --source ${SOURCE}`) });
        const refusal = await runManagedSourceLifecycle(engine(), { operation, sourceId: SOURCE }).then(() => null, (error: unknown) => error as { suggestion: string; fix: { user_message: string } });
        for (const text of [refusal!.suggestion, refusal!.fix.user_message]) {
          expect(text).toContain('1 pages, 2 facts, 1 files, 1 stored secrets');
          expect(text).toContain('its files may hold only <REDACTED:…> markers');
        }
        expect([await count('sources'), await count('pages'), await count('facts')]).toEqual([1, 1, 2]);
      });
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  const managed = async (run: () => Promise<void>) => {
    const home = mkdtempSync(join(tmpdir(), 'sources-remove-13493-'));
    try {
      await withEnv({ GBRAIN_HOME: home }, async () => {
        await registerLocalWriter(engine(), 'cli');
        await engine().executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
        await run();
      });
    } finally { rmSync(home, { recursive: true, force: true }); }
  };

  test('a managed brain still asks for the confirmation when the count fails', async () => {
    await addFacts();
    let failed = 0;
    const failing = (inner: BrainEngine): BrainEngine => new Proxy(inner, { get: (target, key) => {
      const value = Reflect.get(target, key, target) as unknown;
      if (key === 'transaction') return (fn: (tx: BrainEngine) => Promise<unknown>) => target.transaction(tx => fn(failing(tx)));
      if (key === 'executeRaw') return async (sql: string, params?: unknown[]) => {
        if (/SELECT COUNT\(\*\)::int AS n FROM facts /.test(sql)) { failed++; throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' }); }
        return target.executeRaw(sql, params);
      };
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    await managed(async () => {
      const refusal = await runManagedSourceLifecycle(failing(engine()), { operation: 'remove', sourceId: SOURCE }).then(() => null, (error: unknown) => error as { fix?: { consent?: string[]; user_message: string } });
      expect(refusal).toMatchObject({ code: 'invalid_params', fix: { consent: ['destructive'] } });
      expect(refusal!.fix!.user_message).toContain('with everything saved in it');
      expect(failed).toBe(1);
      expect([await count('sources'), await count('facts')]).toEqual([1, 2]);
    });
  });

  test("a managed brain names contact facts on people's pages as retired, not as deleted", async () => {
    await engine().executeRaw(`UPDATE sources SET config = '{"kind":"apple-contacts"}'::jsonb WHERE id = $1`, [SOURCE]);
    const { id } = await engine().insertFact({ fact: 'Works at widget-co.', kind: 'fact', entity_slug: 'people/bob-example', source: `apple-contacts:${SOURCE}`, visibility: 'world' }, { source_id: 'default' });
    try {
      await managed(async () => {
        const preview = await runManagedSourceLifecycle(engine(), { operation: 'remove', sourceId: SOURCE, dryRun: true });
        expect(preview).toMatchObject({ pages_deleted: 0, deletes: 'no saved data', contact_facts_retired: 1 });
        const refusal = await runManagedSourceLifecycle(engine(), { operation: 'remove', sourceId: SOURCE }).then(() => null, (error: unknown) => error as { fix: { user_message: string } });
        expect(refusal!.fix.user_message).toContain('with no saved data.');
        expect(refusal!.fix.user_message).toContain("It also retires 1 contact facts on people's pages, which are not erased.");
      });
    } finally {
      await engine().executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
      await engine().executeRaw('DELETE FROM facts WHERE id = $1', [id]);
    }
  });

  test('the note about stored secrets is in the preview without managed writes, and only when there are some', async () => {
    await addFacts();
    expect(formatImpact((await assessDestructiveImpact(engine(), SOURCE))!)).not.toContain('gbrain secrets');
    await engine().executeRaw(OTHER_SAVED.find(([table]) => table === 'secret_store')![2], [SOURCE]);
    expect(formatImpact((await assessDestructiveImpact(engine(), SOURCE))!)).toContain(`gbrain secrets list --source ${SOURCE}`);
  });

  test('pages and facts are both named, and a confirmed removal reports what went', async () => {
    await engine().putPage('notes/widget-co', { type: 'note', title: 'Widget Co', compiled_truth: 'Notes.' }, { sourceId: SOURCE });
    await addFacts();
    const refused = await call(false);
    expect(refused.body.message).toContain('1 pages, 2 facts');
    expect([await count('sources'), await count('pages'), await count('facts')]).toEqual([1, 1, 2]);
    const removed = await call(false, { confirm_destructive: true });
    expect(removed).toMatchObject({ isError: false, body: { dryRun: false, pages_deleted: 1, facts_deleted: 2 } });
    expect([await count('sources'), await count('pages'), await count('facts')]).toEqual([0, 0, 0]);
  });

  test('control: an empty source needs no confirmation', async () => {
    const empty = await call(false);
    expect(empty).toMatchObject({ isError: false, body: { dryRun: false, pages_deleted: 0 } });
    expect(empty.body).not.toHaveProperty('facts_deleted');
    expect(await count('sources')).toBe(0);
  });
});
