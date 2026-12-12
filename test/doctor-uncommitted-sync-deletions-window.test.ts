/** A clean first bounded window of `uncommitted_sync_deletions` must not clear older, unchecked tombstones. */
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import type { Check } from '../src/commands/doctor.ts';
import { uncommittedSyncDeletionsEntry } from '../src/commands/doctor/checks/uncommitted-sync-deletions.ts';
import { DOCTOR_PATH_LIMIT, scanUncommittedDeletions } from '../src/core/uncommitted-deletions.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { managedBrain } from './helpers/managed-brain.ts';

const seed = async ({ engine, root }: { engine: BrainEngine; root: string }) => {
  const git = (args: string[], input = '') => execFileSync('git', ['-C', root, ...args], { input, encoding: 'utf8' }).trim();
  git(['init', '-q']);
  const blob = git(['hash-object', '-w', '--stdin'], 'Meadow');
  const tree = git(['mktree'], Array.from({ length: DOCTOR_PATH_LIMIT }, (_, i) => `100644 blob ${blob}\tnote-${i + 1}.md\n`).join(''));
  const stamp = 'Fixture <fixture@example.invalid> 1800000000 +0000';
  const head = git(['hash-object', '-w', '-t', 'commit', '--stdin'], ['tree ' + tree, 'author ' + stamp, 'committer ' + stamp, '', 'Seed', ''].join('\n'));
  git(['update-ref', 'HEAD', head]);
  await engine.executeRaw(`INSERT INTO pages(slug,type,title,compiled_truth,source_path,deleted_at)
    SELECT 'note-' || i, 'note', 'Meadow', 'Grass', 'note-' || i || '.md', now() FROM generate_series(0, $1::int) i ORDER BY i`, [DOCTOR_PATH_LIMIT]);
  await engine.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys)
    SELECT 'sync-delete-tombstone',id::text,jsonb_build_array(jsonb_build_object('deleted_at',deleted_at)) FROM pages WHERE slug='note-0'`);
};

test('a clean first window warns unknown and the continuation finds the older deletion', () => managedBrain(async ({ engine }) => {
  const [result] = await uncommittedSyncDeletionsEntry.run({ engine } as never) as Check[];
  const details = result!.details as { count: number; exact: boolean; truncated: boolean; health?: string; by_source: { next_after: number }[] };
  expect({ count: details.count, exact: details.exact, truncated: details.truncated }).toEqual({ count: 0, exact: false, truncated: true });
  const rest = await scanUncommittedDeletions(engine, 'default', { after: details.by_source[0]!.next_after, pathLimit: 1 });
  expect(rest.pages.map(page => [page.slug, page.deleted_by])).toEqual([['note-0', 'sync']]);
  expect(result!.message).toContain(`--after ${details.by_source[0]!.next_after}`);
  expect({ status: result!.status, health: details.health }).toEqual({ status: 'warn', health: 'unknown' });
}, { setup: seed }));
