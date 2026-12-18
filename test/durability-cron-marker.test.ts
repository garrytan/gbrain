/**
 * The scheduled-pull crontab line of one source (`gbrain sources harden`) is
 * found by its marker, `# com.gbrain.brain-pull.<id>`, at the end of the line.
 * Source ids may prefix each other (`notes`, `notes-archive`): hardening,
 * unhardening or removing one source must never touch the other's line, and
 * the job status of one must never read the other's line as its own.
 *
 * Linux path only (crontab); a shim `crontab` keeps the table in a temp file.
 */
import { describe, test, expect } from 'bun:test';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { withEnv } from './helpers/with-env.ts';
import { installDurabilityCron, durabilityJobStatus, unhardenBrainRepo } from '../src/core/brain-repo-durability.ts';

function fakeCrontab(): { env: Record<string, string>; table: string } {
  const shim = mkdtempSync(join(tmpdir(), 'cron-marker-shim-'));
  const table = join(shim, 'table');
  writeFileSync(join(shim, 'crontab'), `#!/bin/sh
case "$1" in
  -l) [ -f '${table}' ] || { echo "no crontab for alice-example" >&2; exit 1; }; cat '${table}' ;;
  -) cat > '${table}' ;;
  *) cat "$1" > '${table}' ;;
esac
`, { mode: 0o755 });
  const home = mkdtempSync(join(tmpdir(), 'cron-marker-home-'));
  return { env: { PATH: `${shim}:${process.env.PATH ?? ''}`, HOME: home, GBRAIN_HOME: home }, table };
}

const pullLines = (table: string, id: string) =>
  (existsSync(table) ? readFileSync(table, 'utf-8') : '').split('\n').filter(l => l.trimEnd().endsWith(`# com.gbrain.brain-pull.${id}`));

describe('durability pull cron: one source per marker', () => {
  test('hardening a source keeps the line of a source whose id it prefixes', async () => {
    const { env, table } = fakeCrontab();
    await withEnv(env, async () => {
      expect(installDurabilityCron('notes-archive', '/data/clones/notes-archive', 'main', 1800, false, 'linux').status).toBe('fixed');
      expect(installDurabilityCron('notes', '/data/clones/notes', 'main', 1800, false, 'linux').status).toBe('fixed');
      expect(pullLines(table, 'notes-archive')).toHaveLength(1);
      expect(pullLines(table, 'notes')).toHaveLength(1);
      // Re-hardening replaces the source's own line, never duplicates it.
      installDurabilityCron('notes', '/data/clones/notes', 'main', 1800, false, 'linux');
      expect(pullLines(table, 'notes')).toHaveLength(1);
      expect(pullLines(table, 'notes-archive')).toHaveLength(1);
    });
  });

  test('a source with no line of its own reports no job, even when a prefixed id has one', async () => {
    const { env } = fakeCrontab();
    await withEnv(env, async () => {
      installDurabilityCron('notes-archive', '/data/clones/notes-archive', 'main', 1800, false, 'linux');
      expect(durabilityJobStatus('notes', 1800, 'linux').kind).toBe('none');
      expect(durabilityJobStatus('notes-archive', 1800, 'linux')).toMatchObject({ kind: 'crontab', live: true });
    });
  });

  test.skipIf(process.platform === 'darwin')('unhardening (and so removing) a source keeps the line of a source whose id it prefixes', async () => {
    const { env, table } = fakeCrontab();
    await withEnv(env, async () => {
      installDurabilityCron('notes', '/data/clones/notes', 'main', 1800, false, 'linux');
      installDurabilityCron('notes-archive', '/data/clones/notes-archive', 'main', 1800, false, 'linux');
      const steps = await unhardenBrainRepo({ repoPath: mkdtempSync(join(tmpdir(), 'not-a-repo-')), sourceId: 'notes' });
      expect(steps.find(s => s.step === 'cron')?.status).toBe('fixed');
      expect(pullLines(table, 'notes')).toHaveLength(0);
      expect(pullLines(table, 'notes-archive')).toHaveLength(1);
    });
  });
});
