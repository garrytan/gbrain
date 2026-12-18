/**
 * A write against a soft-deleted page is refused revision_required or revision_conflict like any other, and the
 * envelope's fix command says it "reads the current page and its revision".
 *
 * 1. Protects: that exact command reads the soft-deleted page and prints the revision the retry needs, whichever write
 *    was refused. revision-fix-command-shows-revision.test.ts holds the same promise for a live page.
 * 2. Fails when: the command reads without --include-deleted, and so answers page_not_found.
 * 3. No new seam: the real CLI on a PGLite brain.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = join(import.meta.dir, '../src/cli.ts');
const STALE = '00000000-0000-4000-8000-000000000000';
let home: string;

async function cli(args: string[]) {
  const child = Bun.spawn([process.execPath, '--no-env-file', CLI, ...args], {
    cwd: home, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore',
    env: { PATH: process.env.PATH, HOME: home, GBRAIN_HOME: home, GBRAIN_DISABLE_UPDATE_CHECK: '1', GBRAIN_NO_BANNER: '1', GBRAIN_BACKUP_CHECK: '0' },
  });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, code };
}

/** Writes and soft-deletes a page; answers the revision of the soft-deleted row. */
async function softDeleted(slug: string): Promise<string> {
  writeFileSync(join(home, 'v1.md'), `---\ntitle: Carol\n---\nCarol, first version of ${slug}\n`);
  expect((await cli(['put', slug, '--file', join(home, 'v1.md')])).code).toBe(0);
  const live: string = JSON.parse((await cli(['get', slug, '--json'])).stdout).revision;
  const deleted = await cli(['delete', slug, '--expected-revision', live, '--json']);
  expect(deleted.code, deleted.stderr).toBe(0);
  const tombstone: string = JSON.parse(deleted.stdout).revision;
  expect(typeof tombstone).toBe('string');
  expect(tombstone).not.toBe(live);
  return tombstone;
}

/** Runs `args`, expects the refusal `code`, then runs the fix command it printed and expects it to show `revision`. */
async function refusedWithAWorkingFix(args: string[], code: string, revision: string): Promise<void> {
  const refused = await cli([...args, '--json']);
  expect(refused.code).not.toBe(0);
  const envelope = JSON.parse(refused.stdout);
  expect(envelope.code).toBe(code);
  const argv: string[] = envelope.fix.argv;
  expect(argv[0]).toBe('gbrain');

  const fix = await cli(argv.slice(1));
  expect(fix.code, `${argv.join(' ')}\n${fix.stderr}`).toBe(0);
  expect(fix.stdout + fix.stderr).toContain(revision);
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-revision-fix-deleted-'));
  const init = await cli(['init', '--pglite', '--no-embedding', '--db-only']);
  expect(init.code, init.stderr).toBe(0);
}, 120_000);
afterAll(() => { rmSync(home, { recursive: true, force: true }); });

describe('revision fix command on a soft-deleted page', () => {
  test('restore without a revision, and the retry it leads to', async () => {
    const revision = await softDeleted('notes/restore-required');
    await refusedWithAWorkingFix(['restore', 'notes/restore-required'], 'revision_required', revision);
    const retry = await cli(['restore', 'notes/restore-required', '--expected-revision', revision]);
    expect(retry.code, retry.stderr).toBe(0);
  }, 120_000);

  test('restore with a stale revision', async () => {
    const revision = await softDeleted('notes/restore-stale');
    await refusedWithAWorkingFix(['restore', 'notes/restore-stale', '--expected-revision', STALE], 'revision_conflict', revision);
  }, 120_000);

  test('delete --purge without a revision', async () => {
    const revision = await softDeleted('notes/purge-required');
    await refusedWithAWorkingFix(['delete', 'notes/purge-required', '--purge'], 'revision_required', revision);
  }, 120_000);

  test('put without a revision', async () => {
    const revision = await softDeleted('notes/put-required');
    writeFileSync(join(home, 'v2.md'), '---\ntitle: Carol\n---\nCarol, second version\n');
    await refusedWithAWorkingFix(['put', 'notes/put-required', '--file', join(home, 'v2.md')], 'revision_required', revision);
  }, 120_000);
});
