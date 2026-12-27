import { expect } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { EpisodeItem } from '../../src/core/episodes/projection-types.ts';
import { assertSafeE2eDatabaseUrl } from './db-guard.ts';

export async function episodeCliContract(databaseUrl?: string) {
  if (databaseUrl) assertSafeE2eDatabaseUrl(databaseUrl);
  const home = mkdtempSync(join(tmpdir(), 'episode-reader-'));
  const run = async (args: string[], expected = 0) => {
    const child = Bun.spawn([process.execPath, '--no-env-file', 'src/cli.ts', ...args], {
      env: { PATH: process.env.PATH, HOME: home, GBRAIN_HOME: home,
        ...(databaseUrl ? { DATABASE_URL: databaseUrl, GBRAIN_TEST_ALLOW_DATABASE_URL: '1' } : {}) },
      stdout: 'pipe', stderr: 'pipe',
    });
    const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(exit, err.slice(0, 200)).toBe(expected);
    expect(out + err).not.toContain('CANARY_NOT_EVIDENCE');
    return out;
  };
  const ep = async (command: string, opts: string[], exit = 0) =>
    JSON.parse(await run(['episodes', command, '--source', 'build', '--project', 'demo', ...opts, '--json'], exit));
  try {
    if (!databaseUrl) await run(['init', '--pglite', '--no-embedding']);
    expect(existsSync(join(home, '.gbrain', 'brain.pglite'))).toBe(!databaseUrl);
    await run(['sources', 'add', 'build']);
    const manifest = ['--manifest', 'test/fixtures/episodes/fixture.json', '--available-through', '2026-01-03T00:00:00Z'];
    expect(await ep('import', [...manifest, '--dry-run'])).toMatchObject({ count: 20, effects: 'none' });
    expect(await ep('status', [])).toMatchObject({ mode: 'absent' });
    expect(await ep('import', [...manifest, '--apply'])).toMatchObject({ inserted: 20, searchable: 20 });
    expect(await ep('import', [...manifest, '--apply'])).toMatchObject({ inserted: 0, searchable: 20 });
    const compactPage = await ep('query', ['--run', 'r1', '--view', 'tree']);
    expect(compactPage.format).toBe('compact');
    expect(compactPage.items).toHaveLength(8);
    const tree = await ep('query', ['--run', 'r1', '--view', 'tree', '--limit', '25']);
    expect(tree.items.find((item: EpisodeItem) => item.event_id === 'e9')).toMatchObject({ disputed: true });
    expect(tree.items.map((item: EpisodeItem) => item.event_id)).not.toContain('e21');
    const rec = await ep('query', ['--view', 'recurrence', '--event', 'e2']);
    const anchor = rec.items.find((item: EpisodeItem) => item.event_id === 'e2');
    expect(anchor.recurrence_group.later_event_ids).toEqual(['e18']);
    expect(anchor.recurrence_group.cited_event_ids).toContain('e19');
    const preview = await ep('purge', ['--preview']);
    expect(await ep('purge', ['--confirm', 'not-the-token'], 3)).toMatchObject({ code: 'episodes_confirmation', fix: { next: 'ask_user' } });
    expect(await ep('purge', ['--confirm', preview.token])).toMatchObject({ count: 20, purged: true });
    expect(await ep('status', ['--epoch', preview.epoch])).toMatchObject({ mode: 'absent' });
  } finally { rmSync(home, { recursive: true, force: true }); }
}
