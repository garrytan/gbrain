import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SyncResult } from '../src/commands/sync.ts';
import { printSyncResult } from '../src/commands/sync/report.ts';
import { printHoldNotes } from '../src/commands/sync-diagnostics.ts';
import { buildSingleSyncJsonEnvelope } from '../src/core/sync-embed-backfill.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { mergeExtraPass } from '../src/core/persistence/sync-drain.ts';
import { readSyncStatus } from '../src/core/persistence/sync-status.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { withEnv } from './helpers/with-env.ts';

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (root: string, message: string) => {
  git(root, 'add', '-A');
  git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', message);
};
const note = (title: string, body: string) => `---\ntype: concept\ntitle: ${title}\n---\n\n${body}\n`;
const OPTS = { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true };
const setupNotes = (names: string[]) => ({ root }: { root: string }) => {
  mkdirSync(join(root, 'notes'), { recursive: true });
  git(root, 'init', '-q');
  for (const name of names) writeFileSync(join(root, `notes/${name}.md`), note(`notes/${name}`, `Committed body for ${name}.`));
  commit(root, 'initial notes');
};

function renderSync(result: SyncResult): string {
  const chunks: string[] = [];
  const sink = { write: (s: string) => { chunks.push(s); return true; } } as unknown as NodeJS.WriteStream;
  printSyncResult(result, sink);
  return chunks.join('');
}

function renderHoldNotes(result: SyncResult): string[] {
  const lines: string[] = [];
  printHoldNotes(result, line => lines.push(line));
  return lines;
}

describe('gbrain sync surfaces deletes_withheld in human output and JSON envelopes (#9878)', () => {
  test('first trip, idle tick, changed withheld set, and valve release', () => managedBrain(async ({ engine, root }) => {
    expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
    await engine.setConfig('sync.max_deletes', '1');

    // 1. First trip: remove 2 of 6 files.
    git(root, 'rm', '-q', 'notes/a.md', 'notes/b.md');
    commit(root, 'remove two notes');

    const first = await performManagedSync(engine, OPTS);
    expect(first.status).toBe('synced');
    expect(first.deleted).toBe(0);
    expect(first.deletes_withheld).toBeDefined();
    expect(first.deletes_withheld?.newly_withheld).toBe(true);
    expect(first.deletes_withheld?.count).toBe(2);
    expect(first.deletes_withheld?.reconcilable).toBe(6);
    expect(first.deletes_withheld?.source_id).toBe('default');
    expect(first.deletes_withheld?.fix?.ask_user).toBe(true);

    const firstHuman = renderSync(first);
    expect(firstHuman).toContain('Withheld 2 delete(s) of 6 file-backed page(s)');
    expect(firstHuman).toContain('GBRAIN_ALLOW_MASS_RECONCILE=1 gbrain sync --source default');
    expect(firstHuman).toContain('gbrain sync status --source default');

    const firstAll = renderHoldNotes(first);
    expect(firstAll.some(l => l.includes('Withheld 2 delete(s)'))).toBe(true);

    const firstEnvelope = buildSingleSyncJsonEnvelope('default', first) as Record<string, unknown>;
    const envWithheld = firstEnvelope.deletes_withheld as Record<string, unknown>;
    expect(envWithheld).toMatchObject({
      source_id: 'default',
      count: 2,
      reconcilable: 6,
      set_hash: first.deletes_withheld?.set_hash,
      newly_withheld: true,
    });
    expect(envWithheld.fix).toMatchObject({
      next: 'ask_user',
      argv: ['gbrain', 'sync', '--source', 'default', '--dry-run', '--json'],
      verify: { argv: ['gbrain', 'sync', 'status', '--source', 'default', '--json'] },
    });

    // 2. Follow-up idle tick while the same set stays withheld.
    const idle = await performManagedSync(engine, OPTS);
    expect(idle.status).toBe('up_to_date');
    expect(idle.deletes_withheld).toBeDefined();
    expect(idle.deletes_withheld?.newly_withheld).toBe(false);
    expect(idle.deletes_withheld?.set_hash).toBe(first.deletes_withheld?.set_hash);
    const idleHuman = renderSync(idle);
    expect(idleHuman).toContain('Already up to date.');
    expect(idleHuman).toContain('are still withheld from an earlier sync');

    // 3. Withheld set changes (remove a 3rd note) -> newly_withheld flips back to true.
    git(root, 'rm', '-q', 'notes/c.md');
    commit(root, 'remove third note');
    const changed = await performManagedSync(engine, OPTS);
    expect(changed.deletes_withheld?.count).toBe(3);
    expect(changed.deletes_withheld?.newly_withheld).toBe(true);
    expect(changed.deletes_withheld?.set_hash).not.toBe(first.deletes_withheld?.set_hash);

    // 4. Release the valve -> deletes land and deletes_withheld clears.
    const released = await withEnv({ GBRAIN_ALLOW_MASS_RECONCILE: '1' }, () => performManagedSync(engine, OPTS));
    expect(released.deleted).toBe(3);
    expect(released.deletes_withheld).toBeUndefined();
    const statusAfter = await readSyncStatus(engine, 'default');
    expect(statusAfter.state).toBe('synced');
  }, { setup: setupNotes(['a', 'b', 'c', 'd', 'e', 'f']) }), 120_000);

  test('mergeExtraPass preserves newly_withheld=true when an extra pass observes the same withheld set hash', () => {
    const baseDrain = { outcome: 'synced' as const, passes: 1, processed: 1, written: 1, waived: 0, remaining: 0, rate_pages_per_min: null, eta_seconds: null };
    const withheld = {
      source_id: 'default',
      count: 2,
      reconcilable: 6,
      ratio: 2 / 6,
      set_hash: 'hash-abc',
      samples: ['notes/a.md', 'notes/b.md'],
      trip: 'max_deletes' as const,
      caps: { maxDeletes: 1, maxDeleteRatio: 0.5 },
      newly_withheld: true,
      fix: { ask_user: true as const, argv: ['gbrain', 'sync', '--source', 'default', '--dry-run', '--json'], consent: [], actor: 'user' as const, requires_exclusive: false, why: 'test' },
    };
    const first: SyncResult = {
      status: 'synced', fromCommit: 'aaa', toCommit: 'bbb', added: 0, modified: 1, deleted: 0, renamed: 0,
      chunksCreated: 1, embedded: 0, pagesAffected: [], drain: baseDrain, deletes_withheld: withheld,
    };
    const extra: SyncResult = {
      ...first, fromCommit: 'bbb', toCommit: 'ccc', modified: 0,
      deletes_withheld: { ...withheld, newly_withheld: false },
    };
    const merged = mergeExtraPass(first, extra, { from: 'bbb', to: 'ccc' });
    expect(merged.deletes_withheld?.newly_withheld).toBe(true);
    expect(merged.deletes_withheld?.set_hash).toBe('hash-abc');
  });
});
