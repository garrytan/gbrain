/** #9771: code projection freshness must not veto a history-proven one-sided Git edit. */
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { readGitSourceHolds } from '../src/core/persistence/sync-holds.ts';
import { retryHeld } from '../src/commands/sources-retry-held.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example',
  '-c', 'user.email=example@example.invalid', '-c', 'commit.gpgsign=false', ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (root: string, amend = false) => {
  git(root, 'add', '-A');
  git(root, 'commit', ...(amend ? ['--amend'] : []), '-qm', 'synthetic code');
};
const opts = { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, strategy: 'code' as const };
const before = 'def greet(name):\n    return "hello " + name\n';
const after = 'def greet(name):\n    return "welcome " + name\n';
const write = (engine: BrainEngine, sql: string, params: unknown[] = []) => engine.transaction(tx =>
  withCoordinatedWrite(tx, ['default'], () => tx.executeRaw(sql, params), TEST_WRITE_ATTRIBUTION));

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  for (const mode of ['unsealed', 'old-chunker', 'no-baseline', 'db-body', 'db-title', 'db-timeline', 'sealed-db-body', 'sealed-db-title', 'sealed-db-timeline'] as const) {
    test(`#9771 [${backend}] history-proven code import with ${mode}`, () => managedBrain(async ({ engine, root }) => {
      const codeFile = join(root, 'pkg', 'tool.py');
      await performManagedSync(engine, opts);
      if (mode === 'no-baseline') await write(engine, "UPDATE sources SET last_commit=NULL WHERE id='default'");
      else await write(engine, "UPDATE sources SET last_commit=$1 WHERE id='default'", [git(root, 'rev-parse', 'HEAD')]);

      const [page] = await engine.executeRaw<{ id: number; slug: string }>(
        "SELECT id, slug FROM pages WHERE source_id='default' AND source_path='pkg/tool.py'");
      expect(page).toBeDefined();
      await write(engine, "DELETE FROM op_checkpoints WHERE op='sync-import-provenance'");
      await write(engine, 'UPDATE pages SET knowledge_revision=$2::uuid, revision_write_request_id=NULL, text_projection_revision=NULL WHERE id=$1', [page!.id, randomUUID()]);
      if (mode === 'old-chunker') await write(engine, "UPDATE pages SET content_hash='historical-code-hash' WHERE id=$1", [page!.id]);
      if (mode.endsWith('db-body')) await write(engine, "UPDATE pages SET compiled_truth='Database-only work.' WHERE id=$1", [page!.id]);
      if (mode.endsWith('db-title')) await write(engine, "UPDATE pages SET title='Database-only title' WHERE id=$1", [page!.id]);
      if (mode.endsWith('db-timeline')) await write(engine, "UPDATE pages SET timeline='Database-only timeline' WHERE id=$1", [page!.id]);
      if (mode.startsWith('sealed-')) await write(engine, 'UPDATE pages SET text_projection_revision=knowledge_revision WHERE id=$1', [page!.id]);
      await engine.executeRaw(`UPDATE sources SET config=config || '{"mirror_read_only":true}'::jsonb WHERE id='default'`);

      writeFileSync(codeFile, after);
      // In no-baseline mode, amend the only commit so the prior content has no committed baseline in Git history.
      commit(root, mode === 'no-baseline');
      await performManagedSync(engine, { ...opts, full: true });
      if (mode === 'no-baseline') {
        expect((await retryHeld(engine, 'default')).scheduled).toBe(1);
        await performManagedSync(engine, { ...opts, full: true });
      }

      const holdSources = await readGitSourceHolds(engine, { sourceIds: ['default'] });
      const holds = holdSources.flatMap(s => s.holds).filter(r => r.path === 'pkg/tool.py');
      const current = await engine.getPage(page!.slug, { sourceId: 'default' });
      expect(readFileSync(codeFile, 'utf8')).toBe(after);
      expect(git(root, 'status', '--porcelain')).toBe('');

      if (mode === 'unsealed' || mode === 'old-chunker') {
        expect(holds).toEqual([]);
        expect(current!.compiled_truth).toBe(after);
        expect(current!.text_projection_revision).toBe(current!.knowledge_revision);
        await performManagedSync(engine, { ...opts, full: true });
        expect((await engine.getPage(page!.slug, { sourceId: 'default' }))!.knowledge_revision).toBe(current!.knowledge_revision);
      } else {
        expect(holds.map(h => h.code)).toEqual(['file_drift']);
        expect(current!.compiled_truth).toBe(mode.endsWith('db-body') ? 'Database-only work.' : before);
        if (mode.endsWith('db-title')) expect(current!.title).toBe('Database-only title');
        if (mode.endsWith('db-timeline')) expect(current!.timeline).toBe('Database-only timeline');
      }
    }, {
      databaseUrl,
      setup: ({ root }) => {
        git(root, 'init', '-q');
        mkdirSync(join(root, 'pkg'), { recursive: true });
        writeFileSync(join(root, 'pkg', 'tool.py'), before);
        commit(root);
      },
    }), 180_000);
  }
}
