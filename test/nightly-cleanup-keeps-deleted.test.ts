/**
 * The nightly cleanup deletes no page and no archived source for good.
 *
 * Protects: the cycle's purge phase leaves every deleted page, its versions and every archived source stored, whatever
 * their age, counts them without naming them and stays `ok`; it never hides or deletes a live page whose input was deleted
 * long ago; it still finishes a purge an owner ordered that a park held, and touches no other deleted page then; a purge a
 * person orders still deletes; and concept synthesis leaves a hidden concept alone once anyone but a job wrote on it.
 *
 * PGLite always; Postgres with DATABASE_URL (test/postgres-unit-arms.txt).
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { __setChatTransportForTests } from '../src/core/ai/gateway.ts';
import { runCycle } from '../src/core/cycle.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { makePurgeHandler } from '../src/core/minions/handlers/purge.ts';
import { operations } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import * as preparedMaintenance from '../src/core/persistence/prepared-maintenance.ts';
import { formatSoftDelete, softDeleteSource } from '../src/core/destructive-guard.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { age, atom, CONCEPT, deletePage, MODEL, NEW, put, raw, synthesize, unmanagedWhile } from './helpers/concept-rebuild-9653.ts';

afterEach(() => __setChatTransportForTests(null));
const MINE = 'My own plan, written by hand.';
type Brain = { engine: BrainEngine; ctx: OperationContext; root: string };
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'pipe' });
const setup = ({ root }: { root: string }) => { git(root, 'init', '-q', '-b', 'main'); git(root, 'commit', '-q', '--allow-empty', '-m', 'start'); };
const note = (body: string) => `---\ntitle: Plan\ntype: note\nvisibility: world\n---\n${body}`;
const file = (root: string, slug: string) => { const path = join(root, `${slug}.md`); return existsSync(path) ? readFileSync(path, 'utf8') : null; };
async function call({ engine, ctx }: Brain, name: string, params: Record<string, unknown> & { slug: string }): Promise<Record<string, any>> {
  const revision = (await engine.readPageSnapshot(params.slug, { sourceId: 'default', includeDeleted: true }))?.revision;
  return await operations.find(op => op.name === name)!.handler({ ...ctx, viaSubagent: false } as OperationContext, { request_id: randomUUID(), ...(revision ? { expected_revision: revision } : {}), ...params }) as Record<string, any>;
}
const purgeByHand = (brain: Brain, slug: string) => call(brain, 'delete_page', { slug, purge: true });
async function stored(engine: BrainEngine, slug: string) {
  const [row] = await engine.executeRaw<{ rows: number; live: number; body: string | null; versions: number }>(`SELECT count(*)::int AS rows, count(*) FILTER (WHERE deleted_at IS NULL)::int AS live, max(compiled_truth) AS body,
    (SELECT count(*)::int FROM page_versions v JOIN pages p ON p.id = v.page_id WHERE p.source_id = 'default' AND p.slug = $1) AS versions FROM pages WHERE source_id = 'default' AND slug = $1`, [slug]);
  return row!;
}
const nightly = async (engine: BrainEngine, root: string, managed: boolean) => (await unmanagedWhile(engine, !managed, () => withEnv({ GBRAIN_CONSENT: undefined },
  () => runCycle(engine, { brainDir: root, phases: ['purge'], sourceId: 'default' })))).phases.find(phase => phase.phase === 'purge')!;
async function built({ engine, ctx, root }: Brain): Promise<void> {
  await engine.setConfig('models.dream.synthesize', MODEL);
  for (const i of [0, 1, 2, 3, 4, 5]) await put(ctx, atom(i), `Atom ${i} about storage.`);
  await synthesize(engine, root, [0, 1, 2, 3, 4]);
}
async function archivedLongAgo(engine: BrainEngine, id: string): Promise<void> {
  await raw(engine, `INSERT INTO sources (id, name, archived, archived_at, archive_expires_at) VALUES ($1, $1, true, now() - interval '200 hours', now() - interval '128 hours')`, [id]);
  await raw(engine, `INSERT INTO pages (source_id, slug, type, title, compiled_truth) VALUES ($1, 'notes/shelved', 'note', 'Shelved', 'Kept text.')`, [id]);
}
const sources = async (engine: BrainEngine, id: string) => (await engine.executeRaw(`SELECT p.compiled_truth FROM sources s JOIN pages p ON p.source_id = s.id WHERE s.id = $1`, [id])).length;

for (const backend of testBackends()) {
  const options = { databaseUrl: backend === 'postgres' ? requirePostgresTestDatabase() : undefined, setup };
  for (const managed of [true, false]) describe(`${backend}, managed writes ${managed ? 'on' : 'off'}`, () => {
    test('keeps deleted pages and archived sources past the window, says how many, and a purge a person orders still removes them', async () => {
      await managedBrain(async brain => {
        const { engine, ctx, root } = brain;
        await put(ctx, 'notes/live', 'Live.', 'note'); await put(ctx, 'notes/gone', MINE, 'note'); await put(ctx, 'notes/other', 'Other.', 'note');
        const receipt = await deletePage(engine, ctx, 'notes/gone');
        expect(String(receipt.recoverable_until)).toContain('stays stored');
        expect(String(receipt.recoverable_until)).toContain('gbrain delete <slug> --purge');
        await deletePage(engine, ctx, 'notes/other');
        for (const slug of ['notes/gone', 'notes/other']) await age(engine, slug, 5000);
        await archivedLongAgo(engine, 'shelf');
        const before = await stored(engine, 'notes/gone');
        for (let night = 0; night < 2; night++) {
          const phase = await nightly(engine, root, managed);
          expect(phase).toMatchObject({ status: 'ok', details: { purged_pages_count: 0, purged_sources_count: 0, kept_deleted_pages_count: 2, kept_archived_sources_count: 1 } });
          expect(phase.summary).toContain('2 deleted page(s) and 1 archived source(s) kept');
          expect(phase.summary).toContain('gbrain pages purge-deleted');
          expect(phase.summary).toContain('gbrain sources purge <id>');
          expect(JSON.stringify(phase)).not.toMatch(/notes\/|shelf/);
          expect(await stored(engine, 'notes/gone')).toEqual(before);
          expect(await sources(engine, 'shelf')).toBe(1);
        }
        await purgeByHand(brain, 'notes/gone');
        expect((await stored(engine, 'notes/gone')).rows).toBe(0);
        const job = await unmanagedWhile(engine, !managed, () => makePurgeHandler(engine)({ name: 'purge', data: {} } as never)) as { pagesPurged: number; sourcesPurged: string[] };
        expect(job).toMatchObject({ pagesPurged: 1, sourcesPurged: ['shelf'] });
        expect((await stored(engine, 'notes/other')).rows).toBe(0);
      }, options);
    }, 300_000);

    for (const replaced of [true, false]) test(`never hides or deletes a page a person ${replaced ? 'deleted and wrote again' : 'rewrote'}, however long ago its input was deleted`, async () => {
      await managedBrain(async brain => {
        const { engine, ctx, root } = brain;
        await built(brain);
        if (replaced) await deletePage(engine, ctx, CONCEPT);
        await call(brain, 'put_page', { slug: CONCEPT, content: note(MINE) });
        await call(brain, 'put_page', { slug: CONCEPT, content: note(`${MINE} Second version.`) });
        await deletePage(engine, ctx, atom(0));
        await age(engine, atom(0), 5000);
        await settleManagedGitEffects(engine);
        const before = await stored(engine, CONCEPT), onDisk = file(root, CONCEPT);
        expect(before).toMatchObject({ rows: 1, live: 1 });
        for (let night = 0; night < 2; night++) expect((await nightly(engine, root, managed)).status).toBe('ok');
        await settleManagedGitEffects(engine);
        expect(await stored(engine, CONCEPT)).toEqual(before);
        expect(file(root, CONCEPT)).toBe(onDisk);
        expect((await stored(engine, atom(0))).rows).toBe(1);
      }, options);
    }, 300_000);

    test('finishes a purge an owner ordered that was held, and touches no other deleted page', async () => {
      await managedBrain(async brain => {
        const { engine, ctx, root } = brain;
        await call(brain, 'put_page', { slug: 'notes/origin', content: '---\ntitle: Origin\ntype: note\nvisibility: private\n---\nPrivate origin.' });
        await call(brain, 'put_page', { slug: 'notes/derived', content: '---\ntitle: Derived\ntype: note\nvisibility: world\nderived_from: [notes/origin.md]\n---\nFrom the origin.' });
        for (const slug of ['notes/bystander', 'notes/live-a', 'notes/live-b']) await put(ctx, slug, 'A page.', 'note');
        const failing = spyOn(preparedMaintenance, 'publishMaintenancePages').mockImplementation(async () => { throw new Error('forced label failure'); });
        try { expect((await purgeByHand(brain, 'notes/origin')).purge_held?.code).toBe('derived_origin_parked'); } finally { failing.mockRestore(); }
        await deletePage(engine, ctx, 'notes/bystander');
        await age(engine, 'notes/bystander', 5000);
        await age(engine, 'notes/origin', 5000);
        await raw(engine, `UPDATE op_checkpoints c SET completed_keys = jsonb_set(c.completed_keys, ARRAY['0', k.key], to_jsonb(floor(extract(epoch FROM p.deleted_at)*1000000)::bigint::text))
          FROM pages p, (VALUES ('deleted_us'), ('held_deleted_us')) AS k(key) WHERE p.id::text = c.fingerprint AND (c.completed_keys->0) ? k.key`);
        await call(brain, 'put_page', { slug: 'notes/derived', content: '---\ntitle: Derived\ntype: note\nvisibility: private\nderived_from: [notes/origin.md]\n---\nFrom the origin.' });
        // The first night releases the hold, the second removes the page.
        await nightly(engine, root, managed);
        expect((await nightly(engine, root, managed)).details).toMatchObject({ purged_pages_count: 1, purged_page_slugs: ['notes/origin'], kept_deleted_pages_count: 1 });
        expect((await stored(engine, 'notes/origin')).rows).toBe(0);
        expect((await stored(engine, 'notes/bystander')).rows).toBe(1);
      }, options);
    }, 300_000);

    test('concept synthesis replaces a hidden concept only while a job alone wrote it', async () => {
      const added: Array<[string, (brain: Brain) => Promise<unknown>]> = [
        ['nothing', async () => undefined],
        ['appended', brain => call(brain, 'append_page', { slug: CONCEPT, text: MINE })],
        ['edited', brain => call(brain, 'edit_page', { slug: CONCEPT, edits: [{ old_text: 'A narrative', new_text: `${MINE} A narrative` }] })],
        ['no record of the writer', ({ engine }) => unmanagedWhile(engine, true, () => engine.executeRaw(`UPDATE pages SET write_origin = NULL WHERE slug = $1`, [CONCEPT]))],
      ];
      for (const [what, add] of added) await managedBrain(async brain => {
        const { engine, ctx, root } = brain;
        await built(brain);
        if (!managed) await synthesize(engine, root, [0, 1, 2, 3, 4], { text: 'A narrative written without managed writes.', unmanaged: true });
        await add(brain);
        await deletePage(engine, ctx, atom(0));
        await purgeByHand(brain, atom(0));
        const before = await stored(engine, CONCEPT);
        expect(before).toMatchObject({ rows: 1, live: 0 });
        await synthesize(engine, root, [1, 2, 3, 4, 5], { text: NEW, unmanaged: !managed });
        const after = await stored(engine, CONCEPT);
        if (what === 'nothing') expect(after).toMatchObject({ rows: 1, live: 1, body: expect.stringContaining(NEW) });
        else expect({ what, ...after }).toEqual({ what, ...before });
      }, options);
    }, 600_000);
  });

  test(`archiving a source says the text stays until someone purges it (${backend})`, async () => {
    await managedBrain(async ({ engine }) => {
      await raw(engine, "INSERT INTO sources (id, name) VALUES ('shelf', 'shelf')");
      const text = formatSoftDelete((await softDeleteSource(engine, 'shelf'))!);
      expect(text).toContain('stays stored until someone deletes the source for good');
      expect(text).toContain('gbrain sources purge shelf --confirm-destructive');
      expect(text).not.toMatch(/72|Expires/);
    }, options);
  }, 120_000);
}
