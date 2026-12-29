/**
 * #13977: a fact an older version filed on no page names its page only at the head of `context`, and keeps the old name when
 * the page is renamed. Purging the next page at that name leaves the renamed page's facts alone, and so does the repair for
 * facts of purged pages.
 *
 * PGLite, and Postgres too when DATABASE_URL is set. No embeddings.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performSync } from '../src/commands/sync.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { deletePurgedPageFacts } from '../src/core/engine-sql/page-purge.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { classifyPurgedPageFacts, countPurgedPageFacts } from '../src/core/repair/purged-page-facts.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const call = (ctx: OperationContext, name: string, params: Record<string, unknown>) =>
  operationsByName[name]!.handler(ctx, { request_id: randomUUID(), ...params }) as Promise<Record<string, any>>;
/** A fact as an older version left it: written under replica role, so no current writer guard applies. */
const unfiled = (engine: BrainEngine, fact: string, context: string) => engine.transaction(async tx => {
  await tx.executeRaw('SET LOCAL session_replication_role = replica');
  const [row] = await tx.executeRaw<{ id: number }>(`INSERT INTO facts (source_id, fact, kind, visibility, notability, source, context, valid_from)
    VALUES ('default', $1, 'fact', 'private', 'high', 'mcp:put_page', $2, now()) RETURNING id`, [fact, context]);
  return Number(row!.id);
});
const syncSettled = async (engine: BrainEngine, root: string) => {
  await performSync(engine, { sourceId: 'default', repoPath: root, noPull: true, noEmbed: true, concurrency: 1 } as never);
  await settleManagedGitEffects(engine);
};
const importPage = (engine: BrainEngine, slug: string, body: string) =>
  importFromContent(engine, slug, `---\ntitle: Example\ntype: note\n---\n# Example\n\n${body}\n`, { noEmbed: true, sourceId: 'default' });

for (const backend of testBackends()) describe(`facts filed on no page and a renamed page (${backend})`, () => {
  const databaseUrl = () => backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const managed = (run: Parameters<typeof managedBrain>[0]) => managedBrain(run, { databaseUrl: databaseUrl(),
    setup: ({ root }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); } });
  const plain = async (run: (engine: BrainEngine) => Promise<void>) => {
    const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl());
    try { await run(engine); } finally { await close(); }
  };

  for (const mode of ['direct', 'expiry'] as const) test(`${mode} purge of the next page at the old name keeps the renamed page's facts`, () => managed(async ({ engine, ctx, root }) => {
    const sync = () => syncSettled(engine, root);
    await call(ctx, 'put_page', { slug: 'notes/plan', content: '---\ntype: note\ntitle: Plan\n---\n\nA synthetic page.\n' });
    await settleManagedGitEffects(engine);
    await sync();
    const kept = [await unfiled(engine, 'Launch is in May', 'notes/plan'), await unfiled(engine, 'Launch is in Example City', 'notes/plan — entity inferred from text')];
    git(root, 'mv', 'notes/plan.md', 'notes/plan-2026.md');
    git(root, 'commit', '-q', '-m', 'rename');
    await sync();
    expect(await engine.readPageSnapshot('notes/plan-2026', { sourceId: 'default' })).not.toBeNull();
    writeFileSync(join(root, 'notes/plan.md'), '---\ntype: note\ntitle: Next plan\n---\n\nAnother page.\n');
    git(root, 'add', 'notes/plan.md');
    git(root, 'commit', '-q', '-m', 'next page');
    await sync();
    const live = await engine.readPageSnapshot('notes/plan', { sourceId: 'default' });
    await call(ctx, 'delete_page', { slug: 'notes/plan', expected_revision: live!.revision });
    if (mode === 'direct') {
      const gone = await engine.readPageSnapshot('notes/plan', { sourceId: 'default', includeDeleted: true });
      await call(ctx, 'delete_page', { slug: 'notes/plan', purge: true, expected_revision: gone!.revision });
    } else await purgeDeletedPagesCoordinated(engine, 0);
    expect(await engine.readPageSnapshot('notes/plan', { sourceId: 'default', includeDeleted: true })).toBeNull();
    expect((await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE id = ANY($1::bigint[]) AND expired_at IS NULL ORDER BY id', [kept])).map(r => Number(r.id))).toEqual(kept);
  }), 240_000);

  test('a page renamed back to its name takes its facts with it when it is purged', () => plain(async engine => {
    await importPage(engine, 'notes/plan', 'The plan.');
    await unfiled(engine, 'before the rename', 'notes/plan');
    await engine.updateSlug('notes/plan', 'notes/plan-2026', { sourceId: 'default' });
    expect(await deletePurgedPageFacts(engine, 'default', 'notes/plan')).toBe(0);
    await engine.updateSlug('notes/plan-2026', 'notes/plan', { sourceId: 'default' });
    expect(await deletePurgedPageFacts(engine, 'default', 'notes/plan')).toBe(1);
  }), 120_000);

  for (const slug of ['notes/plan', 'agenda']) test(`the repair for facts of purged pages does not call a fact purged that a renamed page may own (${slug})`, () => plain(async engine => {
    await importPage(engine, slug, 'The plan.');
    await unfiled(engine, 'from the renamed page', slug);
    await engine.updateSlug(slug, 'notes/plan-2026', { sourceId: 'default' });
    await unfiled(engine, 'from the next page', slug);
    await engine.executeRaw("INSERT INTO page_purges (source_id, content_hash, slug, request_id) VALUES ('default', 'a hash', $1, $2)", [slug, randomUUID()]);
    const classes = Object.fromEntries(await Promise.all((await classifyPurgedPageFacts(engine, ['default'])).map(async row =>
      [(await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE id = $1', [row.id]))[0]!.fact, `${row.class}: ${row.reason}`])));
    expect(classes).toEqual({ ...(slug.includes('/') ? { 'from the renamed page': 'ambiguous: no_purge_record' } : {}), 'from the next page': 'evidenced: page_purge_recorded' });
    expect(await countPurgedPageFacts(engine, ['default'], 10)).toEqual({ evidenced: 1, ambiguous: slug.includes('/') ? 1 : 0, capped: false });
  }), 120_000);
});
