/**
 * search/query cut the requested page (offset, limit) first, then the token
 * budget dropped rows from it. A partial drop left no mark: `search --limit 10`
 * printed 6 rows and nothing else, and the next `--offset 10` page started
 * after the dropped rows, so they were never shown. The budget stage now also
 * flags a partial drop (`budget_truncated`), so the caller is told some results
 * were cut.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stampBudgetStage } from '../src/core/search/hybrid/degraded.ts';
import type { DegradedStageEntry } from '../src/core/types.ts';
import { runCli } from './helpers/cli-spawn.ts';

const stamp = (meta: { budget: number; used: number; dropped: number; kept: number; truncated?: boolean }) => {
  const list: DegradedStageEntry[] = [];
  stampBudgetStage(list, meta);
  return list;
};

describe('stampBudgetStage', () => {
  test('rows dropped while others were kept is flagged as a cut', () => {
    expect(stamp({ budget: 4000, used: 3900, dropped: 4, kept: 6 })).toEqual([{ stage: 'budget_truncated' }]);
  });

  test('the existing outcomes are unchanged', () => {
    expect(stamp({ budget: 4000, used: 2000, dropped: 0, kept: 5 })).toEqual([]);
    expect(stamp({ budget: 4000, used: 0, dropped: 3, kept: 0 })).toEqual([{ stage: 'budget_dropped_all' }]);
    expect(stamp({ budget: 4000, used: 4000, dropped: 2, kept: 1, truncated: true })).toEqual([{ stage: 'budget_truncated', reason: 'first_result_truncated' }]);
  });
});

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

describe('search tells the user when the token budget cut the page', () => {
  test('a cut page names it; a page that fits says nothing more', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-budget-cut-'));
    roots.push(root);
    const home = join(root, 'home');
    mkdirSync(home);
    const env = { HOME: home, GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SOURCE: undefined, GBRAIN_SKIP_STARTUP_HOOKS: '1' };
    const vault = join(root, 'vault');
    mkdirSync(join(vault, 'notes'), { recursive: true });
    const filler = Array.from({ length: 330 }, (_, i) => `word${i + 1}`).join(' ');
    for (let i = 1; i <= 14; i++) {
      const n = String(i).padStart(2, '0');
      writeFileSync(join(vault, 'notes', `pelican-${n}.md`), `---\ntitle: Note ${n}\n---\npelican ${filler} ${n}\n`);
    }
    expect((await runCli(['init', '--pglite', '--no-embedding', '--json'], { env })).exitCode).toBe(0);
    expect((await runCli(['import', vault, '--no-embed'], { env })).exitCode).toBe(0);

    const cut = await runCli(['search', 'pelican', '--limit', '10'], { env });
    expect(cut.exitCode).toBe(0);
    expect(cut.stderr).toContain('budget_truncated');
    expect(cut.stderr).toContain('the token budget cut some results');

    const fits = await runCli(['search', 'pelican', '--limit', '3'], { env });
    expect(fits.exitCode).toBe(0);
    expect(fits.stderr).not.toContain('budget_truncated');
  }, 300_000);
});
