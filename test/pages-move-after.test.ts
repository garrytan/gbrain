/**
 * What `gbrain pages move` must hold to when things go wrong or time passes.
 *
 * 1. Protects: a move that is killed at any step leaves the page whole, and the same command run again finishes it; the
 *    nightly cleanup, a sync, a delete and a restore treat the moved page as a page of its new source; every fact read out
 *    of the page goes along; nothing another reader couldn't see before is readable afterwards; a purge of the moved page
 *    also erases the copy the owner's brain kept of it before.
 * 2. Fails when: a page is in no source or in both, its text is lost, a sync takes it for deleted, a fact stays under a page
 *    that is gone, or a hidden fact opens because the page that hid it isn't in the new source.
 * 3. Real seams: the command itself, a process killed with SIGKILL, managed sync, the nightly cleanup, delete_page and
 *    restore_page, recall by a member, on PGLite and Postgres.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runPages } from '../src/commands/pages.ts';
import { runCycle } from '../src/core/cycle.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/operations.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { dropReplayedCopies } from '../src/core/persistence/kept-pages.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { setRowTier } from '../src/core/trust/page-handlers.ts';
import { age, raw, unmanagedWhile } from './helpers/concept-rebuild-9653.ts';
import { settleManagedGitEffects } from './helpers/managed-brain.ts';
import { atHead, cli, move, op, page, PRIVATE, SOURCES, sync, twoSources, where } from './helpers/pages-move.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const CLAIM = 'The vault word is QX7731';
const settle = async (engine: BrainEngine) => { for (const source of SOURCES) await settleManagedGitEffects(engine, source); };
const night = (engine: BrainEngine, root: string, sourceId: string) => withEnv({ GBRAIN_CONSENT: undefined }, () => runCycle(engine, { brainDir: root, phases: ['purge'], sourceId }));
const body = async (engine: BrainEngine, slug: string) => engine.executeRaw<{ source_id: string; text: string }>('SELECT source_id, compiled_truth AS text FROM pages WHERE slug=$1 AND deleted_at IS NULL', [slug]);

/** A fact GBrain read out of `from` and filed on no page. */
async function readOut(engine: BrainEngine, from: string, about: string, fact: string, how: Record<string, unknown> = {}): Promise<number> {
  const { id } = await unmanagedWhile(engine, true, () => engine.insertFact({ fact, kind: 'fact', source: 'mcp:put_page', source_session: `put_page:${from}`, entity_slug: about, context: from, visibility: 'world', ...how } as never, { source_id: 'default' }));
  return Number(id);
}
const facts = async (engine: BrainEngine, ids: number[]) => (await engine.executeRaw<{ source_id: string; visibility: string; context: string }>(
  'SELECT source_id, visibility, context FROM facts WHERE id=ANY($1::bigint[]) AND expired_at IS NULL ORDER BY id', [ids])).map(row => [row.source_id, row.visibility, row.context]);

