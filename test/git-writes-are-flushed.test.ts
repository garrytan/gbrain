/**
 * Git writes a commit's loose objects and moves the branch without flushing either, so a power cut right after a save
 * can leave the branch on empty objects. gbrain's own Git steps ask Git to flush what they write.
 * Seams: none; real repositories, and Git's own trace says how many flushes each command made.
 */
// Value: protects=the commits of the last saves when the machine loses power; fails_when=a Git step that writes an object or moves the branch does not flush it; why_new=no test looked at flushes; retires=n/a.
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commitWriteThroughFile } from '../src/core/brain-repo-durability.ts';
import { operations } from '../src/core/operations.ts';
import { commitGitTargets } from '../src/core/persistence/effect-git.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { withEnv } from './helpers/with-env.ts';

const WRITERS = ['hash-object', 'add', 'commit', 'commit-tree', 'update-ref'];

/** Every Git command `run` starts that writes objects or moves a branch, with the flushes Git counted for it. */
async function flushes(run: () => Promise<unknown>): Promise<Record<string, number[]>> {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-git-trace-')), trace = join(dir, 'trace');
  try {
    await withEnv({ GIT_TRACE2_EVENT: trace }, run);
    const names = new Map<string, string>(), counted = new Map<string, number>();
    for (const line of readFileSync(trace, 'utf8').split('\n').filter(Boolean)) {
      const event = JSON.parse(line) as { event: string; sid: string; name?: string; category?: string; count?: number; key?: string; value?: string | number };
      if (event.event === 'cmd_name') names.set(event.sid, event.name!);
      if (event.category !== 'fsync') continue;
      // Newer Git reports a counter, older Git a data event.
      if (event.event === 'counter' && event.name === 'hardware-flush') counted.set(event.sid, Number(event.count));
      if (event.event === 'data' && event.key === 'fsync/hardware-flush') counted.set(event.sid, Number(event.value));
    }
    const out: Record<string, number[]> = {};
    for (const [sid, name] of names) if (WRITERS.includes(name)) (out[name] ??= []).push(counted.get(sid) ?? 0);
    return out;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-git-flush-'));
  writeFileSync(join(root, 'a.md'), 'first\n');
  durableGitRepo(root, ['a.md']);
  writeFileSync(join(root, 'a.md'), 'second\n');
  return root;
}
const expectFlushed = (seen: Record<string, number[]>, commands: string[]) => {
  for (const command of commands) expect({ command, seen: seen[command]?.length ?? 0 }).not.toEqual({ command, seen: 0 });
  for (const [command, counts] of Object.entries(seen)) expect({ command, unflushed: counts.filter(count => count === 0).length }).toEqual({ command, unflushed: 0 });
};

test('the background commit of a page flushes its objects and the branch', async () => {
  const root = repo();
  try {
    expectFlushed(await flushes(async () => expect((await commitGitTargets(root, ['a.md'])).get('a.md')).toEqual({ git: 'committed' })), ['commit-tree', 'update-ref']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the commit of a brain without the managed writer flushes too', async () => {
  const root = repo();
  try {
    expectFlushed(await flushes(async () => expect(commitWriteThroughFile(root, join(root, 'a.md'), 'a', 'update')).toBe(true)), ['add', 'commit']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a save on a git-canonical source flushes its commit before it answers', () => managedBrain(async ({ engine, ctx }) => {
  await engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);
  const put = operations.find(op => op.name === 'put_page')!;
  expectFlushed(await flushes(async () => expect(await put.handler(ctx, { slug: 'notes/a', content: '---\ntype: note\ntitle: A\n---\n\nText.\n', request_id: randomUUID(), wait_ms: 30_000 })).toMatchObject({ state: 'committed' })), ['hash-object', 'commit-tree', 'update-ref']);
}, { setup: ({ root }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); } }), 180_000);
