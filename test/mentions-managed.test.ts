/**
 * Entity mention index on a managed-persistence brain (the slot builds'
 * shape: a git-backed source with a claimed worktree). `page_aliases` is
 * guarded by the managed-writer trigger, so derived alias rows must be
 * written through the coordinated writer, both at import and in the stale
 * sweep; sync's inline extraction runs links only.
 *
 * Regression: a derived alias write outside the coordinator (refused by the
 * guard, failing the sweep), or sync writing mention rows.
 */
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { extractManagedStaleLinks } from '../src/core/persistence/links-maintenance.ts';
import { extractStaleFromDB } from '../src/commands/extract.ts';
import { v365 } from '../src/core/schema-migrations/v365-links-marked-since.ts';
import { runReindexAliases } from '../src/commands/reindex-aliases.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { derivedAliases, mentionLinks } from './helpers/mention-brain.ts';

const put = (ctx: OperationContext, slug: string, type: string, title: string, body: string) => submitPageMutation(ctx, { operation: 'put_page',
  params: { slug, request_id: randomUUID(), content: `---\ntype: ${type}\ntitle: "${title}"\n---\n\n${body}\n` } });

test('managed brain: import writes derived aliases; sync-style extraction writes no mention rows; extract --stale links them', async () => {
  await managedBrain(async ({ engine, ctx }) => {
    await engine.setConfig('schema_pack', 'gbrain-base-v2');
    await put(ctx, 'crm/123', 'crm', 'CRM record: Quormiro Capital', 'Account code: QUCO');
    await put(ctx, 'tickets/t1', 'ticket', 'Ticket 1', 'Customer: QUCO\nStatus: Open');
    await disposePersistenceConsumer(engine);
    expect(await derivedAliases(engine, 'crm/123')).toEqual(['declared:quco (cs)', 'subject:quormiro capital']);
    await extractManagedStaleLinks(engine, { sourceId: 'default', mentions: false });
    expect(await mentionLinks(engine)).toEqual([]);
    const r = await extractStaleFromDB(engine, { dryRun: false, jsonMode: false, quiet: true, catchUp: true });
    expect(r.mentions).toMatchObject({ state: 'complete', remaining: 0 });
    expect(await mentionLinks(engine)).toEqual(['tickets/t1 -> crm/123']);
    // Derived rows refresh through the coordinated writer in the sweep and in reindex --aliases.
    await engine.executeRaw("UPDATE page_mention_state SET alias_revision = NULL");
    await extractStaleFromDB(engine, { dryRun: false, jsonMode: false, quiet: true, catchUp: true });
    await runReindexAliases(engine, ['--json']);
    expect(await derivedAliases(engine, 'crm/123')).toEqual(['declared:quco (cs)', 'subject:quormiro capital']);
  });
}, 180_000);

for (const databaseUrl of [undefined, ...(process.env.DATABASE_URL ? [process.env.DATABASE_URL] : [])]) {
  test(`managed brain (${databaseUrl ? 'postgres' : 'pglite'}): after an upgrade the sweep reads the links again of pages with closed rows, and of no others`, async () => {
    await managedBrain(async ({ engine, ctx }) => {
      await put(ctx, 'companies/acme-example', 'company', 'Acme Example', 'A company.');
      await put(ctx, 'people/alice-example', 'person', 'Alice Example', `Alice writes.\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
| 1 | Talks with [[companies/acme-example]] | fact | 1.0 | private | medium | 2026-01-01 |  | note |  |
\n<!--- gbrain:facts:end -->`);
      await disposePersistenceConsumer(engine);
      const sweep = () => extractStaleFromDB(engine, { dryRun: false, jsonMode: false, quiet: true, catchUp: true });
      await sweep();
      const marks = async () => (await engine.executeRaw<{ origin_field: string | null }>("SELECT origin_field FROM links l JOIN pages p ON p.id = l.from_page_id WHERE p.slug = 'people/alice-example'")).map(l => l.origin_field);
      expect(await marks()).toEqual(['private_fact']);
      const revisions = () => engine.executeRaw('SELECT slug, updated_at, content_hash, knowledge_revision FROM pages ORDER BY slug');
      const before = await revisions();
      await engine.executeRaw('UPDATE links SET origin_field = NULL');
      await engine.executeRaw('UPDATE page_mention_state SET mention_version = 8');
      await engine.executeRaw(v365.sql!);
      expect((await sweep()).pagesProcessed).toBe(0);
      expect(await engine.executeRaw('SELECT slug FROM pages WHERE links_extracted_at IS NULL')).toEqual([{ slug: 'people/alice-example' }]);
      expect((await sweep()).pagesProcessed).toBe(1);
      expect(await marks()).toEqual(['private_fact']);
      expect((await sweep()).pagesProcessed).toBe(0);
      expect(await revisions()).toEqual(before);
    }, { databaseUrl });
  }, 180_000);
}