for (const backend of testBackends()) describe(`[${backend}] gbrain pages move, afterwards`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  test('killed at any step, the page is whole in one source, a sync keeps it, and the same command finishes the move', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-move-kill-'));
    let database = join(dir, 'brain');
    const open = async () => {
      if (databaseUrl) { const made = await isolatedPersistencePostgres(databaseUrl); database = made.databaseUrl; return made; }
      const engine = new PGLiteEngine();
      await engine.connect({ database_path: database });
      await engine.initSchema();
      return { engine: engine as BrainEngine, close: () => engine.disconnect() };
    };
    try {
      await twoSources(undefined, async ({ engine, root, other, put }) => {
        const steps = (['private', 'default'] as const).flatMap(at => ['before_publication', 'after_publication', 'before_commit', 'after_commit'].map(step => ({ at, step, slug: `notes/${at}-${step.replace('_', '-')}` })));
        for (const { slug } of steps) await put('default', slug, page('Plan', `${CLAIM} in ${slug}.`, PRIVATE));
        await settle(engine);
        for (const { at, step, slug } of steps) {
          const bytes = readFileSync(join(root, `${slug}.md`), 'utf8');
          const [before] = await where(engine, slug);
          await disposePersistenceConsumer(engine);
          await engine.disconnect();
          const child = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, 'helpers/page-move-kill-child.ts'), backend, database, `publication:${step}`, at, slug], { env: process.env, stdout: 'pipe', stderr: 'pipe' });
          const [exit, stderr] = [await child.exited, await new Response(child.stderr).text()];
          expect([slug, child.signalCode, exit === 0 ? stderr : '']).toEqual([slug, 'SIGKILL', '']);
          await engine.connect(engine instanceof PostgresEngine ? { database_url: database, poolSize: 4 } as never : { database_path: database });

          // The dead process's claim on its Git commits lapses after two minutes; the test doesn't wait for them.
          await engine.transaction(async tx => { await declarePersistenceProtocol(tx); await tx.executeRaw("UPDATE persistence_effects SET claim_expires_at = now() WHERE state = 'running'"); });
          const cut = await where(engine, slug);
          expect(cut.map(row => row.id)).toEqual([before!.id]);
          expect((await body(engine, slug))[0]!.text).toContain(`${CLAIM} in ${slug}.`);
          expect([root, other].map(place => join(place, `${slug}.md`)).filter(existsSync).map(path => readFileSync(path, 'utf8'))).toContain(bytes);

          const again = await cli(engine, slug, '--from', 'default', '--to', 'private');
          expect([slug, again.doc.blocked]).toEqual([slug, []]);
          await cli(engine, slug, '--from', 'default', '--to', 'private', '--apply', '--expect', again.doc.hash);
          // A file already removed when the process died leaves nothing for the command to do; the next write or sync finishes that record.
          await sync(engine);
          await settle(engine);
          await sync(engine);
          expect(await where(engine, slug)).toEqual([{ id: before!.id, source_id: 'private', source_path: `${slug}.md` }]);
          expect([atHead(root, `${slug}.md`), existsSync(join(root, `${slug}.md`)), atHead(other, `${slug}.md`)]).toEqual([null, false, bytes]);
        }
      }, { open });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 280_000);

  test('the nightly cleanup and a sync leave the moved page alone, and it can be deleted and restored in its new source', () => twoSources(databaseUrl, async ({ engine, ctx, root, other, put }) => {
    await put('default', 'notes/plan', page('Plan', `${CLAIM}.`, PRIVATE));
    await settle(engine);
    const [before] = await where(engine, 'notes/plan');
    await move(engine, ['notes/plan'], 'default', 'private');
    for (const [source, dir] of [['default', root], ['private', other]] as const) await night(engine, dir, source);
    await sync(engine);
    expect(await where(engine, 'notes/plan')).toEqual([{ id: before!.id, source_id: 'private', source_path: 'notes/plan.md' }]);
    expect(await engine.executeRaw('SELECT 1 FROM kept_pages')).toEqual([]);

    const call = async (name: string) => op(name).handler({ ...ctx, sourceId: 'private', viaSubagent: false } as OperationContext, { slug: 'notes/plan', source_id: 'private', request_id: randomUUID(),
      expected_revision: (await engine.readPageSnapshot('notes/plan', { sourceId: 'private', includeDeleted: true }))!.revision });
    await call('delete_page');
    await settle(engine);
    expect(await where(engine, 'notes/plan')).toEqual([]);
    await call('restore_page');
    await settle(engine);
    await sync(engine);
    expect((await body(engine, 'notes/plan')).map(row => [row.source_id, row.text.includes(CLAIM)])).toEqual([['private', true]]);
    expect(atHead(other, 'notes/plan.md')).toContain(CLAIM);
  }), 240_000);

  test('facts read out of the page go along, also those from before it was renamed, and come back with it', () => twoSources(databaseUrl, async ({ engine, put }) => {
    await put('default', 'notes/plan', page('Plan', `${CLAIM}.`));
    await settle(engine);
    const now = await readOut(engine, 'notes/plan', 'people/alice-example', `${CLAIM}.`);
    const former = await readOut(engine, 'notes/draft', 'people/alice-example', 'The launch is in May.');
    await raw(engine, "UPDATE pages SET created_at = now() - interval '2 days' WHERE slug = 'notes/plan'");
    await raw(engine, "INSERT INTO slug_rename_history (source_id, old_slug, new_slug) VALUES ('default', 'notes/draft', 'notes/plan')");
    const other = await readOut(engine, 'notes/else', 'people/alice-example', 'Something else.');
    const { preview } = await move(engine, ['notes/plan'], 'default', 'private');
    expect(preview.pages[0].counts.facts).toBeGreaterThanOrEqual(1);
    expect(await facts(engine, [now, former, other])).toEqual([['private', 'world', 'notes/plan'], ['private', 'world', 'notes/plan'], ['default', 'world', 'notes/else']]);
    await move(engine, ['notes/plan'], 'private', 'default', '--open');
    expect(await facts(engine, [now, former, other])).toEqual([['default', 'world', 'notes/plan'], ['default', 'world', 'notes/plan'], ['default', 'world', 'notes/else']]);
  }), 240_000);

  test('a fact stays hidden when the page that hid it is not in the new source', () => twoSources(databaseUrl, async ({ engine, put }) => {
    await engine.updateSourceConfig('private', { private_to: null });
    await put('default', 'notes/plan', page('Plan', 'The plan.'));
    await put('default', 'people/hidden-example', page('Hidden', 'Someone.', PRIVATE));
    await put('default', 'notes/diary', page('Diary', 'My diary.', PRIVATE));
    await put('default', 'notes/closed', page('Closed', 'Closed.', PRIVATE));
    await settle(engine);
    const aboutHidden = await readOut(engine, 'notes/plan', 'people/hidden-example', 'Hidden Example is ill.');
    const bareName = await readOut(engine, 'notes/plan', 'hidden-example', 'Hidden Example moved house.');
    const fileName = await readOut(engine, 'notes/plan', 'hidden-example.md', 'Hidden Example sold the car.');
    const filed = await readOut(engine, 'notes/plan', 'people/hidden-example', 'Hidden Example resigned.', { source: 'cli:extract-conversation-facts', source_session: null });
    await unmanagedWhile(engine, true, () => engine.executeRaw("UPDATE facts SET source_markdown_slug='notes/plan' WHERE id=$1", [filed]));
    const fromDiary = await readOut(engine, 'notes/diary', 'notes/plan', 'The plan is a bluff.');
    const aboutClosed = await readOut(engine, 'notes/diary', 'notes/closed', 'It closed in May.');
    await move(engine, ['notes/plan', 'notes/closed'], 'default', 'private');
    expect(await facts(engine, [aboutHidden, bareName, fileName, filed, fromDiary, aboutClosed])).toEqual([
      ['private', 'private', 'notes/plan'], ['private', 'private', 'notes/plan'], ['private', 'private', 'notes/plan'], ['private', 'private', 'notes/plan'], ['default', 'world', 'notes/diary'], ['default', 'private', 'notes/diary']]);
  }), 240_000);

  test('nor does a fact open that was saved another way, or is about a page limited to some readers', () => twoSources(databaseUrl, async ({ engine, put }) => {
    await engine.updateSourceConfig('private', { private_to: null });
    await put('default', 'notes/plan', page('Plan', 'The plan.'));
    await put('default', 'people/named-example', page('Named', 'Someone.', "readable_by: ['member:alice-example']\n"));
    await put('default', 'notes/diary', page('Diary', 'My diary.', PRIVATE));
    await put('default', 'notes/closed', page('Closed', 'Closed.', PRIVATE));
    await settle(engine);
    const saved = { source: 'mcp:extract_facts', source_session: null };
    const aboutNamed = await readOut(engine, 'notes/plan', 'people/named-example', 'Named Example is ill.');
    const fromDiary = await readOut(engine, 'notes/diary', 'notes/plan', 'The plan is a bluff.', saved);
    const fromClosed = await readOut(engine, 'notes/closed', 'people/open-example', 'It closed in May.', saved);
    const fromSession = await readOut(engine, 'chat-7', 'notes/plan', 'The plan has two parts.', saved);
    await move(engine, ['notes/plan', 'notes/closed'], 'default', 'private');
    expect(await facts(engine, [aboutNamed, fromDiary, fromClosed, fromSession])).toEqual([
      ['private', 'private', 'notes/plan'], ['default', 'world', 'notes/diary'], ['default', 'private', 'notes/closed'], ['private', 'world', 'chat-7']]);
  }), 240_000);

  test('nor one whose page is gone but covered by a folder rule, nor one another source made from the page, and a confirmed fact stays confirmed', () => twoSources(databaseUrl, async ({ engine, put }) => {
    await engine.updateSourceConfig('private', { private_to: null });
    await unmanagedWhile(engine, true, () => engine.executeRaw("INSERT INTO sources(id, name, config) VALUES ('third', 'third', '{}'::jsonb)"));
    await put('default', 'notes/plan', page('Plan', 'The plan.'));
    await settle(engine);
    await engine.executeRaw("INSERT INTO access_policy_state(source_id) VALUES ('default') ON CONFLICT DO NOTHING");
    await engine.executeRaw("INSERT INTO access_rules(source_id, rule_id, prefix, readable_by, revision) VALUES ('default', 'closed-folder', 'closed/', ARRAY['member:alice-example'], 1)");
    const saved = { source: 'mcp:extract_facts', source_session: null };
    const ruled = await readOut(engine, 'closed/gone', 'notes/plan', 'The plan is a bluff.', saved);
    const aboutRuled = await readOut(engine, 'notes/plan', 'closed/person-example', 'Person Example left town.');
    const free = await readOut(engine, 'open/gone', 'notes/plan', 'The plan has two parts.', saved);
    const confirmed = await readOut(engine, 'notes/plan', 'people/open-example', 'Open Example wrote it.');
    expect(await unmanagedWhile(engine, true, () => setRowTier(engine, { table: 'facts', id: confirmed, sourceId: 'default', tier: 'user_confirmed', ceiling: 'user_confirmed' }))).toBe(true);
    const { id: elsewhere } = await unmanagedWhile(engine, true, () => engine.insertFact({ fact: 'A plan exists.', kind: 'fact', source: 'cli:think', visibility: 'world' } as never, { source_id: 'third' }));
    await engine.executeRaw("INSERT INTO derivation_inputs(derived_table, derived_id, input_table, input_id, source_id) VALUES ('facts', $1, 'pages', 'default:notes/plan', 'third')", [String(elsewhere)]);
    await move(engine, ['notes/plan'], 'default', 'private');
    expect(await facts(engine, [ruled, aboutRuled, free, confirmed])).toEqual([['private', 'private', 'closed/gone'], ['private', 'private', 'notes/plan'], ['private', 'world', 'open/gone'], ['private', 'world', 'notes/plan']]);
    expect(await engine.executeRaw('SELECT trust_tier FROM facts WHERE id=$1', [confirmed])).toEqual([{ trust_tier: 'user_confirmed' }]);
    expect(await engine.executeRaw("SELECT input_id FROM derivation_inputs WHERE derived_table='facts' AND derived_id=$1", [String(elsewhere)])).toEqual([{ input_id: 'private:notes/plan' }]);
    // A confirmed fact outlives the page it was read from. Another page of that name doesn't take it for its own and carry it on.
    const outlived = await readOut(engine, 'notes/plan', 'people/open-example', 'Open Example left.');
    expect(await unmanagedWhile(engine, true, () => setRowTier(engine, { table: 'facts', id: outlived, sourceId: 'default', tier: 'user_confirmed', ceiling: 'user_confirmed' }))).toBe(true);
    const back = await cli(engine, 'notes/plan', '--from', 'private', '--to', 'default');
    expect(back.doc.blocked.map((entry: { code: string }) => entry.code)).toEqual(['target_leftovers']);
  }), 240_000);

  test('a move of what was made from a page, cut off, is finished by the command for that page', () => twoSources(databaseUrl, async ({ engine, put }) => {
    await put('default', 'notes/plan', page('Plan', 'The plan.'));
    await put('default', 'atoms/part', `---\ntype: atom\ntitle: Part\nsource_slug: notes/plan\n---\n\nA part.\n`);
    await settle(engine);
    await move(engine, ['notes/plan'], 'default', 'private');
    expect((await where(engine, 'atoms/part')).map(row => row.source_id)).toEqual(['private']);
    await move(engine, ['atoms/part'], 'private', 'default');
    // The request of the atom's move, as a process leaves it that dies right after it was accepted.
    const again = await cli(engine, 'atoms/part', '--from', 'default', '--to', 'private');
    expect(again.doc.blocked).toEqual([]);
    installFaultHook(async (name, detail) => { if (name === 'publication:before_publication' && detail.sourceId === 'private') throw new Error('stub: the process is gone'); });
    try { await cli(engine, 'atoms/part', '--from', 'default', '--to', 'private', '--apply', '--expect', again.doc.hash); } finally { installFaultHook(undefined); }
    await engine.transaction(async tx => { await declarePersistenceProtocol(tx); await tx.executeRaw("UPDATE persistence_requests SET state='queued', completed_at=NULL, error_code=NULL, error_message=NULL WHERE intent->>'kind'='managed_maintenance_page_move' AND state<>'committed'"); });
    const seen = await cli(engine, 'notes/plan', '--from', 'default', '--to', 'private');
    expect([seen.doc.unfinished.map((move: { slug: string }) => move.slug), seen.doc.pages, seen.doc.blocked]).toEqual([['atoms/part'], [], []]);
  }), 240_000);

  test('a purge of the moved page erases the copy kept of it in the old source', () => twoSources(databaseUrl, async ({ engine, ctx, root, put }) => {
    const call = async (name: string, source: string, params: Record<string, unknown> = {}) => op(name).handler({ ...ctx, remote: false, sourceId: source, viaSubagent: false } as OperationContext, { slug: 'notes/plan', source_id: source, request_id: randomUUID(),
      expected_revision: (await engine.readPageSnapshot('notes/plan', { sourceId: source, includeDeleted: true }))!.revision, ...params });
    await put('default', 'notes/plan', page('Plan', `${CLAIM}.`, PRIVATE));
    await settle(engine);
    await call('delete_page', 'default');
    await settle(engine);
    await age(engine, 'notes/plan', 100);
    await night(engine, root, 'default');
    const [copy] = await engine.executeRaw<{ id: number }>('SELECT id FROM kept_pages');
    await runPages(engine, ['kept', 'restore', String(copy!.id), '--json']);
    await settle(engine);
    await move(engine, ['notes/plan'], 'default', 'private');
    expect(await engine.executeRaw('SELECT source_id, slug FROM kept_pages')).toEqual([{ source_id: 'default', slug: 'notes/plan' }]);
    // In a restored backup the same purge is replayed from its record, which names the copy.
    const [named] = await engine.executeRaw<{ key: string }>(`SELECT source_id || '/' || slug || ' ' || to_char(deleted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS key FROM kept_pages`);
    await engine.transaction(async tx => {
      expect((await dropReplayedCopies(tx, 'private', { slug: 'notes/plan', existedBy: null, backup: null, copies: [named!.key], cut: [], hashes: [] })).gone).toEqual([Number(copy!.id)]);
      expect(await tx.executeRaw('SELECT 1 FROM kept_pages')).toEqual([]);
      throw new Error('back');
    }).catch(error => { if ((error as Error).message !== 'back') throw error; });
    await call('delete_page', 'private', { purge: true });
    expect(await engine.executeRaw('SELECT source_id, slug FROM kept_pages')).toEqual([]);
    expect(await engine.executeRaw("SELECT 1 FROM kept_page_rows WHERE data::text LIKE '%QX7731%'")).toEqual([]);
  }), 240_000);
});
