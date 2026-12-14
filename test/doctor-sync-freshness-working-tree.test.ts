import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkSyncFreshness } from '../src/commands/doctor.ts';
import { chunkerStamp } from '../src/core/chunkers/code.ts';
import { listAdoptedSkillPackSourceIds, listOwnedContentRows, readDoctorSources } from '../src/core/engine-sql/doctor-sources.ts';

const repos: string[] = [];

function repoWithTrackedEdit(detached: boolean): { dir: string; head: string } {
  const dir = mkdtempSync(join(tmpdir(), 'doctor-wt-'));
  repos.push(dir);
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');
  writeFileSync(join(dir, 'note.md'), '# Note\n');
  git('add', 'note.md');
  git('commit', '-q', '-m', 'init');
  if (detached) git('checkout', '-q', '--detach');
  writeFileSync(join(dir, 'note.md'), '# Note edited\n');
  return { dir, head: git('rev-parse', 'HEAD') };
}

function stubEngine(dir: string, head: string, config: Record<string, string> = {}): never {
  const row = {
    id: 'notes',
    name: '',
    local_path: dir,
    last_sync_at: new Date(Date.now() - 30 * 3600_000),
    last_commit: head,
    chunker_version: chunkerStamp(),
    newest_content_at: null,
  };
  const executeRaw = async (sql: string) => (sql.includes('shared_skill_packs') ? [] : [row]);
  // The sources roster, the owned-content read and the adopted skill-pack read are engine members now; each runs its engine-sql statement over this
  // executeRaw, as master's inline SQL did. The newest sync job is a member too: master read the catch-all's row, which
  // has no job_id, as no job.
  return {
    executeRaw,
    readDoctorSources: (variant: never, scope?: never) => readDoctorSources(executeRaw as never, variant, scope),
    listOwnedContentRows: (sourceIds: readonly string[] | null, inherits: boolean) => listOwnedContentRows(executeRaw as never, sourceIds, inherits),
    listAdoptedSkillPackSourceIds: () => listAdoptedSkillPackSourceIds(executeRaw as never),
    readLastSyncJob: async () => null,
    getConfig: async (key: string) => config[key] ?? null,
  } as never;
}

afterAll(() => {
  for (const dir of repos) rmSync(dir, { recursive: true, force: true });
});

describe('sync_freshness ignores uncommitted tracked edits that sync never imports', () => {
  test('attached HEAD without opt-in: uncommitted edit is not sync work, so source is unchanged', async () => {
    const { dir, head } = repoWithTrackedEdit(false);
    const result = await checkSyncFreshness(stubEngine(dir, head), { localOnly: true });
    expect(result.status).toBe('ok');
    expect(result.details).toEqual({ unchanged_count: 1, synced_recently_count: 0, stale_count: 0 });
  });

  test('detached HEAD: sync imports the working tree, so source stays stale', async () => {
    const { dir, head } = repoWithTrackedEdit(true);
    const result = await checkSyncFreshness(stubEngine(dir, head), { localOnly: true });
    expect(result.status).toBe('warn');
    expect(result.details?.stale_count).toBe(1);
  });

  test('sync.include_working_tree=true: sync imports the working tree, so source stays stale', async () => {
    const { dir, head } = repoWithTrackedEdit(false);
    const result = await checkSyncFreshness(
      stubEngine(dir, head, { 'sync.include_working_tree': 'true' }),
      { localOnly: true },
    );
    expect(result.status).toBe('warn');
    expect(result.details?.stale_count).toBe(1);
  });

  test('failed sync.include_working_tree config read never falsely marks an attached dirty source unchanged', async () => {
    const { dir, head } = repoWithTrackedEdit(false);
    const base = stubEngine(dir, head) as Record<string, unknown>;
    const failingEngine = {
      ...base,
      getConfig: async () => { throw new Error('simulated db error'); },
    } as never;
    const result = await checkSyncFreshness(failingEngine, { localOnly: true });
    expect(result.status).toBe('warn');
    expect(result.details?.stale_count).toBe(1);
  });
});
