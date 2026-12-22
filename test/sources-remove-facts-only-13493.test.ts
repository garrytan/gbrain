/**
 * #13493: `sources_remove` counted pages only, so a source that held facts or attachments and no page was deleted with
 * everything in it, without `confirm_destructive`, and its dry run said `pages_deleted: 0`.
 *
 * Protects, through the tool dispatch agents use (local and remote callers, a brain without managed persistence):
 * - without the confirmation nothing is deleted, and the refusal tells the agent to ask the user and what would be lost;
 * - the preview and the receipt count facts and attachments; a managed brain's preview does too;
 * - a fact saved while the removal runs is not lost.
 * Controls: a source with pages still refuses, a confirmed removal and an empty source still go.
 * PGLite always; Postgres too when DATABASE_URL is set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { removeSource } from '../src/core/sources-ops.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const SOURCE = 'agent-notes';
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

  test('a managed brain\'s preview counts facts, and its removal still asks first', async () => {
    await addFacts();
    const home = mkdtempSync(join(tmpdir(), 'sources-remove-13493-'));
    try {
      await withEnv({ GBRAIN_HOME: home }, async () => {
        await registerLocalWriter(engine(), 'cli');
        await engine().executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
        expect((await call(false, { dry_run: true })).body).toMatchObject({ dryRun: true, facts_deleted: 2 });
        expect((await call(false)).body).toMatchObject({ fix: { next: 'ask_user', consent: ['destructive'] } });
      });
    } finally { rmSync(home, { recursive: true, force: true }); }
    expect([await count('sources'), await count('facts')]).toEqual([1, 2]);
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
